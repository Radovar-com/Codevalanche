import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { renderNeuralReplies } from "../../scripts/contracts/generate-neural-replies.mjs"
import { readTranscript, isEmptyTranscript } from "../../lib/generated/contracts/workspace-routes/neural-replies.ts"

const read = (file: string) => readFileSync(file, "utf8").replaceAll("\r", "")
const data = { ok: true, text: "words", detectedLanguage: "en", detectedLanguageConfidence: 0.75,
  noSpeechProbability: 0.3, avgLogprob: -0.5, engine: "example" }

test("transcription reads legacy text and the full reply for a live or finished clip", () => {
  assert.deepEqual(readTranscript(data), data)
  assert.equal(readTranscript({ ok: true, text: "earlier" })?.text, "earlier")
  assert.equal(readTranscript({ ok: true, text: "", detectedLanguage: null, engine: "example", processingMs: 120 })?.text, "")
})
test("transcription never accepts a warm-up, an error or contradictory success as a decoded clip", () => {
  for (const raw of [null, [], { ok: true, warm: true }, { ...data, text: [] }, { ...data, ok: 1 },
    { ...data, error: "failed" }, { ...data, errorCode: "failed" }, { ...data, code: "failed" }, { ...data, reason: "empty" }]) {
    assert.equal(readTranscript(raw), null)
  }
})
test("transcription preserves known words but drops unusable optional telemetry", () => {
  const clean = readTranscript({ ...data, detectedLanguage: 5, engine: false, noSpeechProbability: 2, avgLogprob: Infinity })
  assert.equal(clean?.text, data.text)
  assert.equal(clean?.detectedLanguage, null)
  assert.equal(clean?.detectedLanguageConfidence, null)
  assert.equal(clean?.engine, undefined)
  assert.equal(clean?.noSpeechProbability, null)
  assert.equal(clean?.avgLogprob, null)
  for (const v of ["0", Infinity, NaN, true]) assert.equal(readTranscript({ ...data, detectedLanguageConfidence: v })?.detectedLanguageConfidence, null)
})
test("only legacy empty speech without a transcript can signal a pause on refusal", () => {
  assert.equal(isEmptyTranscript({ ok: false, error: "No words", reason: "empty" }), true)
  assert.equal(isEmptyTranscript({ reason: "empty" }), true)
  for (const raw of [{ ...data, reason: "empty" }, { ok: "true", reason: "empty" }, { ok: false, reason: "cancelled" },
    { reason: "empty", text: "retained" }, null]) assert.equal(isEmptyTranscript(raw), false)
})
test("transcription generator catches changes to native success, silence and optional scores", () => {
  for (const [from, to] of [['text: transcript.text', 'text: transcript.engine'], ['text: String::new(), detected_language: None', 'text: target.label.clone(), detected_language: None'],
    ['avg_logprob: transcript.avg_logprob', 'avg_logprob: None'], ['reason: reason.map(str::to_owned)', 'reason: None']]) {
    assert.throws(() => renderNeuralReplies((file: string) => read(file).replace(from, to)))
  }
})
test("batch, live and timing probes all read the validated transcription", () => {
  const input = read("app/studio/_components/useCodevalancheComposerVoiceDictation.ts")
  assert.equal(input.match(/readTranscript\(raw\)/gu)?.length, 1)
  assert.equal(input.match(/await sendCodevalancheVoicePieces\(/gu)?.length, 3)
  assert.doesNotMatch(input, /response\.json\(\).* as /u)
  assert.match(input, /signal\?\.throwIfAborted\(\)\s+const response = await postCodevalancheVoiceTranscription/u)
})
