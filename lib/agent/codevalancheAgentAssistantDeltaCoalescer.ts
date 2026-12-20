import type { CodevalancheAgentRunOwnerStreamEmitter } from "./codevalancheAgentRunOwnerContracts.ts"

/**
 * RV-01 (20 Oct 2026): an answer's text deltas, joined only while the journal is behind.
 *
 * Every output chunk is one durable append (~20-25 ms on the reference system), and
 * the journal takes about 40 a second. Claude Code's collector already joins
 * its deltas (Lot G -- G2, `claudeCliStreamCollector.ts`); DeepSeek, ZCode and
 * Gemini wrote one chunk per streamed piece, often 50-100 a second. The backlog
 * then hit the streamed queue's bound, and the chunk that found it full drained
 * all of it synchronously: the event loop, Stop included, froze for 5-7 s.
 *
 * While the journal keeps up (fewer than `JOIN_FROM_BACKLOG` chunks queued),
 * nothing changes: every delta is its own chunk, at once, exactly as before.
 * Only past that backlog are later deltas of the same message and source
 * joined, and the held text is bounded: it is written within
 * `MAX_HOLD_MS`, at `MAX_JOINED_TEXT_LENGTH`, as soon as the backlog falls
 * back, before anything else the turn emits, and on `settleOutput`, `exited`
 * and the provider's end. The queue then stops growing, so neither a full
 * queue nor a Stop behind a long one drains seconds of chunks on the loop.
 * Claude's deltas and anything that is not exactly a delta pass untouched.
 */
export const CODEVALANCHE_ASSISTANT_DELTA_JOIN_FROM_BACKLOG = 32
const MAX_HOLD_MS = 100
const DELTA_FORMAT = "codevalanche.assistant_delta.v1"
const DELTA_KEYS = new Set(["format", "source", "itemId", "text", "done"])
const MAX_JOINED_TEXT_LENGTH = 4 * 1024

type HeldDelta = { source: string; itemId: string | null; text: string }

/** A streamed answer piece this coalescer may join: one line, exactly the delta envelope, not done, not Claude's. */
function parseJoinableDelta(chunk: string): HeldDelta | null {
  if (!chunk.endsWith("\n") || !chunk.startsWith(`{"format":"${DELTA_FORMAT}"`)) return null
  const body = chunk.slice(0, -1)
  if (body.includes("\n")) return null
  let value: unknown
  try {
    value = JSON.parse(body)
  } catch {
    return null
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length !== DELTA_KEYS.size || !keys.every((key) => DELTA_KEYS.has(key))) return null
  if (record.format !== DELTA_FORMAT || record.done !== false) return null
  if (typeof record.source !== "string" || record.source === "claude_cli") return null
  if (typeof record.text !== "string" || (record.itemId !== null && typeof record.itemId !== "string")) return null
  return { source: record.source, itemId: record.itemId as string | null, text: record.text }
}

export function coalesceCodevalancheAssistantDeltas(
  inner: CodevalancheAgentRunOwnerStreamEmitter,
  input: { backlog: () => number },
): CodevalancheAgentRunOwnerStreamEmitter & { flush(): void } {
  let held: HeldDelta | null = null
  let holdTimer: ReturnType<typeof setTimeout> | null = null

  const writeDelta = (delta: HeldDelta) => {
    inner.stdout(`${JSON.stringify({ format: DELTA_FORMAT, source: delta.source, itemId: delta.itemId, text: delta.text, done: false })}
`)
  }
  const flush = () => {
    if (holdTimer) clearTimeout(holdTimer)
    holdTimer = null
    const delta = held
    if (!delta) return
    held = null
    writeDelta(delta)
  }
  const behind = () => {
    try {
      return input.backlog() >= CODEVALANCHE_ASSISTANT_DELTA_JOIN_FROM_BACKLOG
    } catch {
      return false
    }
  }

  const emitter: CodevalancheAgentRunOwnerStreamEmitter & { flush(): void } = {
    started: () => { flush(); inner.started() },
    stdout: (chunk) => {
      const delta = parseJoinableDelta(chunk)
      if (!delta) {
        flush()
        inner.stdout(chunk)
        return
      }
      if (held && (held.source !== delta.source || held.itemId !== delta.itemId || held.text.length + delta.text.length > MAX_JOINED_TEXT_LENGTH)) flush()
      if (!behind()) {
        flush()
        writeDelta(delta)
        return
      }
      if (held) {
        held.text += delta.text
        return
      }
      held = delta
      holdTimer = setTimeout(() => {
        holdTimer = null
        try {
          flush()
        } catch {
          // No caller to hand this to; the run owner already drops output after the run ended.
        }
      }, MAX_HOLD_MS)
      holdTimer.unref?.()
    },
    stderr: (chunk) => { flush(); inner.stderr(chunk) },
    evidence: (value) => { flush(); inner.evidence(value) },
    approvalRequested: (value) => { flush(); inner.approvalRequested(value) },
    exited: (exitCode) => { flush(); inner.exited(exitCode) },
    flush,
  }
  if (inner.approvalWithdrawn) {
    const withdrawn = inner.approvalWithdrawn.bind(inner)
    emitter.approvalWithdrawn = (value) => { flush(); withdrawn(value) }
  }
  if (inner.askUserQuestion) {
    const ask = inner.askUserQuestion.bind(inner)
    emitter.askUserQuestion = (value) => { flush(); return ask(value) }
  }
  if (inner.settleOutput) {
    const settle = inner.settleOutput.bind(inner)
    emitter.settleOutput = () => { flush(); return settle() }
  }
  return emitter
}

/** The run owner's call into a streaming provider: the held text is written once the provider settles, before the owner's closing writes. */
export function streamCodevalancheAgentProviderJoiningDeltas<Request, Result>(
  executeStreaming: (request: Request, emit: CodevalancheAgentRunOwnerStreamEmitter) => Promise<Result>,
  request: Request,
  emit: CodevalancheAgentRunOwnerStreamEmitter & { flush(): void },
): Promise<Result> {
  return executeStreaming(request, emit).finally(() => {
    try {
      emit.flush()
    } catch {
      // A held delta that cannot be written fails the run's next append with its own reason.
    }
  })
}
