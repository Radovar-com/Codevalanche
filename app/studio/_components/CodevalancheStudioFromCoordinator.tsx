"use client"
import type { ReactNode } from "react"
import { Compass, Warning } from "@/components/ui/icons"
import { AgentPlan, type PlanStep } from "@/components/ui/agent-activity"
import { FromBox } from "@/components/ui/from-box"
import { CHAT_META_CLASS } from "@/lib/ui/conversation-styles"
import { useCodevalancheStudioLocalization } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { useCodevalancheStudioAgentWindowCoordinator } from "./CodevalancheStudioAgentWindowCoordinator.tsx"
import { CodevalancheStudioQuotedAnswer } from "./CodevalancheStudioQuotedAnswer.tsx"
import { describeCodevalancheCoordinatorStepsPlan } from "./codevalancheCoordinatorStepsPlan.ts"

/** The runs Projects starts carry this id prefix (`MISSIONS_RUN` in the desktop engine). */
const PROJECTS_RUN = "run_missions_"
/**
 * A Coordinator message the CLI took into the agent's running turn is saved in
 * the agent's chat under this id (`post_in` in the desktop engine, 1.1.73.9).
 * It is the Coordinator's words, though the row is not a user row.
 */
const DELIVERED_INTO_RUN = "missions-delivered:"
/**
 * SOL-24n: a Coordinator message the running turn did not take (or that was
 * sent for the next turn) is shown in the agent's chat at once under this id
 * (`post_waiting_message` in the desktop engine), so the screen never hides it.
 */
const WAITING_FOR_NEXT_TURN = "missions-queued:"
/** Where the engine appends the steps to the agent's task (`steps_for_task` in codevalanche-missions). */
const STEPS_MARK = "\n\nSteps (tick each one with codevalanche_step_done"

/**
 * In an agent's window, what the coordinator sent is framed as the
 * coordinator's, never as the owner's own bubble (SPEC-SINCRONIZARE S2/S9):
 * the task it gave is the "Task from the Coordinator" card at the top, a later
 * message is a "From Coordinator" box. The owner's own message stays a plain
 * bubble, with no note under it (Maintainer, 13 Nov 2026). Anything else: nothing.
 */
export function useCodevalancheStudioFromCoordinatorRow(input: {
  id?: string; role: string; conversationId?: string | null; body: string; runId?: string | null; createdAt?: string | null
}): { replace?: ReactNode; after?: ReactNode } | null {
  const coordinator = useCodevalancheStudioAgentWindowCoordinator(), { t } = useCodevalancheStudioLocalization()
  // Sol 24 Nov 2026 (P7): a correction taken into a running turn read as the agent's own text.
  // SOL-24n: the conversation report gives the same row as the Coordinator's input
  // (kind user) under its entry id, `message:missions-delivered:…`.
  const rowId = input.id?.replace(/^message:/u, "") ?? ""
  const waitingForNextTurn = rowId.startsWith(WAITING_FOR_NEXT_TURN)
  const deliveredIntoRun = rowId.startsWith(DELIVERED_INTO_RUN) || waitingForNextTurn
  if ((input.role !== "user" && !deliveredIntoRun) || !coordinator || !input.conversationId || input.conversationId === coordinator.conversationId) return null
  const task = coordinator.overview?.tasks?.find(item => item.conversationId === input.conversationId)
  // SOL-24n 0031: the id already says the Coordinator sent it; after a restart the chat draws before the
  // task list loads, and the correction showed as the owner's bubble until then.
  // D23 (1.1.77): so does a turn Projects started, now also the row of words that waited for it.
  const fromProjects = !!input.runId?.startsWith(PROJECTS_RUN)
  if (!task && !deliveredIntoRun && !fromProjects) return null
  const words = input.body.trim()
  const labels = { showAllLabel: t("studio.coordinator.fromBox.showAll"), showLessLabel: t("studio.coordinator.fromBox.showLess") }
  if (task && !deliveredIntoRun && task.instructions && words === task.instructions.trim()) {
    // The steps show as the checklist under the card, ticking itself, not as text inside it.
    const shown = task.steps?.length ? words.split(STEPS_MARK)[0]!.trim() : words
    const working = task.state === "working" || task.state === "reopened" || task.state === "rechecking"
    // Plan in chat 5.1 (Maintainer, 7 Dec 2026): the Coordinator's steps are this agent's plan -- no frame,
    // "Steps from the Coordinator · 1 of 4" -- and the agent's own plan stays out of the chat.
    const plan = describeCodevalancheCoordinatorStepsPlan({ steps: task.steps, working })
    // 5.5: a step a correction of the Coordinator brought reads "new".
    const steps: PlanStep[] = (plan?.steps ?? []).map(step => ({ id: step.id,
      label: step.mark ? <>{step.title}<span className="ms-1.5 text-[var(--cv-fg-muted)]" data-testid="coordinator-step-new">{t("studio.planInChat.stepNew")}</span></> : step.title,
      status: step.state === "in_progress" ? "current" : step.state }))
    return { replace: <>
      <FromBox data-testid="coordinator-task-hero" variant="hero" lines={3} icon={<Compass />} {...labels}
        from={t("studio.coordinator.fromBox.task", { project: coordinator.workspaceName ?? "" })} rich>
        <CodevalancheStudioQuotedAnswer id={input.id ?? "task"} body={shown} workspaceId={coordinator.workspaceId} conversationId={input.conversationId} /></FromBox>
      {(task.environmentNotices ?? []).map(notice => <p key={notice} role="status" className={`mt-[var(--cv-chat-gap-block)] flex gap-2 ${CHAT_META_CLASS}`}><Warning aria-hidden className="mt-1 size-[var(--cv-icon)] shrink-0 text-[var(--cv-warning)]" />{t(notice === "submodules_missing" ? "studio.projectSettings.window.g3bSubmodule" : "studio.projectSettings.window.g3bLfs")}</p>)}
      {plan && steps.length ? <div data-testid="coordinator-steps" className="mt-[var(--cv-chat-gap-block)]">
        <AgentPlan steps={steps} label={plan.header} />
      </div> : null}
    </> }
  }
  if (fromProjects || deliveredIntoRun) {
    // B2 (mandate 5 Dec 2026): the engine's tool instruction after the task is for the agent. Known by the row's
    // origin (a run Projects started), it never reaches the screen, also before the task list has loaded.
    const shown = fromProjects ? words.split(STEPS_MARK)[0]!.trim() : words
    return { replace: <FromBox data-testid="from-coordinator-box" icon={<Compass />} {...labels} from={t(waitingForNextTurn ? "studio.coordinator.fromBox.coordinatorNextTurn" : "studio.coordinator.fromBox.coordinator")}
      time={clock(input.createdAt)} rich><CodevalancheStudioQuotedAnswer id={input.id ?? `${input.runId}`} body={shown} workspaceId={coordinator.workspaceId} conversationId={input.conversationId} /></FromBox> }
  }
  return null
}

function clock(createdAt: string | null | undefined): string | null {
  const at = createdAt ? new Date(createdAt) : null
  if (!at || Number.isNaN(at.getTime())) return null
  const locale = typeof document === "undefined" ? undefined : document.documentElement.lang || undefined
  return new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(at)
}
