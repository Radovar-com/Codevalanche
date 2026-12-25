// Another window took the message over: this one's row says to check the queue, offers nothing to press, and lets go
// of the message's files -- they stay in the box, nothing is removed or queued here.
import assert from "node:assert/strict"
import test from "node:test"
import { createAgentChatSubmitFixture } from "../_helpers/agentChatSubmitFixture.mts"
const { holdAgentChatSteerFilesFor, readAgentChatSteerFilesInFlight, settleAgentChatSteerFilesFor } = await import("../../app/studio/_components/containers/agentChatSteerFiles.ts")
const { presentCodevalancheStudioMidRunSteer } = await import("../../app/studio/_components/codevalancheStudioMidRunMessageModel.ts")

const MESSAGE = { runId: "run_A", message: "exact text", materials: [{ type: "attachment" as const, batchId: "batch_A", id: "file_A" }] }

for (const answer of ["taken_over", "indeterminate"] as const) for (const automatic of [false, true]) {
  test(`${automatic ? "the automatic check" : "Send again"} is answered ${answer}`, async t => {
    const ATTEMPT = { ...MESSAGE, messageId: `intent_${answer}_${automatic}` }
    const rows: any[] = [], changes: any[] = [], checks: Array<() => void> = [], pending = new Map([["ws:conv", ATTEMPT]])
    holdAgentChatSteerFilesFor(ATTEMPT.messageId, "ws:conv", ["local_A"])
    t.after(() => { settleAgentChatSteerFilesFor(ATTEMPT.messageId) })
    const { entryActions } = createAgentChatSubmitFixture({
      ports: { patchActiveComposerDraft: patch => { changes.push(patch) }, dispatchChatActionForConversation: (_key, action) => { changes.push(action) } },
      entry: { steerRunningAgent: async () => answer, pendingSteerAttemptRef: { current: pending }, scheduleSteerRecheck: run => { checks.push(run) },
        steerPresentation: { project: (_attempt, phase, retry) => { rows.push({ state: phase, retry }) }, readPrompt: () => "", restorePrompt() {}, clearPrompt() {} } },
    })
    assert.equal(await entryActions.retryUnconfirmedSteer(ATTEMPT, { automatic }), "refused")
    const row = presentCodevalancheStudioMidRunSteer(rows.at(-1))
    if (answer === "taken_over") {
      assert.deepEqual([row.line, row.action], ["We could not confirm your message was queued. Check the queue before sending it again.", null])
      assert.equal(readAgentChatSteerFilesInFlight("ws:conv").size, 0)
      assert.equal(pending.size, 0)
      assert.equal(checks.length, 0)
    } else {
      assert.equal(row.line, "Checking…")
      assert.deepEqual([...readAgentChatSteerFilesInFlight("ws:conv")], ["local_A"])
      assert.equal(checks.length, 1)
    }
    assert.deepEqual(changes, [])
  })
}
