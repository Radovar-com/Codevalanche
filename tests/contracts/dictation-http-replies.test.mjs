import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import test from "node:test"
import { renderNeuralReplies } from "../../scripts/contracts/generate-neural-replies.mjs"
import * as replies from "../../lib/generated/contracts/workspace-routes/neural-replies.ts"

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const source = read("app/studio/_components/useCodevalancheComposerVoiceDictation.ts")
function section(begin, end) {
  const offset = source.indexOf(begin), last = source.indexOf(end, offset)
  assert.ok(offset > 0 && last > offset, begin)
  return source.slice(offset, last)
}

// Run the real per-piece callbacks and availability reader without creating
// a React hook, a microphone, a recording or a connection.
function callback(call, end) {
  const block = section("await sendCodevalancheVoicePieces(fields, " + call + ", ", end)
  const start = block.indexOf("(response, payload")
  assert.ok(start > 0)
  return block.slice(start)
}
const script = stripTypeScriptTypes([
  section("async function postCodevalancheVoiceTranscription(", "/**\n * What the composer needs"),
  section("export type CodevalancheVoiceEngineProbe =", "export function useCodevalancheComposerVoiceDictation("),
  "const live = " + callback("request, request.signal", ")\n      if (replies.length === 1)"),
  "const batch = " + callback("clip, clip.signal", ")\n      const detected = replies.find"),
  "const timing = " + section("(response, payload) =>\n      response.ok", ")\n    return decoded.every"),
].join("\n")).replace(/^export /gm, "")

function fixture(value, status = 200, ok = status >= 200 && status < 300) {
  const calls = []
  const ports = {
    ...replies, localOnly: false, languageTag: "en", CODEVALANCHE_VOICE_TRANSCRIBE_ENDPOINT: "/fixture",
    studioT: key => key, requestCodevalancheRoute: async (path, init) => {
      calls.push([path, init.method])
      return { ok, status, json: async () => value }
    },
    createCodevalancheStudioRequestError: (failure, fallback) =>
      Object.assign(new Error(failure?.error ?? fallback), { failure }),
    splitCodevalancheVoiceWavForUpload: () => [{}], buildCodevalancheVoiceTranscribeBody: () => "{}",
  }
  const api = Function(...Object.keys(ports), script +
    "\nreturn { probeVoiceEngine, sendCodevalancheVoicePieces, live, batch, timing }")(...Object.values(ports))
  return {
    calls, probe: async () => (await api.probeVoiceEngine("local", false))(),
    send: async name => (await api.sendCodevalancheVoicePieces({}, { wav: new Uint8Array(), durationMs: 0 }, undefined, api[name]))[0],
  }
}

const local = { ok: true, available: true, engine: "local", providerId: null, destination: "local", startsOnDemand: true, label: "local" }
const provider = { ok: true, available: true, engine: "provider", providerId: "groq", destination: "groq", startsOnDemand: false, label: "example" }
const denied = { ok: true, available: false, engine: null, label: null, destination: null, reason: "unavailable", reasonCode: "no-local-engine" }
const transcript = { ok: true, text: "fixture", detectedLanguage: "en", detectedLanguageConfidence: 0.6 }
const generic = { message: "studio.voice.transcribeFailed" }

test("availability preserves local, cloud, on-demand and legacy receipts", async () => {
  for (const [body, kind, id] of [
    [local, "local"], [{ ...local, startsOnDemand: false }, "local"],
    [provider, "provider", "groq"], [{ ...provider, providerId: "openai", destination: "openai" }, "provider", "openai"],
    [{ available: true, engine: "local" }, "local"], [{ available: true, engine: "provider", providerId: "groq" }, "provider", "groq"],
  ]) {
    const io = fixture(body)
    const result = await io.probe()
    assert.equal(result.kind, kind)
    assert.equal(result.providerId, id)
    assert.deepEqual(io.calls, [["/fixture?route=local&fallback=0", "GET"]])
  }
})

test("only the correct absence cases keep the legacy local installation offer", async () => {
  for (const [body, offer] of [[denied, true], [{ ...denied, reasonCode: "local-engine-failed" }, false],
    [{ available: false, reason: "earlier" }, true], [{ ...denied, reasonCode: null }, true]]) {
    const result = await fixture(body).probe()
    assert.equal(result.kind, "none")
    assert.equal(result.offerLocalInstall, offer)
  }
})

test("a missing or contradictory engine cannot announce a local or cloud destination", async () => {
  for (const body of [
    { available: true }, { ...local, engine: "other" }, { ...local, ok: false }, { ...local, error: "failed" },
    { ...local, reason: "failed" }, { ...provider, errorCode: "failed" }, { ...provider, providerId: null },
    { ...provider, destination: "openai" }, { ...local, providerId: "groq" }, { ...local, label: {} },
    { ...provider, startsOnDemand: true }, { ...denied, reasonCode: "future_reason" },
    { ...provider, providerId: "other", destination: "other" }, { ...provider, destination: null },
    { ...local, text: "duplicate" }, { ...denied, label: "available" },
  ]) {
    const result = await fixture(body).probe()
    assert.equal(result.kind, "none")
    assert.equal(result.offerLocalInstall, false)
  }
})

test("GET and the three POST consumers only recognize HTTP 200 success", async () => {
  for (const [status, ok] of [[200, false], [201, true], [202, true], [204, true], [206, true], [503, false]]) {
    assert.equal((await fixture(provider, status, ok).probe()).kind, "none")
    const io = fixture(transcript, status, ok)
    assert.equal(await io.send("timing"), false)
    for (const mode of ["batch", "live"]) await assert.rejects(io.send(mode), generic)
  }
})

test("successful words, timing and live silence still come from the selected piece", async () => {
  for (const mode of ["batch", "live", "timing"]) {
    const io = fixture(transcript)
    const result = await io.send(mode)
    if (mode === "timing") assert.equal(result, true)
    else {
      assert.equal(result.text, transcript.text)
      assert.equal(result.detectedLanguage, "en")
    }
    assert.deepEqual(io.calls, [["/fixture", "POST"]])
  }
  assert.equal((await fixture({ ok: true, text: "", detectedLanguage: null, engine: "local", processingMs: 3 }).send("live")).text, "")
})

test("only an unambiguous legacy 502 empty refusal can stand for a live pause", async () => {
  for (const value of [{ reason: "empty" }, { ok: false, error: "No words", reason: "empty" }]) {
    assert.deepEqual(await fixture(value, 502).send("live"), { text: "", detectedLanguage: null })
    assert.equal(await fixture(value, 502).send("timing"), false)
    await assert.rejects(fixture(value, 502).send("batch"))
    for (const status of [200, 202, 401, 403, 499, 503]) await assert.rejects(fixture(value, status).send("live"))
  }
  for (const fields of [{ code: "other" }, { errorCode: "other" }, { error: [] }, { available: true }]) {
    await assert.rejects(fixture({ ok: false, reason: "empty", ...fields }, 502).send("live"), generic)
  }
})

test("native refusal details survive without mistaking mixed replies for a transcript or a refusal", async () => {
  const refusal = { ok: false, error: "fixture refusal", errorCode: "fixture_code" }
  for (const mode of ["batch", "live"]) {
    await assert.rejects(fixture(refusal, 503).send(mode),
      error => error.message === refusal.error && error.failure.errorCode === refusal.errorCode)
    for (const fields of [{ error: "conflict" }, { warm: true }, { available: true }]) {
      await assert.rejects(fixture({ ...transcript, ...fields }).send(mode), generic)
    }
  }
})

test("dictation uses own data fields and never invokes an accessor on a decoded reply", async () => {
  let touched = false
  const get = () => { touched = true; return true }
  assert.equal((await fixture(Object.defineProperty({ ...local }, "available", { get })).probe()).kind, "none")
  assert.equal(await fixture(Object.defineProperty({ ...transcript }, "ok", { get })).send("timing"), false)
  await assert.rejects(fixture(Object.defineProperty({ ok: false }, "error", { get }), 502).send("live"), generic)
  assert.equal(touched, false)
})

test("the native routes, recipients, availability formats and reply statuses drive generation", () => {
  const path = "desktop/native/rust/codevalanche-conversations/src/voice/transcription.rs"
  const expected = read("lib/generated/contracts/workspace-routes/neural-replies.ts")
  assert.equal(renderNeuralReplies(read), expected)
  function change(from, to) {
    const raw = read(path)
    assert.equal(raw.split(from).length, 2, from)
    return () => renderNeuralReplies(file => file === path ? raw.replace(from, to) : read(file))
  }
  for (const [from, to] of [
    ["request: &Request<'_>,", "request: &OtherRequest<'_>,"],
    ["fn availability(resolved: TargetResolution) -> Availability", "fn availability(resolved: TargetResolution) -> String"],
    ["fn fail(message: &str, reason: Option<&str>, status: u16)", "fn fail(message: &str, reason: Option<&str>, status: u32)"],
    ['if request.method == "GET"', 'if request.method == "PUT"'],
    ['if request.method != "POST"', 'if request.method != "PATCH"'],
    ["TranscribeGet::Probe(availability(target)).send(200", "TranscribeGet::Probe(availability(target)).send(202"],
    ["then_some(processing_ms),\n        }).send(200)", "then_some(processing_ms),\n        }).send(201)"],
    ["Some(processing_ms),\n        }).send(200)", "Some(processing_ms),\n        }).send(202)"],
    ["Some(&error.kind), 502", "Some(&error.kind), 504"],
    ['provider_id, label: target.label', 'provider_id: None, label: target.label'],
    ['starts_on_demand: true', 'starts_on_demand: false'],
    ['reason: message, reason_code: code', 'reason: message, reason_code: None'],
    ['["groq", "openai"]', '["groq", "groq"]'],
    ['if body["action"] != "transcribe"', 'if body["action"] != "other"'],
  ]) assert.throws(change(from, to))
  assert.notEqual(change('["groq", "openai"]', '["groq", "future"]')(), expected)
})

test("Studio binds these generated readers and never sends an unverified body into a callback", () => {
  const imports = section("import {\n  isEmptyTranscript,", 'from "../../../lib/generated/contracts/workspace-routes/neural-replies.ts"')
  for (const name of ["readTranscript", "readTranscriptionAvailability", "readDictationRefusal", "isTranscriptionSuccess", "isTranscriptionRecipient"]) {
    assert.ok(imports.includes(name))
  }
  assert.equal(source.match(/isTranscriptionSuccess\(response\)/g)?.length, 2)
  assert.equal(source.match(/readDictationRefusal\(response, (?:payload|raw)\)/g)?.length, 2)
  assert.doesNotMatch(source, /(?:payload|raw|record\.reasonCode)\s+as\b|createCodevalancheStudioRequestError\(raw,/)
})
