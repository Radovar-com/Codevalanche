import assert from "node:assert/strict"
import test from "node:test"

import {
  CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION,
  parseCodevalancheComputerUseResponse,
  projectDurableCodevalancheComputerUseObservation,
  type CodevalancheComputerUseObservation,
} from "../../lib/desktop/codevalancheDesktopComputerUseProtocol.ts"

function observation(id: string): CodevalancheComputerUseObservation {
  return {
    id,
    targetId: "target-1",
    capturedAtMs: 1_788_048_000_000,
    screenshot: {
      id: `shot-${id}`,
      mimeType: "image/png",
      dataBase64: "iVBORw0KGgoAAAANSUhEUg==",
      width: 1440,
      height: 900,
      originX: 0,
      originY: 0,
      scaleFactor: 1,
    },
    accessibility: {
      tree: "button Calculate [index=1]",
      focusedElement: null,
      selectedText: null,
    },
  }
}

test("response parser rejects an unknown native protocol version", () => {
  assert.throws(
    () => parseCodevalancheComputerUseResponse({
      protocolVersion: "codevalanche.computer-use@2",
      requestId: "request-1",
      response: { type: "shutdown" },
    }),
    /computer_use_protocol_mismatch/,
  )
})

test("response parser refuses incomplete Computer Use objects before the runtime dereferences them", () => {
  const envelope = (response: unknown) => ({
    protocolVersion: CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION,
    requestId: "request-malformed",
    response,
  })
  for (const response of [
    { type: "hello", capabilities: {} },
    { type: "apps", apps: [42] },
    { type: "windows", windows: [42] },
    { type: "rules", rules: [42] },
    { type: "rule_updated", rule: {}, invalidatedSessionIds: [], activeSessionIds: [] },
    { type: "error", error: { code: "future_or_typo", message: "invalid enum", retryable: false } },
    { type: "session_started", session: {} },
    { type: "session_started", session: { id: "session-1", runId: "run-1", turnId: "turn-1", target: {}, startedAtMs: 1 } },
    { type: "session_started", session: { id: "session-1", runId: "run-1", turnId: "turn-1",
      target: { id: "window-1", appId: "app-1", title: null, bounds: {}, scaleFactor: 1, controlTier: "full" }, startedAtMs: 1 } },
    { type: "apps", apps: [{ id: "app-1", identity: {}, displayName: "App", isRunning: true, windows: [] }] },
  ]) {
    assert.throws(() => parseCodevalancheComputerUseResponse(envelope(response)), /computer_use_response_invalid/u,
      JSON.stringify(response))
  }
  const target = { id: "window-1", appId: "app-1", title: null,
    bounds: { x: 0, y: 0, width: 800, height: 600 }, scaleFactor: 1, controlTier: "full", futureField: true }
  const valid = parseCodevalancheComputerUseResponse(envelope({ type: "session_started", session: {
    id: "session-1", runId: "run-1", turnId: "turn-1", target, startedAtMs: 1, futureField: true,
  } }))
  assert.equal(valid.response.type, "session_started")
  if (valid.response.type === "session_started") assert.equal(valid.response.session.target.appId, "app-1")
  assert.equal(parseCodevalancheComputerUseResponse(envelope({ type: "hello", capabilities: {
    platform: "windows", capture: true, accessibility: true, input: true, globalEscape: true,
    screenRecordingPermission: "not_required", accessibilityPermission: "granted", futureField: "ignored",
  } })).response.type, "hello")
  const apps = parseCodevalancheComputerUseResponse(envelope({ type: "apps", apps: [{
    id: "app-1", identity: { canonicalId: "app.example", digest: "digest-1" },
    displayName: "App", isRunning: true, windows: [target], futureField: "ignored",
  }] }))
  assert.equal(apps.response.type, "apps")
  if (apps.response.type === "apps") assert.equal(apps.response.apps[0]?.windows[0]?.appId, "app-1")
  assert.equal(parseCodevalancheComputerUseResponse(envelope({ type: "apps", apps: [] })).response.type, "apps")
  assert.equal(parseCodevalancheComputerUseResponse(envelope({ type: "windows", windows: [target] })).response.type, "windows")
  const rule = { grantId: "grant-1", identity: { canonicalId: "app.example", digest: "digest-1" },
    displayName: "App", controlTier: "full", decision: "allow", scope: "session",
    sessionId: null, approvedAtMs: 1, revokedAtMs: null, futureField: "ignored" }
  assert.equal(parseCodevalancheComputerUseResponse(envelope({ type: "rules", rules: [rule] })).response.type, "rules")
  assert.equal(parseCodevalancheComputerUseResponse(envelope({ type: "rule_updated", rule,
    invalidatedSessionIds: [], activeSessionIds: [] })).response.type, "rule_updated")
  assert.equal(parseCodevalancheComputerUseResponse(envelope({ type: "error", error: {
    code: "unavailable", message: "Host unavailable", retryable: true, futureField: "ignored",
  } })).response.type, "error")
})

test("durable observation projection never contains screenshot or accessibility bytes", () => {
  const durable = projectDurableCodevalancheComputerUseObservation(observation("observation-1"))
  const serialized = JSON.stringify(durable)

  assert.equal(serialized.includes("iVBOR"), false)
  assert.equal(serialized.includes("button Calculate"), false)
  assert.deepEqual(durable, {
    id: "observation-1",
    targetId: "target-1",
    capturedAtMs: 1_788_048_000_000,
    screenshot: {
      id: "shot-observation-1",
      mimeType: "image/png",
      width: 1440,
      height: 900,
      originX: 0,
      originY: 0,
      scaleFactor: 1,
    },
    accessibilityAvailable: true,
  })
})
