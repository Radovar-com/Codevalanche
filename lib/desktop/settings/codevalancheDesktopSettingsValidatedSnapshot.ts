/**
 * The last VALIDATED Settings document this renderer read, kept per profile —
 * Lot 4 / 4A.2.
 *
 * WHY IT EXISTS. `CodevalancheStudioSettingsDialog` cleared its result on every
 * open, so reopening Settings discarded a document it had already read and
 * validated and put the loading surface back up while the same round trip
 * repeated. The document is one small JSON file that the user themself last
 * wrote; there is no reason for it to arrive blank a second time.
 *
 * WHY IT IS KEYED BY PROFILE. A remembered configuration belongs to exactly one
 * identity. Guest is its own tenant and an account is another, and their
 * settings documents are different files (see the profile partition work).
 * Painting one identity's configuration while the other is signed in is a data
 * leak, not a cache hit — so a read under a different key, or under no key at
 * all, is a miss. The key is derived from the session's tenant AND user; a
 * session that has not resolved yet has no key, and therefore no snapshot.
 *
 * WHAT IS DELIBERATELY NOT STORED. A result that is not `ok`, and a result with
 * no compare-and-set revision. The first is not a validated configuration; the
 * second cannot be written back safely, and a painted document that cannot state
 * what it was written over is how a second window silently restored a preference
 * the first one had just changed.
 *
 * SCOPE. Module state in one renderer, cleared when the process is. It is a
 * repaint shortcut, never an authority: the dialog always revalidates behind it,
 * and every write still carries the revision the server stated.
 */
import type { CodevalancheDesktopSettingsClientResult } from "./codevalancheDesktopSettingsClient.ts"

export type CodevalancheDesktopSettingsProfileIdentity = {
  readonly tenantId: string
  readonly userId: string
}

/**
 * The profile a remembered configuration belongs to, or `null` when the identity
 * is not fully known. `null` is a refusal to guess, and every read and write
 * below treats it as "no snapshot".
 */
export function buildCodevalancheDesktopSettingsProfileKey(
  identity: CodevalancheDesktopSettingsProfileIdentity | null | undefined,
): string | null {
  const tenantId = identity?.tenantId?.trim() ?? ""
  const userId = identity?.userId?.trim() ?? ""
  if (!tenantId || !userId) return null
  return `${tenantId}\u0000${userId}`
}

let rememberedProfileKey: string | null = null
let rememberedResult: CodevalancheDesktopSettingsClientResult | null = null

export function rememberCodevalancheDesktopValidatedSettings(
  profileKey: string | null,
  result: CodevalancheDesktopSettingsClientResult,
): void {
  if (!profileKey) return
  if (result.loadState === "invalid_file" || result.loadState === "read_failed") {
    if (profileKey === rememberedProfileKey) forgetCodevalancheDesktopValidatedSettings()
    return
  }
  if (!result.ok) return
  if (!result.revision) return
  rememberedProfileKey = profileKey
  rememberedResult = result
}

export function readCodevalancheDesktopValidatedSettings(
  profileKey: string | null,
): CodevalancheDesktopSettingsClientResult | null {
  if (!profileKey || profileKey !== rememberedProfileKey) return null
  return rememberedResult
}

/** Drops the snapshot. Used on sign-out and to isolate test cases. */
export function forgetCodevalancheDesktopValidatedSettings(): void {
  rememberedProfileKey = null
  rememberedResult = null
}
