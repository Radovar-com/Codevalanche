"use client"
import { useCodevalancheStudioLocalization } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { describeCodevalancheRelativeTime } from "../../../lib/localization/codevalancheTimeFormat.ts"
import { getCodevalancheTimePresentation } from "../../../lib/localization/codevalancheLocalePresentationRef.ts"
import type { AgentState } from "@/components/ui/status"
import type { ProjectsOverviewTask } from "../../../lib/projects/codevalancheProjectsView.ts"
import { classifyCodevalancheModelSelection } from "../../../lib/ai/codevalancheProviderContracts.ts"
import { isCodevalancheDesktopLocalAiProvider } from "../../../lib/desktop/codevalancheDesktopProviderCatalog.ts"
import { formatCodevalancheStudioModelIdAsName } from "./codevalancheStudioResolvedModelSelection.ts"
import { useCodevalancheStudioCoordinator } from "./codevalancheStudioCoordinatorContext.tsx"
import { useCodevalancheStudioProjectsNavigation } from "./codevalancheStudioProjectsNavigation.tsx"
import { useCodevalancheRunningWork } from "./useCodevalancheRunningWork.ts"

const runningFields = ["needsAttention", "lastTs", "planStepsTotal", "planStepsDone", "currentStepTitle"] as const

type CodevalancheProjectsAgentLiveState = Exclude<ProjectsOverviewTask["state"], "unknown">

/** What the app knows, live, about one agent of the coordinator's project. */
export type CodevalancheProjectsAgentLive = {
  conversationId: string
  title: string
  /** The task state key (`studio.coordinator.task.<state>`), or null when unknown. */
  state: CodevalancheProjectsAgentLiveState | null
  icon: AgentState
  /** "4 of 8" when the run has a plan. */
  steps: string | null
  /** "1 min ago" since it last worked. */
  when: string | null
  /** What it is doing now (running), or the first line of what it answered (finished). */
  now: string | null
  /**
   * The model the agent runs on, as the project records it (owner, 14 Nov 2026:
   * "which model is this agent on?"). `onDevice` when it is a model on this
   * computer: the agent always works on the PC, only the model may run elsewhere.
   * Null when the project names none. Costs no tokens: the app already knows it.
   */
  model: { name: string; onDevice: boolean } | null
  href: string
  /** Opens the agent's thread in the coordinator's side pane; false lets the link navigate. */
  open(): boolean
  /** The overview's task, when the project knows one (its check, its question, its folder). */
  task: ProjectsOverviewTask | null
}

/**
 * One agent's live state for the coordinator chat (owner, 30 Oct and 8 Nov
 * 2026, from claude.ai): the inline mention and the card under the turn that
 * started it read the same facts. Only facts the app has; an agent the
 * coordinator does not know is null.
 */
export function useCodevalancheProjectsAgentLive(conversationId: string): CodevalancheProjectsAgentLive | null {
  const coordinator = useCodevalancheStudioCoordinator(), openThread = useCodevalancheStudioProjectsNavigation()
  const { t, translator } = useCodevalancheStudioLocalization()
  const running = useCodevalancheRunningWork({ enabled: !!coordinator, fields: runningFields, workspaceId: coordinator?.workspaceId ?? "", conversationId })
  const task = coordinator?.overview?.tasks?.find(item => item.conversationId === conversationId && item.activeAssignment)
    ?? coordinator?.overview?.tasks?.find(item => item.conversationId === conversationId)
  const thread = coordinator?.overview?.threads.find(item => item.conversationId === conversationId)
  if (!coordinator || (!task && !thread)) return null
  const run = running.items[0]
  const working = !!run || !!task?.nativeWorking
  const waiting = run?.needsAttention ? true : task?.state === "waiting_on_you" || thread?.group === "needs_user"
  const state: CodevalancheProjectsAgentLiveState | null = waiting ? "waiting_on_you" : working ? "working"
    : task?.state && task.state !== "unknown" ? task.state : null
  const at = run?.lastTs || task?.updatedAt || null
  const when = at ? describeCodevalancheRelativeTime(at, getCodevalancheTimePresentation(), translator).label : null
  const steps = run?.planStepsTotal ? t("studio.coordinator.mention.steps", { done: run.planStepsDone ?? 0, total: run.planStepsTotal }) : null
  const now = run?.currentStepTitle || (task && !working ? task.summary?.split("\n").find(line => line.trim())?.trim() : null) || null
  const icon: AgentState = waiting ? "waiting" : working ? "working"
    : state === "accepted_by_you" || state === "done_not_verified" || state === "verified" ? "done"
    : state === "stopped" && task?.nativeError ? "error" : "idle"
  const workspaceId = coordinator.workspaceId
  const modelId = task?.modelId?.trim() || null
  const selection = modelId ? classifyCodevalancheModelSelection(modelId) : null
  const model = modelId ? { name: task?.modelLabel?.trim() || formatCodevalancheStudioModelIdAsName(modelId),
    onDevice: selection?.kind === "qualified" && isCodevalancheDesktopLocalAiProvider(selection.driverId) } : null
  return {
    conversationId, title: task?.title || thread?.title || "", state, icon, steps, when, now, model,
    href: `/studio?${new URLSearchParams({ workspaceId, conversationId })}`,
    open: () => !!openThread?.({ workspaceId, conversationId }),
    task: task ?? null,
  }
}

/** A plain left click opens the thread in place; a modified click keeps the link's own behaviour. */
export function isPlainCodevalancheLinkClick(event: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }) {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey
}
