/**
 * Who owns the durable session record.
 *
 * The identity is per WINDOW, not per process and not per user. Two windows
 * open on one profile are the only real concurrency here, and giving them
 * distinct ids is what turns "one silently overwrote the other" into a
 * reportable conflict.
 *
 * It is stored in `sessionStorage`, which is exactly the lifetime wanted: it
 * survives a reload of the same window and does not leak into a new one.
 *
 * That lifetime creates the case this module exists to answer. After a crash,
 * the relaunched window has a NEW id and finds a record owned by its own dead
 * predecessor. Left alone it would sit in "conflict" forever, refusing to save,
 * against a window that no longer exists -- so recovery would end up being the
 * thing that stops work from being saved.
 *
 * The predecessor cannot be probed for liveness from a renderer, so staleness
 * stands in for it: a live window writes on every meaningful edit and again on
 * pagehide, so a record untouched for well over a minute is not being held by
 * anyone still typing. Adoption only moves OWNERSHIP; the content written is
 * the session the user is looking at right now, and the previous window (if it
 * somehow lives) still holds its own copy locally and can claim the record back.
 */

const WRITER_ID_STORAGE_KEY = "codevalanche-studio:session-writer-id:v1"

/**
 * Deliberately far longer than the autosave window (750ms). The cost of waiting
 * too long is a conflict banner the user can resolve by hand; the cost of
 * adopting too eagerly is two live windows trading a record back and forth.
 */
export const CODEVALANCHE_SESSION_WRITER_STALE_AFTER_MS = 90_000

export function buildCodevalancheSessionWriterId(): string {
  const id = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`
  return `window_${id.replace(/[^A-Za-z0-9_-]+/gu, "_")}`
}

/**
 * The id for this window, minted once and reused across reloads.
 *
 * Falls back to a fresh id when storage is unavailable. A window that cannot
 * remember its id will look like a new writer after every reload, which costs
 * an adoption rather than correctness.
 */
export function resolveCodevalancheSessionWriterId(): string {
  if (typeof window === "undefined") return buildCodevalancheSessionWriterId()
  try {
    const existing = window.sessionStorage.getItem(WRITER_ID_STORAGE_KEY)?.trim()
    if (existing) return existing
    const minted = buildCodevalancheSessionWriterId()
    window.sessionStorage.setItem(WRITER_ID_STORAGE_KEY, minted)
    return minted
  } catch {
    return buildCodevalancheSessionWriterId()
  }
}

export type CodevalancheSessionOwnershipDecision =
  | { readonly decision: "adopt"; readonly reason: "writer_stale" }
  | { readonly decision: "conflict"; readonly reason: "writer_active" | "clock_unusable" }

/**
 * Whether a record owned by a different writer may be claimed automatically.
 *
 * Fails towards `conflict`: an unreadable or future-dated timestamp cannot show
 * the other writer is gone, and showing a banner the user can act on is always
 * safer than taking a record from a window that is still using it.
 */
export function decideCodevalancheSessionOwnership(input: {
  storedSavedAt: string
  nowMs: number
  staleAfterMs?: number
}): CodevalancheSessionOwnershipDecision {
  const storedMs = Date.parse(input.storedSavedAt)
  if (!Number.isFinite(storedMs)) return { decision: "conflict", reason: "clock_unusable" }
  const age = input.nowMs - storedMs
  // A record stamped in the future means the two clocks disagree, and an age
  // computed from disagreeing clocks is not evidence of anything.
  if (age < 0) return { decision: "conflict", reason: "clock_unusable" }
  return age >= (input.staleAfterMs ?? CODEVALANCHE_SESSION_WRITER_STALE_AFTER_MS)
    ? { decision: "adopt", reason: "writer_stale" }
    : { decision: "conflict", reason: "writer_active" }
}
