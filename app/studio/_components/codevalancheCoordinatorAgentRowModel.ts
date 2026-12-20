import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import type { ProjectsOverviewTask } from "../../../lib/projects/codevalancheProjectsView.ts"

/**
 * Plan in chat 5.4 (Maintainer, 7 Dec 2026, variant A): in the Coordinator's own
 * conversation each agent it assigned is one row with its counter and its
 * state -- "1 of 4 · waiting for your approval", "stopped by you", "done",
 * "verified" -- and the row opens the agent's window. The rows already exist
 * (the agent's card in the Coordinator's chat, `CodevalancheStudioProjectsActionCard`):
 * they say it in these words instead of a second list beside them.
 *
 * The counter is the Coordinator's steps the agent ticked; an agent given no
 * steps has no counter. The state reads the task as the engine recorded it.
 */
export type CodevalancheCoordinatorAgentRowTask = Pick<ProjectsOverviewTask, "state" | "stoppedBy" | "attentionItems"> & {
  steps?: readonly { text: string; done: boolean }[] | null
  stopping?: true
}

export function describeCodevalancheCoordinatorAgentRow(task: CodevalancheCoordinatorAgentRowTask): { counter: string | null; state: string | null } {
  const steps = task.steps ?? []
  const counter = steps.length > 0
    ? studioT("studio.planInChat.agentRow.progress", { done: steps.filter((step) => step.done).length, total: steps.length })
    : null
  return { counter, state: describeState(task) }
}

function describeState(task: CodevalancheCoordinatorAgentRowTask): string | null {
  if (task.stopping) return studioT("studio.run.retryStopping")
  if (task.state === "unknown") return null
  if (task.state === "verified") return studioT("studio.planInChat.agentRow.verified")
  if (task.state === "done_not_verified") return studioT("studio.planInChat.agentRow.done")
  if (task.state === "stopped" && task.stoppedBy?.kind === "human") return studioT("studio.planInChat.agentRow.stoppedByYou")
  const asksApproval = task.attentionItems?.some((item) => item.status === "unresolved" && item.request?.kind === "approval")
  if (asksApproval) return studioT("studio.planInChat.agentRow.waitingApproval")
  return studioT(`studio.coordinator.task.${task.state}`)
}
