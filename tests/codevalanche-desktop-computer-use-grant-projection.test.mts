import assert from "node:assert/strict"
import test from "node:test"
import { createCodevalancheDesktopComputerUseRuntime } from "../lib/desktop/codevalancheDesktopComputerUseRuntime.ts"
import { CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION as version, type CodevalancheComputerUseResponseEnvelope, type CodevalancheComputerUseApplication } from "../lib/desktop/codevalancheDesktopComputerUseProtocol.ts"
import { readCodevalancheWorkspaceComputerUseSession } from "../lib/codevalanche/workspace/workspaceComputerUseSessionRegistry.ts"

let serial = 0
function fixture() {
  const id = ++serial, runId = `projection-run-${id}`, workspaceId = `projection-workspace-${id}`
  const apps: CodevalancheComputerUseApplication[] = ["a", "b"].map(name => ({
    id: `app-${name}`, identity: { canonicalId: `fixture-${name}`, digest: `digest-${name}` }, displayName: name, isRunning: true,
    windows: [{ id: `window-${name}`, appId: `app-${name}`, title: name, bounds: { x: 0, y: 0, width: 20, height: 20 }, scaleFactor: 1, controlTier: "full" }],
  }))
  const session = { id: `session-${id}`, runId, turnId: "turn", target: apps[0].windows[0], startedAtMs: 1 }
  let currentSession = session
  const observation = { id: `observation-${id}`, targetId: "window-a", capturedAtMs: 1, screenshot: null, accessibility: { tree: "fixture", focusedElement: null, selectedText: null } }
  const delayed = Promise.withResolvers<CodevalancheComputerUseResponseEnvelope>()
  const entered = Promise.withResolvers<void>()
  let delayType = "", failure = "", replay = false, approvalRequired = false
  const runtime = createCodevalancheDesktopComputerUseRuntime({ env: {}, readSettingsEnabled: async () => true, host: {
    async request(envelope) {
      const request = envelope.request
      const reply = (response: CodevalancheComputerUseResponseEnvelope["response"]) => ({ protocolVersion: version, requestId: envelope.requestId, response })
      if (request.type === delayType) { entered.resolve(); return delayed.promise }
      if (request.type === "list_apps") return reply({ type: "apps", apps })
      if (request.type === "begin_session") return approvalRequired
        ? reply({ type: "error", error: { code: "app_approval_required", message: "Fixture approval", retryable: true } })
        : reply({ type: "session_started", session: currentSession })
      if (request.type === "observe") return reply({ type: "observation", observation })
      if (request.type === "act") return reply({ type: "action_completed", observation })
      if (request.type === "stop_session") return reply({ type: "session_stopped", sessionId: String(request.sessionId), reason: "user_requested" })
      if (request.type === "revoke_rule" || request.type === "upsert_rule") {
        if (failure === "transport") throw new Error("computer_use_host_request_timed_out")
        if (failure === "legacy") return reply({ type: "rule_revoked", grantId: String(request.grantId) } as never)
        if (failure) return reply({ type: "error", error: { code: failure === "validation" ? "request_invalid" : "unavailable", message: "synthetic failure", retryable: false } })
        const relevant = request.type === "revoke_rule" ? request.grantId === "grant-a"
          : (request.rule as { identity: { canonicalId: string } }).identity.canonicalId === "fixture-a"
        const snapshot = { invalidatedSessionIds: relevant && !replay ? [session.id] : [], activeSessionIds: relevant ? [] : [session.id] }
        return request.type === "revoke_rule" ? reply({ type: "rule_revoked", grantId: String(request.grantId), ...snapshot })
          : reply({ type: "rule_updated", rule: request.rule as never, ...snapshot })
      }
      throw new Error(`unexpected request ${request.type}`)
    }, stop: async () => {},
  } })
  runtime.bindRunWorkspace(runId, workspaceId)
  const request = (type: string) => runtime.host.request({ protocolVersion: version, requestId: `request-${type}-${id}`, runId, turnId: "turn", request: { type, appId: "app-a", windowId: "window-a", grantId: "grant-a", sessionId: currentSession.id, targetId: "window-a", observationId: observation.id, actions: [] } })
  const begin = async () => { await request("list_apps"); await request("begin_session"); await request("observe") }
  return { runtime, request, begin, session, observation, workspaceId, entered, delayed, delay: (type: string) => { delayType = type }, fail: (kind: string) => { failure = kind }, replay: () => { replay = true }, requireApproval: () => { approvalRequired = true }, nextSession: () => { currentSession = { ...session, id: session.id + "-new" }; return currentSession } }
}

for (const action of ["revoke", "deny"] as const) {
  test(`acknowledged ${action} retires live session, latest observation and workspace activity`, async () => {
    const f = fixture(); await f.begin()
    if (action === "revoke") await f.runtime.revokeRule("grant-a"); else await f.runtime.upsertDeniedRule("app-a")
    assert.equal(f.runtime.readSnapshot().activeSession, null)
    assert.equal(f.runtime.readSnapshot().latestObservation, null)
    assert.equal(readCodevalancheWorkspaceComputerUseSession(f.workspaceId)?.status, "stopped")
  })
}

for (const type of ["begin_session", "observe", "act"] as const) {
  test(`a delayed ${type} reply cannot resurrect projection after revoke acknowledgement`, async () => {
    const f = fixture()
    if (type === "begin_session") await f.request("list_apps"); else await f.begin()
    f.delay(type)
    const pending = f.request(type); await f.entered.promise
    await f.runtime.revokeRule("grant-a")
    f.delayed.resolve({ protocolVersion: version, requestId: "late", response: type === "begin_session" ? { type: "session_started", session: f.session }
      : type === "observe" ? { type: "observation", observation: f.observation } : { type: "action_completed", observation: f.observation } })
    const reply = await pending
    assert.equal(reply.response.type, "error")
    assert.equal(f.runtime.readSnapshot().activeSession, null)
    assert.equal(f.runtime.readSnapshot().latestObservation, null)
    assert.notEqual(readCodevalancheWorkspaceComputerUseSession(f.workspaceId)?.status, "observing")
    assert.notEqual(readCodevalancheWorkspaceComputerUseSession(f.workspaceId)?.status, "acting")
  })
}

test("unrelated application deny leaves valid session and its delayed observation intact", async () => {
  const f = fixture(); await f.begin(); f.delay("observe")
  const pending = f.request("observe"); await f.entered.promise
  await f.runtime.upsertDeniedRule("app-b")
  f.delayed.resolve({ protocolVersion: version, requestId: "late", response: { type: "observation", observation: f.observation } })
  assert.equal((await pending).response.type, "observation")
  assert.equal(f.runtime.readSnapshot().activeSession?.id, f.session.id)
  assert.equal(f.runtime.readSnapshot().latestObservation?.id, f.observation.id)
})

for (const failure of ["save", "transport"] as const) {
  test(`mutation ${failure} failure clears uncertain projections and fences delayed observation`, async () => {
    const f = fixture(); await f.begin(); f.delay("observe"); f.fail(failure)
    const pending = f.request("observe"); await f.entered.promise
    await assert.rejects(f.runtime.revokeRule("unrelated-grant"))
    f.delayed.resolve({ protocolVersion: version, requestId: "late", response: { type: "observation", observation: f.observation } })
    assert.equal((await pending).response.type, "error")
    assert.equal(f.runtime.readSnapshot().activeSession, null)
    assert.equal(f.runtime.readSnapshot().latestObservation, null)
    assert.equal(readCodevalancheWorkspaceComputerUseSession(f.workspaceId)?.status, "failed")
  })
}

test("native validation refusal before policy mutation does not retire a valid session", async () => {
  const f = fixture(); await f.begin(); f.fail("validation")
  await assert.rejects(f.runtime.revokeRule("invalid"))
  assert.equal(f.runtime.readSnapshot().activeSession?.id, f.session.id)
  assert.equal(f.runtime.readSnapshot().latestObservation?.id, f.observation.id)
})

test("replayed revoke with no new invalidations reconciles the authoritative empty active list", async () => {
  const f = fixture(); await f.begin(); f.replay()
  await f.runtime.revokeRule("grant-a")
  assert.equal(f.runtime.readSnapshot().activeSession, null)
  assert.equal(f.runtime.readSnapshot().latestObservation, null)
  assert.equal(readCodevalancheWorkspaceComputerUseSession(f.workspaceId)?.status, "stopped")
})

test("a legacy mutation ack missing authoritative session lists is refused and retires uncertain state", async () => {
  const f = fixture(); await f.begin(); f.fail("legacy")
  await assert.rejects(f.runtime.revokeRule("grant-a"), /computer_use_response_invalid/)
  assert.equal(f.runtime.readSnapshot().activeSession, null)
  assert.equal(f.runtime.readSnapshot().latestObservation, null)
  assert.equal(readCodevalancheWorkspaceComputerUseSession(f.workspaceId)?.status, "failed")
})

test("a delayed begin cannot resurrect after a replayed revoke reports an empty active list", async () => {
  const f = fixture(); await f.request("list_apps"); f.delay("begin_session"); f.replay()
  const pending = f.request("begin_session"); await f.entered.promise
  await f.runtime.revokeRule("grant-a")
  f.delayed.resolve({ protocolVersion: version, requestId: "late", response: { type: "session_started", session: f.session } })
  assert.equal((await pending).response.type, "error")
  assert.equal(f.runtime.readSnapshot().activeSession, null)
})

test("an older management snapshot does not retire a session admitted after its request", async () => {
  const f = fixture(); await f.begin(); f.delay("revoke_rule")
  const revoking = f.runtime.revokeRule("grant-a"); await f.entered.promise
  const next = f.nextSession(); await f.request("begin_session")
  f.delayed.resolve({ protocolVersion: version, requestId: "late-ack", response: { type: "rule_revoked", grantId: "grant-a", invalidatedSessionIds: [f.session.id], activeSessionIds: [] } })
  await revoking
  assert.equal(f.runtime.readSnapshot().activeSession?.id, next.id)
})

for (const control of ["deny", "revoke", "decision"] as const) {
  test(`pending approval and its waiter retire after ${control} acknowledgement`, async () => {
    const f = fixture(); await f.request("list_apps"); f.requireApproval()
    const pending = f.request("begin_session"); await new Promise(resolve => setImmediate(resolve))
    assert.equal(readCodevalancheWorkspaceComputerUseSession(f.workspaceId)?.status, "waiting_app_approval")
    if (control === "deny") await f.runtime.upsertDeniedRule("app-a")
    else if (control === "revoke") await f.runtime.revokeRule("grant-a")
    else assert.equal((await f.runtime.decideAppAccess({ workspaceId: f.workspaceId, nonce: readCodevalancheWorkspaceComputerUseSession(f.workspaceId)!.pendingDecision!.nonce, decision: "deny" })).ok, true)
    assert.equal((await pending).response.type, "error")
    assert.equal(readCodevalancheWorkspaceComputerUseSession(f.workspaceId)?.status, "stopped")
    await assert.rejects(f.runtime.decideAppAccess({ workspaceId: f.workspaceId, nonce: "grant-a", decision: "allow_once" }), /computer_use_decision_stale/)
  })
}

test("deny of an unrelated app preserves a pending approval until its owner ends", async () => {
  const f = fixture(); await f.request("list_apps"); f.requireApproval()
  const pending = f.request("begin_session"); await new Promise(resolve => setImmediate(resolve))
  await f.runtime.upsertDeniedRule("app-b")
  assert.equal(readCodevalancheWorkspaceComputerUseSession(f.workspaceId)?.status, "waiting_app_approval")
  await f.runtime.endRun(f.session.runId)
  assert.equal((await pending).response.type, "error")
})

test("an approval-required response arriving after deny cannot restore the old approval card", async () => {
  const f = fixture(); await f.request("list_apps"); f.delay("begin_session")
  const pending = f.request("begin_session"); await f.entered.promise
  await f.runtime.upsertDeniedRule("app-a")
  f.delayed.resolve({ protocolVersion: version, requestId: "late", response: { type: "error", error: { code: "app_approval_required", message: "stale", retryable: true } } })
  const result = await pending
  assert.equal(result.response.type === "error" && result.response.error.code, "session_not_found")
  assert.notEqual(readCodevalancheWorkspaceComputerUseSession(f.workspaceId)?.status, "waiting_app_approval")
})

for (const outcome of ["error", "timeout"] as const) {
  test(`an old observe ${outcome} cannot clear a newer observation or fail the new session`, async () => {
    const f = fixture(); await f.begin(); f.delay("observe")
    const old = f.request("observe"); await f.entered.promise
    await f.runtime.revokeRule("grant-a")
    const next = f.nextSession(); f.delay(""); await f.request("begin_session"); await f.request("observe")
    const before = f.runtime.readSnapshot()
    if (outcome === "timeout") f.delayed.reject(new Error("computer_use_host_request_timed_out"))
    else f.delayed.resolve({ protocolVersion: version, requestId: "old-error", response: { type: "error", error: { code: "target_changed", message: "old target", retryable: false } } })
    await old
    assert.equal(f.runtime.readSnapshot().activeSession?.id, next.id)
    assert.equal(f.runtime.readSnapshot().latestObservation?.id, before.latestObservation?.id)
    const activity = readCodevalancheWorkspaceComputerUseSession(f.workspaceId)
    assert.equal(activity?.sessionId, next.id)
    assert.equal(activity?.status, "observing")
  })
}

test("an older mutation failure cannot fail a newer admitted session's activity", async () => {
  const f = fixture(); await f.begin(); f.delay("revoke_rule")
  const old = f.runtime.revokeRule("grant-a"); await f.entered.promise
  const next = f.nextSession(); await f.request("begin_session")
  f.delayed.resolve({ protocolVersion: version, requestId: "old-failure", response: { type: "error", error: { code: "unavailable", message: "old mutation failed", retryable: false } } })
  await assert.rejects(old)
  assert.equal(f.runtime.readSnapshot().activeSession?.id, next.id)
  assert.equal(readCodevalancheWorkspaceComputerUseSession(f.workspaceId)?.status, "observing")
})

for (const scope of [{ runId: "codevalanche-settings", turnId: "turn" }, { runId: "run", turnId: "codevalanche-settings" }, { runId: "codevalanche-settings", turnId: "codevalanche-settings" }]) {
  test(`agent host port cannot impersonate Settings management ${scope.runId}/${scope.turnId}`, async () => {
    const f = fixture(); await f.begin()
    const response = await f.runtime.host.request({ protocolVersion: version, requestId: "spoof-settings", ...scope, request: { type: "stop_session", sessionId: f.session.id, reason: "user_requested" } })
    assert.equal(response.response.type, "error")
    assert.equal(f.runtime.readSnapshot().activeSession?.id, f.session.id)
    await f.runtime.stopActiveSession()
    assert.equal(f.runtime.readSnapshot().activeSession, null, "the actual Settings management path remains usable")
  })
}
