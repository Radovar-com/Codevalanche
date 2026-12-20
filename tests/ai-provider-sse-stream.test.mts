import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"

import {
  IncrementalSseParser,
  readSseStream,
  SseStreamParseError,
  type SseStreamItem,
} from "../lib/ai/providers/sseStream.ts"

const encoder = new TextEncoder()

test("SSE cleanup cancellation preserves the original parser failure", async () => {
  const controller = new AbortController()
  const stream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(encoder.encode("data: too large\n\n")) }, cancel() { return Promise.resolve().then(() => { controller.abort() }) } })
  await assert.rejects(async () => { for await (const _ of readSseStream(stream, { signal: controller.signal, maxEventCharacters: 1 })) { /* drain until the parser fails */ } }, (error: unknown) => error instanceof SseStreamParseError)
})

test("incremental parser preserves UTF-8 characters and CRLF split across byte chunks", () => {
  const parser = new IncrementalSseParser()
  const bytes = encoder.encode("event: response.output_text.delta\r\ndata: Salut 👋 你好\r\n\r\n")
  const items: SseStreamItem[] = []

  for (const byte of bytes) {
    items.push(...parser.push(Uint8Array.of(byte)))
  }
  items.push(...parser.finish({ flushPendingEvent: true }))

  assert.deepEqual(items, [{
    type: "event",
    event: "response.output_text.delta",
    data: "Salut 👋 你好",
  }])
})

test("parser accepts LF and bare CR, joins data fields, and permits an omitted event field", () => {
  const parser = new IncrementalSseParser()
  const items = parser.push(encoder.encode(
    "data: first line\ndata:second line\n\n" +
    "data: bare carriage return\r\r",
  ))
  items.push(...parser.finish({ flushPendingEvent: true }))

  assert.deepEqual(items, [
    { type: "event", data: "first line\nsecond line" },
    { type: "event", data: "bare carriage return" },
  ])
})

test("comments and comment pings are ignored while named ping events remain visible", () => {
  const parser = new IncrementalSseParser()
  const items = parser.push(encoder.encode(
    ": connected\n\n" +
    ": ping\n\n" +
    "event: ping\ndata: {}\n\n",
  ))

  assert.deepEqual(items, [{ type: "event", event: "ping", data: "{}" }])
})

test("field parsing removes one optional space, ignores unknown fields, and tracks id/retry", () => {
  const parser = new IncrementalSseParser()
  const items = parser.push(encoder.encode(
    "id: evt-1\nretry: 250\nunknown: ignored\ndata:  two spaces\n\n" +
    "data\n\n" +
    "id: invalid\0id\nretry: 1.5\ndata: final\n\n",
  ))

  assert.deepEqual(items, [
    { type: "event", data: " two spaces", id: "evt-1", retry: 250 },
    { type: "event", data: "", id: "evt-1" },
    { type: "event", data: "final", id: "evt-1" },
  ])
})

test("exact [DONE] is terminal and trailing bytes cannot create another event", () => {
  const parser = new IncrementalSseParser()
  const items = parser.push(encoder.encode(
    "data:  [DONE]\n\n" +
    "data: [DONE]\r\n\r\n" +
    "data: must-not-appear\n\n",
  ))

  assert.deepEqual(items, [
    { type: "event", data: " [DONE]" },
    { type: "done", data: "[DONE]" },
  ])
  assert.equal(parser.isDone, true)
  assert.deepEqual(parser.push(encoder.encode("data: ignored\n\n")), [])
  assert.deepEqual(parser.finish({ flushPendingEvent: true }), [])
})

test("EOF flushing is explicit for an unterminated final event", () => {
  const flushingParser = new IncrementalSseParser()
  flushingParser.push(encoder.encode("event: delta\ndata: final fragment"))
  assert.deepEqual(flushingParser.finish({ flushPendingEvent: true }), [
    { type: "event", event: "delta", data: "final fragment" },
  ])

  const discardingParser = new IncrementalSseParser()
  discardingParser.push(encoder.encode("event: delta\ndata: final fragment"))
  assert.deepEqual(discardingParser.finish({ flushPendingEvent: false }), [])
})

test("empty/comment-only EOF state does not fabricate an event", () => {
  const empty = new IncrementalSseParser()
  assert.deepEqual(empty.finish({ flushPendingEvent: true }), [])

  const comments = new IncrementalSseParser()
  comments.push(encoder.encode(": still alive"))
  assert.deepEqual(comments.finish({ flushPendingEvent: true }), [])
})

test("incomplete or invalid UTF-8 fails with an explicit parse error", () => {
  const parser = new IncrementalSseParser()
  parser.push(Uint8Array.of(0x64, 0x61, 0x74, 0x61, 0x3a, 0x20, 0xc3))

  assert.throws(
    () => parser.finish({ flushPendingEvent: true }),
    (error: unknown) => {
      assert.ok(error instanceof SseStreamParseError)
      assert.equal(error.code, "invalid_utf8")
      return true
    },
  )
})

test("event character limit covers a single line and accumulated multiline data", () => {
  const singleLine = new IncrementalSseParser({ maxEventCharacters: 12 })
  assert.throws(
    () => singleLine.push(encoder.encode("data: too-long-without-newline")),
    (error: unknown) => error instanceof SseStreamParseError && error.code === "event_too_large",
  )

  const multiline = new IncrementalSseParser({ maxEventCharacters: 20 })
  multiline.push(encoder.encode("data: one\n"))
  assert.throws(
    () => multiline.push(encoder.encode("data: two-too-long\n")),
    (error: unknown) => error instanceof SseStreamParseError && error.code === "event_too_large",
  )
})

test("invalid event limits and parser use after finish fail explicitly", () => {
  assert.throws(() => new IncrementalSseParser({ maxEventCharacters: 0 }), RangeError)
  assert.throws(() => new IncrementalSseParser({ maxEventCharacters: 1.5 }), RangeError)

  const parser = new IncrementalSseParser()
  parser.finish({ flushPendingEvent: false })
  assert.throws(() => parser.push(encoder.encode("data: late\n\n")), /after the SSE parser has finished/)
  assert.throws(() => parser.finish({ flushPendingEvent: false }), /already finished/)
})

test("stream reader emits events, stops on [DONE], cancels the source, and releases its lock", async () => {
  let cancelReason: unknown
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode("data: one\n\ndata: [DONE]\n\n"))
    },
    cancel(reason) {
      cancelReason = reason
    },
  })

  const items = await collect(readSseStream(source))
  assert.deepEqual(items, [
    { type: "event", data: "one" },
    { type: "done", data: "[DONE]" },
  ])
  assert.equal(cancelReason, "sse_done")
  const reader = source.getReader()
  reader.releaseLock()
})

test("stream reader can flush or discard an unterminated EOF event", async () => {
  const flushed = await collect(readSseStream(streamOf("data: tail")))
  assert.deepEqual(flushed, [{ type: "event", data: "tail" }])

  const discarded = await collect(readSseStream(streamOf("data: tail"), {
    flushPendingEventAtEnd: false,
  }))
  assert.deepEqual(discarded, [])
})

test("aborting a pending stream read cancels the source and rejects with AbortError", async () => {
  let cancelReason: unknown
  const source = new ReadableStream<Uint8Array>({
    cancel(reason) {
      cancelReason = reason
    },
  })
  const controller = new AbortController()
  const collected = collect(readSseStream(source, { signal: controller.signal }))
  controller.abort()

  await assert.rejects(collected, (error: unknown) => {
    assert.equal((error as { name?: string }).name, "AbortError")
    return true
  })
  assert.equal(cancelReason, controller.signal.reason)
  const reader = source.getReader()
  reader.releaseLock()
})

test("Stop settles an SSE read even when the source's cancellation acknowledgement stalls", async () => {
  let release!: () => void
  let cancellations = 0
  const source = new ReadableStream<Uint8Array>({
    cancel() { cancellations++; return new Promise<void>(resolve => { release = resolve }) },
  })
  const controller = new AbortController()
  let failure: unknown
  const pending = collect(readSseStream(source, { signal: controller.signal })).catch(error => { failure = error })
  try {
    controller.abort()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal((failure as Error | undefined)?.name, "AbortError")
    assert.equal(cancellations, 1)
    const reader = source.getReader()
    reader.releaseLock()
  } finally { release?.(); await pending }
})

test("an already-aborted signal cancels without consuming source data", async () => {
  let pullCount = 0
  let cancelCount = 0
  const source = new ReadableStream<Uint8Array>({
    pull() {
      pullCount += 1
    },
    cancel() {
      cancelCount += 1
    },
  })
  const controller = new AbortController()
  controller.abort()

  await assert.rejects(collect(readSseStream(source, { signal: controller.signal })), {
    name: "AbortError",
  })
  assert.equal(cancelCount, 1)
  assert.ok(pullCount <= 1)
})

test("ending async iteration early cancels the underlying stream", async () => {
  let cancelCount = 0
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode("data: first\n\ndata: second\n\n"))
    },
    cancel() {
      cancelCount += 1
    },
  })

  for await (const item of readSseStream(source)) {
    assert.deepEqual(item, { type: "event", data: "first" })
    break
  }
  assert.equal(cancelCount, 1)
})

function streamOf(value: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(value))
      controller.close()
    },
  })
}

async function collect(items: AsyncIterable<SseStreamItem>): Promise<SseStreamItem[]> {
  const collected: SseStreamItem[] = []
  for await (const item of items) collected.push(item)
  return collected
}

// ---------------------------------------------------------------------------
// Mandate 14.3 parity: this parser and the Rust streaming contract
// (desktop/native/rust/engine-host/codevalanche-engine-control/src/stream_sse.rs)
// read the SAME corpus. Whichever side drifts, a test goes red.
// ---------------------------------------------------------------------------

type SseParityCase = {
  name: string
  input?: string
  inputHex?: string
  fragmentEveryPosition?: boolean
  maxEventBytes?: number
  frames: string[]
  trailingText?: string
  error: string | null
}

const PARITY_FIXTURES: { cases: SseParityCase[] } = JSON.parse(
  readFileSync(new URL("./fixtures/codevalanche-sse-parity-fixtures.json", import.meta.url), "utf8"),
)

function parityCaseBytes(parityCase: SseParityCase): Uint8Array {
  if (parityCase.inputHex) {
    return Uint8Array.from(
      parityCase.inputHex.match(/../g)?.map((byte) => Number.parseInt(byte, 16)) ?? [],
    )
  }
  return encoder.encode(parityCase.input ?? "")
}

function runParityCase(parityCase: SseParityCase, chunks: readonly Uint8Array[]) {
  const parser = new IncrementalSseParser(
    parityCase.maxEventBytes ? { maxEventCharacters: parityCase.maxEventBytes } : {},
  )
  const data: string[] = []
  try {
    for (const chunk of chunks) {
      for (const item of parser.push(chunk)) data.push(item.data)
    }
    for (const item of parser.finish({ flushPendingEvent: false })) data.push(item.data)
  } catch (error) {
    if (error instanceof SseStreamParseError) return { error: error.code, data }
    throw error
  }
  return { error: null, data }
}

test("the shared SSE corpus reads identically here and in the Rust streaming contract", () => {
  for (const parityCase of PARITY_FIXTURES.cases) {
    const bytes = parityCaseBytes(parityCase)
    const whole = runParityCase(parityCase, [bytes])
    assert.equal(whole.error, parityCase.error, `${parityCase.name}: failure mode`)
    if (!parityCase.error) assert.deepEqual(whole.data, parityCase.frames, `${parityCase.name}: events`)

    const oneByteAtATime = runParityCase(parityCase, [...bytes].map((byte) => Uint8Array.of(byte)))
    assert.equal(oneByteAtATime.error, parityCase.error, `${parityCase.name}: failure mode, byte at a time`)
    if (!parityCase.error) {
      assert.deepEqual(oneByteAtATime.data, parityCase.frames, `${parityCase.name}: events, byte at a time`)
    }

    if (!parityCase.fragmentEveryPosition) continue
    for (let cut = 1; cut < bytes.byteLength; cut += 1) {
      const split = runParityCase(parityCase, [bytes.subarray(0, cut), bytes.subarray(cut)])
      assert.deepEqual(split.data, parityCase.frames, `${parityCase.name}: split at byte ${cut}`)
    }
  }
})
