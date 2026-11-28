import { indexSource, type Statement } from './index'
export const profile = 'game2d/1.0'
import { z } from 'zod'
export const maxSourceLength = 500000
const txId = z.string().min(1).max(150)
const counter = z.number().int().nonnegative()
const envelope = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('begin'),
    txId,
    sceneId: txId,
    baseRevision: counter,
    mode: z.enum(['create', 'patch']),
    libraryVersion: z.string().max(100),
  }),
  z.strictObject({
    kind: z.literal('delta'),
    txId,
    seq: counter.positive(),
    sourceDelta: z.string().min(1).max(maxSourceLength),
  }),
  z.strictObject({
    kind: z.literal('end'),
    txId,
    lastSeq: counter,
    sourceHash: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  z.strictObject({
    kind: z.literal('error'),
    txId,
    code: z.string().min(1).max(150),
    message: z.string().min(1).max(3000),
  }),
])
export type Envelope = z.infer<typeof envelope>
export class StreamDiagnostic extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message)
  }
}
export async function digest(s: string) {
  return Array.from(
    new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)),
    ),
    (v) => v.toString(16).padStart(2, '0'),
  ).join('')
}
export class StreamDraft {
  parts: string[] = []
  source = ''
  begun = false
  done = false
  constructor(
    readonly txId: string,
    readonly sceneId: string,
    readonly revision: number,
    readonly mode: 'create' | 'patch',
  ) {}
  async accept(input: unknown) {
    const parsed = envelope.safeParse(input)
    if (!parsed.success) throw Error('无效的流式事件')
    const e = parsed.data
    if (this.done || e.txId !== this.txId) throw Error('事务身份冲突')
    if (e.kind === 'begin') {
      if (
        this.begun ||
        e.sceneId !== this.sceneId ||
        e.libraryVersion !== profile ||
        e.baseRevision !== this.revision ||
        e.mode !== this.mode
      )
        throw Error('事务基线不匹配')
      this.begun = true
      return
    }
    if (!this.begun) throw Error('缺少 begin')
    if (e.kind === 'error') throw new StreamDiagnostic(e.code, e.message)
    if (e.kind === 'delta') {
      if (
        e.seq > 0 &&
        e.seq <= this.parts.length &&
        this.parts[e.seq - 1] === e.sourceDelta
      )
        return
      if (e.seq !== this.parts.length + 1) throw Error('片段序号不连续')
      if (this.source.length + e.sourceDelta.length > maxSourceLength)
        throw Error('流式源码超限')
      this.source += e.sourceDelta
      this.parts.push(e.sourceDelta)
      return
    }
    if (
      e.lastSeq !== this.parts.length ||
      e.sourceHash !== (await digest(this.source))
    )
      throw Error('事务摘要不匹配')
    this.done = true
  }
}
// Parse sealed lines once. The unterminated final line remains provisional.
export class PreviewIndex {
  private previous = ''
  private start = 0
  private depth = 0
  private quote = false
  private escape = false
  private sealed = new Map<string, Statement>()
  private errors: string[] = []
  read(source: string) {
    if (!source.startsWith(this.previous)) {
      this.previous = ''
      this.start = this.depth = 0
      this.quote = this.escape = false
      this.sealed.clear()
      this.errors = []
    }
    const parse = (
      end: number,
      out: Map<string, Statement>,
      errors: string[],
    ) => {
      const raw = source.slice(this.start, end)
      if (!raw.trim()) return
      try {
        for (const [name, s] of indexSource(raw)) {
          if (out.has(name)) {
            if (errors.length < 16) errors.push('重复声明 ' + name)
            continue
          }
          out.set(name, {
            ...s,
            start: s.start + this.start,
            end: s.end + this.start,
          })
        }
      } catch (e) {
        if (errors.length < 16) errors.push((e as Error).message)
      }
    }
    for (let i = this.previous.length; i < source.length; i++) {
      const c = source[i]
      if (this.quote) {
        if (this.escape) this.escape = false
        else if (c === '\\') this.escape = true
        else if (c === '"') this.quote = false
      } else if (c === '"') this.quote = true
      else if ('([{'.includes(c)) this.depth++
      else if (')]}'.includes(c)) this.depth--
      else if (c === '\n' && this.depth === 0) {
        parse(i, this.sealed, this.errors)
        this.start = i + 1
      }
    }
    this.previous = source
    const index = new Map(this.sealed),
      diagnostics = this.errors.slice()
    if (!this.depth && !this.quote) parse(source.length, index, diagnostics)
    return { index, diagnostics }
  }
}
export function previewStatements(source: string) {
  return new PreviewIndex().read(source).index
}
