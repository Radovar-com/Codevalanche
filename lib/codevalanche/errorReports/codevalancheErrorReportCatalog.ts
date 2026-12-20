/**
 * Opt-in error reports (Maintainer, 8 Nov 2026): the closed lists a report is
 * built from. A report never carries free text: every field is one of these
 * values, so nothing the person typed, no path, key, email or account id can
 * end up in it. Settings › Send feedback › "Help improve the app" (off by
 * default, no first-run question) is the only way to turn reports on.
 *
 * The same lists are enforced again by the shell route
 * (`native_route_error_reports.rs`) and by the Supabase function
 * (`supabase/error-reports/functions/codevalanche-error-reports/validation.mjs`).
 * Change all three together; `tests/error-reports/catalog-parity.test.mts`
 * keeps them equal.
 */
import { readCodevalancheAgentFailureSentenceKey, type CodevalancheAgentFailureClassKey } from "../../agent/codevalancheAgentErrorPresentation.ts"

export const CODEVALANCHE_ERROR_REPORT_CODES = [
  "AGENT_START_FAILED",
  "AGENT_RUN_FAILED",
  "PROVIDER_CONNECTION_LOST",
  "PROVIDER_SIGN_IN_REQUIRED",
  "PROVIDER_USAGE_LIMIT",
  "LOCAL_MODEL_UNREACHABLE",
  "UPDATE_CHECK_FAILED",
  "UPDATE_INSTALL_FAILED",
  "UPDATE_ROLLED_BACK",
  "MISSION_FAILED",
  "SCREEN_CRASHED",
  "APP_SCRIPT_ERROR",
  "APP_UNHANDLED_REJECTION",
  "UNKNOWN",
] as const

export const CODEVALANCHE_ERROR_REPORT_SCREENS = [
  "home",
  "new_task",
  "conversation",
  "projects",
  "missions",
  "tasks",
  "settings",
  "settings_ais",
  "updates",
  "sign_in",
  "other",
] as const

export const CODEVALANCHE_ERROR_REPORT_STEPS = [
  "start_app",
  "load_screen",
  "start_agent",
  "send_message",
  "receive_answer",
  "connect_ai",
  "sign_in",
  "check_update",
  "install_update",
  "run_mission",
  "other",
] as const

export const CODEVALANCHE_ERROR_REPORT_AI_KINDS = [
  "codex",
  "claude_code",
  "gemini",
  "local_model",
  "api_key",
  "none",
] as const

export type CodevalancheErrorReportCode = (typeof CODEVALANCHE_ERROR_REPORT_CODES)[number]
export type CodevalancheErrorReportScreen = (typeof CODEVALANCHE_ERROR_REPORT_SCREENS)[number]
export type CodevalancheErrorReportStep = (typeof CODEVALANCHE_ERROR_REPORT_STEPS)[number]
export type CodevalancheErrorReportAiKind = (typeof CODEVALANCHE_ERROR_REPORT_AI_KINDS)[number]

/** `windows`, `windows 11`, `macos 15`, `linux`: a family and at most a major number. */
export const CODEVALANCHE_ERROR_REPORT_OS_PATTERN = /^(windows|macos|linux)( [0-9]{1,2})?$/

export function isCodevalancheErrorReportCode(value: unknown): value is CodevalancheErrorReportCode {
  return typeof value === "string" && (CODEVALANCHE_ERROR_REPORT_CODES as readonly string[]).includes(value)
}
export function isCodevalancheErrorReportScreen(value: unknown): value is CodevalancheErrorReportScreen {
  return typeof value === "string" && (CODEVALANCHE_ERROR_REPORT_SCREENS as readonly string[]).includes(value)
}
export function isCodevalancheErrorReportStep(value: unknown): value is CodevalancheErrorReportStep {
  return typeof value === "string" && (CODEVALANCHE_ERROR_REPORT_STEPS as readonly string[]).includes(value)
}
export function isCodevalancheErrorReportAiKind(value: unknown): value is CodevalancheErrorReportAiKind {
  return typeof value === "string" && (CODEVALANCHE_ERROR_REPORT_AI_KINDS as readonly string[]).includes(value)
}

/**
 * The screen a studio path belongs to. The studio is one page whose views are
 * state, so most reports name their screen at the call site; a script error
 * caught globally uses the last screen a view announced, else this.
 */
export function codevalancheErrorReportScreenForPath(pathname: string | null | undefined): CodevalancheErrorReportScreen {
  const path = typeof pathname === "string" ? pathname.toLowerCase() : ""
  if (path.startsWith("/studio/settings")) return "settings"
  if (path.startsWith("/studio/quick-ask")) return "conversation"
  return "other"
}

/** The AI family of a provider or driver id, by its name only. */
export function codevalancheErrorReportAiKindFor(provider: string | null | undefined): CodevalancheErrorReportAiKind {
  const id = typeof provider === "string" ? provider.toLowerCase() : ""
  if (!id) return "none"
  if (id.includes("codex") || id === "openai-cli") return "codex"
  if (id.includes("claude")) return "claude_code"
  if (id.includes("gemini")) return "gemini"
  if (id.includes("lmstudio") || id.includes("lm-studio") || id.includes("ollama") || id.includes("local")) return "local_model"
  return "api_key"
}

const USAGE_LIMIT_SENTENCE_KEYS: ReadonlySet<CodevalancheAgentFailureClassKey> = new Set([
  "studio.runStatus.failureUsageLimit",
  "studio.runStatus.failureClaudeRateLimited",
  "studio.runStatus.failureRateLimited",
])
const SIGN_IN_SENTENCE_KEYS: ReadonlySet<CodevalancheAgentFailureClassKey> = new Set([
  "studio.runStatus.failureSignInRequired",
  "studio.runStatus.failureClaudeSignIn",
  "studio.runStatus.failureCodexSignIn",
  "studio.runStatus.failureGeminiSignedOut",
  "studio.runStatus.failureOpenAiKeyRejected",
  "studio.runStatus.failureConnectionApiKeyRequired",
])
const CONNECTION_SENTENCE_KEYS: ReadonlySet<CodevalancheAgentFailureClassKey> = new Set([
  "studio.runStatus.failureProviderUnavailable",
  "studio.runStatus.failureServiceUnreachable",
])

/**
 * The code for a failed agent run, read here on the computer: only the
 * resulting code is ever sent, never the words. A run that recorded its own
 * failure code (`failedReason`) is classed by that code's failure class, the
 * one the transcript shows; the English wording is read only when no code
 * was recorded (defect 4, 3 Dec 2026: "gemini_cli_authentication_required"
 * read as a plain run failure, "local_engine_model_load_timeout" as a lost
 * connection).
 */
export function classifyCodevalancheRunFailure(reason: string | null | undefined, started: boolean): CodevalancheErrorReportCode {
  const failed: CodevalancheErrorReportCode = started ? "AGENT_RUN_FAILED" : "AGENT_START_FAILED"
  const code = typeof reason === "string" ? reason.trim() : ""
  if (/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/u.test(code)) {
    const key = readCodevalancheAgentFailureSentenceKey(code)
    if (key && USAGE_LIMIT_SENTENCE_KEYS.has(key)) return "PROVIDER_USAGE_LIMIT"
    if (key && SIGN_IN_SENTENCE_KEYS.has(key)) return "PROVIDER_SIGN_IN_REQUIRED"
    if (key && CONNECTION_SENTENCE_KEYS.has(key)) return "PROVIDER_CONNECTION_LOST"
    if (key) return failed
  }
  const text = typeof reason === "string" ? reason.toLowerCase() : ""
  if (/usage.?limit|quota|rate.?limit|too many requests|insufficient.?credit|\b429\b/.test(text)) return "PROVIDER_USAGE_LIMIT"
  if (/sign.?in|log.?in|unauthori[sz]ed|not authenticated|auth(entication)? (required|failed|expired)|\b401\b|api key/.test(text)) return "PROVIDER_SIGN_IN_REQUIRED"
  if (/econn|enotfound|network|disconnect|connection (lost|closed|reset|refused)|timed? ?out|offline|socket/.test(text)) return "PROVIDER_CONNECTION_LOST"
  return failed
}
