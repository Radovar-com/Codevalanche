import assert from "node:assert/strict"
import test from "node:test"
import { readWorkspacePreviewLogs, readWorkspacePreviewReply } from "../../lib/codevalanche/workspace/schemas/preview.ts"
import { readProofDetection, readProofPreparation, readIosCapture } from "../../lib/codevalanche/workspace/previewDataReplies.ts"
import { readAndroidAction, readAndroidStatus } from "../../lib/generated/contracts/workspace-routes/android-status.ts"
import { iosRead, iosEdit, proofEdit, logRead, previewRead, previewEdit } from "../../lib/generated/contracts/workspace-routes/preview-replies.ts"

const session = {
  workspaceId: "w", status: "idle", url: null, port: null, pid: null, logPath: "",
  startedAt: null, updatedAt: "2026-01-01T00:00:00.000Z", error: null, extra: ["future"],
}
test("preview wire requires the current echo but reads the historical envelope", () => {
  const historical = { ok: true, session }
  for (const owner of [previewRead, previewEdit]) {
    assert.equal(owner.session.safeParse(historical).success, false)
    assert.equal(owner.session.safeParse({ ...historical, workspaceId: "w" }).success, true)
  }
  assert.deepEqual(readWorkspacePreviewReply(historical, "w").session, session)
  assert.equal(readWorkspacePreviewReply({ ...historical, workspaceId: "wrong" }, "w").ok, false)
  assert.equal(readWorkspacePreviewReply({ ...historical, session: { ...session, status: "unknown" } }, "w").ok, false)
  assert.equal(readWorkspacePreviewReply({ ok: false, error: "reason" }, "w").error, "reason")
})

test("log launch accepts null and missing legacy identifiers without losing the log", () => {
  const launch = { workspaceId: "w", startedAt: null, status: "idle", url: null, error: null }
  const old = { ok: true, log: "line", launch }
  assert.equal(logRead.logs.safeParse(old).success, false)
  assert.equal(readWorkspacePreviewLogs(old, "w")?.log, "line")
  for (const unavailableReason of [null, "empty_log_file", "missing_log_file"]) {
    const reply = { ...old, launch: { ...launch, launchId: null }, unavailableReason }
    assert.equal(logRead.logs.safeParse(reply).success, true)
    assert.equal(readWorkspacePreviewLogs(reply, "w")?.launch.launchId, undefined)
  }
  assert.equal(readWorkspacePreviewLogs(old, "other"), null)
  assert.equal(readWorkspacePreviewLogs({ ...old, error: "failed" }, "w"), null)
  assert.equal(readWorkspacePreviewLogs({ ...old, launch: { ...launch, launchId: 1 } }, "w"), null)
})

test("visual proof separates detection, current launch and historical ready records", () => {
  const url = "http://127.0.0.1:3401"
  assert.equal(readProofDetection({ web: true })?.web, true)
  assert.equal(readProofDetection({ ok: true, web: false })?.web, false)
  assert.equal(readProofDetection({ url })?.url, url)
  assert.equal(readProofDetection({ ok: false, web: true }), undefined)
  assert.equal(readProofDetection({ web: true, session: { status: "running", launchId: "id" } })?.session?.launchId, "id")
  assert.equal(readProofPreparation({ status: "ready", url })?.url, url)
  assert.equal(readProofPreparation({ ok: true, status: "ready", url, launchId: null })?.launchId, null)
  for (const reply of [{ status: "off" }, { status: "unavailable" }, { web: false }, { status: "ready", url: 1 },
    { status: "ready", url, launchId: 1 }, { status: "ready", url, ok: false }]) {
    assert.equal(readProofPreparation(reply), undefined)
  }
  assert.equal(proofEdit.refused.safeParse({ ok: false }).success, true)
})

test("iOS reads the disabled shell and keeps optional frame metadata", () => {
  assert.equal(iosRead.devices.safeParse({ available: false, devices: [] }).success, true)
  assert.equal(iosRead.devices.safeParse({ available: true, devices: [{ name: "broken" }] }).success, false)
  const failure = { ok: false, error: "ios_preview_unavailable" }
  assert.equal(iosEdit.failure.safeParse(failure).success, true)
  assert.equal(readIosCapture(failure, "w").error, failure.error)
  assert.equal(readIosCapture({ error: "ios_observation_stale" }, "w").error, "ios_observation_stale")
  const frame = {
    image: "data:image/png;base64,AA==", observationId: "o", width: 1, height: 2, capturedAt: 3,
    selection: { model: "fixture", orientation: "portrait", theme: "light" }, future: true,
  }
  const row = { ok: true, workspaceId: "w", frame }
  assert.deepEqual(readIosCapture(row, "w").frame, frame)
  assert.equal(readIosCapture({ ...row, frame: { ...frame, agentActive: false } }, "w").frame?.agentActive, false)
  assert.equal(readIosCapture(row, "other").frame, undefined)
  for (const changes of [{ image: "other" }, { width: 0 }, { selection: {} }, { agentActive: 1 }]) {
    assert.equal(readIosCapture({ ...row, frame: { ...frame, ...changes } }, "w").frame, undefined)
  }
})

test("Android POST binds data to the requested operation and GET remains status-only", () => {
  const http = { ok: true, status: 200 }
  const plan = { ok: true, plan: { id: "p", root: "fixture", packages: [], licences: [], requiredBytes: 2, downloadBytes: 1 } }
  const result = { ok: true, result: { sent: true } }
  const old = { ok: true, status: { phase: "idle" } }
  assert.deepEqual(readAndroidAction(http, plan, "plan"), plan)
  assert.deepEqual(readAndroidAction(http, result, "input"), result)
  assert.deepEqual(readAndroidAction(http, old, "stop"), old)
  assert.equal(readAndroidAction(http, { ok: true, result: { dataBase64: 1 } }, "input").ok, false)
  assert.equal(readAndroidAction(http, plan, "input").ok, false)
  assert.equal(readAndroidAction(http, result, "plan").ok, false)
  assert.equal(readAndroidAction(http, { ...old, ...plan }, "stop").ok, false)
  assert.equal(readAndroidAction(http, { ok: true, plan: { id: "p" } }, "plan").ok, false)
  assert.equal(readAndroidAction({ ok: false, status: 409 }, plan, "plan").ok, false)
  assert.deepEqual(readAndroidAction({ ok: false, status: 409 }, { ok: false, code: "busy" }, "plan"), { ok: false, code: "busy" })
  for (const raw of [old, result, plan]) assert.equal(readAndroidStatus(http, raw).ok, false)
})
