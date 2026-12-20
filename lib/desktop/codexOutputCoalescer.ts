/**
 * The deltas that may be batched: adjacent pieces of ONE item's text, which a
 * reader only ever concatenates. Command output, and — since lane MB, 24 Sep
 * 2026 — the agent's own message text.
 *
 * WHY THE MESSAGE TEXT JOINED. Each `item/agentMessage/delta` is a few
 * characters, and each one used to become its own journal writes. On the
 * owner's Sample Travel - West run the final answer (631 characters) took 28 s
 * to cross the sidecar because every few characters paid for durable appends,
 * and every route of the app waited behind them. A batch is the same text in
 * fewer writes; the boundaries below keep it exactly the same text.
 */
const CODEX_COALESCED_DELTA_METHODS: ReadonlySet<string> = new Set([
  "item/commandExecution/outputDelta",
  "item/agentMessage/delta",
])

/** Lossless batching only for adjacent deltas of the same item and the same kind. */
export function createCodexOutputCoalescer(input: {
  emit(method: string, params: unknown): void
  onError(error: unknown): void
  maxBytes?: number
  /** Lot G — G2 (REL-03 Codex): the batch window; 25 ms when absent. */
  windowMs?: number
  /**
   * Lot G — G2 (REL-03 Codex): the Claude route's rule. The first delta of an
   * item, or after a quiet spell, is written at once; after that, one batch per
   * window at most. Text starts immediately, and a steady stream costs a
   * bounded number of journal writes. Absent: every batch waits for its window,
   * as before.
   */
  leadingEdge?: boolean
}) {
  const maxBytes = input.maxBytes ?? 32 * 1024
  const windowMs = input.windowMs ?? 25
  let pending: { method: string; params: Record<string, unknown>; key: string; parts: string[]; bytes: number } | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  /** Lot G — G2 (REL-03 Codex): the item whose write opened the current window. */
  let windowKey: string | null = null

  function flush() {
    // Lot G — G2 (REL-03 Codex): with nothing held, an open window stays open.
    if (input.leadingEdge && !pending) return
    if (timer) clearTimeout(timer)
    timer = null
    const current = pending
    pending = null
    if (!current) return
    input.emit(current.method, { ...current.params, delta: current.parts.join("") })
    if (input.leadingEdge) {
      windowKey = current.key
      timer = setTimeout(closeWindow, windowMs)
    }
  }

  function closeWindow() {
    timer = null
    try { flush() } catch (error) { input.onError(error) }
  }

  return {
    push(method: string, params: unknown) {
      const value = params && typeof params === "object" && !Array.isArray(params) ? params as Record<string, unknown> : null
      if (!CODEX_COALESCED_DELTA_METHODS.has(method) || !value || typeof value.delta !== "string"
        || ![value.threadId, value.turnId, value.itemId].every(id => typeof id === "string" && id.length > 0)) {
        flush()
        input.emit(method, params)
        return
      }
      const { delta, ...identity } = value
      // Include every non-delta field, so metadata changes are boundaries too,
      // and the method, so message text never joins command output.
      const key = JSON.stringify([method, identity])
      const bytes = Buffer.byteLength(delta)
      if (pending && (pending.key !== key || pending.bytes + bytes > maxBytes)) flush()
      if (!pending) pending = { method, params: identity, key, parts: [], bytes: 0 }
      pending.parts.push(delta)
      pending.bytes += bytes
      if (pending.bytes >= maxBytes) flush()
      else if (!timer) {
        // Lot G — G2 (REL-03 Codex): quiet, so the first delta goes now.
        if (input.leadingEdge) flush()
        else timer = setTimeout(closeWindow, windowMs)
      } else if (input.leadingEdge && windowKey !== key) {
        // Lot G — G2 (REL-03 Codex): a new item (the answer after a command's
        // output) does not wait for the window the previous item opened.
        flush()
      }
    },
    flush,
    dispose() {
      flush()
      if (timer) clearTimeout(timer)
      timer = null
    },
  }
}
