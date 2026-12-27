import type { AdoptionAccepted, AdoptionRefused } from "../../../lib/generated/contracts/adoption-post.ts"
import { codevalancheRouteFetch } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { isCodevalancheRealAccountSession } from "../../../lib/codevalanche/session/codevalancheAccountSession.ts"
import type { CodevalancheSession } from "../../../lib/codevalanche/session/useCodevalancheSession.ts"
import {
  normalizeCodevalancheDesktopProfileSettings,
  type CodevalancheDesktopSettings,
} from "../../../lib/desktop/codevalancheDesktopSettings.ts"
import {
  fetchCodevalancheDesktopSettings,
  saveCodevalancheDesktopSettings,
  type CodevalancheDesktopSettingsFetch,
} from "../../../lib/desktop/settings/codevalancheDesktopSettingsClient.ts"
import { displayTotals, type DisplayTotals } from "../../../lib/generated/contracts/workspace-routes/adoption-totals.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

/**
 * Guest -> account adoption, the client half (SPEC-PROFILES 2.4-2.6).
 *
 * The server owns the move (`/api/codevalanche/accounts/adoption`); this
 * module owns the decision of WHEN to offer it and the two device-level
 * facts the dialog writes back: the per-device policy in Settings and the
 * "already offered this sign-in" mark. Nothing here touches disk paths.
 */

export const CODEVALANCHE_GUEST_ADOPTION_ROUTE = codevalancheRoutePath("/api/codevalanche/accounts/adoption")

export type CodevalancheGuestAdoptionPolicy = "ask" | "always" | "never"

export type CodevalancheGuestAdoptionSummary = DisplayTotals & {
  readonly offered: boolean
  readonly pendingLedgerRecoveryCount?: number
  /**
   * Adoption remnants in this account's partition that this account may NOT
   * finish: a marker naming another account, a manifest naming a third tenant,
   * an unreadable marker (plan box 8). Never claimed automatically — carried so
   * the app can state that they exist and whose they are, instead of leaving
   * them invisible to every profile as the count alone did.
   */
  readonly unclaimableRecoveries?: readonly {
    readonly workspaceId: string
    readonly reason: string
  }[]
}

export type CodevalancheGuestAdoptionResult = {
  readonly moved: readonly string[]
  readonly skipped: readonly { readonly workspaceId: string; readonly reason: string }[]
  readonly journalPath: string | null
}

export type CodevalancheGuestAdoptionAutoAction = "open" | "adopt" | "none"

/** The reasons the dialog can show; each one is a Studio locale key. */
export type CodevalancheGuestAdoptionFailure = "studio.account.adoption.failed" | "studio.account.adoption.signInRequired"

/**
 * The adoption route's refusal, chosen by its code: `account_session_required`
 * (`desktop/domains/host/src/adoption.rs`) means the account session ended
 * before the move, which the person fixes by signing in again. Every other
 * refusal keeps the plain "could not be moved" sentence.
 */
export function codevalancheGuestAdoptionFailureFor(payload: unknown): CodevalancheGuestAdoptionFailure {
  const code = payload && typeof payload === "object" ? (payload as Partial<AdoptionRefused>).error : undefined
  return code === "account_session_required" ? "studio.account.adoption.signInRequired" : "studio.account.adoption.failed"
}

/**
 * The transport the hook talks through. Injected so a mounted test can drive
 * the real hook against a recording fetch and count reloads instead of
 * reaching for `window.location`, which no test can stub.
 */
export type CodevalancheGuestAdoptionEnvironment = {
  readonly fetchImpl: CodevalancheDesktopSettingsFetch
  readonly reload: () => void
}

export function createCodevalancheGuestAdoptionEnvironment(): CodevalancheGuestAdoptionEnvironment {
  return {
    fetchImpl: (input, init) => codevalancheRouteFetch(input, init),
    // A full navigation, not a router refresh: the sidebar's project list is
    // server-rendered from the cookie's tenant, and every client store keyed
    // on the workspace ids (drafts, organizer state) must start over too.
    reload: () => window.location.reload(),
  }
}

/** What the adoption route writes when it did what was asked; a rename in Rust stops the type check here. */
const CONFIRMED = "ok" satisfies keyof AdoptionAccepted & keyof AdoptionRefused

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function asCount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null
}

export function parseCodevalancheGuestAdoptionSummary(payload: unknown): CodevalancheGuestAdoptionSummary | null {
  const record = asRecord(payload)
  if (!record || record.ok === false) return null
  // The route may answer flat or under `ok: true`; both carry the same three fields.
  const source = asRecord(record.adoption) ?? record
  const counts = displayTotals.safeParse(source)
  if (!counts.success || typeof source.offered !== "boolean") return null
  const pendingLedgerRecoveryCount = asCount(source.pendingLedgerRecoveryCount)
  const unclaimableRecoveries = Array.isArray(source.unclaimableRecoveries)
    ? source.unclaimableRecoveries.flatMap((entry) => {
      const item = asRecord(entry)
      return item && typeof item.workspaceId === "string" && typeof item.reason === "string"
        ? [{ workspaceId: item.workspaceId, reason: item.reason }]
        : []
    })
    : []
  return {
    ...counts.data,
    offered: source.offered,
    ...(pendingLedgerRecoveryCount === null ? {} : { pendingLedgerRecoveryCount }),
    ...(unclaimableRecoveries.length > 0 ? { unclaimableRecoveries } : {}),
  }
}

export function parseCodevalancheGuestAdoptionResult(payload: unknown): CodevalancheGuestAdoptionResult | null {
  const record = asRecord(payload)
  if (!record || record[CONFIRMED] === false) return null
  const source = asRecord(record.adoption) ?? record
  if (!Array.isArray(source.moved) || !Array.isArray(source.skipped)) return null
  return {
    moved: source.moved.filter((entry): entry is string => typeof entry === "string"),
    skipped: source.skipped.flatMap((entry) => {
      const item = asRecord(entry)
      return item && typeof item.workspaceId === "string"
        ? [{ workspaceId: item.workspaceId, reason: typeof item.reason === "string" ? item.reason : "" }]
        : []
    }),
    journalPath: typeof source.journalPath === "string" ? source.journalPath : null,
  }
}

export function parseCodevalancheGuestAdoptionPolicy(value: unknown): CodevalancheGuestAdoptionPolicy {
  return value === "always" || value === "never" ? value : "ask"
}

/** Reads the device policy off a settings document without assuming its shape. */
export function readCodevalancheGuestAdoptionPolicyFromSettings(
  settings: Pick<CodevalancheDesktopSettings, "profile"> | null | undefined,
): CodevalancheGuestAdoptionPolicy {
  const profile = asRecord(settings?.profile)
  return parseCodevalancheGuestAdoptionPolicy(profile?.guestAdoptionPolicy)
}

/**
 * What to do when a session settles, given the evidence on hand. Pure, so the
 * three policies and the once-per-sign-in rule are decided in one place.
 */
export function resolveCodevalancheGuestAdoptionAutoAction(input: {
  readonly session: Pick<CodevalancheSession, "email" | "authProvider" | "identitySource" | "identityAdapter"> | null
  readonly summary: CodevalancheGuestAdoptionSummary | null
  readonly policy: CodevalancheGuestAdoptionPolicy
  readonly alreadyOffered: boolean
}): CodevalancheGuestAdoptionAutoAction {
  if (!input.session || !isCodevalancheRealAccountSession(input.session)) return "none"
  if (!input.summary?.offered || input.alreadyOffered) return "none"
  if (input.policy === "never") return "none"
  return input.policy === "always" ? "adopt" : "open"
}

export async function fetchCodevalancheGuestAdoptionSummary(
  fetchImpl: CodevalancheDesktopSettingsFetch,
): Promise<CodevalancheGuestAdoptionSummary | null> {
  try {
    // N26 (13 Oct 2026): read as the Studio mounts, ~785 ms on the server, in the
    // same six connections as the first prompt's permission request. Whether to
    // offer a move is reconciliation, so it yields: low. The moves below do not.
    const response = await fetchImpl(CODEVALANCHE_GUEST_ADOPTION_ROUTE, { method: "GET", cache: "no-store", priority: "low" })
    if (!response.ok) return null
    return parseCodevalancheGuestAdoptionSummary(await response.json().catch(() => null))
  } catch {
    return null
  }
}

export async function requestCodevalancheGuestAdoption(
  fetchImpl: CodevalancheDesktopSettingsFetch,
): Promise<{ readonly ok: true; readonly result: CodevalancheGuestAdoptionResult } | { readonly ok: false; readonly failure: CodevalancheGuestAdoptionFailure }> {
  try {
    const response = await fetchImpl(CODEVALANCHE_GUEST_ADOPTION_ROUTE, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "adopt" }),
      cache: "no-store",
    })
    const payload = await response.json().catch(() => null)
    const result = response.ok ? parseCodevalancheGuestAdoptionResult(payload) : null
    return result ? { ok: true, result } : { ok: false, failure: response.ok ? "studio.account.adoption.failed" : codevalancheGuestAdoptionFailureFor(payload) }
  } catch {
    return { ok: false, failure: "studio.account.adoption.failed" }
  }
}

export async function readCodevalancheGuestAdoptionPolicy(
  fetchImpl: CodevalancheDesktopSettingsFetch,
): Promise<CodevalancheGuestAdoptionPolicy> {
  const current = await fetchCodevalancheDesktopSettings(fetchImpl)
  // An unreadable settings document defaults to asking: the dialog can be
  // dismissed, an unasked move cannot be undone.
  return current.ok ? readCodevalancheGuestAdoptionPolicyFromSettings(current.settings) : "ask"
}

/**
 * Writes `profile.guestAdoptionPolicy` the way Settings writes any profile
 * field: read the document, change one field, compare-and-set it back, and
 * tell the open Settings dialog that the document moved.
 */
export async function writeCodevalancheGuestAdoptionPolicy(
  policy: CodevalancheGuestAdoptionPolicy,
  fetchImpl: CodevalancheDesktopSettingsFetch,
  notify: (() => void) | null = () => window.dispatchEvent(new Event("codevalanche-desktop-settings-changed")),
): Promise<boolean> {
  const current = await fetchCodevalancheDesktopSettings(fetchImpl)
  if (!current.ok) return false
  const saved = await saveCodevalancheDesktopSettings(
    // Normalize before overriding one field, as the browser panel does for its
    // section: the read document is only what the server sent, not the typed shape.
    {
      ...current.settings,
      profile: { ...normalizeCodevalancheDesktopProfileSettings(current.settings.profile), guestAdoptionPolicy: policy },
    },
    fetchImpl,
    { expectedRevision: current.revision },
  )
  if (saved.ok) notify?.()
  return saved.ok
}

/** Continues only an already recorded migration, never adopts fresh Guest data. */
export async function requestCodevalancheGuestLedgerRecovery(
  fetchImpl: CodevalancheDesktopSettingsFetch,
): Promise<{ ok: true; recovered: string[]; pending: string[] } | { ok: false }> {
  try {
    const response = await fetchImpl(CODEVALANCHE_GUEST_ADOPTION_ROUTE, {
      method: "POST", headers: { "content-type": "application/json" }, cache: "no-store",
      body: JSON.stringify({ action: "resume-pending-ledgers" }),
    })
    const value = response.ok ? asRecord(await response.json().catch(() => null)) : null
    if (!value || value[CONFIRMED] !== true || !Array.isArray(value.recovered) || !Array.isArray(value.pending)
      || !value.recovered.every(id => typeof id === "string") || !value.pending.every(id => typeof id === "string")) return { ok: false }
    return { ok: true, recovered: value.recovered, pending: value.pending }
  } catch { return { ok: false } }
}