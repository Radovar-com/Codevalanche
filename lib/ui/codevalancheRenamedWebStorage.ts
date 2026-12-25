/**
 * The one browser-storage read used by every store whose localStorage key was
 * renamed by `ea39fa1a9` (`creator-*`/`creator.*` -> `codevalanche-*`/
 * `codevalanche.*`).
 *
 * An installed user who upgrades across that commit still has all of their
 * drafts, unsent local messages, active-run pointer, sidebar groups and browser
 * history in the browser profile — under the old keys. Every store read the
 * current key only, so all of it silently reverted to defaults.
 *
 * The rule, and why each half of it matters:
 *
 *   1. The CURRENT key wins whenever it is present, even if its value turns out
 *      to be unreadable. A profile that has written anything since the upgrade
 *      is a post-rename profile; falling back to a stale legacy value there
 *      would resurrect state the user already replaced.
 *   2. The legacy value is validated with the OWNING store's own validator,
 *      over the original bytes, before anything is migrated. Unreadable legacy
 *      bytes are not copied forward; they are simply absent.
 *   3. The migration write copies the legacy string VERBATIM rather than
 *      re-serializing the projection. Re-serializing would quietly drop any
 *      field the current validator does not model yet, turning a compatible
 *      read into a lossy rewrite.
 *   4. The legacy key is left in place. The next read finds the canonical key
 *      first, so keeping it is idempotent, and it is the only copy a shell
 *      rolled back to an older build could still read.
 *
 * Every accessor is guarded: `localStorage` is absent in server renders and can
 * THROW on access in browsers configured to block storage. Both resolve to
 * "this profile does not persist" — never an exception through a store read.
 */

/** The minimal seam every adopting store already accepts. */
export type CodevalancheRenamedWebStorage = {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
}

const CODEVALANCHE_WEB_STORAGE_KEY_RENAMES: readonly (readonly [string, string])[] = [
  ["codevalanche-", "creator-"],
  ["codevalanche.", "creator."],
]

/**
 * The pre-`ea39fa1a9` spelling of a current key, or `null` when the key is not
 * one the rename touched.
 *
 * The rename was mechanical on the leading product token only, which is why
 * this is a prefix swap and not a global replace: a key such as
 * `codevalanche-studio:composer-draft:v2:` becomes
 * `creator-studio:composer-draft:v2:` and nothing after the first token moves.
 */
export function resolveCodevalancheLegacyWebStorageKey(currentKey: string): string | null {
  for (const [current, legacy] of CODEVALANCHE_WEB_STORAGE_KEY_RENAMES) {
    if (currentKey.startsWith(current)) {
      return `${legacy}${currentKey.slice(current.length)}`
    }
  }
  return null
}

/**
 * Where a best-effort read or write finds its storage: the storage itself, or
 * a getter, because merely touching `localStorage` throws when it is blocked.
 */
type CodevalancheWebStorageSource =
  | CodevalancheRenamedWebStorage
  | (() => CodevalancheRenamedWebStorage | null | undefined)
  | null
  | undefined

function resolveWebStorageSource(source: CodevalancheWebStorageSource): CodevalancheRenamedWebStorage | null {
  return (typeof source === "function" ? source() : source) ?? null
}

/** One key, or `null` when it is absent or the storage is missing or refuses the read. */
export function readCodevalancheWebStorageItem(source: CodevalancheWebStorageSource, key: string): string | null {
  try {
    return resolveWebStorageSource(source)?.getItem(key) ?? null
  } catch {
    return null
  }
}

/**
 * Stores one key and answers whether the storage took it. `false` (missing,
 * full, blocked or private-mode storage) means the value lasts only as long as
 * the caller's own memory of it; no caller treats it as a failure to show.
 */
export function writeCodevalancheWebStorageItem(source: CodevalancheWebStorageSource, key: string, value: string): boolean {
  try {
    const storage = resolveWebStorageSource(source)
    if (!storage) return false
    storage.setItem(key, value)
    return true
  } catch {
    return false
  }
}

/**
 * Reads `key`, falling back to its pre-rename spelling exactly once and
 * promoting the legacy bytes to the canonical key when they validate.
 *
 * `validate` is the owning store's parser: it receives the raw stored string
 * and returns the projection, or `null` when the bytes are not a record this
 * store owns. Returning `null` for the CURRENT key is passed straight through —
 * a corrupt current value is the answer, not a reason to reach further back.
 */
export function readRenamedWebStorageValue<T>(input: {
  readonly storage: CodevalancheRenamedWebStorage | null | undefined
  readonly key: string
  /** Defaults to the mechanical rename of `key`. */
  readonly legacyKey?: string | null
  readonly validate: (raw: string) => T | null
}): T | null {
  const storage = input.storage
  if (!storage) return null

  const current = readCodevalancheWebStorageItem(storage, input.key)
  if (current !== null) return input.validate(current)

  const legacyKey = input.legacyKey === undefined
    ? resolveCodevalancheLegacyWebStorageKey(input.key)
    : input.legacyKey
  if (!legacyKey || legacyKey === input.key) return null

  const legacy = readCodevalancheWebStorageItem(storage, legacyKey)
  if (legacy === null) return null

  const value = input.validate(legacy)
  if (value === null) return null

  // Verbatim: the legacy bytes already validated, and re-serializing the
  // projection would drop anything the current validator does not model. A
  // refused write (quota, blocked storage) keeps the value correct for this
  // session, and the next read simply finds the legacy key again.
  writeCodevalancheWebStorageItem(storage, input.key, legacy)
  return value
}

/**
 * The window-scoped form the Studio containers use. Absent/blocked
 * `window.localStorage` resolves to `null`.
 */
export function resolveCodevalancheWindowWebStorage(): CodevalancheRenamedWebStorage | null {
  if (typeof window === "undefined") return null
  try {
    return window.localStorage ?? null
  } catch {
    return null
  }
}
