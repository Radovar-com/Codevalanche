import test, { type TestContext } from "node:test"
import assert from "node:assert/strict"
import { stableTrack } from "../../app/studio/_components/video/media/stableTrack.ts"

const tick = () => new Promise(resolve => setImmediate(resolve))

function setup(t: TestContext, mode: "worker" | "local" | "rejected" | "unsupported" | "stalled" = "worker") {
  let failures = 0, revoked = 0, terminated = 0, transfers = 0, closed = 0, cancelled = 0, asked = 0
  let worker: FakeWorker
  const frames: number[][] = [], draws: number[][] = []
  let source: ReadableStreamDefaultController<Frame>
  const input = {
    readyState: "live",
    getSettings: () => ({width: 2732, height: 1600}),
    stop: () => assert.fail("input is caller owned"),
  } as unknown as MediaStreamTrack
  class FakeWorker {
    onmessage?: (e: { data: string }) => void
    constructor() { worker = this }
    postMessage(data: "ask" | {readable: unknown, writable: unknown}, transfer: unknown[]) {
      if (data === "ask") { asked++; return }
      assert.deepEqual(transfer, [data.readable, data.writable])
      if (mode === "rejected") throw new Error("DataCloneError")
      transfers++
    }
    terminate() { terminated++ }
  }
  class Frame {
    timestamp: number
    displayWidth: number
    displayHeight: number
    constructor(canvas: {width: number, height: number}, init: {timestamp: number}) {
      this.timestamp = init.timestamp
      this.displayWidth = canvas.width
      this.displayHeight = canvas.height
    }
    close() { closed++ }
  }
  class Canvas {
    width: number
    height: number
    constructor(w: number, h: number) { this.width = w; this.height = h }
    getContext() {
      return {
        fillRect() {},
        drawImage(_: Frame, ...args: number[]) { draws.push(args) },
      }
    }
  }
  class Processor {
    readable = new ReadableStream<Frame>({
      start(c) { source = c },
      cancel() { cancelled++ },
    })
  }
  class Generator {
    readyState = "live"
    writable = new WritableStream<Frame>({
      write(f) {
        frames.push([f.displayWidth, f.displayHeight, f.timestamp])
        if (mode === "stalled") return new Promise<void>(() => {})
      },
    })
    stop() { this.readyState = "ended" }
  }
  const apis = {
    MediaStreamTrackProcessor: mode === "unsupported" ? undefined : Processor,
    MediaStreamTrackGenerator: Generator, OffscreenCanvas: Canvas, VideoFrame: Frame,
    Worker: mode === "local" || mode === "stalled" ? undefined : FakeWorker,
  }
  for (const [name, value] of Object.entries(apis)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { value, configurable: true })
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original)
      else Reflect.deleteProperty(globalThis, name)
    })
  }
  t.mock.method(URL, "createObjectURL", () => "blob:local-test")
  t.mock.method(URL, "revokeObjectURL", () => { revoked++ })
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const stable = stableTrack(input, () => failures++)
  t.after(() => stable.stop())
  return {
    ...stable, input, frames, draws,
    send: (data: string) => worker.onmessage?.({data}),
    push: (width: number, height: number, timestamp: number) => source.enqueue(new Frame({width, height}, {timestamp})),
    asked: () => asked,
    counters: () => ({failures, revoked, terminated, transfers, closed, cancelled}),
  }
}

test("missing WebCodecs streams leave the input untouched", t => {
  const x = setup(t, "unsupported")
  assert.equal(x.track, x.input)
  x.stop()
  assert.equal(x.counters().failures, 0)
})

for (const mode of ["local", "rejected", "worker"] as const) {
  test("fixed even output, centered fit and original timestamps after fallback: " + mode, async t => {
    const x = setup(t, mode)
    if (mode === "rejected") x.send("ready")
    if (mode === "worker") t.mock.timers.tick(2100) // missing startup handshake
    x.push(1366, 800, 700)
    x.push(960, 540, 89766)
    await tick()
    assert.deepEqual(x.frames, [[1844, 1080, 700], [1844, 1080, 89766]])
    assert.deepEqual(x.draws, [[0, 0, 1844, 1080], [0, 21, 1844, 1037]])
    x.stop()
    x.stop()
    await tick()
    const attempts = mode === "local" ? 0 : 1
    assert.deepEqual(x.counters(), {failures: 0, revoked: attempts, terminated: attempts, transfers: 0, closed: 4, cancelled: 1})
    assert.equal(x.track.readyState, "ended")
  })
}

test("stop before the handshake disposes all resources once", t => {
  const x = setup(t)
  x.stop()
  x.send("ready")
  t.mock.timers.tick(20000)
  assert.deepEqual(x.counters(), {failures: 0, revoked: 1, terminated: 1, transfers: 0, closed: 0, cancelled: 1})
})

test("static scenes stay live, hung worker fails exactly once after transfer", t => {
  const x = setup(t)
  x.send("ready")
  for (let i = 0; i < 5; i++) {
    t.mock.timers.tick(3000)
    x.send("alive")
  }
  assert.equal(x.track.readyState, "live")
  assert.equal(x.asked(), 5)
  // A confirmation dialog holds the page: the answer deadline starts again after it.
  t.mock.timers.tick(7999)
  x.resumeAfterDialog()
  t.mock.timers.tick(7999)
  assert.equal(x.track.readyState, "live")
  t.mock.timers.tick(2)
  x.send("failed")
  x.stop()
  assert.equal(x.track.readyState, "ended")
  assert.deepEqual(x.counters(), {failures: 1, revoked: 1, terminated: 1, transfers: 1, closed: 0, cancelled: 1})
})

test("normal stream end stops output without reporting a failure", t => {
  const x = setup(t)
  x.send("ready")
  x.send("ended")
  t.mock.timers.tick(12000)
  assert.equal(x.track.readyState, "ended")
  assert.equal(x.counters().failures, 0)
})

test("a stuck local write releases the reader and both frames", async t => {
  const x = setup(t, "stalled")
  let now = 0
  t.mock.method(performance, "now", () => now)
  x.push(1366, 800, 700)
  await tick()
  now = 8100
  t.mock.timers.tick(8100)
  await tick()
  assert.equal(x.track.readyState, "ended")
  assert.deepEqual(x.counters(), {failures: 1, revoked: 0, terminated: 0, transfers: 0, closed: 2, cancelled: 1})
})

test("a window that stands still keeps its length, and later frames never go back in time", async t => {
  const x = setup(t, "local")
  let now = 1000
  t.mock.method(performance, "now", () => now)
  x.push(1844, 1080, 5000)
  await tick()
  for (let i = 0; i < 4; i++) {
    now += 500
    t.mock.timers.tick(500)
    await tick()
  }
  // Captured just before the last repeat, delivered after it.
  x.push(1844, 1080, 1_990_000)
  await tick()
  assert.deepEqual(x.frames.map(f => f[2]), [5000, 505_000, 1_005_000, 1_505_000, 2_005_000, 2_005_001])
  x.stop()
  now += 5000
  t.mock.timers.tick(5000)
  await tick()
  assert.equal(x.frames.length, 6)
  assert.equal(x.counters().closed, 8)
  assert.equal(x.counters().failures, 0)
})
