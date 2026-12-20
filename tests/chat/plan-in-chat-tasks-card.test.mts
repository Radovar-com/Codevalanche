import assert from "node:assert/strict"
import test from "node:test"

import { selectShownCodevalancheConversationTasks } from "../../lib/agent/codevalancheConversationTasks.ts"

/**
 * Plan in chat 3 (Maintainer, 7 Dec 2026, variant A): the plan stands in the
 * conversation -- with ticks while the agent works, under "Worked for … ›"
 * once it ends, open there when it was left unfinished -- so the "Tasks" card
 * above the composer no longer shows it a second time.
 */
test("3 the Tasks card stays away: the plan is in the chat", () => {
  const unfinished = [{ id: "a", title: "Read", state: "done" as const }, { id: "b", title: "Test", state: "pending" as const }]
  const history = [{ runId: "r1", conversationId: "c1", lastTs: "2026-12-07T10:00:00.000Z", lastSeq: 9, tasks: unfinished }]
  for (const isRunningAgent of [false, true]) {
    assert.equal(selectShownCodevalancheConversationTasks({ conversationId: "c1", isRunningAgent, desktopAgentProjection: null, desktopAgentRunHistory: history }), null)
    assert.equal(selectShownCodevalancheConversationTasks({
      conversationId: "c1", isRunningAgent, desktopAgentRunHistory: history,
      desktopAgentProjection: { runId: "r2", agentPlan: { steps: [{ id: "n", title: "New", state: "in_progress" }] } },
    }), null)
  }
})
