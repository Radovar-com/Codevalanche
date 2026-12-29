"use client"
import type { ReactNode } from "react"
import { CircleUser, Compass, RotateCw, Warning } from "@/components/ui/icons"
import { AgentPlan, type PlanStep } from "@/components/ui/agent-activity"
import { useCodevalancheStudioCoordinator } from "./codevalancheStudioCoordinatorContext.tsx"
import { ProjectMessageRows } from "./CodevalancheStudioProjectExchange.tsx"
import { EventLine } from "@/components/ui/event-line"
import { AnchoredPopover } from "@/components/ui/anchored-popover"
import { Button } from "@/components/ui/button"
import { studioOwnerRunRef } from "./codevalancheStudioRequestAnchor.ts"
import { FromBox } from "@/components/ui/from-box"
import { CHAT_META_CLASS } from "@/lib/ui/conversation-styles"
import type { CodevalancheStudioLocaleKey } from "../../../lib/localization/codevalancheStudioLocaleKeys.ts"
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
/** The labels the engine writes before the result and the check of a task (`compose` in tools/start.rs): the agent reads
 *  them in English, the owner in their language. */
const TASK_LINES: Readonly<Record<string, CodevalancheStudioLocaleKey>> = {
  "Expected result": "studio.coordinator.startPlan.result", "How it will be checked": "studio.coordinator.startPlan.check",
}
const TASK_LINE = /(?<=\n\n)(Expected result|How it will be checked): (.+)/gu

/** How the app's own words begin when it starts a turn again (`text.rs` in codevalanche-missions): nobody's message. */
const APP_WORDS: readonly [string, CodevalancheStudioLocaleKey][] = [
  ["Your run was cut off from outside (", "studio.coordinator.why.cut_off"],
  ["Your run stopped at your plan's usage limit ", "studio.coordinator.why.limit_back"],
  ["The owner had put the project on pause, ", "studio.coordinator.why.pause_ended"],
]
/** How the project's current instructions and rules begin when the owner sends them to an agent at work (F08, `text/followup.rs`). */
const CURRENT_MEMORY = /^Since you started, the owner (?:changed|removed) the project's instructions/u
/** The engine's headings over the messages that went with such a start (`agent_followup_prompt`): for the agent only. */
const withoutHeadings = (text: string) => text.replace(/^New messages?(?:\(s\))? from the project's [^\n]*:\n\n/u, "").replace(/(^|\n\n)(?:Message|Correction|From the owner):\n/gu, "$1").trim()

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
  const surface = useCodevalancheStudioCoordinator()
  if (input.role === "user" && input.runId && surface && surface.conversationId === input.conversationId) {
    const sources = surface.overview?.answerSources?.find(row => row.runId === input.runId)?.sources
    if (sources?.some(source => source.projectMessage?.kind === "from")) return { replace: <ProjectMessageRows sources={sources} /> }
    const rows = sources?.some(source => source.projectMessage?.kind === "asked") ? <ProjectMessageRows sources={sources} /> : null
    const reports = surface.overview?.messageReceipts
    const receipt = Array.isArray(reports) ? reports.find(row => row?.requestId === input.runId) : undefined
    if (!receipt || !Array.isArray(receipt.recipients) || !receipt.total || receipt.recipients.length !== receipt.total ||
      !Number.isInteger(receipt.received) || receipt.received < 0 || receipt.received > receipt.total ||
      receipt.recipients.some(row => !row?.agentId)) return rows ? { after: rows } : null
    // Acknowledgement of delivery only, attached to this owner turn even after the agent moves on.
    const received = t("studio.coordinator.message.received")
    return { after: <>{rows}<div className="flex justify-end" dir="auto">
      <AnchoredPopover testId="request-recipients" label={received} align="end" openOnFocus
        className="max-w-(--radix-popper-available-width) max-h-[var(--radix-popper-available-height)]"
        content={({ close }) => <ul className="grid p-2">{receipt.recipients.map(recipient => {
          const task = surface.overview?.tasks?.find(row => row.assignmentId === recipient.agentId)
          const status = recipient.state === "received" ? received : recipient.state === "queued" ? t("studio.coordinator.message.queued")
            : recipient.state === "failed" ? t("studio.midRun.notDelivered") : t("studio.midRun.notConfirmed")
          return <li key={recipient.agentId}><Button type="button" size="sm" variant="ghost" className="w-full justify-between"
            disabled={!task?.conversationId} onClick={() => { close(); if (task?.conversationId) surface.openThread(task.conversationId) }}>
            <bdi className="truncate">{task?.title || t("studio.coordinator.sources.gone")}</bdi>
            <span className="text-platform-caption text-[var(--cv-fg-muted)]">{status}</span>
          </Button></li>
        })}</ul>}>
        <Button type="button" variant="ghost" size="xs" data-testid="request-receipt" className="text-[var(--cv-fg-muted)]">
          {received} <bdi dir="ltr">{receipt.received}/{receipt.total}</bdi>
        </Button>
      </AnchoredPopover></div></> }
  }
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
  const readable = (text: string) => text.replace(TASK_LINE, (_line, label: string, rest: string) => t(TASK_LINES[label]!, { text: rest }))
  // A steer can belong to a newer request than the turn it entered. Never infer from task.requestId.
  const origins = task?.requestOrigins
  const origin = Array.isArray(origins) ? origins.find(item => deliveredIntoRun
    ? item?.row === rowId : !!input.runId && item?.run === input.runId) : undefined
  const source = surface && origin && typeof origin.requestId === "string" && origin.requestId.trim() ?
    <Button type="button" variant="link" size="xs" data-testid="origin-request"
      onClick={() => surface.openThread(surface.conversationId, studioOwnerRunRef(origin.requestId))}>
      {t("studio.recipes.text")}
    </Button> : undefined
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
      <FromBox data-testid="coordinator-task-hero" variant="hero" actions={source} lines={3} icon={<Compass />} {...labels}
        from={t("studio.coordinator.fromBox.task", { project: coordinator.workspaceName ?? "" })} rich>
        <CodevalancheStudioQuotedAnswer id={input.id ?? "task"} body={readable(shown)} workspaceId={coordinator.workspaceId} conversationId={input.conversationId} /></FromBox>
      {(task.environmentNotices ?? []).map(notice => <p key={notice} role="status" className={`mt-[var(--cv-chat-gap-block)] flex gap-2 ${CHAT_META_CLASS}`}><Warning aria-hidden className="mt-1 size-[var(--cv-icon)] shrink-0 text-[var(--cv-warning)]" />{t(notice === "submodules_missing" ? "studio.projectSettings.window.g3bSubmodule" : "studio.projectSettings.window.g3bLfs")}</p>)}
      {plan && steps.length ? <div data-testid="coordinator-steps" className="mt-[var(--cv-chat-gap-block)]">
        <AgentPlan steps={steps} label={plan.header} />
      </div> : null}
    </> }
  }
  // The owner sent them, not the Coordinator; the text itself is in the project's memory.
  if (rowId.startsWith(DELIVERED_INTO_RUN) && CURRENT_MEMORY.test(words))
    return { replace: <EventLine data-testid="memory-sent" icon={<CircleUser />}>{t("studio.coordinator.sendMemory.event")}</EventLine> }
  if (fromProjects || deliveredIntoRun) {
    // B2 (mandate 5 Dec 2026): the engine's tool instruction after the task is for the agent. Known by the row's
    // origin (a run Projects started), it never reaches the screen, also before the task list has loaded.
    const own = task?.ownerWords?.find(item => item.row === rowId || (!!item.run && item.run === input.runId))
    const again = fromProjects ? APP_WORDS.find(([start]) => words.startsWith(start)) : undefined
    const rest = again ? withoutHeadings(words.split("\n\n").slice(1).join("\n\n")) : words
    const shown = fromProjects ? rest.split(STEPS_MARK)[0]!.trim() : words
    const line = again ? <EventLine data-testid="app-started-again" icon={<RotateCw />}>{t(again[1])}</EventLine> : null
    if (!shown) return line ? { replace: line } : null
    // F03: the owner's note on the task is the owner's here too, not the Coordinator's.
    const from: CodevalancheStudioLocaleKey = own?.mixed ? "studio.coordinator.fromBox.youAndCoordinator" : own ? waitingForNextTurn ? "studio.coordinator.fromBox.youNextTurn" : "studio.coordinator.fromBox.you"
      : waitingForNextTurn ? "studio.coordinator.fromBox.coordinatorNextTurn" : "studio.coordinator.fromBox.coordinator"
    return { replace: <>{line}<FromBox data-testid={own ? "from-owner-box" : "from-coordinator-box"} icon={own ? <CircleUser /> : <Compass />} {...labels} actions={own || again ? undefined : source} from={t(from)}
      time={clock(input.createdAt)} rich><CodevalancheStudioQuotedAnswer id={input.id ?? `${input.runId}`} body={fromProjects ? readable(shown) : shown} workspaceId={coordinator.workspaceId} conversationId={input.conversationId} /></FromBox></> }
  }
  return null
}

function clock(createdAt: string | null | undefined): string | null {
  const at = createdAt ? new Date(createdAt) : null
  if (!at || Number.isNaN(at.getTime())) return null
  const locale = typeof document === "undefined" ? undefined : document.documentElement.lang || undefined
  return new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(at)
}
