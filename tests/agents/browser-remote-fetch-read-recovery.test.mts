import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate } from "node:timers/promises"
import { createBrowserRemoteFetch } from "../../lib/browser-remote/browserRemoteFetch.ts"
import { BrowserRemoteTransportError, type BrowserRemoteRequest, type BrowserRemoteResponse } from "../../lib/browser-remote/browserRemoteTransportContracts.ts"

const origin = "https://viewer.example"
const readPath = "/api/codevalanche-desktop/models"
const unavailable = (): BrowserRemoteResponse => ({
  status: 503, headers: { "content-type": "application/json", "retry-after": "1" },
  body: { ok: false, error: "pc_temporarily_unavailable" },
})
const ready = (): BrowserRemoteResponse => ({ status: 200, headers: {}, body: { ok: true, models: ["pc-model"] } })

function fixture(reply: (request: BrowserRemoteRequest, attempt: number) => Promise<BrowserRemoteResponse>) {
  const requests: BrowserRemoteRequest[] = []
  let binding: string | null = "paired-PC"
  let dispatch = { operationId: "models.read", params: {} as Record<string, unknown> }
  const read = createBrowserRemoteFetch({
    origin, getBinding: () => binding, localFetch: fetch,
    resolveOperation: () => dispatch,
    transport: { request: async request => {
      requests.push(request)
      return reply(request, requests.length)
    } },
  })
  return { read, requests, select: (next: string | null) => { binding = next }, dispatch }
}

test("a registered GET recovers after PC 503 with a fresh read and preserves its captured params", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] })
  const f = fixture(async (_request, attempt) => attempt === 1 ? unavailable() : ready())
  f.dispatch.params.cursor = "original"
  const pending = f.read(readPath)
  await setImmediate()
  assert.equal(f.requests.length, 1)
  f.dispatch.params.cursor = "changed-after-capture"
  context.mock.timers.tick(1000)
  const response = await pending
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { ok: true, models: ["pc-model"] })
  assert.equal(f.requests.length, 2)
  assert.notEqual(f.requests[0], f.requests[1], "recovery must issue a new transport request")
  assert.notEqual(f.requests[0]!.body, f.requests[1]!.body)
  for (const request of f.requests) {
    assert.deepEqual(request.body, { operationId: "models.read", params: { cursor: "original" } })
    assert.equal(request.path, "/companion/browser/dispatch")
  }
})

test("continued PC unavailability stops at three reads and returns the actual 503 error", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] })
  const f = fixture(async () => unavailable())
  const pending = f.read(readPath)
  await setImmediate()
  context.mock.timers.tick(1000)
  await setImmediate()
  context.mock.timers.tick(1000)
  const response = await pending
  assert.equal(f.requests.length, 3)
  assert.equal(response.status, 503)
  assert.equal(response.headers.get("retry-after"), "1")
  assert.deepEqual(await response.json(), { ok: false, error: "pc_temporarily_unavailable" })
  context.mock.timers.tick(30_000)
  assert.equal(f.requests.length, 3)
})

test("abort cancels the pending retry and preserves the caller's abort reason", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] })
  const controller = new AbortController()
  const f = fixture(async () => unavailable())
  const pending = f.read(readPath, { signal: controller.signal })
  const reason = new Error("reader cancelled")
  const rejected = assert.rejects(pending, value => value === reason)
  await setImmediate()
  controller.abort(reason)
  await rejected
  context.mock.timers.tick(30_000)
  assert.equal(f.requests.length, 1)
  assert.equal(f.requests[0]!.signal!.aborted, true)
})

test("a changed or forgotten PC stops recovery before a read reaches the replacement", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] })
  for (const binding of ["different-PC", null]) {
    const f = fixture(async () => unavailable())
    const pending = f.read(readPath)
    await setImmediate()
    f.select(binding)
    context.mock.timers.tick(1000)
    const response = await pending
    assert.equal(response.status, 409)
    assert.equal((await response.json()).error, "browser_remote_binding_changed")
    assert.equal(f.requests.length, 1)
  }
})

test("a confirmed 401 is returned once, even after an earlier 503", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] })
  const f = fixture(async (_request, attempt) => attempt === 1 ? unavailable() : {
    status: 401, headers: {}, body: { ok: false, error: "device_revoked" },
  })
  const pending = f.read(readPath)
  await setImmediate()
  context.mock.timers.tick(1000)
  const response = await pending
  assert.equal(response.status, 401)
  assert.equal((await response.json()).error, "device_revoked")
  context.mock.timers.tick(30_000)
  assert.equal(f.requests.length, 2)
})

test("a known disconnected READ surfaces honest 503 and can recover without changing pairing", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] })
  const f = fixture(async (_request, attempt) => {
    if (attempt === 1) throw new BrowserRemoteTransportError("browser_remote_disconnected", "refused")
    return ready()
  })
  const pending = f.read(readPath)
  await setImmediate()
  context.mock.timers.tick(1000)
  assert.equal((await pending).status, 200)
  assert.equal(f.requests.length, 2)
})

test("a persistently disconnected READ returns unavailable instead of fabricated empty success", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] })
  const f = fixture(async () => { throw new BrowserRemoteTransportError("browser_remote_disconnected", "refused") })
  const pending = f.read(readPath)
  await setImmediate()
  context.mock.timers.tick(1000)
  await setImmediate()
  context.mock.timers.tick(1000)
  const response = await pending
  assert.equal(response.status, 503)
  assert.deepEqual(await response.json(), { ok: false, error: "browser_remote_disconnected" })
  assert.equal(f.requests.length, 3)
})

test("POST 503, mutation-shaped GET and unknown delivery are never redispatched", async () => {
  const write = fixture(async () => unavailable())
  assert.equal((await write.read(readPath, { method: "POST", body: "{}" })).status, 503)
  assert.equal(write.requests.length, 1)
  const badRead = fixture(async () => unavailable())
  badRead.dispatch.operationId = "conversations.update"
  assert.equal((await badRead.read(readPath)).status, 503)
  assert.equal(badRead.requests.length, 1)
  const unknown = new BrowserRemoteTransportError("browser_remote_request_failed", "unknown")
  const uncertain = fixture(async () => { throw unknown })
  await assert.rejects(uncertain.read(readPath, { method: "POST", body: "{}" }), value => value === unknown)
  assert.equal(uncertain.requests.length, 1)
  const readUnknown = fixture(async () => { throw unknown })
  await assert.rejects(readUnknown.read(readPath), value => value === unknown)
  assert.equal(readUnknown.requests.length, 1)
})

test("a registered read with payload or extra fields does not gain retry authority", async () => {
  for (const extension of [{ payload: {} }, { customRead: true }]) {
    const f = fixture(async () => unavailable())
    Object.assign(f.dispatch, extension)
    assert.equal((await f.read(readPath)).status, 503)
    assert.equal(f.requests.length, 1)
  }
})

test("pre-aborted READ never dispatches and unrelated failures propagate once", async () => {
  const controller = new AbortController(); controller.abort()
  const f = fixture(async () => ready())
  await assert.rejects(f.read(readPath, { signal: controller.signal }), { name: "AbortError" })
  assert.equal(f.requests.length, 0)
  const error = new Error("unclassified failure")
  const failed = fixture(async () => { throw error })
  await assert.rejects(failed.read(readPath), value => value === error)
  assert.equal(failed.requests.length, 1)
})

test("an in-flight read cannot publish the previous PC's result after selection changes", async () => {
  const f = fixture(async () => { f.select("replacement-PC"); return ready() })
  const response = await f.read(readPath)
  assert.equal(response.status, 409)
  assert.equal((await response.json()).error, "browser_remote_binding_changed")
  assert.equal(f.requests.length, 1)
})

test("a delivered write keeps its accepted response after a selection change and is not retried", async () => {
  const f = fixture(async () => {
    f.select("replacement-PC")
    return { status: 202, headers: {}, body: { ok: true, accepted: true, runId: "original-PC-run" } }
  })
  const response = await f.read(readPath, { method: "POST", body: "{}" })
  assert.equal(response.status, 202)
  assert.deepEqual(await response.json(), { ok: true, accepted: true, runId: "original-PC-run" })
  assert.equal(f.requests.length, 1)
})

test("revocation and authority refusals are propagated once instead of recovering as unavailable", async () => {
  for (const code of ["browser_remote_device_revoked", "browser_remote_selection_changed", "browser_remote_authstamp_corrupt"]) {
    const error = new BrowserRemoteTransportError(code, "refused")
    const f = fixture(async () => { throw error })
    await assert.rejects(f.read(readPath), value => value === error)
    assert.equal(f.requests.length, 1)
  }
})
