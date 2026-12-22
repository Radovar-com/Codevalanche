/**
 * A run that ends without an answer leaves one English sentence in its
 * transcript (`transcript.rs` `unanswered_failure`). The bytes stay English
 * on disk on purpose; every reader -- this PC's chat and a paired PC reading
 * the same conversation -- gets them in its own language. Measured 22 Dec
 * 2026: "The run ended without producing an answer. Try again." showed in
 * English in a Romanian interface, on both PCs.
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import test from "node:test"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../../lib/localization/codevalancheLocaleCatalog.ts"
import { loadCodevalancheLocaleBundle } from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"
import { createCodevalancheTranslator } from "../../lib/localization/codevalancheLocaleMessages.ts"
import { localizeCodevalancheRunStatusBody } from "../../lib/localization/codevalancheRunStatusCopy.ts"

const TRANSCRIPT_RS = new URL("../../desktop/native/rust/codevalanche-agent-runtime/src/runtime/transcript.rs", import.meta.url)

/** Every `..._SENTENCE` constant the transcript writer can put alone in a body. */
function rustTranscriptSentences(): Map<string, string> {
  const source = fs.readFileSync(TRANSCRIPT_RS, "utf8")
  const sentences = new Map<string, string>()
  for (const match of source.matchAll(/const ([A-Z_]+_SENTENCE): &str =\s*"((?:[^"\\]|\\.)*)";/gu)) {
    sentences.set(match[1]!, JSON.parse(`"${match[2]!}"`) as string)
  }
  return sentences
}

test("every sentence the transcript writer leaves alone reads in the reader's language, in all 17 locales", async () => {
  const sentences = rustTranscriptSentences()
  for (const name of ["UNANSWERED_SENTENCE", "LOCAL_ENGINE_NOT_STARTED_SENTENCE", "LOCAL_ENGINE_REFUSED_SENTENCE", "MODEL_NOT_OFFERED_SENTENCE"]) {
    assert.ok(sentences.has(name), `${name} is still written by transcript.rs`)
  }
  assert.ok(sentences.size >= 9, "the parser found the transcript sentences")
  for (const locale of CODEVALANCHE_UI_LOCALE_TAGS) {
    await loadCodevalancheLocaleBundle(locale)
    const translator = createCodevalancheTranslator(locale)
    for (const [name, sentence] of sentences) {
      const shown = localizeCodevalancheRunStatusBody(sentence, translator)
      if (locale === "en") {
        assert.equal(shown, sentence, `${name} keeps its exact English bytes`)
        continue
      }
      assert.notEqual(shown, sentence, `${locale}: ${name} is still English`)
      assert.ok(shown.trim().length > 0, `${locale}: ${name}`)
    }
  }
})

test("the no-answer sentence is reworded only as a whole line, never inside a model's prose", async () => {
  await loadCodevalancheLocaleBundle("ro")
  const translator = createCodevalancheTranslator("ro")
  const english = "The run ended without producing an answer. Try again."
  assert.equal(localizeCodevalancheRunStatusBody(english, translator), translator.t("studio.runStatus.failureUnanswered"))
  const prose = `I quoted it: ${english}`
  assert.equal(localizeCodevalancheRunStatusBody(prose, translator), prose)
  const fenced = "```\n" + english + "\n```"
  assert.equal(localizeCodevalancheRunStatusBody(fenced, translator), fenced)
})
