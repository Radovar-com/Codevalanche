import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import test from "node:test"
import { renderNeuralReplies } from "../../scripts/contracts/generate-neural-replies.mjs"
import * as readings from "../../lib/generated/contracts/workspace-routes/neural-replies.ts"

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const studio = "app/studio/_components/"
const natural = read(studio + "codevalancheNaturalVoiceClient.ts")
const neural = read(studio + "codevalancheVoiceNeuralActivityClient.ts")

// Execute the client functions with synthetic transports only. No UI, audio,
// downloads, browser events or native sessions are started by these ports.
function client(source, marker, ports, exports) {
  const offset = source.indexOf(marker)
  assert.ok(offset > 0)
  const js = stripTypeScriptTypes(source.slice(offset)).replace(/^export /gm, "")
  const locals = { ...readings, ...ports }
  return Function(...Object.keys(locals), js + "\nreturn { " + exports + " }")(...Object.values(locals))
}

const voice = client(natural, "type ClientScope =", {
  studioT: key => key, CODEVALANCHE_NATURAL_VOICE_ENDPOINT: "/fixture",
}, "getCodevalancheNaturalVoiceStatus, speakCodevalancheNaturalVoice")
const activity = client(neural, "const BATCH_SAMPLES =", {
  ENDPOINT: "/fixture", crypto: { randomUUID: () => "synthetic" }, encodeCodevalancheVoiceBase64: () => "fixture",
}, "createCodevalancheVoiceNeuralActivityClient")

const voices = [
  { id: "local:F1", displayName: "One", language: "en-US" },
  { id: "local:M1", displayName: "Two", language: "en-US" },
]
const ready = { ok: true, state: "ready", totalBytes: 8, downloadedBytes: 8, error: null, voices }
const fake = (value, status = 200) => ({ fetch: async () => ({
  ok: status >= 200 && status < 300, status, json: async () => value, headers: { get: () => "application/json" },
}) })
const readStatus = (value, status) => voice.getCodevalancheNaturalVoiceStatus(fake(value, status))
const speak = (value, status) => voice.speakCodevalancheNaturalVoice(fake(value, status), { text: "sample", rate: 1, voiceId: "local:F1" })

test("natural status preserves complete states, including a failed installation with partial progress", async () => {
  for (const body of [ready, { ...ready, voices: [...voices].reverse() },
    { ...ready, state: "missing", downloadedBytes: 0, voices: [] },
    { ...ready, state: "downloading", downloadedBytes: 3, voices: [] },
    { ...ready, state: "failed", error: "fixture", downloadedBytes: 3, voices: [] }]) {
    assert.deepEqual(await readStatus(body), body)
  }
})

test("natural status rejects malformed rows, byte totals, partial and contradictory replies", async () => {
  const broken = [
    null, [], { ok: true }, { ...ready, ok: 1 }, { ...ready, state: "other" },
    ...[-1, 0.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].flatMap(n => [
      { ...ready, downloadedBytes: n }, { ...ready, totalBytes: n },
    ]),
    { ...ready, downloadedBytes: 9 }, { ...ready, downloadedBytes: 7 }, { ...ready, error: "failure" },
    { ...ready, error: undefined }, { ...ready, code: "failed" }, { ...ready, errorCode: "invalid" },
    { ...ready, reason: "failed" }, { ...ready, state: "missing", voices: [] },
    { ...ready, state: "failed", voices: [] }, { ...ready, state: "downloading" },
    ...[[], [null, voices[1]], [voices[1]], [voices[0], voices[0]], [...voices, voices[0]],
      ...[{ language: 5 }, { displayName: "  " }, { id: "unknown" }, { id: null }].map(patch => [{ ...voices[0], ...patch }, voices[1]]),
    ].map(voices => ({ ...ready, voices })),
  ]
  for (const value of broken) await assert.rejects(readStatus(value), { operation: "status", reason: "response" })
  let accessed = false
  const body = { ...ready, get voices() { accessed = true; return voices } }
  await assert.rejects(readStatus(body), { reason: "response" })
  assert.equal(accessed, false)
})

test("status and speech interpret only a failure envelope as a native error, keeping HTTP precedence", async () => {
  const error = "voice_playback_unavailable"
  for (const request of [readStatus, speak]) {
    const operation = request === readStatus ? "status" : "speech"
    await assert.rejects(request({ ok: false, error }, 503), { operation, reason: "playback" })
    await assert.rejects(request({ ok: false, error, errorCode: "fixture" }, 503), { operation, reason: "playback" })
    await assert.rejects(request({ ok: false, error }, 429), { operation, reason: "busy" })
    await assert.rejects(request({ ok: false, error }), { operation, reason: "response" })
    for (const bad of [{ ok: true, error }, { ok: false, error, voices }, { ok: false, error, errorCode: [] }, { error }, null]) {
      await assert.rejects(request(bad, 503), { operation, reason: operation })
    }
  }
})

async function analyze(reply) {
  const calls = [], analyzed = []
  const client = activity.createCodevalancheVoiceNeuralActivityClient({
    now: () => 1,
    fetch: async (_, init) => {
      const row = JSON.parse(init.body)
      calls.push(row.action)
      return { ok: true, json: async () => reply }
    },
    onAnalyzed: (batch, probability) => analyzed.push([batch.length, probability]),
  })
  const frame = { samples: new Int16Array(320), peak: 0, rms: 0 }
  client.observe(frame, true, true)
  client.observe(frame, true, true)
  await new Promise(resolve => setImmediate(resolve))
  const result = { probability: client.probability(), calls: calls.slice(), analyzed }
  client.dispose()
  return result
}

test("activity retains the native nullable probability and both endpoints", async () => {
  for (const probability of [0, 0.4, 1, null]) {
    assert.deepEqual(await analyze({ ok: true, sequence: 0, probability }),
      { probability, calls: ["analyze"], analyzed: probability === null ? [] : [[2, probability]] })
  }
})

test("activity cannot publish a contradictory or out-of-sequence score, or accept a malformed probability", async () => {
  const good = { ok: true, sequence: 0, probability: 0.9 }
  for (const value of [{ ...good, error: "failed" }, { ...good, code: "internal" }, { ...good, reason: "failure" },
    { ...good, errorCode: "failed" }, { ...good, sequence: 1 }, { ...good, sequence: "0" }, { ...good, ok: 1 },
    { ok: true, sequence: 0 }, null, [], ...[NaN, Infinity, -0.01, 1.01, "1"].map(probability => ({ ...good, probability }))]) {
    assert.deepEqual(await analyze(value), { probability: null, calls: ["analyze", "close"], analyzed: [] })
  }
})

test("native voice status, failure and score drift change or stop generation", () => {
  const expected = read("lib/generated/contracts/workspace-routes/neural-replies.ts")
  assert.equal(renderNeuralReplies(read), expected)
  const folder = "desktop/native/rust/codevalanche-conversations/src/"
  const mutate = (name, from, to) => {
    const path = name.startsWith("desktop/") ? name : folder + name
    const source = read(path)
    const changed = source.replace(from, to)
    assert.notEqual(changed, source, from)
    return () => renderNeuralReplies(file => file === path ? changed : read(file))
  }
  for (const [file, from, to] of [
    ["routes.rs", "VoiceSynthesis,path:", "Other,path:"],
    ["voice/natural.rs", 'downloaded_bytes: if', 'total_bytes: if'],
    ["voice/natural.rs", 'error: if state.phase ==', 'failure: if state.phase =='],
    ["voice/natural.rs", "downloaded: u64,", "downloaded: i64,"],
    ["voice/natural.rs", "bytes.min(asset.bytes)", "bytes"],
    ["voice/natural.rs", 'state.phase = "ready";', 'state.phase = "unknown";'],
    ["voice/catalog.rs", '"displayName":', '"label":'],
    ["voice/replies.rs", 'error: String => "error"', 'error: String => "message"'],
    ["voice/neural.rs", 'ok: Flag, sequence, probability', 'ok: Flag, sequence: 0, probability'],
    ["desktop/native/rust/codevalanche-voice/src/neural.rs", "Option<f64> = None;", "Option<f64> = Some(0.);"],
  ]) assert.throws(mutate(file, from, to))
  assert.notEqual(mutate("voice/catalog.rs", '"id":"local:F1"', '"id":"local:F2"')(), expected)
  assert.notEqual(mutate("desktop/native/rust/codevalanche-voice/src/neural.rs", "score.clamp(0., 1.)", "score.clamp(0., 0.9)")(), expected)
})

test("media focus keeps the old support-only answer and speech keeps the native content type", () => {
  assert.equal(readings.readMediaFocus({ supported: false }), false)
  assert.equal(readings.readMediaFocus({ ok: true, supported: true }), true)
  assert.equal(readings.readMediaFocus({ supported: 0 }), null)
  assert.equal(readings.readMediaFocus({ get supported() { throw Error("access") } }), null)
  assert.equal(readings.voiceWavType, "audio/wav")
})

test("both clients import their checked readers and retain no assertion on a decoded body", () => {
  assert.match(natural, /import \{ readNaturalVoiceFailure, readNaturalVoiceStatus, voiceWavType \} from ".*\/neural-replies\.ts"/)
  assert.match(neural, /import \{ readMediaFocus, readNeuralActivity, readVoiceprint, voiceprintRequest \} from ".*\/neural-replies\.ts"/)
  assert.equal(natural.match(/readNaturalVoiceFailure\(body\)/g)?.length, 2)
  assert.doesNotMatch(natural + neural, /\b(?:body|status)\s+as\b/)
})
