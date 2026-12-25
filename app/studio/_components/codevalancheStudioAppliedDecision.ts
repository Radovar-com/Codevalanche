import type { ProjectsOverviewTask } from "../../../lib/projects/codevalancheProjectsView.ts"
import { ownerDecisionNeed } from "./codevalancheStudioDecisionsModel.ts"
import { codevalancheStudioMergeCard, type MergeCardText } from "./codevalancheStudioMergeCardModel.ts"

/**
 * How a task stands after a choice made on an old card was refused, when it no longer waits for the owner:
 * accepted, ended, merged or not, working again. Null while it still waits: the new card says what it asks.
 */
export function codevalancheStudioAppliedDecision(task: ProjectsOverviewTask | undefined): (MergeCardText & { detail?: MergeCardText }) | null {
  if (!task || ownerDecisionNeed(task)) return null
  const agent = { agent: task.title }
  if (task.stopping || task.state === "stopped") return { key: "studio.coordinator.awayLine.agentStopped", values: agent }
  if (task.activeAssignment && ["working", "queued"].includes(task.state)) return { key: "studio.coordinator.awayLine.working", values: agent }
  // A delivery on this agent may belong to an earlier version of the work.
  if (task.closedBy === "owner" && task.worktreePath && task.check?.outcome !== "passed") {
    return { key: "studio.coordinator.band.closedByYou", detail: { key: "studio.coordinator.decision.acceptCopy" } }
  }
  const merge = codevalancheStudioMergeCard(task)
  if (merge?.form === "line" && merge.lines[0]) return merge.lines[0]
  if (task.closedBy) return { key: `studio.coordinator.band.${task.closedBy === "owner" ? "closedByYou" : "closedByCoordinator"}` }
  return task.state === "verified" ? { key: "studio.coordinator.awayLine.verified", values: agent } : null
}
