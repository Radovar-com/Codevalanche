import assert from "node:assert/strict"
import test from "node:test"
import { localizeCodevalancheFailure, readCodevalancheServiceFailureKey } from "../../lib/localization/codevalancheLocalizedFailure.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_RO } from "../../lib/localization/bundles/roStudio.ts"

// Codes Rust answers with that a person can only meet as a failure: each one reads as a sentence by code.
const expected = {
  desktop_session_unavailable: "studio.failure.desktopUnreachable",
  upstream_unreachable: "studio.failure.desktopUnreachable",
  route_not_found: "studio.failure.actionUnsupported",
  internal_error: "studio.failure.actionFailed",
  command_id_invalid: "studio.failure.actionFailed",
  companion_run_start_run_id_missing: "studio.failure.actionFailed",
  watch_request_invalid: "studio.failure.actionFailed",
  archive_deletions_stale: "studio.failure.actionFailed",
  missions_pass_panicked: "studio.failure.actionFailed",
} as const

test("bridge and service codes choose a translated sentence, never the code", () => {
  const ro = (key: string) => (CODEVALANCHE_STUDIO_MESSAGES_RO as Record<string, string>)[key] ?? key
  for (const [code, key] of Object.entries(expected)) {
    assert.equal(readCodevalancheServiceFailureKey(code), key, code)
    const sentence = localizeCodevalancheFailure({ ok: false, error: code }, "fallback", ro as never)
    assert.equal(sentence, CODEVALANCHE_STUDIO_MESSAGES_RO[key as keyof typeof CODEVALANCHE_STUDIO_MESSAGES_RO], code)
    assert.ok(!sentence.includes(code), code)
  }
})
