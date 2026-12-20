import type { CodevalancheSettingsTranslationKey } from "../localization/codevalancheSettingsLocaleKeys.ts"

/**
 * The sentence a person reads when the Codex auth route refuses, chosen by the
 * route's CODE (`error`), in the reader's language.
 *
 * The route also answers an English `message` ("Could not sign out of Codex.").
 * Until 27 Nov 2026 the Settings dialog showed that sentence as it was, so the
 * refusal read in English whatever language the person had chosen. The message
 * stays in the route's answer for logs and tests; it is no longer shown.
 *
 * Only the refusals a person can do something about have their own sentence.
 * Every other code (a malformed request, an unsupported action) is the plain
 * "Could not update Codex sign-in." line the dialog already has: `null` here.
 *
 * The codes are pinned to the Rust route by
 * `tests/settings/codevalanche-codex-auth-failure-copy.test.mts`.
 */
export const CODEVALANCHE_CODEX_AUTH_FAILURE_KEYS = Object.freeze({
  codex_bundled_runtime_unavailable: "settings.dialog.codexAuthRuntimeUnavailable",
  codevalanche_desktop_secret_authority_stale: "settings.dialog.codexAuthCredentialsChanged",
  codex_logout_failed: "settings.dialog.codexAuthSignOutFailed",
} as const satisfies Readonly<Record<string, CodevalancheSettingsTranslationKey>>)

export function codevalancheCodexAuthFailureKey(code: unknown): CodevalancheSettingsTranslationKey | null {
  return typeof code === "string" && Object.hasOwn(CODEVALANCHE_CODEX_AUTH_FAILURE_KEYS, code)
    ? CODEVALANCHE_CODEX_AUTH_FAILURE_KEYS[code as keyof typeof CODEVALANCHE_CODEX_AUTH_FAILURE_KEYS]
    : null
}
