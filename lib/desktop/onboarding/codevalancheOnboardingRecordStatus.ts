import { translateCodevalancheStudio as studioT, type CodevalancheStudioLocaleKey } from "../../localization/codevalancheStudioLocalization.ts"

/**
 * What to say — and what NOT to say — when the onboarding record cannot be
 * read or written.
 *
 * THE BUG THIS FIXES WAS FOUND BY RUNNING THE APP. On a machine whose Desktop
 * settings file has never been written — which is precisely a first run, the
 * exact audience this feature exists for — the Setup Guide showed
 * `settings_file_missing` in a warning banner. Two things wrong with that, and
 * the second is the serious one:
 *
 *   1. it is a code, not a sentence, and the reader is not a developer;
 *   2. it is not a failure. A settings file nobody has written yet is the
 *      normal state of a new install. Alarming about it on the one screen whose
 *      job is to make a first run feel calm is exactly backwards.
 *
 * So absence and unreadability are separated here. Absence is silent. Anything
 * else gets a sentence that says what happened AND that the live checks below
 * are unaffected — because they are: they read the machine, not the file.
 */

/**
 * Codes that mean "no settings file has been written yet", which every new
 * install reports and no install should be warned about.
 */
const CODEVALANCHE_ONBOARDING_RECORD_ABSENT_CODES: ReadonlySet<string> = new Set([
  "settings_file_missing",
  "codevalanche_desktop_settings_path_unavailable",
])

/** Known read codes also cover older callers that have not passed an operation. */
const CODEVALANCHE_ONBOARDING_RECORD_READ_ERRORS: ReadonlySet<string> = new Set([
  "settings_unavailable", "settings_file_read_failed", "invalid_settings_file",
  "invalid_codevalanche_desktop_settings_shape", "request_failed", "fetch_failed",
])

export function isCodevalancheOnboardingRecordAbsentRatherThanBroken(
  error: string | null | undefined,
): boolean {
  return typeof error === "string" && CODEVALANCHE_ONBOARDING_RECORD_ABSENT_CODES.has(error.trim())
}

/**
 * `null` means say nothing. A code this build does not recognise is still
 * reported — carrying its own text, because an unexplained failure the user can
 * quote to support beats a silence they cannot.
 */
export function describeCodevalancheOnboardingRecordStatus(
  error: string | null | undefined,
  translate: (key: CodevalancheStudioLocaleKey) => string = studioT,
  operation: "read" | "write" = "write",
): string | null {
  if (!error || !error.trim()) return null
  const code = error.trim()
  if (CODEVALANCHE_ONBOARDING_RECORD_ABSENT_CODES.has(code)) return null
  const readFailure = operation === "read" || CODEVALANCHE_ONBOARDING_RECORD_READ_ERRORS.has(code)
  const message = translate(readFailure
    ? "studio.remaining.onboarding.settingsReadFailed"
    : "studio.remaining.onboarding.recordSaveFailed")
  return `${message}${CODEVALANCHE_ONBOARDING_RECORD_READ_ERRORS.has(code) ? "" : ` (${code})`} ${translate("studio.onboarding.checksStillLive")}`
}
