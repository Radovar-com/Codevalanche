import assert from "node:assert/strict"
import test from "node:test"
import { COMPUTER_APPLIED_STATES } from "../../lib/generated/contracts/computer-applied-state.ts"
import { readComputerStop, readPermissionSettingsOpened } from "../../lib/generated/contracts/computer-display-results.ts"
import { readRuleRevoked, readRuleUpserted } from "../../lib/generated/contracts/computer-rule-display.ts"
import { readComputerUseStatus } from "../../lib/generated/contracts/computer-status-display.ts"
import { readComputerUseAuthorityUiSnapshot } from "../../lib/desktop/computerUseProjection.ts"

const identity = { canonicalId: "windows-exe:notepad", digest: "ab" }
const rule = {
  grantId: "grant one", identity, displayName: "Notepad", controlTier: "full", decision: "allow",
  scope: "always", sessionId: null, approvedAtMs: 5, revokedAtMs: null,
}
const target = { id: "7", appId: "notepad", title: null, bounds: { x: -8.5, y: 0, width: 640, height: 480 }, scaleFactor: 1.25, controlTier: "view_only" }
const status = {
  ok: true, enabled: true,
  capabilities: {
    platform: "windows", capture: true, accessibility: true, input: true, globalEscape: true,
    screenRecordingPermission: "not_required", accessibilityPermission: "not_required",
  },
  rules: [rule], apps: [{ id: "notepad", identity, displayName: "Notepad", isRunning: true, windows: [target] }],
  activeSession: { id: "s", runId: "r", turnId: "t", target, startedAtMs: 9 },
  authority: {},
}

test("Settings reads the host's rows and keeps a refusal apart from an empty list", () => {
  const read = readComputerUseStatus(status)
  assert.ok(read?.ok)
  assert.deepEqual(read.rules, [rule])
  assert.deepEqual(read.activeSession?.target, target)
  assert.deepEqual(readComputerUseStatus({ ok: false, error: "computer_use_authority_unavailable" }), { ok: false, error: "computer_use_authority_unavailable" })
  for (const broken of [null, {}, { ...status, ok: "yes" }]) assert.equal(readComputerUseStatus(broken), null)
})

test("one bad row hides only itself and never the running session", () => {
  const read = (update: object) => {
    const answer = readComputerUseStatus({ ...status, ...update })
    assert.ok(answer?.ok)
    return answer
  }
  assert.equal(read({}).partial, false)
  const rows = read({ rules: [{ ...rule, decision: "maybe" }, rule], apps: [{ id: 4 }] })
  assert.deepEqual([rows.partial, rows.rules, rows.apps, rows.activeSession?.id], [true, [rule], [], "s"])
  const session = read({ activeSession: { ...status.activeSession, startedAtMs: "9" } })
  assert.deepEqual([session.partial, session.sessionRunning, session.activeSession], [true, true, null])
  assert.equal(read({ activeSession: null }).sessionRunning, false)
  assert.deepEqual([read({ rules: undefined }).partial, read({ capabilities: {} }).capabilities], [true, null])
})

test("an action succeeds only on the receipt Rust writes, and a refusal keeps its code", () => {
  assert.deepEqual(readRuleUpserted({ ok: true, rule }), { ok: true })
  assert.deepEqual(readRuleRevoked({ ok: true }), { ok: true })
  assert.deepEqual(readPermissionSettingsOpened({ ok: true }), { ok: true })
  assert.deepEqual(readComputerStop({ ok: true, activeSessionId: null }), { ok: true })
  assert.equal(readComputerStop({ ok: false, activeSessionId: "s" }).ok, false)
  for (const read of [readRuleUpserted, readRuleRevoked, readPermissionSettingsOpened, readComputerStop]) {
    assert.deepEqual(read({ ok: false, error: "computer_use_authority_unavailable" }), { ok: false, error: "computer_use_authority_unavailable" })
    assert.equal(read(undefined).ok, false)
  }
  assert.equal(readRuleUpserted({ ok: true }).ok, false)
})

test("the screen accepts every state Rust declares and no other", () => {
  const read = (appliedState: string) => readComputerUseAuthorityUiSnapshot({
    instanceId: "i", authorityEpoch: 1, seq: 1, preferenceEnabled: true, appliedState,
    pendingAdmissions: 0, pendingApprovals: 0, inFlightEffects: 0, stopError: null,
  })?.appliedState
  assert.ok(COMPUTER_APPLIED_STATES.length > 0)
  for (const state of COMPUTER_APPLIED_STATES) assert.equal(read(state), state)
  for (const state of ["", "Active", "paused"]) assert.equal(read(state), undefined)
})
