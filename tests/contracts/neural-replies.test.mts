import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { renderNeuralReplies } from "../../scripts/contracts/generate-neural-replies.mjs"
import { readVoiceprint, voiceprintRequest } from "../../lib/generated/contracts/workspace-routes/neural-replies.ts"

const read = (file: string) => readFileSync(file, "utf8").replaceAll("\r", "")
const embedding = Array.from({ length: 512 }, (_, index) => Number(index === 0))
const print = { ok: true, embedding, level: 0.3, speechMs: 530 }

test("voiceprint request uses native window in whole milliseconds", () => {
  for (const [ms, expected] of [[-2, 200], [720.8, 721], [30_001, 30_000]]) {
    assert.deepEqual(voiceprintRequest("sample", ms), { action: "voiceprint", sessionId: "sample", milliseconds: expected })
  }
})
test("voiceprint reads a unit vector with an optional legacy level", () => {
  for (const level of [0, 0.3, 1, undefined]) {
    assert.deepEqual(readVoiceprint({ ...print, level }, 530), { embedding, level: level ?? null, speechMs: 530 })
  }
})
test("voiceprint cannot confirm silence, error or a contradictory receipt", () => {
  for (const value of [null, {}, false, { ok: true, speechMs: 0, embedding: null },
    { ...print, ok: 1 }, { ...print, code: "failed" }, { ...print, error: "failed" }, { ...print, errorCode: "failed" }]) {
    assert.equal(readVoiceprint(value, 560), null)
  }
})
test("voiceprint refuses malformed or unnormalized vectors", () => {
  for (const value of [null, [], embedding.slice(1), [...embedding, 0], ...[0, Infinity, NaN, "1", 2].map(x => [x, ...embedding.slice(1)])]) {
    assert.equal(readVoiceprint({ ...print, embedding: value }, 540), null)
  }
})
test("voiceprint speech never exceeds the asked window or speaker buffer", () => {
  for (const speechMs of [499, 550.1, "540", Infinity, 10_001]) assert.equal(readVoiceprint({ ...print, speechMs }, 30_000), null)
  assert.equal(readVoiceprint(print, 529), null)
  for (const level of [-1, 1.01, Infinity, "1"]) assert.equal(readVoiceprint({ ...print, level }, 540), null)
  for (const speechMs of [500, 10_000]) assert.equal(readVoiceprint({ ...print, speechMs }, 30_000)?.speechMs, speechMs)
})
test("voiceprint generator detects one-sided native drift", () => {
  const expected = read("lib/generated/contracts/workspace-routes/neural-replies.ts")
  assert.equal(renderNeuralReplies(read), expected)
  for (const [from, to] of [["usize = 512;", "usize = 511;"], ["30_000.0", "29_000.0"], ["10 * SPEAKER_RATE", "9 * SPEAKER_RATE"]]) {
    assert.notEqual(renderNeuralReplies((file: string) => read(file).replace(from, to)), expected)
  }
  assert.throws(() => renderNeuralReplies((file: string) => read(file).replace('level: print.level', 'level: 0.0')))
})
test("voiceprint client validates on return before accepting the current session", () => {
  const source = read("app/studio/_components/codevalancheVoiceNeuralActivityClient.ts")
  assert.match(source, /voiceprintRequest\(asked, milliseconds\)/)
  assert.match(source, /readVoiceprint\(await response\.json\(\), payload\.milliseconds\)\s+return disposed \|\| asked !== sessionId \? null : body/)
})
