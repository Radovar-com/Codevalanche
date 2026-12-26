/**
 * Who owns the durable session record.
 *
 * The identity is per WINDOW, not per process and not per user. Two windows
 * open on one profile are the only real concurrency here, and giving them
 * distinct ids is what turns "one silently overwrote the other" into a
 * reportable conflict.
 *
 * Session storage alone cannot tell a duplicate tab from a reload. A live
 * writer holds a browser lock for its whole lifetime. Writers using this
 * protocol are identifiable even outside their storage partition. A record
 * from before the protocol needs a separate first-launch check.
 */

const CURRENT_WRITER_PREFIX = "window_v2_"
const WRITER_ID_STORAGE_KEY = "codevalanche-studio:session-writer-id:v1"

/** Age can suggest a restart. It cannot prove a window has closed. */
export const CODEVALANCHE_SESSION_WRITER_STALE_AFTER_MS = 90_000

export function buildCodevalancheSessionWriterId(): string {
  const id = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`
  return `${CURRENT_WRITER_PREFIX}${id.replace(/[^A-Za-z0-9_-]+/gu, "_")}`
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
    if (existing?.startsWith(CURRENT_WRITER_PREFIX)) return existing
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

/** Classify the timestamp. A writer's presence must be checked separately. */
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

// Keep one confirmed id, never a snapshot or any of the user's content.
// An upgrade from 1.1.90 has no marker. Failure to read storage is different.
const CONFIRMED_WRITER = "codevalanche-studio:confirmed-writer:v1"
const writerLock = (id: string) => "codevalanche-studio:writer:" + id

export type SessionWriterLease = {
  id: string
  saved(): void
  released(id: string, recoveredExactRecord?: boolean, earlierRun?: boolean): Promise<boolean>
}

export function observeSessionWriter(view: Window, requested: string, ready: (lease: SessionWriterLease) => void) {
  let stopped = false
  let release: (() => void) | undefined
  const stop = () => { stopped = true; release?.() }
  const unverified = () => {
    // When the lock service itself refuses the check, an inherited id is unsafe.
    const id = buildCodevalancheSessionWriterId()
    if (!stopped) ready({ id, saved() {}, released: async () => false })
  }
  async function hold(id: string): Promise<void> {
    const locks = view.navigator?.locks
    if (!locks) return unverified()
    await locks.request(writerLock(id), { ifAvailable: true }, async (lock) => {
      if (stopped) return
      if (!lock) {
        if (id !== requested) return unverified()
        return hold(buildCodevalancheSessionWriterId())
      }
      if (id !== requested) {
        try {
          view.sessionStorage.setItem(WRITER_ID_STORAGE_KEY, id)
        } catch {
          // A duplicate with a stale hint needs explicit recovery on this page.
          return unverified()
        }
      }
      let canConfirm = true
      const lifetime = new Promise<void>((resolve) => { release = resolve })
      ready({
        id,
        saved() {
          if (stopped) return
          try {
            view.localStorage.setItem(CONFIRMED_WRITER, id)
            canConfirm = true
          } catch {
            // A stale marker from a previous writer cannot authorize adoption.
            canConfirm = false
          }
        },
        async released(previous, recoveredExactRecord = false, earlierRun = false) {
          try {
            // The marker can miss the disk when the app closes. The engine's word
            // that the record is older than this run does not depend on it.
            if (earlierRun) {
              const { held, pending } = await locks.query()
              return !stopped && !!held && !!pending && ![...held, ...pending].some(item => item.name === writerLock(previous))
            }
            if (stopped || !canConfirm || previous === id) return false
            const marker = view.localStorage.getItem(CONFIRMED_WRITER)
            if (marker === null) {
              // No version with this prefix needs migration. In particular a
              // live lockless writer can never be mistaken for an old record.
              if (!recoveredExactRecord || previous.startsWith(CURRENT_WRITER_PREFIX)) return false
            } else if (marker !== previous) return false
            const { held, pending } = await locks.query()
            if (stopped || !canConfirm || !held || !pending || view.localStorage.getItem(CONFIRMED_WRITER) !== marker) return false
            if (marker !== null) return ![...held, ...pending].some(item => item.name === writerLock(previous))
            // The old application did not advertise its writer. Require our
            // own lock and no other owner or waiter in this storage partition.
            const writers = held.filter(item => item.name?.startsWith(writerLock("")))
            return writers.length === 1 && writers[0]?.name === writerLock(id)
              && !pending.some(item => item.name?.startsWith(writerLock("")))
          } catch {
            return false
          }
        },
      })
      await lifetime
    })
  }
  void hold(requested).catch(unverified)
  return stop
}
