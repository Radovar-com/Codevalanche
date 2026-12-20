// P09 P8 ("two brains"): a history row takes the run's
// state from the ENGINE (its state at the journal head), never from a replay of
// the journal in this process. Without that state the run is unknown here.
import assert from "node:assert/strict"
import test from "node:test"

import {
  replayCodevalancheAgentRun,
  type CodevalancheAgentEvent,
  type CodevalancheAgentRunState,
} from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import {
  buildCodevalancheAgentStudioRunHistory,
  buildCodevalancheAgentStudioRunHistoryRow,
} from "../../lib/agent/codevalancheAgentStudioRunHistory.ts"

const ROOT = "C:/repo-p8"

function event(runId: string, seq: number, kind: CodevalancheAgentEvent["kind"], payload: unknown): CodevalancheAgentEvent {
  return { v: 1, runId, seq, ts: `2026-12-05T10:00:0${seq}.000Z`, kind, payloadV: 1, payload }
}

function finishedRun(runId: string, goal?: { id: string; objective: string }): CodevalancheAgentEvent[] {
  return [
    event(runId, 1, "run.started", {
      actor: { id: "local-user", kind: "local_user" },
      workspace: { id: "workspace_p8", rootRef: `local:${ROOT}`, conversationId: "conversation_p8" },
      ...(goal ? {
        goal: { id: goal.id, objective: goal.objective, conversationId: "conversation_p8", statusAtStart: "active", evidencePolicyVersion: 1 },
      } : {}),
      permissionSnapshot: [],
    }),
    event(runId, 2, "run.finished", {}),
  ]
}

test("a history row without the engine's state at head is unknown, not a status recomputed from the journal", () => {
  const events = finishedRun("run_p8_unread")
  assert.equal(replayCodevalancheAgentRun(events).status, "finished", "the journal alone would say finished")
  assert.equal(buildCodevalancheAgentStudioRunHistoryRow(events), null)
  assert.equal(buildCodevalancheAgentStudioRunHistoryRow(events, null), null)
  // The state of ANOTHER run is not this run's state.
  const other = replayCodevalancheAgentRun(finishedRun("run_p8_other"))
  assert.equal(buildCodevalancheAgentStudioRunHistoryRow(events, other), null)
  // The whole-journal form lists no row it has no engine state for.
  assert.deepEqual(buildCodevalancheAgentStudioRunHistory(events), [])
})

test("a history row follows the engine's state at head, even where the journal tail says otherwise", () => {
  const events = finishedRun("run_p8_engine")
  const engine: CodevalancheAgentRunState = { ...replayCodevalancheAgentRun(events.slice(0, 1)) }
  assert.equal(engine.status, "running")
  const row = buildCodevalancheAgentStudioRunHistoryRow(events, engine)
  assert.equal(row?.item.status, "running")
  assert.equal(row?.item.runId, "run_p8_engine")
  assert.deepEqual(
    buildCodevalancheAgentStudioRunHistory(events, { readStateAtHead: (runId) => (runId === "run_p8_engine" ? engine : null) })
      .map((item) => item.status),
    ["running"],
  )
})
