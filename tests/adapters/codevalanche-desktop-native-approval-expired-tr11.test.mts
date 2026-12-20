/**
 * Audit TR-11 (26 Sep 2026): AN ANSWER NOBODY CAN RECEIVE IS NOT JOURNALED AS GIVEN.
 *
 * A native request (Codex, Claude) is answered to the agent that asked, which
 * waits inside this process. The approve route journaled `approval.granted`
 * first and then handed the answer to the waiter, ignoring that none was left
 * (the service had restarted, the run had ended): the person saw OK, the
 * journal said permission was given, and the run then read interrupted.
 * Now a native answer with no waiter is refused before anything is written.
 *
 * Also: Allow on a card still showing after Stop landed between
 * `run.cancel.requested` and `run.cancelled`, and the reducer put the run back
 * to `running` for a moment. A requested cancel keeps the run cancelling.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import {
  hasCodevalancheDesktopNativeApprovalWaiter,
  resolveCodevalancheDesktopNativeApproval,
  waitForCodevalancheDesktopNativeApproval,
} from "../../lib/desktop/codevalancheDesktopNativeApprovalBridge.ts"
import { replayCodevalancheAgentRunState } from "../../lib/agent/codevalancheAgentRunStateReducer.ts"

const RUN = "run-tr11"

test("a native request has a waiter only while its agent waits for this very run and scope", async () => {
  const approvalId = "native_codex_run-tr11_1"
  assert.equal(hasCodevalancheDesktopNativeApprovalWaiter({ runId: RUN, approvalId, scope: "terminal.exec" }), false, "nobody waits yet")
  const waiting = waitForCodevalancheDesktopNativeApproval({ runId: RUN, approvalId, harnessId: "codex", method: "item/commandExecution/requestApproval", scope: "terminal.exec" })
  assert.equal(hasCodevalancheDesktopNativeApprovalWaiter({ runId: RUN, approvalId, scope: "terminal.exec" }), true)
  assert.equal(hasCodevalancheDesktopNativeApprovalWaiter({ runId: "another-run", approvalId, scope: "terminal.exec" }), false)
  assert.equal(hasCodevalancheDesktopNativeApprovalWaiter({ runId: RUN, approvalId, scope: "fs.write" }), false)
  resolveCodevalancheDesktopNativeApproval({ runId: RUN, approvalId, scope: "terminal.exec", decision: "allow_once" })
  assert.equal(await waiting, "allow_once")
  assert.equal(hasCodevalancheDesktopNativeApprovalWaiter({ runId: RUN, approvalId, scope: "terminal.exec" }), false, "answered: nobody waits any more")
})
test("Allow landing after Stop keeps the run cancelling", () => {
  const event = (seq: number, kind: string, payload: Record<string, unknown> = {}) => ({
    v: 1, runId: RUN, seq, ts: new Date(Date.UTC(2026, 8, 26, 1, 0, seq)).toISOString(), kind, payloadV: 1, payload,
  })
  const approval = { approvalId: "a-1", scope: "terminal.exec", grant: "ask", boundary: "provider" }
  const state = replayCodevalancheAgentRunState([
    event(1, "run.started", { prompt: "x", permissionSnapshot: [], actor: { id: "local-user", type: "user" }, workspace: { id: "ws", rootRef: "local:C:/ws" } }),
    event(2, "approval.requested", approval),
    event(3, "run.cancel.requested", { reason: "user" }),
    event(4, "approval.granted", { ...approval, grant: "auto" }),
  ] as never)
  assert.equal(state.status, "cancel_requested")
  assert.equal(state.cancelRequested, true)
  assert.deepEqual(state.pendingApprovalIds, [])
})
