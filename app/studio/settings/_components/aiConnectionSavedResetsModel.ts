import { ResetCreditReceipt } from "../../../../lib/generated/contracts/reset-credit-receipt.ts"
import { CODEVALANCHE_ROUTE_WRITE_TIMEOUT_MS } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { studioRequest } from "../../../../lib/client-runtime/studioRequest.ts"
import type { CodevalancheSettingsTranslationKey } from "../../../../lib/localization/codevalancheSettingsLocaleKeys.ts"
import { formatCodevalancheDate, type CodevalancheTimePresentation } from "../../../../lib/localization/codevalancheTimeFormat.ts"
import type { UsageFields, UsageResetRequest, UsageSavedReset, UsageSavedResets } from "../../../../lib/generated/contracts/workspace-routes/usage-limits.ts"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

/**
 * Saved Codex resets on Your AIs (owner, 8 Nov 2026, approved mockup). Each
 * reset Codex lists as available gets one row: its title, when it expires and
 * a Use button. Every Use button looks the same; none is highlighted (owner,
 * 20:06 UTC). Using one always asks first and is always the person's click:
 * nothing here runs on its own.
 */
export type AiConnectionSavedReset = Readonly<{
  id: string
  /** Codex's own title, or the reset's kind in the page's language. */
  title: string
  /** Seconds; null when Codex gave no expiry. */
  expiresAt: number | null
  /** "Received Nov 2 · Expires Nov 30": two resets of the same kind are told apart by their dates. */
  datesText: string | null
}>
export type AiConnectionSavedResets = Readonly<{ count: number; rows: readonly AiConnectionSavedReset[] }>
const resetAnswer = ResetCreditReceipt.pick({ outcome: true })
export type AiConnectionSavedResetOutcome = ReturnType<typeof resetAnswer.parse>["outcome"] | "failed"
type Translate = (key: CodevalancheSettingsTranslationKey, values?: Record<string, string | number>) => string

function record<T>(value: unknown): UsageFields<T> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as UsageFields<T> : null
}

export function buildAiConnectionSavedResets(credits: unknown, nowMs: number, t: Translate, presentation: CodevalancheTimePresentation): AiConnectionSavedResets | null {
  const answer = record<UsageSavedResets>(credits)
  if (!answer || !Array.isArray(answer.credits)) return null
  const rows: AiConnectionSavedReset[] = []
  const seen = new Set<string>()
  for (const item of answer.credits) {
    const credit = record<UsageSavedReset>(item)
    if (!credit || credit.status !== "available" || typeof credit.id !== "string" || !credit.id || seen.has(credit.id)) continue
    const seconds = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null
    const expiresAt = seconds(credit.expiresAt), grantedAt = seconds(credit.grantedAt)
    // An expired reset cannot be used; it disappears before Codex's next reading drops it.
    if (expiresAt !== null && expiresAt * 1_000 <= nowMs) continue
    seen.add(credit.id)
    const title = typeof credit.title === "string" && credit.title.trim() ? credit.title.trim()
      : t(credit.resetType === "codexRateLimits" ? "settings.aiConnections.savedResetLimitsTitle" : "settings.aiConnections.savedResetOtherTitle")
    const day = (at: number | null) => at === null ? "" : formatCodevalancheDate(at * 1_000, presentation, { month: "short", year: false })
    const dates = [grantedAt !== null && day(grantedAt) ? t("settings.aiConnections.savedResetReceived", { date: day(grantedAt) }) : null,
      expiresAt !== null && day(expiresAt) ? t("settings.aiConnections.savedResetExpires", { date: day(expiresAt) }) : null].filter(Boolean)
    rows.push({ id: credit.id, title, expiresAt, datesText: dates.length ? dates.join(" · ") : null })
  }
  if (!rows.length) return null
  // Soonest to expire first; one without an expiry last.
  rows.sort((left, right) => (left.expiresAt ?? Number.POSITIVE_INFINITY) - (right.expiresAt ?? Number.POSITIVE_INFINITY))
  const count = typeof answer.availableCount === "number" && Number.isInteger(answer.availableCount) && answer.availableCount >= rows.length
    ? answer.availableCount : rows.length
  return { count, rows }
}

/** The confirmation's words: which reset, and how many stay after it. */
export function describeAiConnectionSavedResetConfirmation(reset: AiConnectionSavedReset, count: number, t: Translate, presentation: CodevalancheTimePresentation) {
  const date = reset.expiresAt === null ? null : formatCodevalancheDate(reset.expiresAt * 1_000, presentation, { month: "short", year: false })
  return {
    title: date ? t("settings.aiConnections.savedResetConfirmTitle", { date }) : t("settings.aiConnections.savedResetConfirm") + "?",
    body: t("settings.aiConnections.savedResetConfirmBody", { count: Math.max(0, count - 1) }),
  }
}

const OUTCOME_MESSAGE: Readonly<Record<AiConnectionSavedResetOutcome, CodevalancheSettingsTranslationKey>> = {
  reset: "settings.aiConnections.savedResetDone",
  nothingToReset: "settings.aiConnections.savedResetNothing",
  noCredit: "settings.aiConnections.savedResetGone",
  alreadyRedeemed: "settings.aiConnections.savedResetAlreadyUsed",
  failed: "settings.aiConnections.savedResetFailed",
}
export function aiConnectionSavedResetMessage(outcome: AiConnectionSavedResetOutcome): CodevalancheSettingsTranslationKey {
  return OUTCOME_MESSAGE[outcome]
}

export const AI_CONNECTION_SAVED_RESET_CONSUME_PATH = codevalancheRoutePath("/api/codevalanche-desktop/usage/reset-credits/consume")

/**
 * Asks Codex, through the native route, to use one reset. A retry of the same
 * reset must pass the same key, so Codex never spends a second reset for it;
 * only a definite answer (any outcome) ends that key's life.
 */
export async function consumeAiConnectionSavedReset(fetchImpl: typeof fetch, creditId: string, idempotencyKey: string): Promise<AiConnectionSavedResetOutcome> {
  try {
    const response = await studioRequest(AI_CONNECTION_SAVED_RESET_CONSUME_PATH, {
      method: "POST", cache: "no-store", json: { creditId, idempotencyKey } satisfies UsageResetRequest,
      fetchImpl, timeoutMs: CODEVALANCHE_ROUTE_WRITE_TIMEOUT_MS, parse: "none",
    })
    const body = response.ok ? await response.response.json() : null
    const receipt = resetAnswer.safeParse(body)
    if (receipt.success) return receipt.data.outcome
    // A reset the last reading no longer lists is gone, as far as this page can tell.
    if (response.status === 404) return "noCredit"
    return "failed"
  } catch {
    return "failed"
  }
}

/** A version 4 UUID; `randomUUID` exists only on secure pages, `getRandomValues` everywhere. */
export function newAiConnectionSavedResetKey(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** One key per reset, reused until Codex gives a definite answer for it. */
export function createAiConnectionSavedResetKeys(newKey: () => string = newAiConnectionSavedResetKey) {
  const keys = new Map<string, string>()
  return {
    keyFor(creditId: string): string {
      const existing = keys.get(creditId)
      if (existing) return existing
      const key = newKey()
      keys.set(creditId, key)
      return key
    },
    settle(creditId: string, outcome: AiConnectionSavedResetOutcome): void {
      if (outcome !== "failed") keys.delete(creditId)
    },
  }
}
