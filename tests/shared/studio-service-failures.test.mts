import assert from "node:assert/strict"
import test from "node:test"
import { mutateConversation } from "../../app/studio/_components/codevalancheStudioConversationData.ts"
import {
  createCodevalancheStudioRequestError,
  describeCodevalancheStudioRequestFailure,
  presentCodevalancheStudioFailure,
} from "../../app/studio/_components/codevalancheStudioFailureMessage.ts"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../../lib/localization/codevalancheLocaleCatalog.ts"
import { loadCodevalancheLocaleBundle } from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"
import { createCodevalancheTranslator } from "../../lib/localization/codevalancheLocaleMessages.ts"
import {
  translateCodevalancheStudio as studioT,
  translateCodevalancheStudioDisplayMessage as visible,
} from "../../lib/localization/codevalancheStudioLocalization.ts"

const cases = [
  [404, { errorCode: "conversation_not_found", error: "Conversation not found." }, "studio.failure.conversationGone"],
  [400, { errorCode: "network_folder_unsupported", error: "network_folder_unsupported" }, "studio.failure.networkFolder"],
  [409, { error: "session_changed" }, "studio.failure.sessionChanged"],
  [504, { error: "native_request_timeout" }, "studio.failure.appBusy"],
  [503, { error: "native_route_unavailable", reason: "fixture-private" }, "studio.failure.serviceUnavailable"],
  [413, { error: "request_body_too_large" }, "studio.failure.requestTooLarge"],
] as const

for (const [status, payload, key] of cases) {
  test(`conversation PATCH ${status} keeps its remedy when the menu replaces generic failures`, async t => {
    const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ ok: false, ...payload }, { status }))
    const cause = await mutateConversation({
      workspaceId: "project", conversationId: "task", body: { title: "Test" },
    }).catch((error: unknown) => error)
    assert.ok(cause instanceof Error)
    const notice = presentCodevalancheStudioFailure(cause, studioT("studio.conversation.renameFailed"), { replaceOwnSentence: true })
    assert.equal(visible(notice), studioT(key))
    assert.equal(fetch.mock.callCount(), 1)
  })
}

test("the Studio request and display paths agree in every shipped language", async () => {
  const english = createCodevalancheTranslator("en")
  for (const locale of CODEVALANCHE_UI_LOCALE_TAGS) {
    await loadCodevalancheLocaleBundle(locale)
    const translator = createCodevalancheTranslator(locale)
    const fallback = translator.t("studio.conversation.forkFailed")
    for (const [, payload, key] of cases) {
      const expected = translator.t(key)
      assert.ok(expected && expected !== key && expected !== fallback)
      if (locale !== "en") assert.notEqual(expected, english.t(key))
      const error = createCodevalancheStudioRequestError(payload, fallback, translator.t)
      assert.equal(error.message, expected, locale)
      const notice = presentCodevalancheStudioFailure(error, fallback, { replaceOwnSentence: true })
      assert.equal(visible(notice, translator), expected, locale)
      assert.doesNotMatch(expected, /fixture-private|[a-z]_[a-z]/u)
    }
  }
})

test("only exact known codes supply advice, and private details never fill in a known reason", () => {
  const fallback = studioT("studio.conversation.renameFailed")
  // A code the service map knows gives its own translated sentence, by code alone.
  const known = {
    internal_error: "studio.failure.actionFailed",
    command_id_invalid: "studio.failure.actionFailed",
    companion_run_start_run_id_missing: "studio.failure.actionFailed",
    archive_deletions_stale: "studio.failure.actionFailed",
    missions_pass_panicked: "studio.failure.actionFailed",
    desktop_session_unavailable: "studio.failure.desktopUnreachable",
    upstream_unreachable: "studio.failure.desktopUnreachable",
    route_not_found: "studio.failure.actionUnsupported",
  } as const
  for (const [code, key] of Object.entries(known)) {
    assert.equal(describeCodevalancheStudioRequestFailure({ error: code }, fallback).sentence, studioT(key), code)
  }
  // A near spelling of a known code is not that code: the caller's fallback stands.
  for (const code of ["other_session_changed", "native_route_unavailable_extra", "internal_error_extra"]) {
    assert.equal(describeCodevalancheStudioRequestFailure({ error: code }, fallback).sentence, fallback, code)
  }
  const sessionChanged = createCodevalancheStudioRequestError({ code: "session_changed", error: "fixture-private text" }, fallback)
  assert.equal(sessionChanged.message, studioT("studio.failure.sessionChanged"))
  const unknown = createCodevalancheStudioRequestError({ error: "unknown_code" }, studioT("studio.conversation.updateFailed"))
  assert.equal(visible(presentCodevalancheStudioFailure(unknown, fallback, { replaceOwnSentence: true })), fallback)
})

test("a local transport timeout also survives the menu catch", () => {
  const cause = Object.assign(new Error("fixture-private"), { code: "native_request_timeout" })
  const notice = presentCodevalancheStudioFailure(cause, studioT("studio.conversation.renameFailed"), { replaceOwnSentence: true })
  assert.equal(visible(notice), studioT("studio.failure.appBusy"))
})
