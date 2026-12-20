/**
 * Plan in chat, seen from an agent's own window (1.1.81.5, probe profile, 8 Dec 2026): an agent the
 * Coordinator started published its four-step plan at 17:47:11 and ticked steps at :14 and :17, the
 * window was attached to the run's live stream from 17:47:11.9, yet the plan showed only at 17:47:26.
 * A run this window only watches redraws its projection at once for a short list of event kinds; a plan
 * line was not one of them, so it waited for a periodic read. A plan line whose steps changed now asks
 * for the projection at once; one that only repeats the same steps (the activity under way) does not.
 */
import assert from "node:assert/strict"
import test from "node:test"

import { startAgentChatWatchedRunLive } from "../../app/studio/_components/containers/agentChatWatchedRunLive.ts"
import { createCodevalancheAgentStudioRunEventLedger } from "../../lib/agent/codevalancheAgentStudioRunLedger.ts"
import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentWireTypes.ts"

const runId = "run_missions_watched_plan"
let seq = 0
function stdout(chunk: string): CodevalancheAgentEvent {
  seq += 1
  return { v: 1, runId, seq, ts: new Date(Date.UTC(2026, 11, 8, 17, 47, seq)).toISOString(), kind: "tool.stdout", payloadV: 1,
    payload: { toolCallId: "missions_external", capabilityId: "external_agent.run", providerId: "external-agent", chunk } } as unknown as CodevalancheAgentEvent
}
function plan(states: string[], activity: unknown = null): CodevalancheAgentEvent {
  return stdout(JSON.stringify({ steps: states.map((state, index) => ({ id: `task_${index + 1}`, title: `Step ${index + 1}`, state })),
    currentStepId: null, activity, format: "codevalanche.agent_plan.v1", source: "claude_cli", planId: "claude_todo_plan", updatedAt: "2026-12-08T17:47:11.402Z" }) + "\n")
}

test("a watched run's plan line redraws the projection when its steps change, not for each activity", async () => {
  const ledger = createCodevalancheAgentStudioRunEventLedger(runId)
  const stream = [
    plan([], { kind: "tool", toolName: "ToolSearch" }), // activity only, no steps yet
    plan(["pending", "pending", "pending", "pending"]), // the list arrives
    plan(["pending", "pending", "pending", "pending"], { kind: "read", target: "README.md" }), // same steps, an activity
    plan(["done", "pending", "pending", "pending"]), // a tick
    stdout("some ordinary output\n"),
    plan(["done", "done", "pending", "pending"]), // another tick
  ]
  let redraws = 0
  const live = startAgentChatWatchedRunLive({
    ledger,
    catchUp: async () => {},
    observe: async (_afterSeq, onEvent) => { for (const event of stream) onEvent(event); return { kind: "settled" } },
    onEvents: () => {},
    onProjectionEvent: () => { redraws += 1 },
  })
  assert.equal(await live.done, "settled")
  assert.equal(redraws, 3, "the list, then each tick: three redraws, none for the repeated steps or the activity alone")
})
