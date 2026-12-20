import { getEnvironment } from '../config/environment.ts'
import { resolveCodevalancheDesktopUsageStorePath } from './codevalancheDesktopUsageStorePath.ts'
export { resolveCodevalancheDesktopUsageStorePath } from './codevalancheDesktopUsageStorePath.ts'
/**
 * codevalancheDesktopUsageStore.ts
 *
 * Tiny persisted store for the latest per-provider usage/limit signal captured
 * from real runs, so the studio composer can show a usage indicator next to the
 * model picker WITHOUT making an extra paid probe call.
 *
 * Data is whatever each provider actually exposes:
 * - Claude CLI (subscription): the real `rate_limit_event` (window status,
 *   which window it named — five-hour or weekly, when the CLI reports it —
 *   and reset time) and `result` usage (per-turn tokens).
 *   The CLI does NOT expose a precise remaining percentage, so we never
 *   invent one.
 * - Codex: per-turn token usage from the SDK telemetry, plus the rolling
 *   windows the app-server reports on `account/rateLimits/updated`. Those
 *   windows used to be read for the "are we out of quota" throw and then
 *   dropped, so every Codex reading a user could see was a token count.
 *
 * Two properties this file is responsible for, both of them honesty rather
 * than accounting:
 *
 *   - ABSENT IS NOT ZERO. A window the provider did not report is `null`, and
 *     `null` is carried all the way to the surfaces. A used-percentage of 0
 *     is a claim ("you have consumed nothing"); the absence of a reading is
 *     not that claim, and the two must never be spelled the same way.
 *
 *   - A SNAPSHOT BELONGS TO A CREDENTIAL. The merge below deliberately carries
 *     the last known limit status across turns that carry no fresh signal.
 *     That is right within one account and wrong across two: after an account
 *     switch the carried-forward status describes somebody else's quota.
 *     Entries are therefore stamped with the writer's credential fingerprint,
 *     the merge refuses to carry across a fingerprint change, and readers can
 *     drop entries that do not belong to the credential in force.
 */

import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { withCodevalancheFileLock } from "../agent/codevalancheFileLock.ts"
import { writeJsonFileAtomicSync } from "../codevalanche/workspace/workspaceAtomicWriteSync.ts"


/**
 * Domain separator for every usage-row credential fingerprint.
 *
 * Two properties, both of them Law A4:
 *
 *   - NOT A PREFIX, NOT REVERSIBLE. The published value is a SHA-256 digest of
 *     the material, never a slice of it. Nothing about the credential can be
 *     read back out of a row, and a fingerprint can never be replayed as the
 *     secret it identifies.
 *   - NOT COMPARABLE ACROSS SURFACES. The domain tag is mixed in first, so the
 *     same material fingerprinted for the usage store and for any other log in
 *     the product yields unrelated values, and the two cannot be correlated.
 */
export const CODEVALANCHE_DESKTOP_USAGE_CREDENTIAL_FINGERPRINT_DOMAIN =
  "codevalanche.desktop.usage_store/credential/v1"

const CODEVALANCHE_DESKTOP_USAGE_CREDENTIAL_FINGERPRINT_CHARS = 32

/**
 * Fingerprints whatever material identifies a credential, for the sole purpose
 * of telling "the same account as last turn" from "somebody else".
 *
 * The material is NOT required to be the secret - the Claude path deliberately
 * feeds file identity, because Codevalanche never reads credential bytes. What this
 * function guarantees is that whatever went in cannot come back out.
 */
export function fingerprintCodevalancheDesktopUsageCredential(
  material: string | null | undefined,
): string | null {
  if (typeof material !== "string") return null
  const trimmed = material.trim()
  if (!trimmed) return null
  return createHash("sha256")
    .update(CODEVALANCHE_DESKTOP_USAGE_CREDENTIAL_FINGERPRINT_DOMAIN)
    .update("\u0000")
    .update(trimmed, "utf8")
    .digest("hex")
    .slice(0, CODEVALANCHE_DESKTOP_USAGE_CREDENTIAL_FINGERPRINT_CHARS)
}

/**
 * One rolling limit window exactly as the provider reported it.
 *
 * Every numeric field is nullable on purpose. Codex reports a subset per
 * update (a window can carry a reset without a percentage, or the reverse),
 * and the missing half must stay missing rather than become a zero that reads
 * as a measurement.
 */
export type CodevalancheDesktopProviderUsageWindow = {
  /** Provider-named window, e.g. "five_hour"/"weekly". Null when unnamed. */
  windowName: string | null
  /** Provider-reported window length in minutes. Null when unreported. */
  windowMinutes: number | null
  /** Unix seconds when this window resets. Null when unreported - never 0. */
  resetsAt: number | null
  /** Provider-reported consumed percentage. Null when unreported - never 0. */
  usedPercent: number | null
  /** Epoch ms at which this window reading was observed. Null when undatable. */
  observedAt: number | null
}

export type CodevalancheDesktopProviderUsage = {
  providerId: string
  /** "allowed" | "allowed_warning" | "rejected" — null when not reported. */
  fiveHourStatus: string | null
  /** Extra-usage facts reported by the harness; absent is unknown. */
  isUsingOverage?: boolean | null
  overageStatus?: string | null
  overageResetsAt?: number | null
  /** Dates an explicit status independently of later window observations. */
  limitStatusObservedAt?: number | null
  /** Unix seconds when the 5-hour window resets, or null. */
  fiveHourResetsAt: number | null
  /** Provider-reported window this status applies to, e.g. "five_hour" or
   * "weekly" — null when the provider does not report which window. */
  rateLimitType: string | null
  /**
   * Epoch ms of the last turn on which the provider ACTUALLY reported a limit
   * signal — not the last time this row was written. `updatedAt` is bumped by
   * every token write, so it cannot date the limit fields: the merge below
   * deliberately carries the last known status across turns that carry no
   * `rate_limit_event`, which is correct but leaves the status undatable.
   * Without this field a four-day-old warning is indistinguishable from one
   * raised a minute ago, and the UI has no honest way to say "unknown".
   */
  rateLimitObservedAt: number | null
  /** Opaque identity of the CLI that observed these windows, when known. */
  rateLimitExecutableFingerprint?: string | null
  /**
   * Every rolling window the provider reported, verbatim. Empty means the
   * provider reported none — it does NOT mean "no limits" and must never be
   * rendered as an unlimited or fresh reading.
   */
  rateLimitWindows: CodevalancheDesktopProviderUsageWindow[]
  /** Native identity of the historical/default Codex snapshot. */
  rateLimitBucketId?: string | null
  /**
   * The subscription tier the credential names (Codex: `chatgpt_plan_type`).
   * Null when the provider does not name one; never inferred from anything.
   */
  planTier: string | null
  /**
   * Opaque, non-invertible digest of the credential that produced this row.
   * Null on rows written before the binding existed, or by a writer that
   * cannot name its credential — which is NOT the same as "matches".
   */
  credentialFingerprint: string | null
  /**
   * The provider-instance (connection) this reading belongs to — the
   * multi-account correlator (owner decision 2026-08-17: usage/quota per
   * connection). Null on legacy rows and on writers that cannot name their
   * account; such rows stay provider-scoped.
   */
  connectionId: string | null
  lastTurnInputTokens: number | null
  /**
   * Cache reads and cache creation for the last turn, kept SEPARATE.
   * They are different events at different prices — creation writes the cache,
   * a read reuses it — so summing them would keep a total honest while making
   * the cost unexplainable. Null means the provider did not report it, which is
   * not the same as zero and must never render as zero.
   */
  lastTurnCacheReadInputTokens: number | null
  lastTurnCacheCreationInputTokens: number | null
  lastTurnOutputTokens: number | null
  /** ISO timestamp of when this snapshot was captured. */
  updatedAt: string
}

export type CodevalancheDesktopUsageSnapshot = Record<string, CodevalancheDesktopProviderUsage>

/**
 * ISO reset instant → unix seconds for the store's `fiveHourResetsAt` field.
 * Provider quota errors carry ISO strings; the store speaks seconds. Anything
 * unparseable is null — an invented reset moment is worse than none.
 */
export function quotaResetIsoToUnixSeconds(resetAtIso: string | null | undefined): number | null {
  if (typeof resetAtIso !== "string" || !resetAtIso.trim()) return null
  const parsed = Date.parse(resetAtIso)
  return Number.isFinite(parsed) ? Math.floor(parsed / 1_000) : null
}

export function readCodevalancheDesktopUsageSnapshot(
  env: Record<string, string | undefined> = getEnvironment(),
  options?: {
    /**
     * The credential fingerprint currently in force per provider. Supply one
     * and any stored row stamped with a DIFFERENT fingerprint is dropped: it
     * describes an account that is no longer signed in.
     */
    credentialFingerprints?: Record<string, string | null | undefined>
  },
): CodevalancheDesktopUsageSnapshot {
  try {
    const out = readUsageSnapshotFile(resolveCodevalancheDesktopUsageStorePath(env), false)
    return options?.credentialFingerprints
      ? bindCodevalancheDesktopUsageSnapshotToCredentials(out, options.credentialFingerprints)
      : out
  } catch {
    return {}
  }
}

/** Reads may omit bad rows; mutations must never turn uncertain bytes into defaults. */
function readUsageSnapshotFile(storePath: string, forWrite: boolean): CodevalancheDesktopUsageSnapshot {
  let raw: string
  try {
    raw = readFileSync(/*turbopackIgnore: true*/ storePath, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}
    throw error
  }
  const parsed: unknown = JSON.parse(raw)
  if (!isUsageRecord(parsed)) throw new Error("usage_store_document_invalid")
  const out: CodevalancheDesktopUsageSnapshot = {}
  for (const [providerId, value] of Object.entries(parsed)) {
    if (forWrite && !isWritableUsageEntry(value)) throw new Error("usage_store_document_unknown")
    const normalizedRowKey = normalizePersistedUsageRowKey(providerId)
    const normalized = normalizeUsageEntry(normalizedRowKey, value)
    if (normalized && (normalizedRowKey === providerId || out[normalizedRowKey] === undefined)) out[normalizedRowKey] = normalized
  }
  return out
}

function isUsageRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

// Sparse legacy rows remain writable, but unknown fields and invalid values
// must survive untouched for their owning version/recovery, not be normalized away.
const USAGE_STRING_FIELDS = new Set(["providerId", "fiveHourStatus", "overageStatus", "rateLimitType", "rateLimitBucketId", "planTier", "credentialFingerprint", "rateLimitExecutableFingerprint", "connectionId", "updatedAt"])
const USAGE_NUMBER_FIELDS = new Set(["fiveHourResetsAt", "overageResetsAt", "limitStatusObservedAt", "rateLimitObservedAt", "lastTurnInputTokens", "lastTurnCacheReadInputTokens", "lastTurnCacheCreationInputTokens", "lastTurnOutputTokens"])
function isWritableUsageEntry(value: unknown): boolean {
  if (!isUsageRecord(value)) return false
  return Object.entries(value).every(([key, field]) => {
    if (USAGE_STRING_FIELDS.has(key)) return field === null || typeof field === "string"
    if (USAGE_NUMBER_FIELDS.has(key)) return field === null || (typeof field === "number" && Number.isFinite(field))
    if (key === "isUsingOverage") return field === null || typeof field === "boolean"
    if (key !== "rateLimitWindows" || !Array.isArray(field)) return false
    return field.every(window => isUsageRecord(window) && Object.entries(window).every(([name, item]) =>
      name === "windowName" ? item === null || typeof item === "string"
        : ["windowMinutes", "resetsAt", "usedPercent", "observedAt"].includes(name)
          && (item === null || (typeof item === "number" && Number.isFinite(item))),
    ))
  })
}

/**
 * Drops every row whose stored credential fingerprint contradicts the one in
 * force. A row survives only when it cannot be shown to belong to a different
 * credential: unknown expectation, or unstamped row, both pass through, since
 * inventing a mismatch would delete real readings on no evidence.
 *
 * The case this exists for is the account switch. Two known fingerprints that
 * disagree is positive proof the row is somebody else's quota, and showing it
 * is a false statement about the account the user is now signed in as.
 */
export function bindCodevalancheDesktopUsageSnapshotToCredentials(
  snapshot: CodevalancheDesktopUsageSnapshot,
  expected: Record<string, string | null | undefined>,
): CodevalancheDesktopUsageSnapshot {
  const out: CodevalancheDesktopUsageSnapshot = {}
  for (const [providerId, entry] of Object.entries(snapshot)) {
    if (!isCredentialMismatch(entry.credentialFingerprint, expected[providerId])) {
      out[providerId] = entry
    }
  }
  return out
}

function isCredentialMismatch(
  stored: string | null | undefined,
  expected: string | null | undefined,
): boolean {
  const left = typeof stored === "string" ? stored.trim() : ""
  const right = typeof expected === "string" ? expected.trim() : ""
  if (!left || !right) return false
  return left !== right
}

export function writeCodevalancheDesktopProviderUsage(
  providerId: string,
  patch: Partial<Omit<CodevalancheDesktopProviderUsage, "providerId" | "updatedAt">>,
  env: Record<string, string | undefined> = getEnvironment(),
  options: {
    /**
     * A run on a NON-active account writes only its own composite row. The
     * provider-keyed row is the active-credential view; letting a profile run
     * update it would both display the wrong account's limits and trip the
     * credential-mismatch door into erasing the active account's reading.
     */
    readonly connectionRowOnly?: boolean
    /** An exact default-account writer may replace a legacy named provider row. */
    readonly clearProviderConnectionId?: boolean
    /** Stream updates can omit model-specific windows supplied by a probe. */
    readonly mergeRateLimitWindows?: boolean
    readonly clearLimitStatus?: boolean
  } = {},
): void {
  try {
    const storePath = resolveCodevalancheDesktopUsageStorePath(env)
    withCodevalancheFileLock({
      lockPath: `${storePath}.lock`,
      timeoutMs: 100,
      // This optional telemetry must not use the legacy check-then-unlink
      // reaper: concurrent recovery can delete a replacement owner's lock.
      // After a crash, retain the snapshot and skip until safe explicit recovery.
      recoverStale: false,
      fn: () => {
        const snapshot = readUsageSnapshotFile(storePath, true)
        // The provider-keyed row stays the ACTIVE-connection view every existing
        // consumer reads. A writer that names its connectionId additionally feeds
        // a per-account row under a composite key, so several subscriptions keep
        // their own readings side by side (owner decision 2026-08-17).
        const rowKeys = options.connectionRowOnly && patch.connectionId
          ? [buildCodevalancheDesktopUsageConnectionKey(providerId, patch.connectionId)]
          : [providerId, ...(patch.connectionId
              ? [buildCodevalancheDesktopUsageConnectionKey(providerId, patch.connectionId)]
              : [])]
        for (const rowKey of rowKeys) {
          const stored = snapshot[rowKey]
          // THE ACCOUNT-SWITCH DOOR. Carrying a limit status forward is only sound
          // within one credential. When the writer names a fingerprint and the row
          // on disk names a different one, the row is not a starting point to merge
          // onto - it is another account's reading, and nothing of it is inherited.
          const previous = isCredentialMismatch(stored?.credentialFingerprint, patch.credentialFingerprint)
            ? undefined
            : stored
          const staleWindows = typeof patch.rateLimitObservedAt === "number"
            && typeof previous?.rateLimitObservedAt === "number" && patch.rateLimitObservedAt < previous.rateLimitObservedAt
          const incomingStatusAt = patch.limitStatusObservedAt
            ?? (typeof patch.fiveHourStatus === "string" ? patch.rateLimitObservedAt ?? Date.now() : null)
          const staleStatus = incomingStatusAt !== null && typeof previous?.limitStatusObservedAt === "number"
            && incomingStatusAt < previous.limitStatusObservedAt
          const statusPatch = staleStatus ? {} : patch
          const clearLimitStatus = options.clearLimitStatus && !staleWindows
            && (patch.rateLimitObservedAt ?? Date.now()) >= (previous?.limitStatusObservedAt ?? 0)
          snapshot[rowKey] = {
            providerId,
            fiveHourStatus: clearLimitStatus ? null : statusPatch.fiveHourStatus ?? previous?.fiveHourStatus ?? null,
            isUsingOverage: statusPatch.isUsingOverage !== undefined ? statusPatch.isUsingOverage : previous?.isUsingOverage ?? null,
            overageStatus: statusPatch.overageStatus !== undefined ? statusPatch.overageStatus : previous?.overageStatus ?? null,
            overageResetsAt: statusPatch.overageResetsAt !== undefined ? statusPatch.overageResetsAt : previous?.overageResetsAt ?? null,
            limitStatusObservedAt: clearLimitStatus ? null : staleStatus ? previous?.limitStatusObservedAt ?? null
              : incomingStatusAt ?? previous?.limitStatusObservedAt ?? (previous?.fiveHourStatus ? previous.rateLimitObservedAt : null) ?? null,
            fiveHourResetsAt: clearLimitStatus ? null : statusPatch.fiveHourResetsAt ?? previous?.fiveHourResetsAt ?? null,
            rateLimitType: clearLimitStatus ? null : statusPatch.rateLimitType ?? previous?.rateLimitType ?? null,
            rateLimitObservedAt: staleWindows ? previous?.rateLimitObservedAt ?? null : patch.rateLimitObservedAt ?? previous?.rateLimitObservedAt ?? null,
            rateLimitExecutableFingerprint: staleWindows ? previous?.rateLimitExecutableFingerprint ?? null : patch.rateLimitExecutableFingerprint ?? previous?.rateLimitExecutableFingerprint ?? null,
            rateLimitWindows: mergeUsageWindows(staleWindows ? undefined : patch.rateLimitWindows, previous?.rateLimitWindows, options.mergeRateLimitWindows)
              ?? previous?.rateLimitWindows
              ?? [],
            rateLimitBucketId: staleWindows ? previous?.rateLimitBucketId ?? null : patch.rateLimitBucketId ?? previous?.rateLimitBucketId ?? null,
            planTier: patch.planTier ?? previous?.planTier ?? null,
            credentialFingerprint: patch.credentialFingerprint ?? previous?.credentialFingerprint ?? null,
            connectionId: options.clearProviderConnectionId && rowKey === providerId
              ? null
              : patch.connectionId ?? previous?.connectionId ?? null,
            lastTurnInputTokens: patch.lastTurnInputTokens ?? previous?.lastTurnInputTokens ?? null,
            lastTurnCacheReadInputTokens:
              patch.lastTurnCacheReadInputTokens ?? previous?.lastTurnCacheReadInputTokens ?? null,
            lastTurnCacheCreationInputTokens:
              patch.lastTurnCacheCreationInputTokens ?? previous?.lastTurnCacheCreationInputTokens ?? null,
            lastTurnOutputTokens: patch.lastTurnOutputTokens ?? previous?.lastTurnOutputTokens ?? null,
            updatedAt: new Date().toISOString(),
          }
          for (const key of ["isUsingOverage", "overageStatus", "overageResetsAt", "limitStatusObservedAt", "rateLimitBucketId"] as const) {
            if (snapshot[rowKey][key] === null) delete snapshot[rowKey][key]
          }
        }
        writeJsonFileAtomicSync(storePath, snapshot)
      },
    })
  } catch {
    // Usage capture is best-effort telemetry; never fail a run because of it.
  }
}

/** Composite store key for one provider account's usage row. */
export function buildCodevalancheDesktopUsageConnectionKey(providerId: string, connectionId: string): string {
  return `${providerId}@${connectionId}`
}

/**
 * Every per-connection usage row recorded for one provider, keyed by
 * connectionId. The provider-keyed active row is excluded — callers wanting
 * the active view read `snapshot[providerId]` exactly as before.
 */
export function listCodevalancheDesktopConnectionUsage(
  providerId: string,
  env: Record<string, string | undefined> = getEnvironment(),
): Record<string, CodevalancheDesktopProviderUsage> {
  const snapshot = readCodevalancheDesktopUsageSnapshot(env)
  const out: Record<string, CodevalancheDesktopProviderUsage> = {}
  const prefix = `${providerId}@`
  for (const [rowKey, entry] of Object.entries(snapshot)) {
    if (rowKey.startsWith(prefix) && entry.connectionId) out[entry.connectionId] = entry
  }
  return out
}

function normalizeUsageEntry(rowKey: string, value: unknown): CodevalancheDesktopProviderUsage | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const v = value as Record<string, unknown>
  // Composite per-connection rows are keyed `provider@connectionId`; the
  // row's providerId is always the provider half, never the raw key.
  const keyProviderId = rowKey.includes("@") ? rowKey.slice(0, rowKey.indexOf("@")) : rowKey
  return {
    providerId: normalizePersistedUsageProviderId(nonEmptyString(v.providerId) ?? keyProviderId),
    connectionId: nonEmptyString(v.connectionId),
    fiveHourStatus: typeof v.fiveHourStatus === "string" ? v.fiveHourStatus : null,
    isUsingOverage: typeof v.isUsingOverage === "boolean" ? v.isUsingOverage : null,
    overageStatus: nonEmptyString(v.overageStatus),
    overageResetsAt: finiteNumber(v.overageResetsAt),
    limitStatusObservedAt: finiteNumber(v.limitStatusObservedAt),
    fiveHourResetsAt: typeof v.fiveHourResetsAt === "number" ? v.fiveHourResetsAt : null,
    rateLimitType: typeof v.rateLimitType === "string" ? v.rateLimitType : null,
    rateLimitObservedAt: typeof v.rateLimitObservedAt === "number" && Number.isFinite(v.rateLimitObservedAt)
      ? v.rateLimitObservedAt
      : null,
    rateLimitExecutableFingerprint: nonEmptyString(v.rateLimitExecutableFingerprint),
    rateLimitWindows: normalizeUsageWindows(v.rateLimitWindows) ?? [],
    rateLimitBucketId: nonEmptyString(v.rateLimitBucketId),
    planTier: nonEmptyString(v.planTier),
    credentialFingerprint: nonEmptyString(v.credentialFingerprint),
    lastTurnInputTokens: typeof v.lastTurnInputTokens === "number" ? v.lastTurnInputTokens : null,
    lastTurnCacheReadInputTokens:
      typeof v.lastTurnCacheReadInputTokens === "number" ? v.lastTurnCacheReadInputTokens : null,
    lastTurnCacheCreationInputTokens:
      typeof v.lastTurnCacheCreationInputTokens === "number" ? v.lastTurnCacheCreationInputTokens : null,
    lastTurnOutputTokens: typeof v.lastTurnOutputTokens === "number" ? v.lastTurnOutputTokens : null,
    updatedAt: typeof v.updatedAt === "string" ? v.updatedAt : new Date(0).toISOString(),
  }
}

function normalizePersistedUsageRowKey(rowKey: string): string {
  const separator = rowKey.indexOf("@")
  const providerId = separator >= 0 ? rowKey.slice(0, separator) : rowKey
  const suffix = separator >= 0 ? rowKey.slice(separator) : ""
  return `${normalizePersistedUsageProviderId(providerId)}${suffix}`
}

function normalizePersistedUsageProviderId(providerId: string): string {
  return providerId === "codevalanche-local" ? "creator-local" : providerId
}

/**
 * Returns `undefined` when the input is not a window list at all (so callers
 * can distinguish "not part of this patch" from "reported as empty"), and a
 * normalized list otherwise. Unusable numbers become null, NEVER 0: a window
 * whose percentage failed to parse has not been measured at zero.
 */
function mergeUsageWindows(value: unknown, previous: CodevalancheDesktopProviderUsageWindow[] | undefined, partial = false): CodevalancheDesktopProviderUsageWindow[] | undefined {
  const windows = normalizeUsageWindows(value)
  if (!windows || !partial || !previous) return windows
  const names = new Set(windows.map((window) => window.windowName))
  return [...windows, ...previous.filter((window) => !names.has(window.windowName))]
}

function normalizeUsageWindows(value: unknown): CodevalancheDesktopProviderUsageWindow[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: CodevalancheDesktopProviderUsageWindow[] = []
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue
    const w = entry as Record<string, unknown>
    const window: CodevalancheDesktopProviderUsageWindow = {
      windowName: nonEmptyString(w.windowName),
      windowMinutes: finiteNumber(w.windowMinutes),
      resetsAt: finiteNumber(w.resetsAt),
      usedPercent: finiteNumber(w.usedPercent),
      observedAt: finiteNumber(w.observedAt),
    }
    // A window that names nothing and measures nothing is not a reading.
    if (
      window.windowName === null
      && window.windowMinutes === null
      && window.resetsAt === null
      && window.usedPercent === null
    ) continue
    out.push(window)
  }
  return out
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null
}
