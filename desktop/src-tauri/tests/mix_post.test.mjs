import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import vm from "node:vm"
import { codevalancheTauriInternalsStub } from "./tauri_internals_stub.mjs"
import { requestMixAgent, requestStudioMixAgent } from "../../../app/studio/_components/video/mixAgent.ts"
import { MixAgentError } from "../../../lib/contracts/mix/agent.ts"
import { init, buildPrompt, parsePlan } from "../../../lib/desktop/video/model.ts"
import {
  __resetCodevalancheDesktopModelsAuthoritySnapshotForTests as resetModels,
  beginCodevalancheDesktopModelsAuthorityRead as beginRead,
  publishCodevalancheDesktopModelsAuthorityRead as publishRead,
} from "../../../lib/desktop/codevalancheDesktopModelsAuthoritySnapshot.ts"

const source = readFileSync(new URL("../src/desktop-host-bridge.js", import.meta.url), "utf8")
  .replaceAll("__MOBILE_BRIDGE_AVAILABLE__", "false")
  .replaceAll("__RENDERER_DRAWS_CONTROLS__", "true")
  .replaceAll("__DEVELOPER_TOOLS_AVAILABLE__", "false")
  .replaceAll("__STRIP_HEIGHT__", "36")

function controls(invoke) {
  const window = codevalancheTauriInternalsStub({ invoke, listen: async () => () => {} })
  vm.runInNewContext(source, { window, console, Object, Promise, URL })
  return window.codevalancheDesktop.windowControls
}

test("invalid inputs reject before IPC, and text never leaves without a job", async () => {
  let calls = 0
  const { mixPost } = controls(async () => { calls++ })
  for (const prompt of [null, 1, {}, " ", "a\0b", "🎬".repeat(3801)]) {
    await assert.rejects(mixPost({ jobId: "job_1", kind: "post", prompt }), /mix_post_invalid/)
  }
  await assert.rejects(mixPost("text"), /mix_post_invalid/)
  assert.equal(calls, 0)
})

const post = { kind: "post", prompt: "Exemplu" }
const output = JSON.stringify({ title: "Test", post: "Text" })
const confirmed = () => ({ signal: new AbortController().signal, confirmText: () => true })
const matches = code => e => e instanceof MixAgentError && e.code === code && e.message === code

test("the Studio bridge maps job and cancellation to the two Mix commands only", async () => {
  const calls = []
  const host = controls(async (command, args) => {
    calls.push([command, JSON.parse(JSON.stringify(args))])
    return command === "mix_post_cancel" ? true : output
  })
  const job = { ...post, jobId: "job_1" }
  await assert.rejects(host.mixPost({ ...job, files: [] }), /mix_post_invalid/)
  await assert.rejects(host.mixPostCancel(job), /mix_post_invalid/)
  assert.equal(await host.mixPost(job), output)
  assert.equal(await host.mixPostCancel({ jobId: job.jobId }), true)
  assert.deepEqual(calls, [
    ["mix_post", { request: job }],
    ["mix_post_cancel", { request: { jobId: job.jobId } }],
  ])
})

function mockLocal(t, mixAgent, mixAgentCancel = async () => true) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window")
  globalThis.window = { codevalancheDesktop: { windowControls: { mixPost: mixAgent, mixPostCancel: mixAgentCancel } } }
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "window", descriptor)
    else delete globalThis.window
  })
}

test("no job without explicit approval, no attachment fields or non-text inputs", async t => {
  let calls = 0
  mockLocal(t, () => { calls++ })
  for (const confirmText of [undefined, () => false, () => "yes", async () => 1]) {
    await assert.rejects(requestMixAgent(post, { ...confirmed(), confirmText }), matches("mix_post_consent_required"))
  }
  for (const extra of [
    { pcm: new Float32Array(2) }, { file: new Blob() }, { video: "video.mp4" },
    { prompt: "data:audio/wav;base64,AAAA" }, { prompt: ["text"] },
    { provider: "unknown" }, { kind: "chat" }, { prompt: "a".repeat(3801) },
  ]) await assert.rejects(requestMixAgent({ ...post, ...extra }, confirmed()), matches("mix_post_invalid"))
  const controller = new AbortController()
  await assert.rejects(requestMixAgent(post, {
    signal: controller.signal, confirmText: () => { controller.abort(); return true },
  }), matches("mix_post_cancelled"))
  assert.equal(calls, 0)
})

test("local default projects the exact approved text", async t => {
  const original = { ...post }
  let sent
  mockLocal(t, async request => { sent = request; return output })
  const response = await requestMixAgent(original, {
    ...confirmed(), confirmText: preview => {
      assert.deepEqual(preview, { ...post, provider: "creator-local" })
      assert.ok(Object.isFrozen(preview))
      original.prompt = "changed"
      return true
    },
  })
  assert.equal(response, output)
  assert.match(sent.jobId, /^[A-Za-z0-9_-]{1,64}$/)
  assert.deepEqual(sent, { ...post, jobId: sent.jobId })
})

test("montage request uses the real plan contract and keeps history unchanged", async t => {
  const history = init(60000, "youtube")
  const input = { markerMs: 2000, request: "Scurtează începutul.", pauses: [] }
  const prompt = buildPrompt(history, input)
  mockLocal(t, async request => {
    assert.equal(request.kind, "montage")
    assert.equal(request.prompt, prompt)
    return JSON.stringify({ operations: [{ type: "cut", startMs: 0, endMs: 1000, reason: "Intro" }] })
  })
  const reply = await requestMixAgent({ kind: "montage", prompt }, confirmed())
  assert.equal(parsePlan(reply, history, input)[0].op.type, "cut")
  assert.equal(history.past.length, 0)
})

function publishApi({ driverId, modelId, connectionId }, overrides = {}, status = "current") {
  const entry = {
    driverId, connectionId, kind: "api_key", method: "api_key", harnessId: null,
    stateVector: { freshness: "current", mutationState: "idle", policy: { state: "allowed" } },
    modelReferences: [{ modelId: driverId + ":" + modelId }], ...overrides,
  }
  publishRead({ readSeq: beginRead(), answer: {}, answerError: null, generation: "test", fallbackReason: null,
    presentation: { configuredConnectionInventory: { sources: { apiKeys: status }, entries: [entry] } } })
}

test("no text request for a CLI, incomplete model selection or stale API inventory", async t => {
  resetModels()
  t.after(resetModels)
  let calls = 0, approvals = 0
  mockLocal(t, async () => { calls++ })
  globalThis.window.codevalancheDesktop.windowControls.mixStudioText = async () => { calls++; return output }
  const choice = { driverId: "gemini", modelId: "gemini-test", connectionId: "cvconn_00000000-0000-4000-8000-000000000000" }
  const blocked = () => assert.rejects(requestStudioMixAgent(post, choice, {
    ...confirmed(), confirmText: () => { approvals++; return true },
  }), matches("mix_post_unavailable"))
  await blocked()
  for (const fields of [
    { kind: "native_account", method: "official_login", harnessId: "gemini-cli" },
    { kind: "managed_account", harnessId: "claude-code" }, { method: "official_login" },
    { harnessId: "gemini-cli" }, { driverId: "anthropic" }, { connectionId: "unrelated" },
    { modelReferences: [{ modelId: "gemini:another" }] },
    { stateVector: { freshness: "current", mutationState: "idle", policy: { state: "disabled" } } },
    { stateVector: { freshness: "current", mutationState: "idle", policy: { state: "allowed" }, auth: { state: "missing" } } },
    { stateVector: { freshness: "current", mutationState: "idle", policy: { state: "allowed" }, auth: { state: "expired" } } },
    { stateVector: { freshness: "current", mutationState: "idle", policy: { state: "allowed" }, credential: { saved: { state: "missing" } } } },
  ]) {
    publishApi(choice, fields)
    await blocked()
  }
  publishApi(choice, {}, "stale")
  await blocked()
  assert.equal(approvals, 0)
  publishApi(choice)
  await assert.rejects(requestStudioMixAgent(post, choice, { ...confirmed(), confirmText: () => {
    publishApi(choice, { kind: "native_account", harnessId: "gemini-cli" })
    return true
  } }), matches("mix_post_unavailable"))
  assert.equal(calls, 0)
})

test("only the chosen API instance receives the confirmed text via IPC", async t => {
  resetModels()
  t.after(resetModels)
  const calls = []
  mockLocal(t, async () => { throw new Error("local fallback") })
  const controls = globalThis.window.codevalancheDesktop.windowControls
  controls.mixStudioText = async request => { calls.push(request); return output }
  const connectionId = "cvconn_00000000-0000-4000-8000-000000000000"
  for (const driverId of ["anthropic-cli", "codex", "openai", "creator-local"]) {
    await assert.rejects(requestStudioMixAgent(post, { driverId, modelId: "test", connectionId }, confirmed()),
      matches("mix_post_unavailable"))
  }
  for (const extra of [{ modelId: "auto" }, { modelId: "gemini:another" }, { connectionId: "default" }]) {
    const choice = { driverId: "anthropic", connectionId, modelId: "test", ...extra }
    await assert.rejects(requestStudioMixAgent(post, choice, confirmed()), matches("mix_post_invalid"))
  }
  for (const driverId of ["anthropic", "gemini"]) {
    const modelId = driverId === "anthropic" ? "claude-test" : "gemini-test"
    const choice = { driverId, connectionId, modelId, workspace: "omit", files: ["omit"] }
    publishApi(choice)
    const before = calls.length
    await assert.rejects(requestStudioMixAgent(post, choice, { ...confirmed(), confirmText: () => false }),
      matches("mix_post_consent_required"))
    assert.equal(calls.length, before)
    const result = await requestStudioMixAgent(post, choice, { ...confirmed(), confirmText: preview => {
      assert.deepEqual(preview, { ...post, provider: driverId, modelId, connectionId })
      choice.driverId = "codex"
      return true
    } })
    assert.equal(result, output)
    assert.equal(calls.length, before + 1)
    assert.deepEqual(calls.at(-1), { ...post, jobId: calls.at(-1).jobId, driverId, connectionId, modelId, textOnlyConfirmed: true })
  }
})

test("missing Studio text bridge cannot silently switch to a different provider", async t => {
  resetModels()
  t.after(resetModels)
  let calls = 0
  mockLocal(t, () => { calls++ })
  const choice = { driverId: "gemini", modelId: "gemini-test", connectionId: "cvconn_00000000-0000-4000-8000-000000000000" }
  publishApi(choice)
  await assert.rejects(requestStudioMixAgent(post, choice, confirmed()), matches("mix_post_unavailable"))
  assert.equal(calls, 0)
})

test("parallel jobs cancel by ID and ignore late completion", async t => {
  const requests = [], cancelled = []
  mockLocal(t, request => new Promise(resolve => requests.push({ ...request, resolve })),
    async request => { cancelled.push(request); return true })
  const controller = new AbortController()
  const a = requestMixAgent(post, { ...confirmed(), signal: controller.signal })
  const b = requestMixAgent(post, confirmed())
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(requests.length, 2)
  assert.notEqual(requests[0].jobId, requests[1].jobId)
  controller.abort()
  requests[0].resolve(output)
  requests[1].resolve(output)
  await assert.rejects(a, matches("mix_post_cancelled"))
  assert.equal(await b, output)
  assert.deepEqual(cancelled, [{ jobId: requests[0].jobId }])
})

test("timeout cancels only the running job after 60s of simulated time", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let started, cancelled
  mockLocal(t, request => { started = request; return new Promise(() => {}) },
    async request => { cancelled = request; return true })
  const result = requestMixAgent(post, confirmed())
  await new Promise(resolve => setImmediate(resolve))
  t.mock.timers.tick(59999)
  assert.equal(cancelled, undefined)
  t.mock.timers.tick(1)
  await assert.rejects(result, matches("mix_post_timeout"))
  assert.deepEqual(cancelled, { jobId: started.jobId })
})

test("malformed replies and provider failures are typed and never retried", async t => {
  const replies = ["{}", "not-json", '{"title":"x","post":"y","files":[]}', "mix_post_busy", "untrusted"]
  let calls = 0
  mockLocal(t, async () => {
    const value = replies[calls++]
    if (calls > 3) throw value
    return value
  })
  for (const code of ["invalid_reply", "invalid_reply", "invalid_reply", "busy", "unavailable"]) {
    await assert.rejects(requestMixAgent(post, confirmed()), matches("mix_post_" + code))
  }
  assert.equal(calls, replies.length)
})
