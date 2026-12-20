import assert from "node:assert/strict"
import test from "node:test"
import type { CodevalancheDesktopComputerUseHostEvent } from "../../lib/desktop/codevalancheDesktopComputerUseAuthority.ts"
import { createCodevalancheDesktopComputerUseRuntime } from "../../lib/desktop/codevalancheDesktopComputerUseRuntime.ts"
import {
  CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION as version,
  type CodevalancheComputerUseRequestEnvelope,
  type CodevalancheComputerUseResponseEnvelope,
} from "../../lib/desktop/codevalancheDesktopComputerUseProtocol.ts"

let serial = 0
function fixture() {
  const runId = `admission-${++serial}`
  const workspaceId = `workspace-${runId}`
  const calls: CodevalancheComputerUseRequestEnvelope[] = []
  let enabled = true
  let pauseSettings = false
  let pauseBegin = false
  let rejectStop = false
  let pauseStop = false
  let hostListener: ((event: CodevalancheDesktopComputerUseHostEvent) => void) | undefined
  const settingEntered = Promise.withResolvers<void>()
  const settingRelease = Promise.withResolvers<boolean>()
  const beginEntered = Promise.withResolvers<void>()
  const beginRelease = Promise.withResolvers<void>()
  const stopEntered = Promise.withResolvers<void>()
  const stopRelease = Promise.withResolvers<void>()
  const session = {
    id: `session-${runId}`, runId, turnId: "turn",
    target: { id: "window", appId: "app", title: "Fixture", bounds: { x: 0, y: 0, width: 20, height: 20 }, scaleFactor: 1, controlTier: "full" as const },
    startedAtMs: 1,
  }
  const runtime = createCodevalancheDesktopComputerUseRuntime({
    env: {}, log() {},
    readSettingsEnabled: async () => {
      if (pauseSettings) { pauseSettings = false; settingEntered.resolve(); return settingRelease.promise }
      return enabled
    },
    host: {
      async request(envelope) {
        calls.push(envelope)
        const reply = (response: CodevalancheComputerUseResponseEnvelope["response"]) => ({ protocolVersion: version, requestId: envelope.requestId, response })
        switch (envelope.request.type) {
          case "begin_session":
            beginEntered.resolve()
            if (pauseBegin) await beginRelease.promise
            return reply({ type: "session_started", session })
          case "launch_app": return reply({ type: "apps", apps: [] })
          case "stop_session":
            if (pauseStop) { pauseStop = false; stopEntered.resolve(); await stopRelease.promise }
            if (rejectStop) throw new Error("fixture_stop_unavailable")
            return reply({ type: "session_stopped", sessionId: String(envelope.request.sessionId), reason: "user_requested" })
          default: throw new Error(`Unexpected fixture request ${envelope.request.type}`)
        }
      },
      async stop() {},
      onEvent(listener) { hostListener = listener; return () => { hostListener = undefined } },
    },
  })
  runtime.bindRunWorkspace(runId, workspaceId)
  function request(type = "begin_session") {
    return runtime.host.request({ protocolVersion: version, requestId: `request-${++serial}`, runId, turnId: "turn",
      request: { type, appId: "app", windowId: "window", grantId: `grant-${serial}` } })
  }
  return { runId, workspaceId, calls, runtime, request, session, settingEntered, settingRelease, beginEntered, beginRelease, stopEntered, stopRelease,
    setEnabled(value: boolean) { enabled = value },
    holdSettings() { pauseSettings = true },
    holdBegin() { pauseBegin = true },
    holdStop() { pauseStop = true },
    failStop() { rejectStop = true },
    emit(event: CodevalancheDesktopComputerUseHostEvent) { hostListener?.(event) },
  }
}

for (const retirement of ["end_run", "release_binding", "rebind"] as const) {
  for (const verb of ["begin_session", "launch_app"]) {
    test(`${verb} cannot adopt a new owner generation after ${retirement} during settings read`, async () => {
      const f = fixture()
      f.holdSettings()
      const pending = f.request(verb)
      await f.settingEntered.promise
      if (retirement === "end_run") await f.runtime.endRun(f.runId)
      else if (retirement === "release_binding") f.runtime.releaseRunWorkspace(f.runId)
      else f.runtime.bindRunWorkspace(f.runId, "replacement-workspace")
      f.settingRelease.resolve(true)
      assert.equal((await pending).response.type, "error")
      assert.equal(f.calls.length, 0, "withdrawn request must be refused before native dispatch")
      assert.equal(f.runtime.readSnapshot().activeSession, null)
    })
  }
}

test("a new effect request from a released owner cannot reacquire authority without registration", async () => {
  const f = fixture()
  f.runtime.releaseRunWorkspace(f.runId)
  assert.equal((await f.request("launch_app")).response.type, "error")
  assert.equal(f.calls.length, 0)
})

test("global Stop fences an unpublished begin and cleans its late native session by exact id", async () => {
  const f = fixture()
  f.holdBegin()
  const pending = f.request()
  await f.beginEntered.promise
  await f.runtime.stopActiveSession()
  f.beginRelease.resolve()
  assert.equal((await pending).response.type, "error")
  assert.equal(f.runtime.readSnapshot().activeSession, null)
  assert.deepEqual(f.calls.filter(call => call.request.type === "stop_session").map(call => call.request.sessionId), [f.session.id])
})

test("Off then On cannot publish a begin admitted before Off", async () => {
  const f = fixture()
  f.holdBegin()
  const pending = f.request()
  await f.beginEntered.promise
  f.setEnabled(false)
  assert.equal((await f.runtime.status()).enabled, false)
  f.setEnabled(true)
  f.beginRelease.resolve()
  assert.equal((await pending).response.type, "error")
  assert.equal(f.runtime.readSnapshot().activeSession, null)
  assert.deepEqual(f.calls.filter(call => call.request.type === "stop_session").map(call => call.request.sessionId), [f.session.id])
})

test("Off with a rejected native Stop preserves the unknown stop outcome", async () => {
  const f = fixture()
  assert.equal((await f.request()).response.type, "session_started")
  f.failStop()
  f.setEnabled(false)
  const status = await f.runtime.status()
  assert.equal(status.enabled, false)
  assert.equal(f.runtime.readSnapshot().activeSession?.id, f.session.id, "unconfirmed native stop cannot be represented by a fabricated terminal session")
  assert.equal(f.runtime.readSnapshot().authority.appliedState, "unknown")
  assert.equal(status.authority.appliedState, "unknown")
})

test("a normally registered owner still begins and late dispatch cleanup remains scoped", async () => {
  const f = fixture()
  assert.equal((await f.request()).response.type, "session_started")
  await f.runtime.endRun(f.runId)
  assert.equal(f.runtime.readSnapshot().activeSession, null)
  assert.equal(f.calls.filter(call => call.request.type === "begin_session").length, 1)
  assert.equal(f.calls.filter(call => call.request.type === "stop_session").length, 1)
})

test("a Settings write fences a stale enabled read without waiting for a status poll", async () => {
  const f = fixture()
  f.holdSettings()
  const pending = f.request("launch_app")
  await f.settingEntered.promise
  await f.runtime.applySettingsEnabled(false)
  f.settingRelease.resolve(true)
  assert.equal((await pending).response.type, "error")
  assert.equal(f.calls.length, 0)
})

test("global Stop during settings read fences launch before any native effect", async () => {
  const f = fixture()
  f.holdSettings()
  const pending = f.request("launch_app")
  await f.settingEntered.promise
  await f.runtime.stopActiveSession()
  f.settingRelease.resolve(true)
  assert.equal((await pending).response.type, "error")
  assert.equal(f.calls.length, 0)
})

test("workspace Stop does not withdraw an admission in another workspace", async () => {
  const f = fixture()
  await f.request()
  f.runtime.bindRunWorkspace("independent-run", "independent-workspace")
  f.holdSettings()
  const other = f.runtime.host.request({ protocolVersion: version, requestId: "other-launch", runId: "independent-run", turnId: "other-turn", request: { type: "launch_app", appId: "app" } })
  await f.settingEntered.promise
  await f.runtime.stopWorkspaceSession(f.workspaceId, f.session.id)
  f.settingRelease.resolve(true)
  assert.equal((await other).response.type, "apps", "workspace scope must not become a global Stop")
})

test("authority subscribers see monotonic withdrawal and an unknown native stop outcome", async () => {
  const f = fixture()
  const snapshots: Array<{ seq: number; appliedState: string }> = []
  const unsubscribe = f.runtime.subscribeAuthority(snapshot => snapshots.push(snapshot))
  await f.request()
  f.failStop()
  await f.runtime.applySettingsEnabled(false)
  assert.equal(snapshots.at(-1)?.appliedState, "unknown")
  assert.ok(snapshots.every((snapshot, i) => i === 0 || snapshot.seq > snapshots[i - 1]!.seq))
  const before = snapshots.length
  unsubscribe()
  await f.runtime.applySettingsEnabled(true)
  assert.equal(snapshots.length, before)
})

test("a stopped run cannot launch another app while its Always rule persists", async () => {
  const f = fixture()
  await f.request()
  await f.runtime.stopActiveSession()
  const before = f.calls.length
  assert.equal((await f.request("launch_app")).response.type, "error")
  assert.equal(f.calls.length, before, "Stop fences every effect verb until fresh approval")
})

test("Escape host event withdraws an unpublished begin even with no live local session", async () => {
  const f = fixture()
  f.holdBegin()
  const pending = f.request()
  await f.beginEntered.promise
  f.emit({ type: "session_stopped", sessionId: f.session.id, reason: "escape_pressed" })
  f.beginRelease.resolve()
  assert.equal((await pending).response.type, "error")
  assert.equal(f.runtime.readSnapshot().activeSession, null)
})

test("an old endRun cannot erase a newer stopped-run barrier after explicit rebinding", async () => {
  const f = fixture()
  await f.request()
  f.holdStop()
  const ending = f.runtime.endRun(f.runId)
  await f.stopEntered.promise
  f.runtime.bindRunWorkspace(f.runId, f.workspaceId)
  await f.runtime.stopActiveSession()
  f.stopRelease.resolve()
  await ending
  const before = f.calls.length
  assert.equal((await f.request("launch_app")).response.type, "error")
  assert.equal(f.calls.length, before)
})

test("reentrant registration after withdrawal is not removed by the old endRun", async () => {
  const f = fixture()
  let rebind = false
  const unsubscribe = f.runtime.subscribeAuthority(() => {
    if (rebind) { rebind = false; f.runtime.bindRunWorkspace(f.runId, "new-workspace") }
  })
  rebind = true
  await f.runtime.endRun(f.runId)
  unsubscribe()
  assert.equal((await f.request("launch_app")).response.type, "apps", "a fresh explicit registration survives old-generation cleanup")
})
