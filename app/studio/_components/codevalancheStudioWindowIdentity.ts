/**
 * The identity of THIS Studio window, for what is kept per window (execuție 36, COR-K): the Coordinator's visit mark
 * ("What changed while I was away?") is per conversation AND window (mandate §5b.7, contract INTERFATA-B-C.md §5).
 * A fixed id made two windows on the same mission advance one mark: what one window saw vanished from the other.
 *
 * Each open window holds one numbered slot for its whole life through the Web Locks API, shared by every window of
 * the app (one WebView2 profile, one origin). The first window holds slot 0, whose id stays "main" so the marks kept
 * by earlier versions are still this window's after an update; a second window open at the same time holds slot 1
 * ("window-1"), and so on. A slot is let go when its window closes, so the same window after a restart (or a reload)
 * finds its own mark again, and two windows open together never share one. Where Web Locks are missing, the window
 * keeps a random id for its session (sessionStorage), which is still distinct per window.
 */

const SLOT_PREFIX = "codevalanche.studio.window-slot:"
const SESSION_KEY = "codevalanche.studio.window-id"
const MAX_SLOTS = 64

type LockManagerLike = {
  request(name: string, options: { ifAvailable: true }, callback: (lock: unknown) => Promise<unknown> | unknown): Promise<unknown>
}

function codevalancheStudioWindowIdOfSlot(slot: number): string {
  return slot === 0 ? "main" : `window-${slot}`
}

let pending: Promise<string> | null = null

function sessionFallback(): string {
  try {
    const kept = window.sessionStorage.getItem(SESSION_KEY)
    if (kept) return kept
    const made = `window-${typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`}`
    window.sessionStorage.setItem(SESSION_KEY, made)
    return made
  } catch {
    return `window-${Date.now()}-${Math.random().toString(36).slice(2)}`
  }
}

async function claimSlot(locks: LockManagerLike): Promise<string | null> {
  for (let slot = 0; slot < MAX_SLOTS; slot += 1) {
    let held = false
    // The callback's promise never settles: the lock is this window's until the window goes away.
    await new Promise<void>(resolve => {
      void locks.request(`${SLOT_PREFIX}${slot}`, { ifAvailable: true }, lock => {
        if (!lock) { resolve(); return null }
        held = true
        resolve()
        return new Promise(() => {})
      }).catch(() => resolve())
    })
    if (held) return codevalancheStudioWindowIdOfSlot(slot)
  }
  return null
}

/** This window's id; the same promise for every caller in the window. */
export function codevalancheStudioWindowId(): Promise<string> {
  if (pending) return pending
  pending = (async () => {
    const locks = (typeof navigator !== "undefined" ? (navigator as { locks?: LockManagerLike }).locks : undefined)
    const id = (locks ? await claimSlot(locks).catch(() => null) : null) ?? sessionFallback()
    // For the real-window probe: which window this is, readable without the app's internals.
    if (typeof document !== "undefined") document.documentElement.dataset.codevalancheWindowId = id
    return id
  })()
  return pending
}
