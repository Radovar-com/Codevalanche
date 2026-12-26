// n10_reguli (poarta finală, 15 Nov 2026, REGULI-MAINTAINER-ACOPERIRE row 17). Maintainer's rule: the
// dictation language stays "Automat" (11 Nov: "voice/dictation language = Auto; no per-language
// hardcoding"; 9 Nov: "of course Auto"). Nothing picked is Auto whatever the app's language is,
// the engine is asked to detect, and no dictation path carries one language of its own.
// The Rust twin is `n10_maintainer_rules_reguli_tests.rs` in src-tauri.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import {
  CODEVALANCHE_VOICE_DEFAULT_DICTATION_LANGUAGE, CODEVALANCHE_VOICE_DICTATION_LANGUAGE_AUTO, CODEVALANCHE_VOICE_DICTATION_LANGUAGES,
  parseCodevalancheVoiceDictationLanguage, resolveCodevalancheVoiceDictationLanguageChoice, resolveCodevalancheVoiceDictationLanguageTag,
} from "../../lib/codevalanche/voice/codevalancheVoiceTranscriptionContract.ts"
import { transcribeWithCodevalancheVoiceOpenAiCompatible } from "../../lib/codevalanche/voice/codevalancheVoiceOpenAiCompatibleTranscriber.ts"
import {
  createDefaultCodevalancheDesktopVoiceSettings, normalizeCodevalancheDesktopVoiceSettings,
} from "../../lib/desktop/voice/codevalancheDesktopVoiceSettings.ts"
import { ROOT, shippedText, sourceFiles } from "./_n10RegulScan.mts"
// The 18 interface languages: the choice is the same under every one of them.
const UI_TAGS = ["ar", "de", "en", "es", "fr", "hi", "id", "it", "ja", "ko", "pt-BR", "ro", "ru", "ta", "tr", "vi", "zh-Hans", "zh-Hant"]

test("n10_reguli: nimic ales înseamnă Automat, la fel în toate cele 18 limbi ale aplicației", () => {
  assert.equal(CODEVALANCHE_VOICE_DICTATION_LANGUAGE_AUTO, "auto")
  assert.equal(CODEVALANCHE_VOICE_DEFAULT_DICTATION_LANGUAGE, "auto")
  assert.equal(createDefaultCodevalancheDesktopVoiceSettings().dictationLanguage, "auto")
  for (const stored of [undefined, null, "", "  ", "xx", "ro-RO", "EN"]) {
    assert.equal(parseCodevalancheVoiceDictationLanguage(stored), "auto", `${String(stored)} reads as Automat`)
    assert.equal(resolveCodevalancheVoiceDictationLanguageChoice(stored), "auto")
  }
  for (const raw of [{}, { dictationLanguage: "" }, { dictationLanguage: "xx" }, { dictationLanguage: 7 }]) {
    assert.equal(normalizeCodevalancheDesktopVoiceSettings(raw).dictationLanguage, "auto", JSON.stringify(raw))
  }
  // The choice takes only what was stored: the app's language has no way in.
  assert.equal(resolveCodevalancheVoiceDictationLanguageChoice.length, 1)
  for (const tag of UI_TAGS) {
    const settings = normalizeCodevalancheDesktopVoiceSettings({ locale: tag, language: tag, uiLanguage: tag })
    assert.equal(settings.dictationLanguage, "auto", `interface in ${tag}`)
  }
  assert.equal(resolveCodevalancheVoiceDictationLanguageTag("auto"), null, "Automat sends no language")
  // A language the person picked is theirs, and every offered one stays pickable.
  assert.equal(normalizeCodevalancheDesktopVoiceSettings({ dictationLanguage: "ro", dictationLanguageChosen: true }).dictationLanguage, "ro")
  assert.equal(CODEVALANCHE_VOICE_DICTATION_LANGUAGES.length, 17)
  for (const { value } of CODEVALANCHE_VOICE_DICTATION_LANGUAGES) assert.equal(parseCodevalancheVoiceDictationLanguage(value), value)
})

test("n10_reguli: cu Automat, motorul local e rugat să detecteze, iar unul găzduit nu primește nicio limbă", async () => {
  const sent = async (baseUrl: string, languageTag: string | null) => {
    let form: FormData | null = null
    await transcribeWithCodevalancheVoiceOpenAiCompatible(
      { baseUrl, model: "whisper", apiKey: baseUrl.startsWith("https") ? "k" : null, label: "dictation" },
      { clip: { wav: new Uint8Array(44) }, languageTag } as never,
      (async (_url: string, init: { body: FormData }) => { form = init.body; return new Response(JSON.stringify({ text: "gata" }), { headers: { "content-type": "application/json" } }) }) as never,
    )
    return (form as FormData | null)?.get("language") ?? null
  }
  assert.equal(await sent("http://127.0.0.1:41000/v1", null), "auto")
  assert.equal(await sent("https://api.groq.com/openai/v1", null), null)
  assert.equal(await sent("http://127.0.0.1:41000/v1", "ro-RO"), "ro", "only a picked language is ever sent")
})

// Every place a dictation request or the speech engine's command line names a language. A literal
// language here would make dictation hear one language whatever was said.
const PINNED = [
  /append\(\s*["']language["']\s*,\s*["']([a-z]{2,3}(?:-[A-Za-z]{2,4})?)["']/g,
  /["']--language["']\s*,\s*["']([a-z]{2,3}(?:-[A-Za-z]{2,4})?)["']/g,
  /"--language"\.into\(\),\s*"([a-z]{2,3})"\.into\(\)/g,
  /field\(\s*"language"\s*,\s*"([a-z]{2,3})"\s*\)/g,
  /language_tag:\s*Some\("([a-z]{2,3})"/g,
  /languageTag:\s*["']([a-z]{2,3}(?:-[A-Za-z]{2,4})?)["']/g,
  /dictationLanguage:\s*["']([a-z]{2,3}(?:-[A-Za-z]{2,4})?)["']/g,
]
// The only one: the engine's start-up proof decodes a synthetic 220 Hz tone to show the device
// computes at all. No one speaks in it, so its language is not a dictation language. (The TS twin,
// codevalancheVoiceEnginePath.ts, was dead code and went with the 17 Dec cleanup; the proof is Rust.)
const ENGINE_PROOF = new Set([
  "desktop/native/rust/codevalanche-conversations/src/voice/process_path.rs:en",
])
const DIRS = ["lib/codevalanche/voice", "lib/desktop/voice", "app", "components", "desktop/native/rust/codevalanche-voice/src",
  "desktop/native/rust/codevalanche-conversations/src/voice", "desktop/domains/settings/src"]

test("n10_reguli: nicio cale de dictare nu are o limbă scrisă în cod", () => {
  const found: string[] = [], proofs = new Set<string>()
  for (const dir of DIRS) {
    for (const path of sourceFiles(dir, /\.(ts|tsx|mts|rs)$/)) {
      const text = shippedText(path)
      for (const pattern of PINNED) for (const match of text.matchAll(pattern)) {
        const key = `${path}:${match[1]}`
        if (ENGINE_PROOF.has(key)) proofs.add(key)
        else found.push(`${key} → ${match[0]}`)
      }
    }
  }
  assert.deepEqual(found, [], "a dictation path names one language")
  assert.deepEqual([...proofs].sort(), [...ENGINE_PROOF].sort(), "the scan reaches the proof, so it reads these files")
  for (const key of ENGINE_PROOF) {
    const [path] = key.split(":")
    assert.match(readFileSync(new URL(path, ROOT), "utf8"), /proof/i, `${path} is the engine's proof, not dictation`)
  }
})
