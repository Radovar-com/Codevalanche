import { codevalancheRouteFetchWithin } from "../../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { translateCodevalancheSettings as settingsT } from "../../../../../lib/localization/codevalancheSettingsLocalization.ts"
import { resolveFeedbackServiceOrigin } from "../../../../../lib/codevalanche/session/codevalancheServiceOrigin.ts"
import { filterCodevalancheFeedbackText } from "../../../../../lib/codevalanche/accounts/codevalancheFeedbackSecretFilter.ts"
import { CODEVALANCHE_SETTINGS_ERROR_CODE, CodevalancheSettingsError } from "../codevalancheSettingsErrors.ts"

// Match the send deadline of the same-origin feedback transport.
const fetchFeedback = codevalancheRouteFetchWithin(15_000)

export type CodevalancheFeedbackPlatform = "windows" | "macos" | "linux" | "web"

/**
 * R2-13: the platform the feedback really came from. Send used to report
 * "web" from the desktop app on every machine. Pure: the caller passes
 * `navigator` (or anything shaped like it); an unknown answer stays "web".
 */
export function resolveCodevalancheFeedbackPlatform(
  input: { readonly platform?: string | null; readonly userAgent?: string | null } | null | undefined,
): CodevalancheFeedbackPlatform {
  const probe = `${input?.platform || ""} ${input?.userAgent || ""}`
  if (/win/i.test(probe)) return "windows"
  if (/mac|iphone|ipad|ipod/i.test(probe)) return "macos"
  if (/linux|x11|cros/i.test(probe)) return "linux"
  return "web"
}

export async function submitCodevalancheFeedback(input: {
  origin: string | null
  description: string
  category: string
  consent: boolean
  platform: CodevalancheFeedbackPlatform
}, fetchLike: typeof fetch = fetchFeedback): Promise<string> {
  const origin = resolveFeedbackServiceOrigin(input.origin)
  if (!origin) throw new CodevalancheSettingsError(CODEVALANCHE_SETTINGS_ERROR_CODE.feedbackNotConfigured, settingsT("settings.feedback.notConfigured"))
  if (!input.consent) throw new CodevalancheSettingsError(CODEVALANCHE_SETTINGS_ERROR_CODE.feedbackConfirmFirst, settingsT("settings.feedback.confirmFirst"))
  const typed = input.description.trim()
  if (!typed || typed.length > 4000) throw new CodevalancheSettingsError(CODEVALANCHE_SETTINGS_ERROR_CODE.feedbackDescriptionLength, settingsT("settings.feedback.descriptionLength"))
  // S1: the secret filter runs before the text leaves the device.
  const description = filterCodevalancheFeedbackText(typed, 4000)
  const fields = { description, category: input.category, platform: input.platform, screen: "feedback" }
  const send = (body: Record<string, unknown>) => fetchLike(`${origin}/api/codevalanche/accounts/feedback`, {
    method: "POST", credentials: "omit", redirect: "error",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
  // S1 step 2 (CV-027): the person's confirmation travels with the text, and
  // the server refuses feedback without it. A hosted server from before S1
  // refuses the unknown key instead (`invalid_fields`); only then is the same
  // text sent once more in the shape that server knows. Consent was already
  // checked above, so the fallback never sends anything unconfirmed.
  let result = await send({ ...fields, consent: true })
  if (result.status === 400 && await refusedUnknownKey(result)) result = await send(fields)
  if (!result.ok) {
    // A refusal the service can name keeps its own sentence; only a failure nobody can name reads "unavailable".
    const code = result.status === 429 ? CODEVALANCHE_SETTINGS_ERROR_CODE.feedbackRateLimited
      : result.status === 400 || result.status === 413 ? CODEVALANCHE_SETTINGS_ERROR_CODE.feedbackNotAccepted
        : result.status === 403 ? CODEVALANCHE_SETTINGS_ERROR_CODE.feedbackAccountRestricted : CODEVALANCHE_SETTINGS_ERROR_CODE.feedbackServiceUnavailable
    throw new CodevalancheSettingsError(code, settingsT(result.status === 429 ? "settings.feedback.rateLimited"
      : result.status === 400 || result.status === 413 ? "settings.feedback.notAccepted"
        : result.status === 403 ? "settings.feedback.accountRestricted" : "settings.feedback.serviceUnavailable"))
  }
  const body: unknown = await result.json().catch(() => null)
  if (!isFeedbackReply(body) || body.ok !== true || typeof body.id !== "string" || !body.id.trim() ||
      body.reason != null || body.error != null || (body.delivery != null && body.delivery !== "confirmed")) throw new CodevalancheSettingsError(CODEVALANCHE_SETTINGS_ERROR_CODE.feedbackNotConfirmed, settingsT("settings.feedback.notConfirmed"))
  return body.id
}

// This hosted endpoint confirms an anonymous submission with an id. A desktop account receipt is different.
function isFeedbackReply(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

async function refusedUnknownKey(response: Response): Promise<boolean> {
  try {
    const body: unknown = await response.clone().json()
    return isFeedbackReply(body) && body.reason === "invalid_fields" && (body.ok === undefined || body.ok === false) &&
      body.id == null && body.delivery == null && (body.error == null || body.error === body.reason)
  } catch {
    return false
  }
}
