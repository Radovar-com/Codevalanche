import { readFeedbackConfirmation } from "../../../../../lib/generated/contracts/feedback-receipt.ts"
import { codevalancheRouteFetch } from "../../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import type { CodevalancheSettingsTranslationKey } from "../../../../../lib/localization/codevalancheSettingsLocaleKeys.ts"
import { filterCodevalancheFeedbackText } from "../../../../../lib/codevalanche/accounts/codevalancheFeedbackSecretFilter.ts"
import { translateCodevalancheSettings as settingsT } from "../../../../../lib/localization/codevalancheSettingsLocalization.ts"
import { codevalancheRoutePath } from "../../../../../lib/generated/contracts/workspace-routes/index.ts"

/** What the account's feedback table stores: bug, idea or general, 1-4000 characters. */
export type CodevalancheAccountFeedbackCategory = "bug" | "idea" | "general"
const CODEVALANCHE_FEEDBACK_MAX_LENGTH = 4000

/** The form's detailed types, folded into the three the account service stores. */
export function toCodevalancheAccountFeedbackCategory(formCategory: string): CodevalancheAccountFeedbackCategory {
  if (formCategory === "feature_request") return "idea"
  if (formCategory === "something_else") return "general"
  return "bug"
}

/** Checked before anything is sent, so the person learns what to fix instead of facing a greyed-out button. */
export function checkCodevalancheFeedbackDraft(input: { readonly description: string; readonly consent: boolean }): CodevalancheSettingsTranslationKey | null {
  const typed = input.description.trim()
  if (!typed || typed.length > CODEVALANCHE_FEEDBACK_MAX_LENGTH) return "settings.feedback.descriptionLength"
  if (!input.consent) return "settings.feedback.confirmFirst"
  return null
}

export class CodevalancheFeedbackSendError extends Error {
  readonly status: number | undefined
  constructor(reason: string, status?: number) { super(reason); this.status = status }
}

/**
 * A signed-in account's feedback, sent to this app's own account route with the
 * desktop session cookie. The route forwards it to the account service under
 * the person's account; this text is the only content sent.
 */
export async function sendCodevalancheAccountFeedback(input: {
  readonly description: string
  readonly category: CodevalancheAccountFeedbackCategory
  readonly consent: boolean
}, fetcher: typeof fetch = codevalancheRouteFetch): Promise<void> {
  // Only text the person reviewed and confirmed leaves the device.
  if (input.consent !== true) throw new CodevalancheFeedbackSendError("feedback_consent_required")
  const description = filterCodevalancheFeedbackText(input.description, CODEVALANCHE_FEEDBACK_MAX_LENGTH)
  if (!description) throw new CodevalancheFeedbackSendError("invalid_fields", 400)
  let response: Response
  try {
    response = await fetcher(codevalancheRoutePath("/api/codevalanche/accounts/feedback"), {
      method: "POST", credentials: "same-origin", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15_000),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ description, category: input.category, consent: true }),
    })
  } catch {
    throw new CodevalancheFeedbackSendError("account_service_unavailable")
  }
  const receipt = readFeedbackConfirmation(await response.json().catch(() => null), response.ok)
  if (receipt.kind === "refused") throw new CodevalancheFeedbackSendError(receipt.reason, response.status)
  if (receipt.kind === "unavailable") throw new CodevalancheFeedbackSendError("account_service_unavailable", response.status)
  if (receipt.kind === "invalid") throw new CodevalancheFeedbackSendError("account_signal_unconfirmed")
}

/**
 * Plain words for every way a send can fail. Nothing is lost silently: each
 * answer says what happened and that the description is still in the form.
 */
export function codevalancheFeedbackFailureKey(error: unknown): CodevalancheSettingsTranslationKey {
  const status = (error as { status?: unknown } | null)?.status
  const reason = error instanceof Error ? error.message : ""
  const localFailureKeys = [
    "settings.feedback.notConfigured", "settings.feedback.confirmFirst", "settings.feedback.descriptionLength",
    "settings.feedback.serviceUnavailable", "settings.feedback.notConfirmed",
    "settings.feedback.rateLimited", "settings.feedback.notAccepted", "settings.feedback.accountRestricted",
  ] as const
  const localFailureKey = localFailureKeys.find(key => settingsT(key) === reason)
  if (localFailureKey) return localFailureKey
  if (status === 429 || reason === "rate_limited") return "settings.feedback.rateLimited"
  if (status === 401 || ["sign_in_required", "session_revoked", "account_session_expired", "account_context_changed", "account_signal_context_changed", "account_signal_refused"].includes(reason)) return "settings.feedback.contextSignInRequired"
  if (status === 403 && reason !== "origin_rejected") return "settings.feedback.accountRestricted"
  if (status === 400 || status === 413 || reason === "invalid_fields") return "settings.feedback.notAccepted"
  if (reason === "account_signal_unconfirmed") return "settings.feedback.notConfirmed"
  return "settings.feedback.serviceUnavailable"
}
