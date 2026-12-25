import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { readCodevalancheAgentFailureSentenceKey } from "../../lib/agent/codevalancheAgentErrorPresentation.ts"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../../lib/localization/codevalancheLocaleCatalog.ts"
import { loadCodevalancheLocaleBundle } from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"
import { createCodevalancheTranslator } from "../../lib/localization/codevalancheLocaleMessages.ts"
import { localizeCodevalancheRunStatusBody } from "../../lib/localization/codevalancheRunStatusCopy.ts"

test("the local body limit explains image handoff in every Studio locale", async () => {
  const key = "studio.runStatus.failureLocalRequestTooLarge"
  const sentence = "This request exceeded the local 8 MiB limit. Your chat and files are saved. Send a new message here to continue with recent text and file paths for earlier images. Attach any image you want the model to see again."
  assert.equal(readCodevalancheAgentFailureSentenceKey("local_engine_request_too_large"), key)
  assert.notEqual(readCodevalancheAgentFailureSentenceKey("context_window_exceeded"), key)
  for (const tag of CODEVALANCHE_UI_LOCALE_TAGS) {
    const bundle = await loadCodevalancheLocaleBundle(tag)
    const translated = bundle?.messages[key]
    assert.equal(typeof translated, "string", tag)
    if (tag !== "en") assert.notEqual(translated, sentence, tag)
    const prefix = "A partial answer\n\n"
    assert.equal(localizeCodevalancheRunStatusBody(prefix + sentence, createCodevalancheTranslator(tag)), prefix + translated, tag)
  }
})
