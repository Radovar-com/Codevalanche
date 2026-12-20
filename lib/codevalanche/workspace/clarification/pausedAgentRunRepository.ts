import { pausedAgentRunLedger } from "./pausedAgentRunLedger.ts"
import type { PausedRun } from "./pausedAgentRunSchema.ts"

export async function recordPausedAgentRun(input: {
  workspaceId: string
  workspaceRoot: string
  pausedRun: PausedRun
}) {
  let recorded = false
  let persistedPausedRun = input.pausedRun
  await pausedAgentRunLedger.update({
    workspaceId: input.workspaceId,
    workspaceRoot: input.workspaceRoot,
    updater: (entries) => {
      const existing = entries.find((entry) => entry.id === input.pausedRun.id)
      if (existing) {
        // Recording is idempotent by run ID. In particular, never let a
        // repeated clarification write erase a durable started/completed
        // lifecycle marker and reopen the run for execution.
        persistedPausedRun = existing
        return entries
      }
      recorded = true
      return [...entries, input.pausedRun]
    },
  })
  return { status: "ok" as const, recorded, pausedRun: persistedPausedRun }
}

export async function readPausedAgentRun(input: {
  workspaceId: string
  workspaceRoot: string
  pausedRunId: string
}) {
  const entries = await pausedAgentRunLedger.read({
    workspaceId: input.workspaceId,
    workspaceRoot: input.workspaceRoot,
  })
  return entries.find((entry) => entry.id === input.pausedRunId) || null
}

export async function listPausedAgentRuns(input: {
  workspaceId: string
  workspaceRoot: string
}) {
  return pausedAgentRunLedger.read({
    workspaceId: input.workspaceId,
    workspaceRoot: input.workspaceRoot,
  })
}

export async function deletePausedAgentRun(input: {
  workspaceId: string
  workspaceRoot: string
  pausedRunId: string
}) {
  let result: { status: "ok"; pausedRun: PausedRun } | { status: "missing" } = {
    status: "missing",
  }
  await pausedAgentRunLedger.update({
    workspaceId: input.workspaceId,
    workspaceRoot: input.workspaceRoot,
    updater: (entries) => {
      const pausedRun = entries.find((entry) => entry.id === input.pausedRunId)
      if (!pausedRun) return entries
      result = { status: "ok", pausedRun }
      return entries.filter((entry) => entry.id !== input.pausedRunId)
    },
  })
  return result
}
