import {
  StreamDraft,
  PreviewIndex,
  StreamDiagnostic,
  maxSourceLength,
} from '../../packages/authoring/stream'
import { value, type Scene, type NodeDef } from '../../packages/scene-compiler'
import { schemas, maxSceneNodes } from '../../packages/game-schema'
import type { Project, Annotation } from '../../packages/project-io'
export async function requestSource(
  p: Project,
  instruction: string,
  mode: 'create' | 'patch',
  selection: Partial<Annotation>[],
  signal: AbortSignal,
  preview: (code: string) => void,
) {
  let repair: { draft: string; error: string } | undefined
  for (let attempt = 0; attempt < 3; attempt++) {
    const txId = crypto.randomUUID(),
      draft = new StreamDraft(txId, p.id, p.revision, mode)
    const response = await fetch('/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify({
        txId,
        sceneId: p.id,
        baseRevision: p.revision,
        mode,
        selection,
        source: mode === 'patch' ? p.source : '',
        instruction,
        assets: p.assets.map((x) => x.id),
        repair,
      }),
    })
    if (!response.ok || !response.body)
      throw Error((await response.json()).error ?? '请求失败')
    const reader = response.body
      .pipeThrough(new TextDecoderStream())
      .getReader()
    const maxEventLength = maxSourceLength * 6 + 1024
    let buffer = '',
      data = '',
      diagnostic = ''
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) {
          if (buffer.trim() || data) throw Error('连接中断，流式事件不完整')
          break
        }
        buffer += value
        let newline
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline).replace(/\r$/, '')
          buffer = buffer.slice(newline + 1)
          if (line) {
            if (line.startsWith('data:')) data += line.slice(5) + '\n'
            if (data.length > maxEventLength) throw Error('流式事件过大')
            continue
          }
          if (!data) continue
          const e: unknown = JSON.parse(data)
          data = ''
          const count = draft.parts.length
          try {
            await draft.accept(e)
          } catch (err) {
            if (!(err instanceof StreamDiagnostic) || err.code === 'PROVIDER')
              throw err
            diagnostic = err.message
            break
          }
          if (draft.parts.length !== count) preview(draft.source)
        }
        if (buffer.length + data.length > maxEventLength)
          throw Error('流式事件过大')
        if (diagnostic) break
      }
    } finally {
      await reader.cancel().catch(() => {})
    }
    if (diagnostic && attempt < 2) {
      repair = { draft: draft.source, error: diagnostic }
      continue
    }
    if (diagnostic || !draft.done)
      throw Error(diagnostic || '连接中断，原版本已保留')
    return { txId, source: draft.source }
  }
  throw Error('定向修复未通过')
}
export interface DraftScene
  extends Pick<Scene, 'root' | 'entry' | 'nodes' | 'source' | 'index'> {
  diagnostics: string[]
}
// Source offsets always address the current stream. Unchanged patch statements come from base.index.
export function draftScene(
  base: Scene,
  source: string,
  mode: 'create' | 'patch',
  parser = new PreviewIndex(),
): DraftScene {
  const { index, diagnostics } = parser.read(source)
  const warn = (message: string) => {
    if (diagnostics.length < 16) diagnostics.push(message)
  }
  const nodes = new Map<string, NodeDef>(),
    ids = new Map<string, string>()
  const merged = mode === 'patch' ? new Map([...base.index, ...index]) : index
  const defaults: Record<string, unknown> = Object.create(null)
  for (const [name, s] of merged)
    if (name.startsWith('$')) {
      try {
        defaults[name] = value(s.expr, defaults)
      } catch {
        warn('变量未就绪 ' + name)
      }
    }
  for (const [name, s] of merged) {
    const e = s.expr
    if (name.startsWith('$') || e.k === 'Null') continue
    if (nodes.size >= maxSceneNodes) {
      warn('草稿节点数超限')
      break
    }
    if (e.k !== 'Comp' || !Object.hasOwn(schemas, e.name)) {
      warn('未知节点 ' + name)
      continue
    }
    const [a, b, c] = e.args
    if (
      e.args.length !== 3 ||
      a?.k !== 'Str' ||
      !a.v ||
      b?.k !== 'Obj' ||
      c?.k !== 'Arr'
    ) {
      warn('声明不完整 ' + name)
      continue
    }
    if (nodes.has(a.v)) {
      warn('节点身份重复 ' + a.v)
      continue
    }
    try {
      const props = value(b, defaults)
      if (!schemas[e.name].safeParse(props).success) throw Error('属性无效')
      if (
        e.name === 'AnimatedSprite2D' &&
        !Object.hasOwn(props.animations, props.animation)
      )
        throw Error('缺少当前动画')
      if (c.els.some((x) => x.k !== 'Ref')) throw Error('子节点须为声明引用')
      ids.set(name, a.v)
      nodes.set(a.v, {
        id: a.v,
        statement: name,
        type: e.name,
        props,
        fields: Object.fromEntries(b.entries),
        children: c.els.flatMap((x) => (x.k === 'Ref' ? [x.n] : [])),
      })
    } catch (err) {
      warn(name + ' · ' + (err as Error).message)
    }
  }
  let root = nodes.get(ids.get('root') ?? '')
  const pendingRoot = root?.type !== 'GameProject'
  if (!root || pendingRoot) {
    warn('等待有效的 root 声明')
    root = { ...base.root, children: [] }
  }
  let serial = 0
  function placeholder(ref: string, parent: string) {
    let id: string
    do {
      id = '@draft/' + ++serial
    } while (nodes.has(id))
    const node: NodeDef = {
      id,
      statement: ref,
      type: 'DraftPlaceholder',
      props: { name: ref, locked: true },
      fields: {},
      children: [],
      parent,
    }
    nodes.set(id, node)
    return node
  }
  let entry = nodes.get(root.props.entry_scene)
  if (
    pendingRoot ||
    entry?.type !== 'Scene2D' ||
    !root.children.includes(entry.statement)
  ) {
    warn('等待入口场景 ' + root.props.entry_scene)
    entry = placeholder(root.props.entry_scene, root.id)
  }
  const seen = new Set([root.id, entry.id])
  function attach(n: NodeDef, depth: number) {
    const children: string[] = []
    for (const ref of n.children) {
      const id = ids.get(ref),
        child = id ? nodes.get(id) : undefined
      if (depth >= 96) {
        warn('层级超限 ' + ref)
        break
      }
      if (!child) {
        warn('等待声明 ' + ref)
        if (nodes.size < maxSceneNodes) children.push(placeholder(ref, n.id).id)
      } else if (seen.has(child.id)) warn('重复的父子引用 ' + ref)
      else {
        seen.add(child.id)
        child.parent = n.id
        attach(child, depth + 1)
        children.push(child.id)
      }
    }
    n.children = children
  }
  entry.parent = root.id
  attach(entry, 0)
  root.children = [entry.id]
  // Expose only the linked visual tree to the renderer, including selection bounds.
  const visible = new Map<string, NodeDef>()
  function include(n: NodeDef) {
    visible.set(n.id, n)
    n.children.forEach((id) => include(nodes.get(id)!))
  }
  include(root)
  return { source, index, root, entry, nodes: visible, diagnostics }
}
