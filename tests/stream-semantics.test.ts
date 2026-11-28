import test from 'node:test'
import assert from 'node:assert/strict'
import { compile } from '../packages/scene-compiler'
import { World } from '../packages/runtime'
import { draftScene } from '../apps/editor/model'
import { StreamDraft, digest } from '../packages/authoring/stream'
const root =
  'root = GameProject("p",{profile:"game2d/1.0",entry_scene:"main",viewport:[320,180],fixed_hz:60,input_map:{}},[main])'
const lines = [
  root,
  'main = Scene2D("main",{},[outer])',
  'outer = Node2D("outer",{position:[100,0]},[group])',
  'group = Node("group",{},[body])',
  'body = StaticBody2D("body",{position:[5,0]},[shape])',
  'shape = CollisionShape2D("shape",{shape:{type:"RectangleShape2D",size:[10,10]}},[])',
]
const source = lines.join('\n'),
  base = compile(source)
test('plain Node resets inherited physics space, continuous Node2D retains it', () => {
  for (const [kind, x] of [
    ['Node', 5],
    ['Node2D', 105],
  ] as const) {
    const world = new World(
      compile(source.replace('group = Node(', 'group = ' + kind + '(')),
    )
    assert.equal(world.box(world.instances.get('/body')!).x, x)
  }
  assert.doesNotThrow(() =>
    compile(source.replace('position:[100,0]', 'rotation:1')),
  )
  assert.throws(() =>
    compile(
      source
        .replace('position:[100,0]', 'rotation:1')
        .replace('group = Node(', 'group = Node2D('),
    ),
  )
})
test('forward reference has a placeholder, matching offsets and resolves without changing baseline', () => {
  const text = lines.slice(0, 3).join('\n'),
    draft = draftScene(base, text, 'create')!
  assert.equal(draft.source, text)
  assert.equal(draft.nodes.get('outer')!.children.length, 1)
  assert.equal(draft.index.get('outer')!.start, text.indexOf('outer ='))
  assert.ok(draft.diagnostics.some((s: string) => s.includes('group')))
  assert.deepEqual(
    draftScene(base, source, 'create')!.nodes.get('outer')!.children,
    ['group'],
  )
  assert.equal(base.nodes.get('group')!.type, 'Node')
})
test('unrecognized terminal kind never completes a transaction', async () => {
  const d = new StreamDraft('t', 's', 0, 'create')
  await d.accept({
    kind: 'begin',
    txId: 't',
    sceneId: 's',
    baseRevision: 0,
    mode: 'create',
    libraryVersion: 'game2d/1.0',
  })
  await assert.rejects(
    d.accept({
      kind: 'other',
      txId: 't',
      lastSeq: 0,
      sourceHash: await digest(''),
    }),
  )
  assert.equal(d.done, false)
})

test('draft animation diagnostics can recover on a later declaration and dimensions are bounded', () => {
  const sprite =
    'art = AnimatedSprite2D("art",{animations:{idle:{frames:["tile"],fps:1}},animation:"walk"},[])'
  const main = 'main = Scene2D("main",{},[art])'
  const draft = draftScene(base, [root, main, sprite].join('\n'), 'create')
  assert.ok(draft.diagnostics.some((s) => s.includes('缺少当前动画')))
  assert.equal(
    draft.nodes.get(draft.entry.children[0])?.type,
    'DraftPlaceholder',
  )
  const repaired = draftScene(
    base,
    [root, main, sprite.replace('"walk"', '"idle"')].join('\n'),
    'create',
  )
  assert.equal(repaired.nodes.get('art')?.type, 'AnimatedSprite2D')
  assert.throws(() => compile(source.replace('[320,180]', '[4096,4096]')))
  assert.doesNotThrow(() => compile(source.replace('[320,180]', '[3840,2160]')))
})

test('a missing SSE event delimiter cannot seal a creation, even after a complete source delta', async () => {
  const { requestSource } = await import('../apps/editor/model')
  const { fresh } = await import('../packages/project-io')
  const project = fresh('协议验收', source),
    original = globalThis.fetch
  let terminated = false
  try {
    globalThis.fetch = async (_url, options) => {
      const { txId, sceneId, baseRevision, mode } = JSON.parse(
        String(options?.body),
      )
      const events = [
        {
          kind: 'begin',
          txId,
          sceneId,
          baseRevision,
          mode,
          libraryVersion: 'game2d/1.0',
        },
        { kind: 'delta', txId, seq: 1, sourceDelta: source },
        { kind: 'end', txId, lastSeq: 1, sourceHash: await digest(source) },
      ]
      const text =
        events.map((e) => 'data: ' + JSON.stringify(e)).join('\r\n\r\n') +
        (terminated ? '\r\n\r\n' : '\r\n')
      return new Response(text, {
        headers: { 'content-type': 'text/event-stream' },
      })
    }
    const request = () =>
      requestSource(
        project,
        '生成',
        'create',
        [],
        new AbortController().signal,
        () => {},
      )
    await assert.rejects(request(), /流式事件不完整/)
    terminated = true
    assert.equal((await request()).source, source)
  } finally {
    globalThis.fetch = original
  }
})
