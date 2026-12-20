import assert from "node:assert/strict"
import test from "node:test"
import { createCodevalancheDesktopComputerUseRuntime } from "../../lib/desktop/codevalancheDesktopComputerUseRuntime.ts"
import {
  CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION as version,
  type CodevalancheComputerUseApplication,
  type CodevalancheComputerUseApplicationRule,
  type CodevalancheComputerUseResponseEnvelope,
} from "../../lib/desktop/codevalancheDesktopComputerUseProtocol.ts"
import { readCodevalancheWorkspaceComputerUseSession } from "../../lib/codevalanche/workspace/workspaceComputerUseSessionRegistry.ts"

let serial = 0
function fixture() {
  const suffix = ++serial
  const runId = `approval-lifetime-run-${suffix}`
  const workspaceId = `approval-lifetime-workspace-${suffix}`
  const grantId = `approval-lifetime-grant-${suffix}`
  const app: CodevalancheComputerUseApplication = {
    id: "fixture-app", identity: { canonicalId: "fixture-app", digest: "a".repeat(64) },
    displayName: "Fixture", isRunning: true,
    windows: [{ id: "fixture-window", appId: "fixture-app", title: "Fixture", bounds: { x: 0, y: 0, width: 20, height: 20 }, scaleFactor: 1, controlTier: "full" }],
  }
  const discoveryEntered = Promise.withResolvers<void>()
  assert.match(app.identity.digest, /^[a-f0-9]{64}$/u, "fixture identity must satisfy native ApplicationRule validation")
  const discoveryRelease = Promise.withResolvers<void>()
  const mutationEntered = Promise.withResolvers<void>()
  const mutationRelease = Promise.withResolvers<void>()
  let holdMutationResponse = false
  let enabled = true
  let nonce = ""
  let writes = 0
  let begins = 0
  let discoveries = 0
  let rule: CodevalancheComputerUseApplicationRule = {
    grantId, identity: app.identity, displayName: app.displayName, controlTier: "full", decision: "allow",
    scope: "always", sessionId: null, approvedAtMs: 1, revokedAtMs: 2,
  }
  const runtime = createCodevalancheDesktopComputerUseRuntime({ env: {}, readSettingsEnabled: async () => enabled, now: () => 100, host: {
    async request(envelope) {
      const request = envelope.request
      const reply = (response: CodevalancheComputerUseResponseEnvelope["response"]) => ({ protocolVersion: version, requestId: envelope.requestId, response })
      if (request.type === "begin_session") {
        begins++
        return writes === 0
          ? reply({ type: "error", error: { code: "app_approval_required", message: "Fixture approval", retryable: true } })
          : reply({ type: "session_started", session: { id: `session-${suffix}`, runId, turnId: "turn", target: app.windows[0], startedAtMs: 100 } })
      }
      if (request.type === "list_apps") {
        if (++discoveries > 1) {
          discoveryEntered.resolve()
          await discoveryRelease.promise
        }
        return reply({ type: "apps", apps: [app] })
      }
      if (request.type === "upsert_rule") {
        assert.equal(envelope.runId, "codevalanche-settings")
        rule = request.rule as CodevalancheComputerUseApplicationRule
        writes++
        mutationEntered.resolve()
        if (holdMutationResponse) await mutationRelease.promise
        return reply({ type: "rule_updated", rule, activeSessionIds: [], invalidatedSessionIds: [] })
      }
      if (request.type === "revoke_rule") {
        assert.equal(request.grantId, grantId)
        rule = { ...rule, revokedAtMs: rule.revokedAtMs ?? 100 }
        return reply({ type: "rule_revoked", grantId, activeSessionIds: [], invalidatedSessionIds: [] })
      }
      if (request.type === "stop_session") return reply({ type: "session_stopped", sessionId: String(request.sessionId), reason: "owner_exited" })
      throw new Error(`Unexpected fixture request ${request.type}`)
    },
    async stop() {},
  } })
  runtime.bindRunWorkspace(runId, workspaceId)
  const begin = runtime.host.request({ protocolVersion: version, requestId: `begin-${suffix}`, runId, turnId: "turn", request: { type: "begin_session", appId: app.id, windowId: app.windows[0].id, grantId } })
  return {
    runtime, runId, workspaceId, grantId, begin, discoveryEntered, discoveryRelease, mutationEntered, mutationRelease,
    nonce: () => nonce, writes: () => writes, begins: () => begins, rule: () => rule,
    holdMutationResponse: () => { holdMutationResponse = true },
    setEnabled: (value: boolean) => { enabled = value },
    async allow() {
      for (let tick = 0; tick < 50 && !readCodevalancheWorkspaceComputerUseSession(workspaceId)?.pendingDecision; tick++) {
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
      nonce = readCodevalancheWorkspaceComputerUseSession(workspaceId)?.pendingDecision?.nonce ?? ""
      assert.ok(nonce)
      assert.notEqual(nonce, grantId)
      return runtime.decideAppAccess({ workspaceId, nonce, decision: "allow_always" })
    },
  }
}

for (const retirement of ["workspace_stop", "end_run", "revoke_rule", "global_stop"] as const) {
  test(`an Allow awaiting app discovery cannot write a grant after ${retirement}`, async () => {
    const f = fixture()
    const rejected = assert.rejects(f.allow(), /computer_use_decision_stale/u)
    await f.discoveryEntered.promise
    if (retirement === "workspace_stop") await f.runtime.stopWorkspaceSession(f.workspaceId, `pending-${f.runId}`)
    else if (retirement === "end_run") await f.runtime.endRun(f.runId, "run_cancelled")
    else if (retirement === "revoke_rule") await f.runtime.revokeRule(f.grantId)
    else await f.runtime.stopActiveSession()
    assert.equal((await f.begin).response.type, "error")
    f.discoveryRelease.resolve()
    await rejected
    assert.equal(f.writes(), 0, "retired UI approval must fail before native upsert, not only after its reply")
    assert.notEqual(f.rule().revokedAtMs, null)
    assert.equal(f.runtime.readSnapshot().activeSession, null)
    assert.equal(readCodevalancheWorkspaceComputerUseSession(f.workspaceId)?.pendingDecision ?? null, null)
  })
}

for (const unrelatedRetirement of [false, true]) {
  test(`a valid uncached Allow persists once and resumes${unrelatedRetirement ? " despite another workspace ending" : ""}`, async () => {
    const f = fixture()
    const allowed = f.allow()
    await f.discoveryEntered.promise
    if (unrelatedRetirement) {
      f.runtime.bindRunWorkspace("unrelated-run", "unrelated-workspace")
      await f.runtime.endRun("unrelated-run", "run_cancelled")
    }
    f.discoveryRelease.resolve()
    assert.equal((await allowed).ok, true)
    assert.equal((await f.begin).response.type, "session_started")
    assert.equal(f.writes(), 1)
    assert.equal(f.rule().scope, "always")
    assert.equal(f.rule().revokedAtMs, null)
    await f.runtime.endRun(f.runId)
  })
}

for (const retirement of ["generation_rebound", "workspace_rebound"] as const) {
  test(`an unchanged pending nonce cannot approve after its ${retirement}`, async () => {
    const f = fixture()
    const rejected = assert.rejects(f.allow(), /computer_use_decision_stale/u)
    await f.discoveryEntered.promise
    if (retirement === "generation_rebound") {
      f.runtime.releaseRunWorkspace(f.runId)
      f.runtime.bindRunWorkspace(f.runId, f.workspaceId)
    } else f.runtime.bindRunWorkspace(f.runId, "replacement-workspace")
    f.discoveryRelease.resolve()
    await rejected
    assert.equal(f.writes(), 0)
    await f.runtime.endRun(f.runId)
    assert.equal((await f.begin).response.type, "error")
  })
}

test("Stop during an already dispatched grant write still fences late UI settlement without claiming rollback", async () => {
  const f = fixture()
  f.holdMutationResponse()
  const rejected = assert.rejects(f.allow(), /computer_use_decision_stale/u)
  await f.discoveryEntered.promise
  f.discoveryRelease.resolve()
  await f.mutationEntered.promise
  assert.equal(f.writes(), 1)
  await f.runtime.stopWorkspaceSession(f.workspaceId, `pending-${f.runId}`)
  f.mutationRelease.resolve()
  await rejected
  assert.equal((await f.begin).response.type, "error")
  assert.equal(f.writes(), 1, "the pre-dispatched native mutation is not silently reported undone")
  assert.equal(f.runtime.readSnapshot().activeSession, null)
  assert.equal(readCodevalancheWorkspaceComputerUseSession(f.workspaceId)?.pendingDecision ?? null, null)
})

test("approval resumption rereads Off even without a status request", async () => {
  const f = fixture()
  f.holdMutationResponse()
  const allowed = f.allow()
  await f.discoveryEntered.promise
  f.discoveryRelease.resolve()
  await f.mutationEntered.promise
  f.setEnabled(false)
  f.mutationRelease.resolve()
  await allowed
  assert.equal((await f.begin).response.type, "error")
  assert.equal(f.begins(), 1, "the pre-Off approval error is the only begin dispatched")
  assert.equal(f.runtime.readSnapshot().activeSession, null)
})

for (const retirement of ["generation_rebound", "workspace_rebound"] as const) {
  test(`a dispatched grant's late reply cannot settle or resume after ${retirement}`, async () => {
    const f = fixture()
    f.holdMutationResponse()
    const rejected = assert.rejects(f.allow(), /computer_use_decision_stale/u)
    await f.discoveryEntered.promise
    f.discoveryRelease.resolve()
    await f.mutationEntered.promise
    assert.equal(f.writes(), 1)
    if (retirement === "generation_rebound") {
      f.runtime.releaseRunWorkspace(f.runId)
      f.runtime.bindRunWorkspace(f.runId, f.workspaceId)
    } else f.runtime.bindRunWorkspace(f.runId, "replacement-workspace")
    f.mutationRelease.resolve()
    await rejected
    assert.equal(f.begins(), 1, "a reply owned by the old binding must not resume begin_session under the new owner")
    assert.equal(f.runtime.readSnapshot().activeSession, null)
    assert.equal(readCodevalancheWorkspaceComputerUseSession(f.workspaceId)?.pendingDecision?.nonce, f.nonce(),
      "the stale Allow must not settle the pending UI decision")
    assert.equal(f.writes(), 1)
    assert.equal(f.rule().revokedAtMs, null, "rejecting the late reply does not undo the grant already dispatched")
    await f.runtime.endRun(f.runId)
    assert.equal((await f.begin).response.type, "error")
  })
}
