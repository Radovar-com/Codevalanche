import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

// The two runtime codes that had no class (failure_classes.rs) read as a sentence by code, never raw.
const CASES = [
  ["claude_result_commit_incomplete", "studio.runStatus.failureRunRecord", "src/actors/claude_records.rs"],
  ["native_default_codex_settings_linked", "studio.runStatus.failureCodexSettingsLinked", "../codevalanche-ai-connections/src/feed/default_run.rs"],
  ["native_default_claude_settings_linked", "studio.runStatus.failureClaudeSettingsLinked", "../codevalanche-ai-connections/src/feed/default_run.rs"],
  ["verifier_read_only_unavailable", "studio.runStatus.failureVerifierReadOnly", "src/runtime/native_plans.rs"],
] as const

test("the runtime's commit-incomplete and verifier codes read as a sentence in every locale", async () => {
  await import("../helpers/codevalancheLocalizationTestBundles.mts")
  const { CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES, describeCodevalancheAgentFailure, readCodevalancheAgentFailureClassKey, readCodevalancheAgentFailureSentenceKey } =
    await import("../../lib/agent/codevalancheAgentErrorPresentation.ts")
  const { createCodevalancheTranslator } = await import("../../lib/localization/codevalancheLocaleMessages.ts")
  const locales = ["ar", "de", "en", "es", "fr", "hi", "id", "it", "ja", "ko", "pt-BR", "ro", "ru", "ta", "tr", "vi", "zh-Hans", "zh-Hant"] as const
  for (const [code, key, source] of CASES) {
    const rust = readFileSync(new URL(`../../desktop/native/rust/codevalanche-agent-runtime/${source}`, import.meta.url), "utf8")
    assert.ok(rust.includes(`"${code}"`), `${source} still raises ${code}`)
    assert.equal(readCodevalancheAgentFailureSentenceKey(code), key)
    const english = CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES[key]
    assert.equal(readCodevalancheAgentFailureClassKey(code), key)
    // The details keep the code in brackets after the sentence, for a bug report to quote.
    assert.equal(describeCodevalancheAgentFailure(code, null), `${english} (${code})`)
    const seen = new Set<string>()
    for (const locale of locales) {
      const translator = createCodevalancheTranslator(locale as never)
      const sentence = translator.t(key)
      assert.ok(sentence && !sentence.includes("studio.") && !sentence.includes(code), `${locale}: ${sentence}`)
      if (locale !== "en") assert.notEqual(sentence, english, `${locale} is translated`)
      seen.add(sentence)
    }
    assert.equal(seen.size, locales.length, key)
  }
})
