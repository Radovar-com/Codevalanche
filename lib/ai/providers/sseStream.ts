import { withAbortSignal } from "../abort.ts"

export const DEFAULT_SSE_EVENT_CHARACTER_LIMIT = 1_048_576

type SseStreamEvent = {
  type: "event"
  data: string
  event?: string
  id?: string
  retry?: number
}

type SseStreamDone = {
  type: "done"
  data: "[DONE]"
}

export type SseStreamItem = SseStreamEvent | SseStreamDone

export type IncrementalSseParserOptions = {
  maxEventCharacters?: number
}

export type ReadSseStreamOptions = IncrementalSseParserOptions & {
  signal?: AbortSignal
  flushPendingEventAtEnd?: boolean
  stopOnDone?: boolean
}

export type SseStreamParseErrorCode = "event_too_large" | "invalid_utf8"

export class SseStreamParseError extends Error {
  readonly code: SseStreamParseErrorCode

  constructor(code: SseStreamParseErrorCode, message: string, cause?: unknown) {
    super(message)
    this.name = "SseStreamParseError"
    this.code = code
    if (cause !== undefined) {
      Object.defineProperty(this, "cause", {
        configurable: true,
        enumerable: false,
        value: cause,
        writable: true,
      })
    }
  }
}

/**
 * Incrementally decodes an SSE byte stream. The parser follows the event-stream
 * field rules, preserves UTF-8 code points split across chunks, and recognizes
 * the provider convention `data: [DONE]` as a terminal item.
 */
export class IncrementalSseParser {
  private readonly decoder = new TextDecoder("utf-8", { fatal: true })
  private readonly maxEventCharacters: number
  private lineBuffer = ""
  private dataLines: string[] = []
  private eventName: string | undefined
  private eventId: string | undefined
  private retry: number | undefined
  private lastEventId: string | undefined
  private eventCharacterCount = 0
  private sawDataField = false
  private finished = false
  private done = false

  constructor(options: IncrementalSseParserOptions = {}) {
    const maxEventCharacters = options.maxEventCharacters ?? DEFAULT_SSE_EVENT_CHARACTER_LIMIT
    if (!Number.isSafeInteger(maxEventCharacters) || maxEventCharacters <= 0) {
      throw new RangeError("maxEventCharacters must be a positive safe integer.")
    }
    this.maxEventCharacters = maxEventCharacters
  }

  get isDone(): boolean {
    return this.done
  }

  push(chunk: Uint8Array): SseStreamItem[] {
    if (this.finished) {
      throw new Error("Cannot push bytes after the SSE parser has finished.")
    }
    if (this.done || chunk.byteLength === 0) return []

    return this.consumeDecodedText(this.decode(chunk, true), false)
  }

  finish(options: { flushPendingEvent: boolean }): SseStreamItem[] {
    if (this.finished) {
      throw new Error("The SSE parser has already finished.")
    }
    this.finished = true
    if (this.done) return []

    const items = this.consumeDecodedText(this.decode(undefined, false), true)
    if (!options.flushPendingEvent || this.done) {
      this.resetPendingEvent()
      this.lineBuffer = ""
      return items
    }

    if (this.lineBuffer.length > 0) {
      this.consumeLine(this.lineBuffer, items)
      this.lineBuffer = ""
    }
    this.dispatchPendingEvent(items)
    return items
  }

  private decode(chunk: Uint8Array | undefined, stream: boolean): string {
    try {
      return chunk ? this.decoder.decode(chunk, { stream }) : this.decoder.decode()
    } catch (error) {
      throw new SseStreamParseError(
        "invalid_utf8",
        "SSE stream contains invalid UTF-8.",
        error,
      )
    }
  }

  private consumeDecodedText(text: string, final: boolean): SseStreamItem[] {
    if (text) this.lineBuffer += text
    const items: SseStreamItem[] = []
    let cursor = 0

    while (cursor < this.lineBuffer.length && !this.done) {
      const lineFeedIndex = this.lineBuffer.indexOf("\n", cursor)
      const carriageReturnIndex = this.lineBuffer.indexOf("\r", cursor)
      const terminatorIndex = firstTerminatorIndex(lineFeedIndex, carriageReturnIndex)
      if (terminatorIndex === -1) break

      const terminator = this.lineBuffer[terminatorIndex]
      if (terminator === "\r" && terminatorIndex === this.lineBuffer.length - 1 && !final) {
        break
      }

      this.consumeLine(this.lineBuffer.slice(cursor, terminatorIndex), items)
      cursor = terminatorIndex + (
        terminator === "\r" && this.lineBuffer[terminatorIndex + 1] === "\n" ? 2 : 1
      )
    }

    this.lineBuffer = this.lineBuffer.slice(cursor)
    if (!this.done) {
      // A lone CR is a blank-line separator awaiting its optional LF, not
      // content of the event. Nonempty pending lines retain their full budget.
      const pendingCharacters = this.lineBuffer === "\r" ? 0 : this.lineBuffer.length
      this.assertWithinEventLimit(this.eventCharacterCount + pendingCharacters)
    }
    return items
  }

  private consumeLine(line: string, items: SseStreamItem[]) {
    if (this.done) return
    if (line === "") {
      this.dispatchPendingEvent(items)
      return
    }

    this.assertWithinEventLimit(this.eventCharacterCount + line.length + 1)
    this.eventCharacterCount += line.length + 1
    if (line.startsWith(":")) return

    const colonIndex = line.indexOf(":")
    const field = colonIndex === -1 ? line : line.slice(0, colonIndex)
    let value = colonIndex === -1 ? "" : line.slice(colonIndex + 1)
    if (value.startsWith(" ")) value = value.slice(1)

    if (field === "data") {
      this.sawDataField = true
      this.dataLines.push(value)
      return
    }
    if (field === "event") {
      this.eventName = value || undefined
      return
    }
    if (field === "id") {
      if (!value.includes("\0")) this.eventId = value
      return
    }
    if (field === "retry" && /^\d+$/.test(value)) {
      const parsed = Number(value)
      if (Number.isSafeInteger(parsed)) this.retry = parsed
    }
  }

  private dispatchPendingEvent(items: SseStreamItem[]) {
    if (this.eventId !== undefined) this.lastEventId = this.eventId
    if (this.sawDataField) {
      const data = this.dataLines.join("\n")
      if (data === "[DONE]") {
        items.push({ type: "done", data: "[DONE]" })
        this.done = true
      } else {
        items.push({
          type: "event",
          data,
          ...(this.eventName ? { event: this.eventName } : {}),
          ...(this.lastEventId !== undefined ? { id: this.lastEventId } : {}),
          ...(this.retry !== undefined ? { retry: this.retry } : {}),
        })
      }
    }
    this.resetPendingEvent()
  }

  private resetPendingEvent() {
    this.dataLines = []
    this.eventName = undefined
    this.eventId = undefined
    this.retry = undefined
    this.eventCharacterCount = 0
    this.sawDataField = false
  }

  private assertWithinEventLimit(characterCount: number) {
    if (characterCount <= this.maxEventCharacters) return
    throw new SseStreamParseError(
      "event_too_large",
      `SSE event exceeded the ${this.maxEventCharacters}-character limit.`,
    )
  }
}

/**
 * Reads a web ReadableStream as SSE and always releases its reader. Aborting the
 * supplied signal or ending iteration early cancels the underlying stream.
 */
export async function* readSseStream(
  stream: ReadableStream<Uint8Array>,
  options: ReadSseStreamOptions = {},
): AsyncGenerator<SseStreamItem, void, undefined> {
  const parser = new IncrementalSseParser(options)
  const reader = stream.getReader()
  const signal = options.signal
  const stopOnDone = options.stopOnDone ?? true
  const flushPendingEventAtEnd = options.flushPendingEventAtEnd ?? true
  let sourceEnded = false
  let sourceFailed = false
  let cancelPromise: Promise<void> | null = null

  const requestCancel = (reason?: unknown): Promise<void> => {
    if (!cancelPromise) {
      try {
        cancelPromise = reader.cancel(reason).catch(() => undefined)
      } catch {
        cancelPromise = Promise.resolve()
      }
    }
    return cancelPromise
  }
  const onAbort = () => {
    void requestCancel(signal?.reason)
  }

  if (signal) signal.addEventListener("abort", onAbort, { once: true })
  try {
    throwIfSseStreamAborted(signal)
    while (true) {
      const result = await reader.read()
      throwIfSseStreamAborted(signal)
      if (result.done) {
        sourceEnded = true
        break
      }

      for (const item of parser.push(result.value)) {
        throwIfSseStreamAborted(signal)
        yield item
        if (item.type === "done" && stopOnDone) {
          await withAbortSignal(requestCancel("sse_done"), signal)
          return
        }
      }
    }

    for (const item of parser.finish({ flushPendingEvent: flushPendingEventAtEnd })) {
      throwIfSseStreamAborted(signal)
      yield item
      if (item.type === "done" && stopOnDone) return
    }
  } catch (error) {
    sourceFailed = true
    throw error
  } finally {
    signal?.removeEventListener("abort", onAbort)
    if (!sourceEnded) void requestCancel(signal?.reason)
    try {
      // Cancelling closes the readable side immediately. Stop must not wait
      // indefinitely for a remote source's separate cleanup acknowledgement.
      if (cancelPromise && !sourceFailed && !signal?.aborted) await withAbortSignal(cancelPromise, signal)
    } finally { reader.releaseLock() }
  }
}

function firstTerminatorIndex(lineFeedIndex: number, carriageReturnIndex: number): number {
  if (lineFeedIndex === -1) return carriageReturnIndex
  if (carriageReturnIndex === -1) return lineFeedIndex
  return Math.min(lineFeedIndex, carriageReturnIndex)
}

function throwIfSseStreamAborted(signal: AbortSignal | undefined) {
  if (!signal?.aborted) return
  signal.throwIfAborted()
  throw new DOMException("The SSE stream was aborted.", "AbortError")
}
