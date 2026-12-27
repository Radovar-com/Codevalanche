import assert from "node:assert/strict"
import test from "node:test"
import {
  readCodevalancheVoiceMostProbableLanguage as best,
  readCodevalancheVoiceTranscriptionReply as read,
} from "../../lib/codevalanche/voice/codevalancheVoiceOpenAiCompatibleTranscriber.ts"

const result = (text, detectedLanguage = null, detectedLanguageConfidence = null) =>
  ({ text, detectedLanguage, detectedLanguageConfidence })

test("transcription requires an object with nonblank string text", () => {
  for (const body of [null, 1, "x", [], [{ text: "x" }], {}, { text: [] }, { text: 1 }, { text: "\ufeff \r\n" }]) {
    assert.equal(read(body, true), null)
  }
  assert.deepEqual(read({ text: "x", language: 17, segments: [null] }, false), result("x"))
})

test("transcription rejects unpaired surrogates in text", () => {
  for (const text of ["x\ud800", "\udfff", "\ud800x\udfff"]) {
    assert.equal(read({ text, language: "ro" }, true), null)
  }
})

test("transcription preserves usable text if optional language is invalid", () => {
  assert.deepEqual(read({ text: "x", language: "\udfff" }, false), result("x"))
  assert.deepEqual(read({ text: "x", language: "\ud800", language_probabilities: { ro: 0 } }, true), result("x", "ro", 0))
})

test("transcription preserves valid scalar pairs and leaves line joining to the client", () => {
  const text = "🚀\r\n e\u0301"
  assert.deepEqual(read({ text, language: "🚀" }, false), result(text, "🚀"))
})

test("plain replies ignore probabilities and verbose replies prefer a subtag", () => {
  const body = { text: "x", language: "romanian", language_probabilities: { en: 0.1, ron: 0.7 } }
  assert.deepEqual(read(body, false), result("x", "romanian"))
  assert.deepEqual(read(body, true), result("x", "ron", 0.7))
})

test("invalid probability entries do not hide a valid neighbor", () => {
  const probabilities = { a: 2, abcd: 2, AA: 2, "ab\n": 2, "aș": 2, en: "1", de: false, it: Infinity, fr: NaN, ro: 0 }
  assert.equal(best(probabilities), "ro")
  assert.deepEqual(read({ text: "x", language_probabilities: probabilities }, true), result("x", "ro", 0))
})

test("transcription keeps fallback language when no probability is readable", () => {
  for (const probabilities of [[], null, false, "ro", { a: 1 }, { en: -1 }, { ro: null }]) {
    assert.equal(best(probabilities), null)
    assert.deepEqual(read({ text: "x", language: "ro", language_probabilities: probabilities }, true), result("x", "ro"))
  }
})

test("verbose transcription follows the native strict maximum above minus one", () => {
  for (const score of [-0.5, 0, 0.5, 1, 1.5]) {
    const body = { text: "x", language_probabilities: { ro: score, en: score } }
    assert.deepEqual(read(body, true), result("x", "ro", score))
  }
})

test("duplicate keys keep their first position and take their last value", () => {
  const body = JSON.parse('{"text":"a","text":"x","language_probabilities":{"ron":0,"en":1,"ron":1,"it":1e400}}')
  assert.deepEqual(read(body, true), result("x", "ron", 1))
})
