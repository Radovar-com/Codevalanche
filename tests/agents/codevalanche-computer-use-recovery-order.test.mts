import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { Writable } from "node:stream"
import { createCodevalancheDesktopComputerUseRuntime } from "../../lib/desktop/codevalancheDesktopComputerUseRuntime.ts"
import { createCodevalancheDesktopComputerUseHostClient } from "../../lib/desktop/codevalancheDesktopComputerUseHost.ts"
import { CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION as version, CODEVALANCHE_COMPUTER_USE_HOST_EVENT_REQUEST_ID as eventId,
  type CodevalancheComputerUseResponseEnvelope } from "../../lib/desktop/codevalancheDesktopComputerUseProtocol.ts"
import type { CodevalancheDesktopComputerUseHostEvent, CodevalancheDesktopComputerUseHostPort } from "../../lib/desktop/codevalancheDesktopComputerUseAuthority.ts"
import { fakeControlChild } from "../_helpers/computerUseControlHostFixture.mts"

const marker = "computer_use_owned_input_cleanup_unconfirmed"
const session = (id = "recovery-session", runId = "recovery-run") => ({ id, runId, turnId: "turn", startedAtMs: 1,
  target: { id: "window", appId: "app", title: "Fixture", bounds: { x: 0, y: 0, width: 10, height: 10 }, scaleFactor: 1, controlTier: "full" as const } })
const failure = (requestId: string, message = marker): CodevalancheComputerUseResponseEnvelope => ({ protocolVersion: version, requestId,
  response: { type: "error", error: { code: "unavailable", message, retryable: false } } })

// R17's exact error -> recovery wire order, with only transport chunking varied.
// Current client94 additionally requires the published independent-control seam;
// the shared producer supplies it. Runtime/client/framer remain real.
for (const coalesced of [false, true]) {
  test(`V2-03 confirmed recovery dominates older cleanup error; coalesced=${coalesced}`, async () => {
    const fake = fakeControlChild(), live = session(), done = Promise.withResolvers<void>()
    const stdin = new Writable({ write(chunk, _encoding, callback) {
      const envelope = JSON.parse(chunk.toString())
      if (envelope.request.type === "begin_session") fake.child.stdout.write(JSON.stringify({ protocolVersion: version, requestId: envelope.requestId, response: { type: "session_started", session: live } }) + "\n")
      else if (envelope.request.type === "act") {
        const error = JSON.stringify(failure(envelope.requestId)) + "\n"
        const recovery = JSON.stringify({ protocolVersion: version, requestId: eventId, response: { type: "session_stopped", sessionId: live.id, reason: "owner_exited" } }) + "\n"
        if (coalesced) { fake.child.stdout.write(error + recovery); done.resolve() }
        else { fake.child.stdout.write(error); setImmediate(() => { fake.child.stdout.write(recovery); done.resolve() }) }
      } else throw new Error("Unexpected fake worker request")
      callback()
    }, final(callback) { fake.close(); callback() } })
    const client = createCodevalancheDesktopComputerUseHostClient({ executablePath: "sol22-fake-host", stateDir: "sol22-private-fake-state",
      spawnImpl: () => ({ ...fake.child, stdin, stdio: [stdin, ...fake.child.stdio!.slice(1)] }) })
    const runtime = createCodevalancheDesktopComputerUseRuntime({ env: {}, log() {}, readSettingsEnabled: async () => true, host: client })
    runtime.bindRunWorkspace(live.runId, "workspace")
    const request = (requestId: string, request: any) => runtime.host.request({ protocolVersion: version, requestId, runId: live.runId, turnId: "turn", request })
    try {
      assert.equal((await request("begin", { type: "begin_session", appId: "app", windowId: "window", grantId: "grant" })).response.type, "session_started")
      const response = await request("partial", { type: "act", sessionId: live.id, targetId: "window", observationId: "old-observation", actions: [{ type: "click", x: 1, y: 1, button: "left", count: 1 }] })
      assert.deepEqual(response, failure("partial"), "the uncertain action outcome must remain visible and must not be replayed")
      await done.promise
      const snapshot = runtime.readSnapshot()
      assert.equal(snapshot.activeSession, null)
      assert.equal(snapshot.authority.appliedState, "stopped", "confirmed later native recovery must dominate the older continuation")
      assert.equal(snapshot.authority.stopError, null)
    } finally { await client.stop() }
  })
}

function controlledRuntime() {
  let emit: ((event: CodevalancheDesktopComputerUseHostEvent) => void) | undefined
  const deferredBegins = new Set<string>()
  const pending = new Map<string, ReturnType<typeof Promise.withResolvers<CodevalancheComputerUseResponseEnvelope>>>()
  const host: CodevalancheDesktopComputerUseHostPort = {
    request(envelope) {
      if (envelope.request.type === "begin_session" && !deferredBegins.has(envelope.runId)) return Promise.resolve({ protocolVersion: version, requestId: envelope.requestId,
        response: { type: "session_started" as const, session: session(`session-${envelope.runId}`, envelope.runId) } })
      const reply = Promise.withResolvers<CodevalancheComputerUseResponseEnvelope>()
      pending.set(envelope.requestId, reply)
      return reply.promise
    },
    async control() { throw new Error("fixture Stop remains unconfirmed") }, async stop() {},
    onEvent(listener) { emit = listener; return () => { emit = undefined } },
  }
  const runtime = createCodevalancheDesktopComputerUseRuntime({ env: {}, log() {}, readSettingsEnabled: async () => true, host })
  const request = (id: string, runId = "old", type = "act", addressedSession = `session-${runId}`) => runtime.host.request({ protocolVersion: version, requestId: id, runId, turnId: "turn",
    request: { type, sessionId: addressedSession, appId: "app", windowId: "window", grantId: "grant" } })
  return { runtime, pending, request, deferBegin(runId: string) { deferredBegins.add(runId) }, emit(event: CodevalancheDesktopComputerUseHostEvent) { emit?.(event) },
    async begin(runId = "old") { runtime.bindRunWorkspace(runId, `workspace-${runId}`); return request(`begin-${runId}`, runId, "begin_session") },
    async entered(id: string) { for (let i = 0; !pending.has(id); i++) { assert.ok(i < 20, "request must actually reach host"); await new Promise(resolve => setImmediate(resolve)) } },
  }
}

test("V2-03 absent cleanup proof keeps the original uncertainty", async () => {
  const f = controlledRuntime(); await f.begin()
  const action = f.request("partial"); await f.entered("partial")
  f.pending.get("partial")!.resolve(failure("partial")); await action
  assert.equal(f.runtime.readSnapshot().authority.appliedState, "unknown")
  assert.equal(f.runtime.readSnapshot().authority.stopError, marker)
})

test("V2-03 an admission fence alone is not confirmed cleanup", async () => {
  const f = controlledRuntime(); await f.begin()
  const action = f.request("partial"); await f.entered("partial")
  await f.runtime.stopActiveSession()
  f.pending.get("partial")!.resolve(failure("partial")); await action
  assert.equal(f.runtime.readSnapshot().authority.appliedState, "unknown")
  assert.notEqual(f.runtime.readSnapshot().authority.stopError, null)
})

test("V2-03 another session's terminal event cannot hide this cleanup failure", async () => {
  const f = controlledRuntime(); await f.begin()
  const action = f.request("partial"); await f.entered("partial")
  f.emit({ type: "session_stopped", sessionId: "unrelated-session", reason: "owner_exited" })
  f.pending.get("partial")!.resolve(failure("partial")); await action
  assert.equal(f.runtime.readSnapshot().activeSession?.id, "session-old")
  assert.equal(f.runtime.readSnapshot().authority.appliedState, "unknown")
  assert.equal(f.runtime.readSnapshot().authority.stopError, marker)
})

test("V2-03 an old confirmed request cannot replace the new owner's valid error", async () => {
  const f = controlledRuntime(); await f.begin()
  const old = f.request("old-partial"); await f.entered("old-partial")
  f.deferBegin("new")
  const admitted = f.begin("new"); await f.entered("begin-new")
  f.emit({ type: "session_stopped", sessionId: "session-old", reason: "owner_exited" })
  f.pending.get("begin-new")!.resolve({ protocolVersion: version, requestId: "begin-new", response: { type: "session_started", session: session("session-new", "new") } })
  assert.equal((await admitted).response.type, "session_started")
  const next = f.request("new-partial", "new"); await f.entered("new-partial")
  const newError = marker + ":new-owner"
  f.pending.get("new-partial")!.resolve(failure("new-partial", newError)); await next
  f.pending.get("old-partial")!.resolve(failure("old-partial")); await old
  assert.equal(f.runtime.readSnapshot().activeSession?.id, "session-new")
  assert.equal(f.runtime.readSnapshot().authority.appliedState, "unknown")
  assert.equal(f.runtime.readSnapshot().authority.stopError, newError)
})

test("V2-03 confirmed cleanup also dominates the older rejected transport outcome", async () => {
  const f = controlledRuntime(); await f.begin()
  const action = f.request("partial"); await f.entered("partial")
  f.emit({ type: "session_stopped", sessionId: "session-old", reason: "owner_exited" })
  f.pending.get("partial")!.reject(new Error("computer_use_host_closed"))
  assert.equal((await action).response.type, "error")
  assert.equal(f.runtime.readSnapshot().authority.appliedState, "stopped")
  assert.equal(f.runtime.readSnapshot().authority.stopError, null)
})
