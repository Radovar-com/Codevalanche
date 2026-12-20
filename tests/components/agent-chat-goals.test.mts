import assert from "node:assert/strict"
import test from "node:test"

import { mergeAgentChatGoalSnapshots } from "../../app/studio/_components/containers/agentChatGoalSnapshots.ts"
import type { CodevalancheGoalRecord } from "../../lib/agent/codevalancheAgentRuntimeContracts.ts"

test("goal snapshots never let a stale active response reopen a completed goal", () => {
  const completed = goal({
    status: "complete",
    updatedAt: "2026-07-10T12:00:02.000Z",
    completedAt: "2026-07-10T12:00:02.000Z",
  })
  const staleActive = goal({ status: "active", updatedAt: "2026-07-10T12:00:01.000Z" })

  const merged = mergeAgentChatGoalSnapshots({
    current: [completed],
    incoming: [staleActive],
    conversationId: "conversation-a",
  })

  assert.equal(merged[0]?.status, "complete")
  assert.equal(merged[0]?.updatedAt, completed.updatedAt)
})

test("goal snapshot merge is conversation-scoped and terminal wins an equal-version tie", () => {
  const otherConversation = goal({ id: "goal-other", conversationId: "conversation-b" })
  const active = goal({ status: "active", updatedAt: "2026-07-10T12:00:01.000Z" })
  const blocked = goal({ status: "blocked", updatedAt: active.updatedAt })

  const merged = mergeAgentChatGoalSnapshots({
    current: [otherConversation, active],
    incoming: [blocked],
    conversationId: "conversation-a",
  })

  assert.deepEqual(merged.map((entry) => entry.id), ["goal-a"])
  assert.equal(merged[0]?.status, "blocked")
})

function goal(overrides: Partial<CodevalancheGoalRecord> = {}): CodevalancheGoalRecord {
  return {
    id: "goal-a",
    objective: "Finish the verified task",
    status: "active",
    controlState: "running",
    createdAt: "2026-07-10T12:00:00.000Z",
    updatedAt: "2026-07-10T12:00:01.000Z",
    completedAt: null,
    blockedAt: null,
    blockedReason: null,
    pausedAt: null,
    stoppedAt: null,
    actorId: "reviewer",
    workspaceId: "workspace-a",
    conversationId: "conversation-a",
    workspaceRootRef: "local:test",
    relatedRunIds: [],
    completionRule: {
      status: "complete",
      requiresObjectiveAchieved: true,
      requiresNoRequiredWorkRemaining: true,
      requiresEvidenceAudit: true,
    },
    blockedRule: {
      status: "blocked",
      consecutiveBlockedTurnsRequired: 3,
      requiresSameBlockingCondition: true,
      requiresNoMeaningfulProgressAvailable: true,
    },
    evidenceRefs: [],
    latestProgressSummary: "Evidence reviewed.",
    consecutiveBlockedTurnCount: 0,
    blockingCondition: null,
    ...overrides,
  }
}

test("same-goal control revision outranks timestamps so a delayed Resume cannot replace Stop", () => {
  const stopped = goal({ controlRevision: 8, controlState: "stopped", updatedAt: "2026-07-10T12:00:01.000Z" })
  const delayed = goal({ controlRevision: 7, controlState: "running", updatedAt: "2026-07-10T12:00:05.000Z" })
  assert.equal(mergeAgentChatGoalSnapshots({ current: [stopped], incoming: [delayed], conversationId: "conversation-a" })[0]?.controlState, "stopped")
})
test("legacy revision zero cannot overwrite a newer control at the same millisecond", () => {
  const stopped = goal({ controlRevision: 1, controlState: "stopped" })
  assert.equal(mergeAgentChatGoalSnapshots({ current: [stopped], incoming: [goal()], conversationId: "conversation-a" })[0]?.controlState, "stopped")
})
