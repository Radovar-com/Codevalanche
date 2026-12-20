import assert from "node:assert/strict"
import test from "node:test"

import {
  CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION as version,
  type CodevalancheComputerUseApplication,
  type CodevalancheComputerUseResponseEnvelope,
} from "../../lib/desktop/codevalancheDesktopComputerUseProtocol.ts"
import { createCodevalancheDesktopComputerUseRuntime } from "../../lib/desktop/codevalancheDesktopComputerUseRuntime.ts"
import {
  clearCodevalancheWorkspaceComputerUseSession,
  readCodevalancheWorkspaceComputerUseSession,
} from "../../lib/codevalanche/workspace/workspaceComputerUseSessionRegistry.ts"

/**
 * M5 — revoking Computer Use closes the ACTIVE session.
 *
 * A session is bound to one approved window and one grant. Until now the
 * runtime answered a revoke by clearing its own snapshot, and the next tool
 * call addressed to the dead session was still forwarded to the native host —
 * the only process that can actually click. These are the three ways the
 * approval is withdrawn: the per-application grant is revoked, the grant is
 * denied, and Computer Use is switched off in Settings.
 */

let serial = 0

function fixture(options: { enabled?: () => boolean } = {}) {
  const id = ++serial
  const runId = `revocation-run-${id}`
  const workspaceId = `revocation-workspace-${id}`
  clearCodevalancheWorkspaceComputerUseSession(workspaceId)
  const apps: readonly CodevalancheComputerUseApplication[] = [{
    id: "app-a",
    identity: { canonicalId: "fixture-a", digest: "digest-a" },
    displayName: "Fixture A",
    isRunning: true,
    windows: [{
      id: "window-a",
      appId: "app-a",
      title: "Fixture A",
      bounds: { x: 0, y: 0, width: 20, height: 20 },
      scaleFactor: 1,
      controlTier: "full",
    }],
  }]
  const session = {
    id: `session-${id}`,
    runId,
    turnId: "turn",
    target: apps[0]!.windows[0]!,
    startedAtMs: 1,
  }
  const observation = {
    id: `observation-${id}`,
    targetId: "window-a",
    capturedAtMs: 1,
    screenshot: null,
    accessibility: null,
  }
  const calls: string[] = []
  const stopped: string[] = []
  const delayed = Promise.withResolvers<CodevalancheComputerUseResponseEnvelope>()
  const entered = Promise.withResolvers<void>()
  let delayType = ""
  let approvalRequired = false
  const runtime = createCodevalancheDesktopComputerUseRuntime({
    env: {},
    readSettingsEnabled: async () => options.enabled?.() ?? true,
    host: {
      async request(envelope) {
        const request = envelope.request
        calls.push(String(request.type))
        const reply = (response: CodevalancheComputerUseResponseEnvelope["response"]) =>
          ({ protocolVersion: version, requestId: envelope.requestId, response })
        if (request.type === delayType) {
          entered.resolve()
          return await delayed.promise
        }
        if (request.type === "hello") {
          return reply({
            type: "hello",
            capabilities: {
              platform: "windows",
              capture: true,
              accessibility: true,
              input: true,
              globalEscape: true,
              screenRecordingPermission: "not_required",
              accessibilityPermission: "not_required",
            },
          })
        }
        if (request.type === "list_rules") return reply({ type: "rules", rules: [] })
        if (request.type === "list_apps") return reply({ type: "apps", apps })
        if (request.type === "begin_session") {
          return approvalRequired
            ? reply({ type: "error", error: { code: "app_approval_required", message: "Fixture approval", retryable: true } })
            : reply({ type: "session_started", session })
        }
        if (request.type === "observe") return reply({ type: "observation", observation })
        if (request.type === "act") return reply({ type: "action_completed", observation })
        if (request.type === "stop_session") {
          stopped.push(String(request.sessionId))
          return reply({ type: "session_stopped", sessionId: String(request.sessionId), reason: "user_requested" })
        }
        if (request.type === "revoke_rule") {
          return reply({
            type: "rule_revoked",
            grantId: String(request.grantId),
            invalidatedSessionIds: request.grantId === "grant-a" ? [session.id] : [],
            activeSessionIds: request.grantId === "grant-a" ? [] : [session.id],
          })
        }
        throw new Error(`unexpected request ${String(request.type)}`)
      },
      stop: async () => {},
    },
  })
  runtime.bindRunWorkspace(runId, workspaceId)
  const request = (type: string, extra: Record<string, unknown> = {}) => runtime.host.request({
    protocolVersion: version,
    requestId: `request-${type}-${id}-${calls.length}`,
    runId,
    turnId: "turn",
    request: {
      type,
      appId: "app-a",
      windowId: "window-a",
      grantId: "grant-a",
      observationId: observation.id,
      actions: [{ type: "click", x: 1, y: 1 }],
      ...extra,
    },
  })
  return {
    runtime,
    request,
    session,
    observation,
    workspaceId,
    calls,
    stopped,
    entered,
    delayed,
    delay: (type: string) => { delayType = type },
    requireApproval: () => { approvalRequired = true },
    async begin() {
      await request("list_apps")
      await request("begin_session")
      await request("observe", { sessionId: session.id })
    },
  }
}

test("a revoked grant refuses the next action on its session, and the action never reaches the host", async () => {
  const f = fixture()
  await f.begin()
  assert.equal(f.runtime.readSnapshot().activeSession?.id, f.session.id)

  await f.runtime.revokeRule("grant-a")
  assert.equal(f.runtime.readSnapshot().activeSession, null, "the revoked session is gone from the snapshot")

  const before = f.calls.length
  const refused = await f.request("act", { sessionId: f.session.id })
  assert.equal(refused.response.type, "error")
  assert.equal(refused.response.type === "error" ? refused.response.error.code : null, "session_not_found")
  assert.match(
    refused.response.type === "error" ? refused.response.error.message : "",
    /withdrawn/iu,
    "the refusal names the withdrawn approval rather than a generic failure",
  )
  assert.deepEqual(f.calls.slice(before), [], "nothing was forwarded to the native host after the revoke")

  const observing = await f.request("observe", { sessionId: f.session.id })
  assert.equal(observing.response.type === "error" ? observing.response.error.code : null, "session_not_found")
  assert.equal(f.calls.slice(before).length, 0, "an observe on the dead session does not reach the host either")
  assert.equal(f.runtime.readSnapshot().latestObservation, null)
})

test("an action already in flight when the revoke lands is refused, not applied", async () => {
  const f = fixture()
  await f.begin()
  f.delay("act")
  const pending = f.request("act", { sessionId: f.session.id })
  await f.entered.promise

  await f.runtime.revokeRule("grant-a")
  // The native host answers the in-flight action as if it had succeeded. The
  // runtime must not hand that result to the agent, and must not publish the
  // observation that came back with it.
  f.delayed.resolve({
    protocolVersion: version,
    requestId: "late-act",
    response: { type: "action_completed", observation: f.observation },
  })
  const answer = await pending

  assert.equal(answer.response.type, "error")
  assert.equal(answer.response.type === "error" ? answer.response.error.code : null, "session_not_found")
  assert.equal(f.runtime.readSnapshot().activeSession, null)
  assert.equal(f.runtime.readSnapshot().latestObservation, null)
  assert.notEqual(readCodevalancheWorkspaceComputerUseSession(f.workspaceId)?.status, "acting")

  const after = f.calls.length
  const queued = await f.request("act", { sessionId: f.session.id })
  assert.equal(queued.response.type === "error" ? queued.response.error.code : null, "session_not_found")
  assert.deepEqual(f.calls.slice(after), [], "no queued action executes after the revoke")
})

test("switching Computer Use off in Settings ends the live session and releases a waiting approval", async () => {
  let enabled = true
  const f = fixture({ enabled: () => enabled })
  await f.begin()
  assert.equal(f.runtime.readSnapshot().activeSession?.id, f.session.id)

  enabled = false
  const refused = await f.request("observe", { sessionId: f.session.id })
  assert.equal(refused.response.type, "error")
  assert.match(
    refused.response.type === "error" ? refused.response.error.message : "",
    /disabled in Codevalanche Settings/u,
  )
  assert.deepEqual(f.stopped, [f.session.id], "the live session is stopped on the host, not merely hidden")
  assert.equal(f.runtime.readSnapshot().activeSession, null)
  assert.equal(f.runtime.readSnapshot().latestObservation, null)
  assert.equal(readCodevalancheWorkspaceComputerUseSession(f.workspaceId)?.status, "stopped")

  enabled = true
  const stale = await f.request("act", { sessionId: f.session.id })
  assert.equal(stale.response.type === "error" ? stale.response.error.code : null, "session_not_found")
  assert.equal(f.calls.includes("act"), false, "no action reached the host across the whole disable")
})

test("a pending application approval is released when Settings switches Computer Use off", async () => {
  let enabled = true
  const f = fixture({ enabled: () => enabled })
  await f.request("list_apps")
  f.requireApproval()
  const waiting = f.request("begin_session")
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(readCodevalancheWorkspaceComputerUseSession(f.workspaceId)?.status, "waiting_app_approval")

  enabled = false
  await f.request("list_apps")
  const answer = await waiting
  assert.equal(answer.response.type, "error")
  assert.match(
    answer.response.type === "error" ? answer.response.error.message : "",
    /disabled in Codevalanche Settings/u,
  )
  assert.equal(readCodevalancheWorkspaceComputerUseSession(f.workspaceId)?.status, "stopped")
})

test("reading Settings status while Computer Use is off ends the session the toggle left behind", async () => {
  let enabled = true
  const f = fixture({ enabled: () => enabled })
  await f.begin()

  enabled = false
  const status = await f.runtime.status()
  assert.equal(status.activeSession, null, "status never reports a session the switch has ended")
  assert.deepEqual(f.stopped, [f.session.id])
  assert.equal(f.runtime.readSnapshot().activeSession, null)
})
