/**
 * Audit CT-10 (26 Sep 2026): Pause or Stop on a goal cancels every run the
 * Studio treats as live. The goal's own rule left out `waiting_user_input` and
 * `cancel_requested`, which every other reader counts as live: Pause on a goal
 * whose run waited on a question said "Goal paused" and left the run parked.
 */
import assert from "node:assert/strict"
import test from "node:test"

import { canRequestGoalRunCancel } from "../../app/studio/_components/containers/agentChatCommandAndRunHelpers.ts"
import { shouldPollCodevalancheDesktopAgentProjection } from "../../app/studio/_components/containers/codevalancheDesktopAgentRunStorage.ts"

const STATUSES = [
  "running", "running_external_agent", "waiting_user_input", "waiting_remote_approval", "cancel_requested",
  "interrupted", "finished", "failed", "cancelled", "external_diff_ready", "external_diff_decided", "",
]

test("a goal cancels a run waiting on a question, and one already asked to stop", () => {
  assert.equal(canRequestGoalRunCancel("waiting_user_input"), true)
  assert.equal(canRequestGoalRunCancel("cancel_requested"), true)
})

test("the goal's cancel rule is the Studio's one live rule, status by status", () => {
  for (const status of STATUSES) {
    assert.equal(
      canRequestGoalRunCancel(status),
      shouldPollCodevalancheDesktopAgentProjection({ status } as never),
      `${status || "(none)"}: the goal and the Studio disagree about whether the run is live`,
    )
  }
  assert.equal(canRequestGoalRunCancel(null), false)
})
