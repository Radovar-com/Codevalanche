/**
 * The four mechanisms every one of Codevalanche's line-delimited-JSON stdio
 * clients needs, written once.
 *
 * WHAT THIS IS AND, MORE IMPORTANTLY, WHAT IT IS NOT.
 *
 * Lot 7B's matrix (`_build/plan-20260912/lot7b/matrix.md`) compared the ten
 * TypeScript clients that spawn a native or CLI child and read NDJSON from its
 * stdout: the kernel host, the PTY host, the downloader, the hardware authority,
 * the engine host, the Computer Use host, the Codex app-server, the ZCode
 * protocol client, and the Claude and Gemini CLI collectors. Each one had
 * written the SAME four mechanisms itself, and none of them the same way:
 *
 *   - the frame bound existed in three clients and was absent in five;
 *   - stderr was opened as a pipe and NEVER DRAINED in three of them, which is
 *     not a cosmetic omission — a child that prints past the OS pipe buffer
 *     blocks on write forever and is then killed by the wrong timeout;
 *   - the terminal outcome was published from `exit` in some and from `close`
 *     in others, which is the difference between delivering a reply that was
 *     already in the pipe and losing it;
 *   - and where a bound did exist, only one client COUNTED what it discarded.
 *
 * So the mechanisms are extracted and the semantics are not. Every function
 * here is vocabulary-free: it carries no message, no error code and no protocol
 * version of its own. The adapter passes in the errors it already throws, so a
 * migration cannot change a byte on any wire, cannot rename a refusal a product
 * surface matches on, and cannot merge a transport acknowledgement with a
 * command result. That is the whole discipline of this module: the plumbing is
 * shared, the meaning stays with the adapter that owns the protocol.
 *
 * Deliberately NOT adopted by `codevalancheNativeHostClient.ts` (the Level 1
 * beachhead): the Rust satellite conformance harness resolves that module's
 * readers BY NAME to grade a real host's bytes, so its job is to be stable. The
 * same reasoning its own header gives for the kernel client duplicating its
 * plumbing applies to this module, one level up.
 *
 * Node-free where it can be: only `node:string_decoder` is imported, because a
 * multi-byte character split across two stdout chunks is the one thing a
 * hand-rolled `chunk.toString("utf8")` per chunk cannot survive.
 */

import { StringDecoder } from "node:string_decoder"

import { redactExternalAgentText } from "../agent/codevalancheAgentExternalAgentRunHelpers.ts"
import { NATIVE_MAX_FRAME_BYTES } from "../generated/contracts/wire-constants/wire-constants.ts"

/**
 * The frame ceiling the native protocol already declares
 * (`codevalanche_native_protocol::MAX_FRAME_BYTES`), so an adopter that had this
 * bound keeps exactly the bound it had.
 */
export const CODEVALANCHE_NATIVE_STDIO_MAX_FRAME_BYTES = NATIVE_MAX_FRAME_BYTES

/**
 * How much of a child's stderr is retained for attribution. Small on purpose:
 * this is a diagnostic tail quoted into one failure message, not a log.
 */
export const CODEVALANCHE_NATIVE_STDIO_MAX_STDERR_BYTES = 8 * 1024

// ---------------------------------------------------------------------------
// 1. The bounded line framer
// ---------------------------------------------------------------------------

export type CodevalancheNativeStdioFrameOverflow = {
  /** Bytes released rather than delivered. Never zero. */
  readonly discardedBytes: number
  readonly maxFrameBytes: number
  /**
   * True when a complete newline-terminated frame was over the bound, false
   * when an unterminated tail grew past it. The distinction matters: the first
   * is a host that emitted a frame too large, the second is a host that may not
   * have finished emitting anything at all.
   */
  readonly complete: boolean
}

export type CodevalancheNativeStdioLineFramer = {
  push(chunk: Buffer | string): void
  /**
   * End of stream. Flushes the decoder, and delivers the residual unterminated
   * frame only when the adapter asked for that.
   */
  end(): void
  /**
   * Stop delivering, permanently. An adapter calls this from `onOverflow` (or
   * from its own parse failure) when it has decided the session is over, so
   * frames that were already in the same chunk behind the bad one are not
   * handed to a client that has just killed the host.
   */
  halt(): void
  readonly halted: boolean
  readonly bufferedBytes: number
  readonly discardedBytes: number
  readonly discardedFrames: number
}

export function createCodevalancheNativeStdioLineFramer(input: {
  readonly onLine: (line: string) => void
  /**
   * Called once per discarded frame, before any further delivery. Absent means
   * the loss is still COUNTED (`discardedBytes`) but nothing is notified — for
   * an adapter whose protocol has no way to say it.
   */
  readonly onOverflow?: (overflow: CodevalancheNativeStdioFrameOverflow) => void
  readonly maxFrameBytes?: number
  /**
   * Deliver a residual unterminated frame on `end()`. Off by default: most of
   * these protocols treat a missing final newline as a malformed host. Turn it
   * on for the ones whose hosts legitimately exit without it.
   */
  readonly flushIncompleteOnEnd?: boolean
}): CodevalancheNativeStdioLineFramer {
  const maxFrameBytes = normalizePositive(input.maxFrameBytes, CODEVALANCHE_NATIVE_STDIO_MAX_FRAME_BYTES)
  const decoder = new StringDecoder("utf8")
  let buffered = ""
  // An upper bound on the unfinished frame's UTF-8 size, kept per chunk so a
  // multi-megabyte frame is not rescanned on every chunk. Summing chunks can
  // only overcount (a surrogate pair split across string chunks), so the exact
  // size is recomputed before anything is discarded.
  let bufferedBytesBound = 0
  let halted = false
  let discardedBytes = 0
  let discardedFrames = 0

  const discard = (bytes: number, complete: boolean): void => {
    discardedBytes += bytes
    discardedFrames += 1
    input.onOverflow?.({ discardedBytes: bytes, maxFrameBytes, complete })
  }

  const deliver = (raw: string): void => {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw
    const bytes = Buffer.byteLength(line, "utf8")
    if (bytes > maxFrameBytes) {
      discard(bytes, true)
      return
    }
    if (line.trim().length === 0) return
    input.onLine(line)
  }

  return {
    push(chunk) {
      if (halted) return
      const text = typeof chunk === "string" ? chunk : decoder.write(chunk)
      // Earlier text held no newline, so only the new text is searched.
      const newlineInText = text.indexOf("\n")
      let newline = newlineInText < 0 ? -1 : buffered.length + newlineInText
      buffered += text
      if (newline < 0) {
        bufferedBytesBound += Buffer.byteLength(text, "utf8")
      } else {
        while (newline >= 0) {
          const raw = buffered.slice(0, newline)
          buffered = buffered.slice(newline + 1)
          deliver(raw)
          if (halted) return
          newline = buffered.indexOf("\n")
        }
        bufferedBytesBound = Buffer.byteLength(buffered, "utf8")
      }
      // Bound only the UNFINISHED frame. One stdout chunk may legitimately
      // carry many complete concurrent replies whose total exceeds the cap.
      if (bufferedBytesBound > maxFrameBytes) {
        const tailBytes = Buffer.byteLength(buffered, "utf8")
        bufferedBytesBound = tailBytes
        if (tailBytes > maxFrameBytes) {
          buffered = ""
          bufferedBytesBound = 0
          discard(tailBytes, false)
        }
      }
    },
    end() {
      if (halted) return
      const tail = `${buffered}${decoder.end()}`
      buffered = ""
      bufferedBytesBound = 0
      if (tail.length === 0) return
      if (!input.flushIncompleteOnEnd) return
      deliver(tail)
    },
    halt() {
      halted = true
      buffered = ""
      bufferedBytesBound = 0
    },
    get halted() {
      return halted
    },
    get bufferedBytes() {
      return Buffer.byteLength(buffered, "utf8")
    },
    get discardedBytes() {
      return discardedBytes
    },
    get discardedFrames() {
      return discardedFrames
    },
  }
}

// ---------------------------------------------------------------------------
// 2. The bounded, always-draining stderr sink
// ---------------------------------------------------------------------------

type CodevalancheNativeStdioStderrSnapshot = {
  /** The retained tail, already redacted, trimmed. */
  readonly text: string
  /** Bytes that were retained and then evicted by the budget. */
  readonly droppedBytes: number
  readonly truncated: boolean
}

export type CodevalancheNativeStdioStderrSink = {
  /**
   * Consumes the stream. This is the point of the sink: an unread pipe is a
   * child that blocks, so `attach` subscribes even when nobody will ever read
   * the snapshot.
   */
  attach(stream: { on(event: "data", listener: (chunk: Buffer | string) => void): unknown } | null | undefined): void
  append(chunk: Buffer | string): void
  snapshot(): CodevalancheNativeStdioStderrSnapshot
  /**
   * The adapter's own message, plus the child's own diagnostics when there were
   * any, plus an explicit statement of what was dropped. A truncated tail that
   * does not say it is truncated is how "the host said nothing" gets reported
   * about a host that said a great deal.
   */
  describe(message: string): string
  /**
   * The same attribution for a client whose error type already separates a code
   * from a detail: returns the detail with the child's diagnostics appended, or
   * `undefined` when there is neither, so a refusal with nothing to add keeps
   * exactly the message it had before this sink existed.
   */
  describeDetail(detail?: string): string | undefined
}

export function createCodevalancheNativeStdioStderrSink(input?: {
  readonly maxBytes?: number
  /** Defaults to the repo's own secret redaction. Pass `(text) => text` only for a stream that provably carries none. */
  readonly redact?: (text: string) => string
}): CodevalancheNativeStdioStderrSink {
  const maxBytes = normalizePositive(input?.maxBytes, CODEVALANCHE_NATIVE_STDIO_MAX_STDERR_BYTES)
  const redact = input?.redact ?? redactExternalAgentText
  let tail = ""
  let droppedBytes = 0

  const append = (chunk: Buffer | string): void => {
    // Redact BEFORE retaining, so a secret never sits in memory waiting to be
    // interpolated into an error message.
    const text = redact(typeof chunk === "string" ? chunk : chunk.toString("utf8"))
    if (text.length === 0) return
    tail += text
    const overflow = Buffer.byteLength(tail, "utf8") - maxBytes
    if (overflow <= 0) return
    // The budget is in bytes; the slice is in code units. Trimming by the byte
    // overflow can leave the tail slightly under the budget for multi-byte
    // text, which is the right direction to err in.
    const kept = tail.slice(-Math.max(maxBytes - (Buffer.byteLength(tail, "utf8") - tail.length), 1))
    droppedBytes += Buffer.byteLength(tail, "utf8") - Buffer.byteLength(kept, "utf8")
    tail = kept
  }

  return {
    attach(stream) {
      if (!stream || typeof stream.on !== "function") return
      stream.on("data", (chunk) => append(chunk))
    },
    append,
    snapshot() {
      return { text: tail.trim(), droppedBytes, truncated: droppedBytes > 0 }
    },
    describe(message) {
      const attribution = describeAttribution(tail.trim(), droppedBytes)
      return attribution ? `${message}${attribution}` : message
    },
    describeDetail(detail) {
      const attribution = describeAttribution(tail.trim(), droppedBytes)
      if (!attribution) return detail
      return detail ? `${detail}${attribution}` : attribution.trimStart()
    },
  }
}

function describeAttribution(text: string, droppedBytes: number): string {
  if (text.length === 0 && droppedBytes === 0) return ""
  const loss = droppedBytes > 0 ? ` (${droppedBytes} bytes of earlier stderr dropped)` : ""
  return `\n\nchild stderr${loss}:\n${text}`
}

// ---------------------------------------------------------------------------
// 3. The request correlator
// ---------------------------------------------------------------------------

type CodevalancheNativeStdioRequestId = number | string

class CodevalancheNativeStdioCorrelatorError extends Error {
  readonly code: string
  constructor(code: string, detail?: string) {
    super(detail ? `${code}: ${detail}` : code)
    this.name = "CodevalancheNativeStdioCorrelatorError"
    this.code = code
  }
}

type CodevalancheNativeStdioCorrelator<TResult> = {
  /**
   * Takes the slot for `id` and returns the promise that settles it. Rejects
   * without taking a slot when the id is already in flight or the signal is
   * already aborted.
   */
  open(
    id: CodevalancheNativeStdioRequestId,
    options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<TResult>
  /** True when this call is what settled the slot; false when there was none. */
  settle(id: CodevalancheNativeStdioRequestId, value: TResult): boolean
  fail(id: CodevalancheNativeStdioRequestId, error: Error): boolean
  has(id: CodevalancheNativeStdioRequestId): boolean
  /** Refuses every waiter once. Safe to call repeatedly. */
  failAll(error: Error): void
  readonly size: number
}

export function createCodevalancheNativeStdioCorrelator<TResult>(input: {
  readonly defaultTimeoutMs: number
  /** The error a deadline rejects with. The adapter's vocabulary, not this module's. */
  readonly timeoutError?: (id: CodevalancheNativeStdioRequestId) => Error
  readonly abortError?: (id: CodevalancheNativeStdioRequestId) => Error
  /** Called after the slot is freed, so an adapter can drop side state (a bulk transfer, a scheduler entry). */
  readonly onTimeout?: (id: CodevalancheNativeStdioRequestId) => void
  /** Timers that must never hold the event loop open. */
  readonly unrefTimers?: boolean
}): CodevalancheNativeStdioCorrelator<TResult> {
  type Slot = {
    readonly resolve: (value: TResult) => void
    readonly reject: (error: Error) => void
    readonly dispose: () => void
  }
  const pending = new Map<CodevalancheNativeStdioRequestId, Slot>()

  const take = (id: CodevalancheNativeStdioRequestId): Slot | null => {
    const slot = pending.get(id)
    if (!slot) return null
    pending.delete(id)
    slot.dispose()
    return slot
  }

  const correlator: CodevalancheNativeStdioCorrelator<TResult> = {
    open(id, options) {
      if (pending.has(id)) {
        return Promise.reject(
          new CodevalancheNativeStdioCorrelatorError("duplicate_request_id", String(id)),
        )
      }
      const signal = options?.signal
      if (signal?.aborted) {
        return Promise.reject(
          input.abortError?.(id) ?? new CodevalancheNativeStdioCorrelatorError("request_aborted", String(id)),
        )
      }
      return new Promise<TResult>((resolve, reject) => {
        const timeoutMs = normalizePositive(options?.timeoutMs, input.defaultTimeoutMs)
        const timer = setTimeout(() => {
          // Free the slot BEFORE rejecting, so an adapter reacting to the
          // rejection cannot observe a slot that is about to disappear.
          if (take(id)) {
            input.onTimeout?.(id)
            reject(
              input.timeoutError?.(id)
                ?? new CodevalancheNativeStdioCorrelatorError("request_timeout", String(id)),
            )
          }
        }, timeoutMs)
        if (input.unrefTimers) timer.unref?.()
        const onAbort = (): void => {
          if (take(id)) {
            reject(
              input.abortError?.(id)
                ?? new CodevalancheNativeStdioCorrelatorError("request_aborted", String(id)),
            )
          }
        }
        signal?.addEventListener("abort", onAbort, { once: true })
        pending.set(id, {
          resolve,
          reject,
          dispose: () => {
            clearTimeout(timer)
            signal?.removeEventListener("abort", onAbort)
          },
        })
      })
    },
    settle(id, value) {
      const slot = take(id)
      if (!slot) return false
      slot.resolve(value)
      return true
    },
    fail(id, error) {
      const slot = take(id)
      if (!slot) return false
      slot.reject(error)
      return true
    },
    has(id) {
      return pending.has(id)
    },
    failAll(error) {
      for (const id of [...pending.keys()]) {
        take(id)?.reject(error)
      }
    },
    get size() {
      return pending.size
    },
  }
  return correlator
}

// ---------------------------------------------------------------------------
// 4. The output-before-exit ordering guard
// ---------------------------------------------------------------------------

export type CodevalancheNativeStdioExitOrdering<TExit> = {
  /** True when this call published the terminal outcome; false when one already was. */
  publish(exit: TExit): boolean
  readonly published: boolean
}

/**
 * Enforces the one order that cannot be got wrong by accident: everything the
 * child already said is delivered, THEN every waiter is refused, THEN the
 * terminal outcome is published — once.
 *
 * The clients that published from `exit` rather than `close`, or refused
 * pending work before flushing the decoder, lost replies that were already in
 * the pipe. That loss is silent by construction, which is why it survived in
 * four clients at once.
 */
export function createCodevalancheNativeStdioExitOrdering<TExit>(input: {
  readonly flushOutput: () => void
  readonly refusePending: (error: Error) => void
  readonly publishExit: (exit: TExit) => void
  readonly exitError: (exit: TExit) => Error
  /**
   * A flush that throws must not swallow the terminal outcome: the caller still
   * has to learn the child is gone. Absent means the failure is dropped, which
   * is only correct for a flush that provably cannot throw.
   */
  readonly onFlushFailure?: (error: unknown) => void
}): CodevalancheNativeStdioExitOrdering<TExit> {
  let published = false
  return {
    publish(exit) {
      if (published) return false
      published = true
      try {
        input.flushOutput()
      } catch (error) {
        input.onFlushFailure?.(error)
      }
      input.refusePending(input.exitError(exit))
      input.publishExit(exit)
      return true
    },
    get published() {
      return published
    },
  }
}

function normalizePositive(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : fallback
}
