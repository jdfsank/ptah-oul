// This probe runs only in the isolated browser acceptance test.
;(() => {
  const controls = {
    delta: () => {},
    close: () => {},
    fail: false,
    frames: 0,
  }
  Object.assign(window, { previewTest: controls })
  for (const proto of [
    WebGLRenderingContext.prototype,
    WebGL2RenderingContext.prototype,
  ]) {
    const original = proto.drawElements
    proto.drawElements = function (...args) {
      if (
        this.canvas instanceof HTMLCanvasElement &&
        this.canvas.closest('.viewport')
      ) {
        if (controls.fail) {
          controls.fail = false
          throw Error('测试帧已中断')
        }
        controls.frames++
      }
      return original.apply(this, args)
    }
  }
  const nativeFetch = window.fetch.bind(window)
  window.fetch = (input, init) => {
    if (input !== '/api/generate') return nativeFetch(input, init)
    const { txId, sceneId, baseRevision, mode } = JSON.parse(String(init?.body))
    let seq = 0
    const stream = new ReadableStream({
      start(controller) {
        const emit = (e) =>
          controller.enqueue(
            new TextEncoder().encode(
              'data: ' + JSON.stringify({ ...e, txId }) + '\n\n',
            ),
          )
        emit({
          kind: 'begin',
          sceneId,
          baseRevision,
          mode,
          libraryVersion: 'game2d/1.0',
        })
        controls.delta = (sourceDelta) =>
          emit({ kind: 'delta', seq: ++seq, sourceDelta })
        controls.close = () => controller.close()
      },
    })
    return Promise.resolve(
      new Response(stream, {
        headers: { 'content-type': 'text/event-stream' },
      }),
    )
  }
})()
