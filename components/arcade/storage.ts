import { ArcadeError } from "../../lib/contracts/arcade/errors.ts"
import type { ArcadeStage, ArcadeTitleId } from "./api.ts"

/** Synchronous snapshot, supplied once per mounted profile. A native host can
 * hydrate an in-memory implementation before mounting and flush outside games. */
export type ArcadeStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">

export function profileRoot(profileKey: string) {
  return "cv.arcade.v1." + encodeURIComponent(profileKey)
}

function gameKey(profileKey: string, id: ArcadeTitleId) {
  return profileRoot(profileKey) + "." + id + (id === "bloomfall" ? ".v1" : "")
}

type SlotIssue = "unavailable" | "changed" | "version" | null

// V1 had three shapes of version tag and four titles without a tag. Preserve
// their bytes, and never replace a record written by a later format.
function supported(id: ArcadeTitleId, raw: string | null) {
  if (raw === null) return true
  if (raw.length > 256 * 1024) return false
  try {
    const data: unknown = JSON.parse(raw)
    if (!data || typeof data !== "object" || Array.isArray(data)) return false
    if ("v" in data && data.v !== 1) return false
    if ("version" in data && data.version !== (id === "express" || id === "post" ? id + "-1" : 1)) return false
    return true
  } catch { return false }
}

/** Saves a preference. False means that it lasts only as long as this window. */
export function keep(storage: ArcadeStorage, key: string, value: unknown): boolean {
  try {
    storage.setItem(key, JSON.stringify(value))
    return true
  } catch {
    return false
  }
}

/** A game is handed two functions for one known slot. The key, profile, other
 * games, score consent and account transport are not arguments to the game.
 * Detect stale snapshots. This is not a transaction across renderer processes. */
export function createGameSlot(storage: ArcadeStorage | undefined, profile: string, id: ArcadeTitleId) {
  const key = gameKey(profile, id)
  const listeners = new Set<() => void>()
  let last: string | null | undefined
  let issue: SlotIssue = null
  function fail(reason: NonNullable<SlotIssue>): never {
    if (!issue) {
      issue = reason
      queueMicrotask(() => listeners.forEach(fn => fn()))
    }
    throw new ArcadeError(`save_${issue}`)
  }
  function current() {
    if (issue) return fail(issue)
    if (!storage || !profile.trim()) return fail("unavailable")
    let raw: string | null
    try { raw = storage.getItem(key) } catch { return fail("unavailable") }
    if (last !== undefined && raw !== last) return fail("changed")
    if (last === undefined && !supported(id,raw)) return fail("version")
    return raw
  }
  const saves: ArcadeStage["saves"] = {
    read() { return last = current() },
    write(raw) {
      if (last === undefined || !storage) return fail("unavailable")
      current()
      if (typeof raw !== "string" || !supported(id,raw)) return fail("version")
      try { storage.setItem(key,raw) } catch { return fail("unavailable") }
      last = raw
    },
  }
  return {
    key, saves,
    status: (): SlotIssue => issue,
    subscribe(fn: () => void) {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
  }
}
