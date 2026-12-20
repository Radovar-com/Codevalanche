/**
 * The single place Codevalanche decides that a Local AI transfer failed because
 * the disk is full — F-05.
 *
 * Two consumers used to answer this question independently, with two different
 * English substrings, and both got the real failure wrong:
 *
 *  - `humanizeCodevalancheDesktopLocalAiIssue()` matched `/disk space|needed=/`,
 *    which does NOT match Windows' actual wording, "There is not enough space on
 *    the disk. (os error 112)". The user was shown the raw OS sentence.
 *  - `isCodevalancheDesktopLocalAiTransientNetworkError()` excluded
 *    `/disk space|no space/`, so the same Windows spelling could slip into the
 *    network auto-retry ladder and retry a permanently full disk.
 *
 * Detection is therefore by STABLE facts, in this order of authority:
 *
 *  1. the typed `disk_full` code the Rust engine-control emits;
 *  2. the OS-level identities — Windows `os error 112` and POSIX `ENOSPC`;
 *  3. the historical English phrasings, kept so nothing that used to be
 *     recognized regresses.
 *
 * This module is deliberately dependency-free (no `node:` imports, no
 * localization): it is bundled into the client through the Settings helpers AND
 * imported by the server-side job classifier, so both sides cannot drift again.
 */

/**
 * What the failure could measure. `null` means the layer that failed could not
 * measure it — a mid-write `ENOSPC` knows nothing about totals — and callers
 * must not invent a number in its place.
 */
export type CodevalancheDesktopLocalAiDiskFullFacts = {
  readonly neededBytes: number | null
  readonly freeBytes: number | null
}

/**
 * Windows error 112 is `ERROR_DISK_FULL`. Rust surfaces it both as the localized
 * OS sentence and as the stable `(os error 112)` suffix; the suffix is the part
 * that does not change with the machine's display language, so it is matched
 * separately rather than relying on the English text alone.
 */
const DISK_FULL_PATTERNS: readonly RegExp[] = [
  // 1. the typed code from engine-control.
  /\bdisk_full\b/i,
  // 2. OS identities.
  /\(os error (?:112|39)\)/i,
  /\bStorageFull\b/i,
  /\bENOSPC\b/,
  // 3. English phrasings, historical and current.
  /not enough space on the disk/i,
  /\bdisk space\b/i,
  /no space left/i,
  /\bno (?:free )?space\b/i,
]

function parseByteField(raw: string, field: string): number | null {
  // Accepts `needed=123`, `needed: 123` and `"needed":123` so the same reader
  // works for the prose sentence and for a JSON-shaped typed payload.
  const match = raw.match(new RegExp(`"?\\b${field}"?\\s*[=:]\\s*(\\d+)`, "i"))
  if (!match) return null
  const value = Number(match[1])
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

/**
 * Returns the disk-full facts, or `null` when this is not a disk-full failure.
 */
export function detectCodevalancheDesktopLocalAiDiskFull(
  raw: string | null | undefined,
): CodevalancheDesktopLocalAiDiskFullFacts | null {
  if (typeof raw !== "string" || raw.trim().length === 0) return null
  if (!DISK_FULL_PATTERNS.some((pattern) => pattern.test(raw))) return null
  return {
    neededBytes: parseByteField(raw, "needed"),
    freeBytes: parseByteField(raw, "free"),
  }
}

export function isCodevalancheDesktopLocalAiDiskFullError(raw: string | null | undefined): boolean {
  return detectCodevalancheDesktopLocalAiDiskFull(raw) !== null
}

/**
 * How many more bytes the transfer needs, when BOTH facts were measured.
 * A missing or non-positive shortfall returns `null` so the caller shows the
 * plain sentence rather than "About 0.0 GB more needed."
 */
export function resolveCodevalancheDesktopLocalAiDiskFullShortfallBytes(
  facts: CodevalancheDesktopLocalAiDiskFullFacts,
): number | null {
  if (facts.neededBytes === null || facts.freeBytes === null) return null
  const shortfall = facts.neededBytes - facts.freeBytes
  return Number.isFinite(shortfall) && shortfall > 0 ? shortfall : null
}
