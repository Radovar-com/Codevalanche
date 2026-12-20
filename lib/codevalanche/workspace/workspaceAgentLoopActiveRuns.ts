// Cheap workspace-level "what is running right now" projection over the
// marker-backed active set. Only active candidates reopen their journal, so
// correctness still follows the authoritative terminal/quota truth without
// making polling cost proportional to completed driver history.

import {
  readCodevalancheWorkspaceAgentLoopDriverObservation,
  removeCodevalancheWorkspaceAgentLoopDriverActiveMarker,
} from
  "./workspaceAgentLoopDriverLiveness.ts"
import {
  isTerminalCodevalancheWorkspaceAgentLoopDriverEvent,
  listCodevalancheWorkspaceAgentLoopActiveDriverRunIds,
  readContainedCodevalancheWorkspaceAgentLoopDriverRecords,
  resolveCodevalancheWorkspaceAgentLoopDriverRoot,
} from "./workspaceAgentLoopDriverPaths.ts"

export type CodevalancheWorkspaceActiveAgentRun = {
  driverRunId: string
  conversationId: string | null
  startedAt: string
  heartbeatAt: string | null
}

type DriverSummaryLike = {
  driverRunId: string
  conversationId?: string | null
  lifecycle: string
  liveness: string
  startedAt: string
  heartbeatAt: string | null
  terminal: boolean
}

function projectCodevalancheWorkspaceActiveAgentRuns(
  summaries: DriverSummaryLike[],
): CodevalancheWorkspaceActiveAgentRun[] {
  return summaries
    .filter((run) => run.liveness === "live" && !run.terminal && run.lifecycle === "running")
    .map((run) => ({
      driverRunId: run.driverRunId,
      conversationId: run.conversationId?.trim() || null,
      startedAt: run.startedAt,
      heartbeatAt: run.heartbeatAt,
    }))
}

export function listCodevalancheWorkspaceActiveAgentRuns(input: {
  workspaceRoot: string
}): CodevalancheWorkspaceActiveAgentRun[] {
  const summaries: DriverSummaryLike[] = []
  for (const driverRunId of listCodevalancheWorkspaceAgentLoopActiveDriverRunIds(input.workspaceRoot)) {
    const rootDir = resolveCodevalancheWorkspaceAgentLoopDriverRoot({
      workspaceRoot: input.workspaceRoot,
      driverRunId,
    })
    const stream = readContainedCodevalancheWorkspaceAgentLoopDriverRecords({
      workspaceRoot: input.workspaceRoot,
      driverRunId,
    })
    if (stream.integrity === "corrupt") continue
    const journalStopped = stream.records.some((record) =>
      isTerminalCodevalancheWorkspaceAgentLoopDriverEvent(record.event)
    ) || stream.records.at(-1)?.event.type === "subscription_quota_paused"
    if (journalStopped) {
      try {
        removeCodevalancheWorkspaceAgentLoopDriverActiveMarker(rootDir)
      } catch {
        // The authoritative journal still prevents a false active projection.
      }
      continue
    }
    const observation = readCodevalancheWorkspaceAgentLoopDriverObservation({ rootDir })
    const metadata = observation.metadata
    if (!metadata || metadata.driverRunId !== driverRunId) continue
    if (metadata.lifecycle !== "running") {
      try {
        removeCodevalancheWorkspaceAgentLoopDriverActiveMarker(rootDir)
      } catch {
        // Keep the response correct even if stale-marker cleanup is unavailable.
      }
      continue
    }
    summaries.push({
      driverRunId,
      conversationId: metadata.conversationId,
      lifecycle: metadata.lifecycle,
      liveness: observation.liveness,
      startedAt: metadata.startedAt,
      heartbeatAt: metadata.heartbeatAt,
      terminal: false,
    })
  }
  return projectCodevalancheWorkspaceActiveAgentRuns(summaries)
}
