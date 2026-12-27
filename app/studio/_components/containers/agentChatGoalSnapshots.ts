import {
  isCodevalancheGoalCompletionAttested,
  type CodevalancheGoalRecord,
} from "../../../../lib/agent/codevalancheAgentRuntimeContracts.ts"

export function mergeAgentChatGoalSnapshots(input: {
  current: readonly CodevalancheGoalRecord[]
  incoming: readonly CodevalancheGoalRecord[]
  conversationId: string
}): CodevalancheGoalRecord[] {
  const byId = new Map(
    input.current
      .filter((goal) => goal.conversationId === input.conversationId)
      .map((goal) => [goal.id, goal]),
  )
  for (const incoming of input.incoming) {
    if (incoming.conversationId !== input.conversationId) continue
    const current = byId.get(incoming.id)
    byId.set(incoming.id, current ? selectMonotonicGoalSnapshot(current, incoming) : incoming)
  }
  return [...byId.values()].sort((left, right) => (right.updatedAt ?? "").localeCompare(left.updatedAt ?? ""))
}

function selectMonotonicGoalSnapshot(
  current: CodevalancheGoalRecord,
  incoming: CodevalancheGoalRecord,
): CodevalancheGoalRecord {
  const revisionOrder = (incoming.controlRevision ?? 0) - (current.controlRevision ?? 0)
  if (revisionOrder > 0) return incoming
  if (revisionOrder < 0) return current
  if (isCodevalancheGoalCompletionAttested(current) && !isCodevalancheGoalCompletionAttested(incoming)) return current
  // A legacy create receipt can lack a clock. It cannot outrank a dated row at the same revision.
  const timeOrder = (incoming.updatedAt ?? "").localeCompare(current.updatedAt ?? "")
  if (timeOrder > 0) return incoming
  if (timeOrder < 0) return current
  const terminalRank = (goal: CodevalancheGoalRecord) => goal.status === "active" ? 0 : 1
  const rankOrder = terminalRank(incoming) - terminalRank(current)
  if (rankOrder > 0) return incoming
  if (rankOrder < 0) return current
  if (isCodevalancheGoalCompletionAttested(current) && !isCodevalancheGoalCompletionAttested(incoming)) return current
  return incoming
}
