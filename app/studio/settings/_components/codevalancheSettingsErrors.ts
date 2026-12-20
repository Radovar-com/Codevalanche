/**
 * Typed domain error for Studio Settings flows so catches inspect `.code`
 * instead of comparing `.message` text.
 */
export const CODEVALANCHE_SETTINGS_ERROR_CODE = {
  acpRegistryRequestFailed: "acp_registry_request_failed",
  limitsUsageRequestFailed: "limits_usage_request_failed",
  supabaseRequestFailed: "supabase_request_failed",
  supabaseSignInOpenFailed: "supabase_sign_in_open_failed",
  supabaseSignInFailed: "supabase_sign_in_failed",
  supabaseSignInTimedOut: "supabase_sign_in_timed_out",
  vercelStateRequestFailed: "vercel_state_request_failed",
  vercelActionFailed: "vercel_action_failed",
  secretCustodyUnavailable: "secret_custody_unavailable",
  claudeSwitchSignOutUnverified: "claude_switch_sign_out_unverified",
  claudeSwitchSignInFailed: "claude_switch_sign_in_failed",
  claudeSwitchPending: "claude_switch_pending",
  claudeAuthRefreshFailed: "claude_auth_refresh_failed",
  feedbackNotConfigured: "feedback_not_configured",
  feedbackConfirmFirst: "feedback_confirm_first",
  feedbackDescriptionLength: "feedback_description_length",
  feedbackRateLimited: "feedback_rate_limited",
  feedbackNotAccepted: "feedback_not_accepted",
  feedbackAccountRestricted: "feedback_account_restricted",
  feedbackServiceUnavailable: "feedback_service_unavailable",
  feedbackNotConfirmed: "feedback_not_confirmed",
} as const

export class CodevalancheSettingsError extends Error {
  readonly code: string

  constructor(code: string, message: string = code) {
    super(message)
    this.name = "CodevalancheSettingsError"
    this.code = code
  }
}

export function isCodevalancheSettingsError(
  error: unknown,
  code?: string,
): error is CodevalancheSettingsError {
  // By name and code, not instanceof: a second copy of this module in another bundle chunk makes instanceof false.
  return error instanceof Error && error.name === "CodevalancheSettingsError" && typeof (error as { code?: unknown }).code === "string"
    && (code === undefined || (error as { code?: unknown }).code === code)
}

export async function noticesFailureKey(response: Response) {
  if (response.status === 404) {
    const body = await response.json().catch(() => null)
    if (body?.error === "third_party_notices_unavailable") return "settings.about.thirdPartyNoticesUnavailable" as const
  }
  return "settings.about.thirdPartyNoticesReadFailed" as const
}
