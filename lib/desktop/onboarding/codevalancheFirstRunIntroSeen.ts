/** Whether this profile has seen the first run's intro (Maintainer, 10 Dec 2026). It shows once per profile. */
const FIRST_RUN_INTRO_SEEN_KEY = "codevalanche.firstRunIntro.v1"

// A failed write must not reopen the intro on a remount in the same window.
const seenInMemory = new WeakSet<object>()

/** Whether this profile has already seen the intro. A storage that cannot be read counts as seen: the intro is a welcome, never a wall. */
export function hasCodevalancheFirstRunIntroBeenSeen(storage: Pick<Storage, "getItem"> | null | undefined): boolean {
  try { return !storage || seenInMemory.has(storage) || storage.getItem(FIRST_RUN_INTRO_SEEN_KEY) === "seen" }
  catch { return true }
}

export function markCodevalancheFirstRunIntroSeen(storage: Pick<Storage, "setItem"> | null | undefined): void {
  if (!storage) return
  try {
    storage.setItem(FIRST_RUN_INTRO_SEEN_KEY, "seen")
    seenInMemory.delete(storage)
  } catch {
    seenInMemory.add(storage)
  }
}
