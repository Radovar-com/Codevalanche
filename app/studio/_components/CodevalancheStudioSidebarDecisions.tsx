"use client"
import type { ProjectTaskAction } from "../../../lib/generated/contracts/workspace-routes/project-commands.ts"

import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from "react"
import { Ban, Check, StatusPending, Clock, GitMerge, Info, MessageCircleQuestion, ShieldAlert, ErrorNotice } from "@/components/ui/icons"
import { Banner } from "@/components/ui/banner"
import { Button } from "@/components/ui/button"
import { CompactDecisionCards, DecisionButton } from "@/components/ui/decision-surface"
import { StatusPill } from "@/components/ui/status"
import { EmptyState, ErrorState, LoadingState } from "@/components/ui/screen-states"
import { ClampedMessage } from "@/components/ui/clamped-message"
import { EventLine } from "@/components/ui/event-line"
import { cn } from "@/lib/utils"
import { studioRunDecisionRef, studioTaskDecisionRef } from "./codevalancheStudioRequestAnchor"
import { codevalancheStudioUncheckedTitleKey } from "./codevalancheStudioEvidenceModel.ts"
import { PLATFORM_FOCUS_RING_INSET_CLASS } from "@/lib/ui/interaction-styles"
import type { CodevalancheAgentElicitation, CodevalancheAgentElicitationAnswer, CodevalancheAgentUserQuestionAnswers, CodevalancheAgentUserQuestionProjection } from "@/lib/agent/codevalancheAgentWireTypes"
import { formatCodevalancheStudioNumber, translateCodevalancheStudio as t, translateCodevalancheStudioDisplayMessage, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys"
import { CodevalancheStudioDecisionCard } from "./CodevalancheStudioDecisionCard"
import { CodevalancheStudioCoordinatorWorkerDock } from "./CodevalancheStudioCoordinatorWorkerDock"
import { buildCodevalancheStudioWorkerDock, holdCodevalancheStudioDecisionGroups, holdCodevalancheStudioDecisionOrder } from "./codevalancheStudioCoordinatorWorkerDockModel"
import { ApprovalRow, codevalancheStudioApprovalRequestTitle } from "./CodevalancheResponseTimelineRunRows"
import { ProviderQuestionRow } from "./CodevalancheResponseTimelineProviderQuestionRow"
import { CodevalancheStudioElicitationCard } from "./CodevalancheStudioElicitationCard"
import { openInDefaultBrowser } from "./codevalancheStudioLocalLinkOpen"
import { readCodevalancheRecommendedOption } from "@/lib/agent/codevalancheRecommendedOption"
import { readCodevalancheAgentElicitation } from "@/lib/agent/codevalancheAgentElicitation"
import { buildApprovalPart } from "./codevalancheResponseTimelineModel"
import { codevalancheStudioDecisionOutcomeBody } from "./codevalancheStudioCoordinatorDecisionOutcome.ts"
import { buildCodevalancheStudioDecisionTrace, codevalancheStudioDecisionAuthor, codevalancheStudioDecisionCardKeyPrefix, findCodevalancheStudioOwnerDecision, type DecisionTraceLine } from "./codevalancheStudioCoordinatorDecisionTrace.ts"
import { sendCodevalancheAgentApprovalAnswer, sendCodevalancheAgentElicitationAnswer, sendCodevalancheAgentQuestionAnswer, type CodevalancheAgentApprovalChoice } from "./containers/agentChatHumanAnswerSend"
import { codevalancheStudioDecisionSends, foldsCodevalancheStudioDecisionCard, useCodevalancheStudioDecisionSends, type DecisionSend, type DecisionSendResult } from "./codevalancheStudioDecisionSends"
import { CodevalancheStudioMergeCard, translateCodevalancheStudioMergeCardText } from "./CodevalancheStudioMergeCard"
import { CODEVALANCHE_STUDIO_MERGE_OWNER_NEEDS, codevalancheStudioMergeCard, type MergeCardSpec, codevalancheStudioMergeNote } from "./codevalancheStudioMergeCardModel"
import { translateCodevalancheSettings } from "@/lib/localization/codevalancheSettingsLocalization"
import { CodevalancheStudioOwnerApprovalCard, CodevalancheStudioRoutineProposalCard, CodevalancheStudioOwnerUnknownActionCard, CodevalancheStudioOwnerWakeCard } from "./CodevalancheStudioOwnerApprovalCard"
import { codevalancheStudioOwnerCardWaitsForOwner, retryCodevalancheStudioOwnerCard } from "./codevalancheStudioWakeGaveUpCardModel"
import { markCodevalancheStudioOwnerSettlement, refreshCodevalancheStudioOwnerApprovals } from "./useCodevalancheStudioOwnerApprovals"
import { codevalancheStudioCheckRequestCards, codevalancheStudioOwnerUnknownActionCards } from "./codevalancheStudioOwnerApprovalsModel"
import { codevalancheStudioAcceptKey, UncheckedWork, UncheckedWorkProof } from "./CodevalancheStudioUncheckedWork"
import { codevalancheStudioAppliedDecision } from "./codevalancheStudioAppliedDecision"
import type { DecisionApprovalCard, DecisionCard, DecisionCoordinatorQuestionCard, DecisionOwnerCard, DecisionQuestionCard, DecisionsView } from "./codevalancheStudioDecisionsModel"
import { codevalancheStudioCoordinatorQuestionProjection, readCodevalancheStudioAppliedAnswer, readCodevalancheStudioCoordinatorAnswer } from "./codevalancheStudioCoordinatorQuestionModel"
import { fetchCodevalancheStudioProjectsView, requestCodevalancheStudioProjectsAction } from "./codevalancheStudioProjectsSettingsModel"
import { CodevalancheProjectsClientError } from "@/lib/projects/codevalancheProjectsErrors"
import { refreshCodevalancheRunningWork } from "./useCodevalancheRunningWork"
import { CodevalancheStudioStartPlanCard } from "./CodevalancheStudioStartPlanCard"
import { codevalancheStudioRoutineNextRuns, codevalancheStudioRoutineProposalCards } from "./codevalancheStudioRoutineProposalModel"
import { describeSchedule } from "@/lib/desktop/codevalancheDesktopAutomationSchedule"
import { getCodevalancheTimePresentation } from "@/lib/localization/codevalancheLocalePresentationRef"
import { formatCodevalancheDateTime, resolveCodevalancheSystemTimeZone } from "@/lib/localization/codevalancheTimeFormat"

/** Per workspace and card: the app's own try of an update the Coordinator surely did not get. */
const wakeAutoRetry = new Map<string, "trying" | "closed" | "failed">()

type CodevalancheStudioDecisionsElsewhere = { workspaceId: string; name: string; count: number }

type Props = {
  workspaceId: string
  view: DecisionsView & { refreshDecision?: (runId: string, conversationId: string) => void }
  /** Open the source task at the request when the user wants context. */
  hrefOf: (conversationId: string, requestRef: string | null) => string
  onOpenConversation: (event: MouseEvent<HTMLAnchorElement>, conversationId: string, requestRef: string | null) => void
  expandGroup: (keys: readonly string[]) => void
  refreshOverview: () => void
  elsewhere: readonly CodevalancheStudioDecisionsElsewhere[]
  onOpenProject: (workspaceId: string) => void
  /** n10 A3 UI 0002: the project's coordinator conversation, for the owner's wake cards. */
  coordinatorConversationId?: string | null
  /** The list of all agents at the top: only what is answered here, no agents at work and no history. */
  answersOnly?: boolean
}

function decisionProjection({ projection }: DecisionApprovalCard | DecisionQuestionCard) {
  return { ...projection, pendingApproval: projection.pendingApproval ?? null,
    pendingRemoteApproval: projection.pendingRemoteApproval ?? null }
}

const fromSend = (outcome: Awaited<ReturnType<typeof sendCodevalancheAgentApprovalAnswer>>): DecisionSendResult =>
  !outcome ? { ok: false, notNeeded: true, message: "" } : outcome.ok ? { ok: true } : {
    ok: false, notNeeded: outcome.notNeeded, message: translateCodevalancheStudioDisplayMessage(outcome.notice ?? outcome.message),
    ...(outcome.unconfirmed ? { unconfirmedRunId: outcome.runId } : {}),
  }

/** The owner's choice reaches the engine through the same command the Coordinator's screen uses. */
async function ownerTaskAction(workspaceId: string, card: DecisionOwnerCard, taskAction: string): Promise<DecisionSendResult> {
  try {
    await requestCodevalancheStudioProjectsAction(workspaceId, { action: "task", taskAction, assignmentId: card.task.assignmentId, note: taskAction.startsWith("merge_") ? codevalancheStudioMergeNote(card.task.merge) : undefined,
      expectedTaskRevision: card.task.assignmentRevision, requestId: crypto.randomUUID() })
    return { ok: true }
  } catch (error) {
    // Refused: when the task no longer waits for this choice, the line says how it was decided.
    const [read] = await Promise.allSettled(error instanceof CodevalancheProjectsClientError
      ? [fetchCodevalancheStudioProjectsView(workspaceId, "overview")] : [])
    const now = read?.status === "fulfilled" ? read.value : null
    const applied = codevalancheStudioAppliedDecision(now?.tasks?.find(task => task.assignmentId === card.task.assignmentId))
    if (!applied) return { ok: false, notNeeded: false, message: t("studio.coordinator.band.failed") }
    const result = translateCodevalancheStudioMergeCardText(t as never, applied)
    return alreadyDecided(applied.detail ? `${result} ${translateCodevalancheStudioMergeCardText(t as never, applied.detail)}` : result)
  }
}

const alreadyDecided = (result: string): DecisionSendResult => ({ ok: false, closed: t("studio.decisions.alreadyDecided", { result }) })

function openDecisionFromCard(event: MouseEvent<HTMLDivElement>) {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
  if (!(event.target instanceof Element) || event.target.closest('a, button, input, textarea, select, label, summary, [contenteditable], [role="button"], [role="switch"], [role="checkbox"], [role="combobox"], .cv-decision-actions, .cv-decision-footer, .cv-decision-form')) return
  const selection = window.getSelection()
  if (selection?.type === "Range" && event.currentTarget.contains(selection.anchorNode)) return
  event.currentTarget.querySelector<HTMLAnchorElement>(".cv-decision-card-source a")?.click()
}

export function getDecisionRequestRef(card: Exclude<DecisionCard, { kind: "group" }>) {
  if (card.kind === "owner") return studioTaskDecisionRef(card.task.assignmentId, card.need)
  if (card.kind === "coordinator_question") return studioRunDecisionRef("question", card.question.requestId)
  return card.requestRef ?? (card.kind === "approval" ? studioRunDecisionRef("approval", card.approval.approvalId)
    : studioRunDecisionRef("question", card.question.requestId))
}

/** The longest free answer the engine takes for the Coordinator's question (questions.rs NOTE_MAX_CHARS, in characters). */
const COORDINATOR_ANSWER_MAX_CHARS = 2_000

const TRACE_TEXT = { approved: "studio.coordinator.awayLine.approved", denied: "studio.coordinator.awayLine.denied", answered: "studio.coordinator.awayLine.answered",
  replaced: "studio.coordinator.awayLine.replaced", stopped: "studio.coordinator.awayLine.stopped",
  withdrawn: "studio.coordinator.awayLine.withdrawn", expired: "studio.coordinator.awayLine.expired" } as const

/** B3 round 2: a decision the engine ended (here, in another window, by a Stop or a newer request), with its author. */
function TraceLine({ line }: { line: DecisionTraceLine }) {
  return <EventLine data-testid="decision-trace" data-outcome={line.outcome} tone={line.outcome === "approved" ? "success" : "neutral"}
    icon={line.outcome === "approved" ? <Check /> : line.outcome === "denied" ? <Ban /> : line.outcome === "expired" ? <Clock /> : <Info />}>
    {t(TRACE_TEXT[line.outcome], { agent: line.author ?? t("studio.coordinator.title") })}
  </EventLine>
}

function FoldedLine({ send }: { send: DecisionSend }) {
  const text = t("studio.decisions.doneLine", { result: send.result, title: send.title })
  // n10 U1a 0022: the request closed before the answer arrived; nothing was approved, nothing to retry.
  if (send.phase === "closed") return <EventLine data-testid="decision-closed" icon={<Info />}>{send.error}</EventLine>
  if (send.phase === "unconfirmed") return <EventLine data-testid="decision-unconfirmed" role="status" icon={<Info />}
    action={<Button type="button" size="sm" variant="ghost" onClick={() => codevalancheStudioDecisionSends.dismiss(send.key)}>{t("studio.core.close")}</Button>}>
    {send.error}
  </EventLine>
  if (send.phase === "failed") return <EventLine data-testid="decision-failed" tone="danger" icon={<ErrorNotice />}
    action={<Button type="button" size="sm" variant="ghost" onClick={() => codevalancheStudioDecisionSends.dismiss(send.key)}>{t("studio.core.close")}</Button>}>
    <span className="cv-sb-decision-failed">{send.error}<br />{t("studio.decisions.failedHint")}</span>
  </EventLine>
  const pending = send.phase === "waiting" || send.phase === "sending"
  return <EventLine data-testid="decision-done" data-phase={send.phase} tone={pending || send.denied ? "neutral" : "success"}
    icon={pending ? <Clock /> : send.denied ? <Ban /> : <Check />}
    action={send.phase === "waiting" ? <Button type="button" size="sm" variant="ghost" data-testid="decision-undo" onClick={() => codevalancheStudioDecisionSends.undo(send.key)}>{t("studio.decisions.undo")}</Button> : undefined}>
    {text}
  </EventLine>
}

export function CodevalancheStudioSidebarDecisions(input: Props) {
  const studioLocale = useCodevalancheStudioLocalization().translator?.locale ?? getCodevalancheTimePresentation().locale
  const allSends = useCodevalancheStudioDecisionSends()
  const sends = allSends.filter(send => send.key.startsWith(`${input.workspaceId}|`))
  const folded = new Set(sends.filter(foldsCodevalancheStudioDecisionCard).map(send => send.key))
  const listRef = useRef<HTMLDivElement>(null)
  const [, bumpWakeRetry] = useState(0)
  const [answerTooLongFor, setAnswerTooLongFor] = useState<string | null>(null)
  const splitFocus = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (!splitFocus.current) return
    const heading = listRef.current?.querySelector<HTMLElement>(`[data-decision-key="${CSS.escape(splitFocus.current)}"] [data-testid="decision-request-title"]`)
    if (!heading) return
    splitFocus.current = null
    heading.focus()
  }, [input.view.waiting])
  // §5b.8 (mandat 5 Dec 2026): while the owner points at or is in the decisions, the cards on screen keep their
  // places (new ones go after them); a press belongs to the card it started on, and only that card can take its click.
  const [holding, setHolding] = useState({ pointer: false, focus: false })
  const shownKeys = useRef<string[]>([])
  const shownCards = useRef<readonly DecisionCard[]>([])
  const pressed = useRef<{ key: string | null } | null>(null)
  const lastFocusIndex = useRef<number | null>(null)
  const cardKeyOf = (target: EventTarget | null) => target instanceof Element ? target.closest<HTMLElement>("[data-decision-key]")?.dataset.decisionKey ?? null : null
  useLayoutEffect(() => {
    const list = listRef.current
    if (!list) return
    const before = shownKeys.current
    shownKeys.current = [...list.querySelectorAll<HTMLElement>("[data-decision-key]")].map(card => card.dataset.decisionKey!)
    // After a card resolved under the keyboard, focus stays in the same group: the card now in its place, or the last one.
    const active = document.activeElement
    if (lastFocusIndex.current === null || !before.some(key => !shownKeys.current.includes(key))
      || (active && active !== document.body && document.contains(active))) return
    const titles = [...list.querySelectorAll<HTMLElement>("[data-decision-key] [data-testid=decision-request-title], [data-decision-key] [data-testid=decision-card-title]")]
    const anchor = titles[Math.min(lastFocusIndex.current, titles.length - 1)] ?? list.querySelector<HTMLElement>("[data-testid=worker-dock-decisions] h3, [data-testid=decisions-empty]")
    if (anchor) { if (!anchor.hasAttribute("tabindex") && anchor.tagName !== "A") anchor.tabIndex = -1; anchor.focus({ preventScroll: true }) }
  })
  const keyOf = (key: string) => `${input.workspaceId}|${key}`
  const schedule = (key: string, result: string, title: string, conversationId: string, send: () => Promise<DecisionSendResult>, denied = false) =>
    codevalancheStudioDecisionSends.schedule({ key: keyOf(key), result, title, conversationId, ...(denied ? { denied } : {}) }, async () => {
      const outcome = await send()
      if ("unconfirmedRunId" in outcome && outcome.unconfirmedRunId) {
        input.view.refreshDecision?.(outcome.unconfirmedRunId, conversationId)
      }
      void refreshCodevalancheRunningWork(); input.refreshOverview()
      return outcome
    })
  const approve = (card: DecisionApprovalCard, choice: CodevalancheAgentApprovalChoice, result: string, reason?: string) => {
    // The decision is read when pressed: the outcome belongs to this card's decision, never one that replaced it.
    const pressed = codevalancheStudioDecisionOutcomeBody(input.view.ownerDecisions, { runId: card.runId, approvalId: card.approval.approvalId }, choice === "deny" ? "denied" : "approved")
    return schedule(card.key, result, card.title, card.conversationId, async () => {
      const sent = fromSend(await sendCodevalancheAgentApprovalAnswer({
        projection: decisionProjection(card), approvalId: card.approval.approvalId, scope: card.approval.scope, choice, reason }))
      const outcome = sent.ok ? pressed : null
      // B3: the engine records what was chosen; a 409 (resolved elsewhere, replaced, stale) only means the
      // overview's next read shows the decision as it is now (no dialog, last write wins).
      if (outcome) await requestCodevalancheStudioProjectsAction(input.workspaceId, outcome).catch(() => {})
      return sent
    }, choice === "deny")
  }
  const open = (conversationId: string, requestRef: string | null) => (event: MouseEvent<HTMLAnchorElement>) => input.onOpenConversation(event, conversationId, requestRef)

  const renderApproval = (card: DecisionApprovalCard, part: NonNullable<ReturnType<typeof buildApprovalPart>>) => {
    const always = part.allowAlways?.scope === "persistent" ? t("studio.runCard.approval.allowAlways") : part.computerUse ? t("studio.core.computerUseAlwaysAllow") : t("studio.runCard.approval.allowSession")
    const allow = part.vercel ? translateCodevalancheSettings("settings.vercel.confirm")
      : part.computerUse ? t("studio.core.computerUseAllowForThisTask") : t("studio.runCard.approval.allowOnce")
    const deny = part.vercel ? translateCodevalancheSettings("settings.vercel.cancel") : t("studio.runCard.approval.deny")
    return <ApprovalRow part={part} pendingAction={null} onRunAction={(_key, run) => { void run() }}
      onApproveOnce={() => approve(card, "once", allow)}
      onAlwaysAllow={part.allowAlways || part.computerUse ? () => approve(card, "always", always) : undefined}
      onDeny={(reason) => approve(card, "deny", deny, reason)} />
  }
  // n10 V5: an MCP server's form or link, on its own card; the choice goes through the same send as in the chat.
  const elicitationResult = (answer: CodevalancheAgentElicitationAnswer, link: boolean) => t(answer.action === "decline" ? "studio.runCard.elicitation.resultDeclined"
    : answer.action === "cancel" ? "studio.runCard.elicitation.resultCancelled" : link ? "studio.runCard.elicitation.resultOpened" : "studio.runCard.elicitation.resultSent")
  const renderElicitation = (card: DecisionQuestionCard, elicitation: CodevalancheAgentElicitation) =>
    <CodevalancheStudioElicitationCard elicitation={elicitation} isSubmitting={false} opensLinkOnSend
      onAnswer={answer => schedule(card.key, elicitationResult(answer, elicitation.mode === "url"), card.title, card.conversationId, async () => {
        // The link opens when the answer leaves (after the wait), never on a click that was undone.
        if (answer.action === "accept" && elicitation.url) openInDefaultBrowser(elicitation.url)
        return fromSend(await sendCodevalancheAgentElicitationAnswer({ projection: decisionProjection(card), answer }))
      })} />
  const renderProviderQuestion = (card: DecisionQuestionCard, promptInHeading: boolean) => <ProviderQuestionRow question={card.question} isSubmitting={false} stepped promptInHeading={promptInHeading}
    onSubmit={(answers: CodevalancheAgentUserQuestionAnswers) => {
      const words = card.question.questions.map(question => {
        const answer = answers[question.id]
        const chosen = question.options.filter(option => answer?.selectedOptionIds?.includes(option.id)).map(option => readCodevalancheRecommendedOption(option.label).label)
        return [...chosen, answer?.freeText?.trim()].filter(Boolean).join(", ")
      }).filter(Boolean).join(" · ")
      schedule(card.key, words || t("studio.runCard.question.continue"), card.title, card.conversationId,
        async () => fromSend(await sendCodevalancheAgentQuestionAnswer({ projection: decisionProjection(card), answers })))
    }} />
  // n10 E2: the Coordinator's question in the agents' own question card; the choice (and any words of the
  // owner's) or "No longer needed" goes to the engine, which refuses a second answer ("already answered").
  const answerCoordinator = (card: DecisionCoordinatorQuestionCard, body: object, result: string) =>
    schedule(card.key, result, card.title, card.conversationId, async () => {
      try {
        await requestCodevalancheStudioProjectsAction(input.workspaceId, { action: "answer_owner_question", requestId: card.question.requestId, ...body })
        return { ok: true }
      } catch (error) {
        if (error instanceof CodevalancheProjectsClientError && error.code === "missions_question_already_answered") {
          const applied = readCodevalancheStudioAppliedAnswer(error.current)
          return applied === null ? { ok: false, closed: t("studio.decisions.questionAlreadyAnswered") }
            : alreadyDecided(applied === "dismissed" ? t("studio.decisions.noLongerNeeded") : applied.words)
        }
        return { ok: false, notNeeded: false, message: t("studio.coordinator.band.failed") }
      }
    })
  const renderCoordinatorQuestion = (card: DecisionCoordinatorQuestionCard, projection: CodevalancheAgentUserQuestionProjection, promptInHeading: boolean) =>
    <><ProviderQuestionRow question={projection} isSubmitting={false} stepped promptInHeading={promptInHeading} onSubmit={answers => {
      const answer = readCodevalancheStudioCoordinatorAnswer(card.question, answers)
      // The engine refuses a longer one after the card folded, and the words would be gone: they stay here to shorten.
      const tooLong = !!answer && "free" in answer.body && [...answer.body.free].length > COORDINATOR_ANSWER_MAX_CHARS
      setAnswerTooLongFor(tooLong ? card.key : null)
      if (answer && !tooLong) answerCoordinator(card, answer.body, answer.words)
    }} secondaryAction={<DecisionButton variant="ghost" data-testid="decision-question-dismiss"
      onClick={() => answerCoordinator(card, { dismissed: true }, t("studio.decisions.noLongerNeeded"))}>{t("studio.decisions.noLongerNeeded")}</DecisionButton>} />
    {answerTooLongFor === card.key ? <p role="alert" className="mt-2 text-platform-caption text-[var(--cv-danger)]" data-testid="decision-answer-too-long">{t("studio.decisions.answerTooLong")}</p> : null}</>
  const renderOwner = (card: DecisionOwnerCard, merge: MergeCardSpec | null) => {
    const act = (taskAction: string, result: string) => schedule(card.key, result, card.title, card.conversationId, () => ownerTaskAction(input.workspaceId, card, taskAction))
    const button = (label: string, taskAction: ProjectTaskAction, testId: string, primary = false) =>
      <DecisionButton variant={primary ? "default" : "outline"} data-testid={testId} onClick={() => act(taskAction, label)}>{label}</DecisionButton>
    if (card.need === "accept_or_send_back") {
      const { check } = card.task
      return <Banner tone="warning" icon={null} className="cv-decision-banner" data-testid="decision-owner" data-need={card.need}
        action={<>{button(t(codevalancheStudioAcceptKey(check)), "accept_as_is", "decision-accept", true)}{button(t("studio.decisions.sendBack"), "reopen", "decision-send-back")}
          <UncheckedWorkProof check={check} repeat={button(t("studio.coordinator.evidence.repeat"), "repeat_check", "decision-check-repeat")} /></>}>
        <UncheckedWork check={check} separate={Boolean(card.task.worktreePath)} />
      </Banner>
    }
    // n10 U1a: every merge need is the merge's own card, with the engine's actions.
    if (merge) {
      return <CodevalancheStudioMergeCard spec={merge} shown={{ assignmentId: card.task.assignmentId, version: codevalancheStudioMergeNote(card.task.merge), changed: card.task.merge?.heldChanged }} t={t as never} state={card.task.merge?.state} onAction={action => act(action.taskAction, t(action.label as CodevalancheStudioLocaleKey))} />
    }
    return <Banner tone="warning" icon={null} className="cv-decision-banner" data-testid="decision-owner" data-need={card.need}
      action={<>{button(t("studio.decisions.restart"), "reopen", "decision-restart", true)}{button(t("studio.decisions.stop"), "stop", "decision-stop")}</>} />
  }
  const renderCard = (card: DecisionCard) => {
    const waitingApproval = t("studio.core.waitingForYourApproval")
    if (card.kind === "group") {
      const first = card.members[0]!
      const count = card.members.length
      return <CodevalancheStudioDecisionCard key={card.key} data-testid="decision-card" data-kind="group" data-decision-key={card.key}
        icon={<ShieldAlert />} title={t("studio.decisions.groupTitle", { count })} waiting={waitingApproval} at={first.at}>
        <p className="cv-sb-decision-command" dir="ltr">{card.command}</p>
        <ul className="cv-sb-decision-members cv-sb-decision-group-members">{card.members.map(member => {
          const memberRef = getDecisionRequestRef(member)
          const folder = "cwd" in member.approval ? member.approval.cwd : null
          return <li key={member.key}><a className={cn("cv-sb-decision-member", PLATFORM_FOCUS_RING_INSET_CLASS)}
            href={input.hrefOf(member.conversationId, memberRef)} onClick={open(member.conversationId, memberRef)}><bdi>{member.title}</bdi></a>
            {folder ? <p className="cv-decision-folder"><bdi dir="ltr">{folder}</bdi></p> : null}</li>
        })}</ul>
        <div className="cv-decision-actions">
          <DecisionButton data-testid="decision-allow-all" onClick={() => { for (const member of card.members) approve(member, "once", t("studio.runCard.approval.allowOnce")) }}>
            {t("studio.decisions.allowAll", { count })}</DecisionButton>
          <DecisionButton variant="outline" data-testid="decision-deny-all" onClick={() => { for (const member of card.members) approve(member, "deny", t("studio.runCard.approval.deny")) }}>
            {t("studio.decisions.denyAll", { count })}</DecisionButton>
          <DecisionButton variant="outline" data-testid="decision-one-by-one" onClick={() => {
            splitFocus.current = first.key
            input.expandGroup(card.members.map(member => member.key))
          }}>{t("studio.decisions.oneByOne")}</DecisionButton>
        </div>
      </CodevalancheStudioDecisionCard>
    }
    const requestRef = getDecisionRequestRef(card)
    // B3 round 2: the author is the engine's own decision's (the worker's name, or the Coordinator), else the task's title.
    const decision = card.kind === "approval" || card.kind === "question" ? findCodevalancheStudioOwnerDecision(input.view.ownerDecisions,
      { runId: card.runId, requestRef: card.kind === "approval" ? card.approval.approvalId : card.question.requestId, kind: card.kind }) : null
    const author = decision ? codevalancheStudioDecisionAuthor(decision) ?? t("studio.coordinator.title") : card.title
    const source = <a className={PLATFORM_FOCUS_RING_INSET_CLASS} data-testid="decision-card-title" data-author={decision ? "engine" : undefined}
      href={input.hrefOf(card.conversationId, requestRef)} onClick={open(card.conversationId, requestRef)}><bdi>{author}</bdi></a>
    const requestCard = (title: string, icon: ReactNode, waiting: string, children: ReactNode, risk?: string) =>
      <CodevalancheStudioDecisionCard key={card.key} title={title} icon={icon} waiting={waiting} source={source} risk={risk} at={card.at}
        ofLabel={card.of > 1 ? t("studio.decisions.ofN", { index: card.index, total: card.of }) : undefined}
        data-testid="decision-card" data-kind={card.kind === "owner" ? card.need : card.kind} data-decision-key={card.key}
        data-run-decision-ref={card.kind === "coordinator_question" ? requestRef : undefined}
        data-conversation-id={card.conversationId} data-openable onClick={openDecisionFromCard}>{children}</CodevalancheStudioDecisionCard>
    if (card.kind === "approval") {
      const part = buildApprovalPart("commandPreview" in card.approval ? card.approval : null, "commandPreview" in card.approval ? null : card.approval)
      return part ? requestCard(codevalancheStudioApprovalRequestTitle(part), <ShieldAlert />, part.scope === "unsupported" ? "" : waitingApproval, renderApproval(card, part),
        part.vercel || part.computerUse ? undefined : part.riskLabel) : null
    }
    const waitingAnswer = t("studio.core.runningQuestionPending")
    if (card.kind === "owner") {
      const isMerge = (CODEVALANCHE_STUDIO_MERGE_OWNER_NEEDS as readonly string[]).includes(card.need)
      const merge = isMerge ? codevalancheStudioMergeCard(card.task) : null
      const title = merge?.title ? translateCodevalancheStudioMergeCardText(t as never, merge.title)
        : isMerge ? t("studio.coordinator.mergeCard.waitingTitle", { target: card.task.merge?.target ?? "main" })
          : t(card.need === "accept_or_send_back" ? codevalancheStudioUncheckedTitleKey(card.task.check) : "studio.decisions.stoppedAnswering")
      return requestCard(title, isMerge ? <GitMerge /> : <StatusPending />, waitingAnswer, renderOwner(card, merge))
    }
    const elicitation = card.kind === "question" ? readCodevalancheAgentElicitation(card.question.elicitation) : null
    if (card.kind === "question" && elicitation) {
      return requestCard(t("studio.runCard.elicitation.title", { server: elicitation.serverName }), <MessageCircleQuestion />, waitingAnswer, renderElicitation(card, elicitation))
    }
    if (card.kind === "coordinator_question" && card.question.projectMessage) {
      const { project, message } = card.question.projectMessage
      return requestCard(t("studio.coordinator.projectMessage.prompt", { project }), <MessageCircleQuestion />, waitingAnswer, <>
        <ClampedMessage showAllLabel={t("studio.coordinator.fromBox.showAll")} showLessLabel={t("studio.coordinator.fromBox.showLess")}>{message}</ClampedMessage>
        {renderCoordinatorQuestion(card, codevalancheStudioCoordinatorQuestionProjection(card.question), true)}
      </>)
    }
    const projection = card.kind === "question" ? card.question : codevalancheStudioCoordinatorQuestionProjection(card.question)
    const prompt = projection.questions.length === 1 ? projection.questions[0]?.prompt : null
    return requestCard(prompt || t("studio.runCard.question.title"), <MessageCircleQuestion />, waitingAnswer,
      card.kind === "question" ? renderProviderQuestion(card, !!prompt) : renderCoordinatorQuestion(card, projection, !!prompt))
  }
  const waiting = holding.pointer || holding.focus
    ? holdCodevalancheStudioDecisionOrder(shownKeys.current, holdCodevalancheStudioDecisionGroups(shownCards.current, input.view.waiting)) : input.view.waiting
  useLayoutEffect(() => { shownCards.current = waiting })
  // n10 U1a.2 (h): unknown actions, check cards and routine proposals; the answer goes through the owner's own route.
  const projectsAction = (body: object) => async (): Promise<DecisionSendResult> => {
    try {
      await requestCodevalancheStudioProjectsAction(input.workspaceId, body)
      return { ok: true }
    } catch (error) {
      const current = error instanceof CodevalancheProjectsClientError ? error.current as { state?: unknown } | null : null
      if (current?.state === "approved") return alreadyDecided(t("studio.coordinator.approvalCard.approved"))
      return { ok: false, notNeeded: false, message: t("studio.coordinator.band.failed") }
    }
  }
  const settle = (actionId: string, verdict: string, title: string) => async (): Promise<DecisionSendResult> => {
    // A successful POST may have changed zero rows, e.g. after another window already answered.
    const receipt = await requestCodevalancheStudioProjectsAction(input.workspaceId, {
      action: "external_action_settle", actionId, verdict,
    }).catch(() => null)
    const settled = receipt && !receipt.error && (!("actionId" in receipt) || receipt.actionId === actionId)
      && (!("verdict" in receipt) || receipt.verdict === verdict) ? receipt.settled : null
    markCodevalancheStudioOwnerSettlement(input.workspaceId, actionId, typeof settled === "boolean")
    if (settled === true) return { ok: true }
    const result = settled === false ? t("studio.decisions.questionAlreadyAnswered") : t("studio.services.unknown")
    return { ok: false, closed: t("studio.decisions.doneLine", { result, title }) }
  }
  // A conversation without a project shares one action ID across all project tabs.
  const unknownCards = codevalancheStudioOwnerUnknownActionCards(input.view.ownerApprovals)
    .filter(card => !allSends.some(send => send.key.endsWith(`|${card.key}`)))
  // n10 A3 UI 0002: the coordinator's updates that did not get through come first: everything else it would do waits on them.
  const checkCards = codevalancheStudioCheckRequestCards(input.view.checkRequests).filter(card => !folded.has(keyOf(card.key)))
  const routineCards = codevalancheStudioRoutineProposalCards(input.view.routineProposals).filter(card => !folded.has(keyOf(card.key)))
  // As Automations shows times: the interface's language, the PC's time zone.
  const timePresentation = { ...getCodevalancheTimePresentation(), locale: studioLocale, timeZone: resolveCodevalancheSystemTimeZone() }
  // An update that surely did not reach the Coordinator is the app's own error: the app tries it again by itself, once,
  // and the card shows only when that try failed too. One that may have arrived would be heard twice: only the owner's
  // press tells it again, never the list being opened or read.
  const ownerCards = input.view.ownerApprovals?.ownerCards
  useEffect(() => {
    for (const card of ownerCards ?? []) {
      const key = keyOf(`owner-card:${card.id}`)
      if (codevalancheStudioOwnerCardWaitsForOwner(card) || wakeAutoRetry.has(key)) continue
      wakeAutoRetry.set(key, "trying")
      void retryCodevalancheStudioOwnerCard(input.workspaceId, card.id)
        .then(outcome => { wakeAutoRetry.set(key, outcome) }, () => { wakeAutoRetry.set(key, "failed") })
        .finally(() => { refreshCodevalancheStudioOwnerApprovals(input.workspaceId); bumpWakeRetry(n => n + 1) })
    }
  }, [ownerCards, input.workspaceId])
  const wakeCards = (ownerCards ?? []).filter(card => (codevalancheStudioOwnerCardWaitsForOwner(card) || wakeAutoRetry.get(keyOf(`owner-card:${card.id}`)) === "failed")
    && !folded.has(keyOf(`owner-card:${card.id}`)))
  const coordinatorId = input.coordinatorConversationId ?? null
  const ownerApprovalCards = [
    // F02: the plan the owner asked to see before anything starts.
    ...input.view.startPlan ? [<CodevalancheStudioStartPlanCard key={`plan:${input.view.startPlan.planId}`} workspaceId={input.workspaceId} plan={input.view.startPlan} onChanged={input.refreshOverview} />] : [],
    ...wakeCards.map(card => <CodevalancheStudioOwnerWakeCard key={`owner-card:${card.id}`} card={card} t={t as never}
      coordinatorHref={coordinatorId ? input.hrefOf(coordinatorId, null) : null} onOpenCoordinator={open(coordinatorId ?? "", null)}
      onRetry={(result, title) => schedule(`owner-card:${card.id}`, result, title, coordinatorId ?? "", async () => {
        const outcome = await retryCodevalancheStudioOwnerCard(input.workspaceId, card.id)
        refreshCodevalancheStudioOwnerApprovals(input.workspaceId)
        return outcome === "closed" ? { ok: true } : { ok: false, notNeeded: false, message: t("studio.coordinator.band.failed") }
      })} />),
    // n10 I3 (A4): the Coordinator's scheduled-task proposal; "Yes" lets the engine create it in Automations.
    ...routineCards.map(card => <CodevalancheStudioRoutineProposalCard key={card.key} card={card} t={t as never}
      schedule={describeSchedule(card.trigger, "", { translator: { t: t as never }, presentation: timePresentation })}
      runs={codevalancheStudioRoutineNextRuns(card.trigger, Date.now(), timePresentation.timeZone).map(at => {
        const iso = new Date(at).toISOString()
        return { iso, label: formatCodevalancheDateTime(iso, timePresentation) }
      })}
      onAnswer={(yes, result) => schedule(card.key, result, card.title, input.coordinatorConversationId ?? "",
        projectsAction({ action: "answer_routine_proposal", requestId: card.requestId, yes }))} />),
    // n10 U1b.2: a check command on "ask", answered with C-D1's own actions.
    ...checkCards.map(card => <CodevalancheStudioOwnerApprovalCard key={card.key} spec={card} t={t as never}
      onAnswer={(yes, result) => schedule(card.key, result, t(card.title.key as CodevalancheStudioLocaleKey), input.coordinatorConversationId ?? "",
        projectsAction(yes ? { action: "check_approve", requestId: card.requestId } : { action: "check_decline", requestId: card.requestId }))} />),
    ...unknownCards.map(card => {
      const { call, command, pushUrl } = card.what
      const action = call?.tool || command || pushUrl || ""
      const title = action.length > 80 ? action.slice(0, 79) + "…" : action
      if (input.view.ownerApprovals?.checkingActionIds?.includes(card.actionId)) {
        return <EventLine key={card.key} icon={<Info />} action={<Button type="button" size="sm" variant="ghost"
          data-testid="decision-recheck" onClick={() => refreshCodevalancheStudioOwnerApprovals(input.workspaceId)}>
          {t("studio.remaining.checkAgain")}</Button>}>
          {t("studio.decisions.doneLine", { result: t("studio.services.unknown"), title })}
        </EventLine>
      }
      return <CodevalancheStudioOwnerUnknownActionCard key={card.key} spec={card} t={t as never}
        onSettle={(verdict, result) => schedule(card.key, result, title, "", settle(card.actionId, verdict, title))} />
    }),
  ]
  // "Te așteaptă" (Maintainer, 21 Nov 2026): one list of what only the owner can answer, with the answer on the row.
  // Work in progress, notices and the app's own errors stay out of it.
  const elsewhere = input.elsewhere.filter(project => project.count > 0)
  const hasWaiting = waiting.length > 0 || ownerApprovalCards.length > 0 || sends.length > 0
  // B3 (mandat 5 Dec 2026): the Worker Dock leads the panel: alerts, each decision on its own card, who works, who waits for a check.
  const dock = buildCodevalancheStudioWorkerDock(input.view, { extraDecisions: ownerApprovalCards.length })
  const traces = buildCodevalancheStudioDecisionTrace(input.view.ownerDecisions, { nowMs: Date.now(),
    answeredHere: decision => sends.some(send => send.key.startsWith(keyOf(codevalancheStudioDecisionCardKeyPrefix(decision)))) })
  const outcomes = [...sends.map(send => <FoldedLine key={send.key} send={send} />), ...traces.map(line => <TraceLine key={`trace:${line.decisionId}`} line={line} />)]
  const cards = <CompactDecisionCards>
    {ownerApprovalCards}
    {waiting.map(renderCard)}
  </CompactDecisionCards>
  return <div ref={listRef} className="cv-sb-decisions" data-testid="sidebar-decisions"
    onPointerEnter={() => setHolding(current => ({ ...current, pointer: true }))}
    onPointerLeave={() => setHolding(current => ({ ...current, pointer: false }))}
    onPointerDownCapture={event => { pressed.current = { key: cardKeyOf(event.target) } }}
    onPointerUpCapture={() => { const press = pressed.current; setTimeout(() => { if (pressed.current === press) pressed.current = null }, 0) }}
    onPointerCancelCapture={() => { pressed.current = null }}
    onClickCapture={event => {
      // The card the press started on resolved or moved away: the release cannot answer another card.
      if (pressed.current && event.detail > 0 && pressed.current.key !== cardKeyOf(event.target)) { event.preventDefault(); event.stopPropagation() }
    }}
    onFocusCapture={event => {
      setHolding(current => current.focus ? current : { ...current, focus: true })
      const card = event.target instanceof Element ? event.target.closest("[data-decision-key]") : null
      lastFocusIndex.current = card ? [...event.currentTarget.querySelectorAll("[data-decision-key]")].indexOf(card) : lastFocusIndex.current
    }}
    onBlurCapture={event => {
      if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) {
        lastFocusIndex.current = null; setHolding(current => ({ ...current, focus: false }))
      }
    }}>
    {input.view.overviewFailed && !input.answersOnly ? <ErrorState testId="decisions-unavailable" message={t("studio.coordinator.unavailable")}
      retryLabel={t("studio.core.tryAgain")} onRetry={input.refreshOverview} /> : null}
    {input.answersOnly ? <div data-testid="decisions-waiting" className="cv-sb-cards cv-sb-cards--compact">
      {sends.map(send => <FoldedLine key={send.key} send={send} />)}
      {cards}
    </div> : <CodevalancheStudioCoordinatorWorkerDock workspaceId={input.workspaceId} dock={dock} hrefOf={conversationId => input.hrefOf(conversationId, null)}
      onOpen={(event, conversationId) => input.onOpenConversation(event, conversationId, null)}
      empty={<>{outcomes.length ? <div className="cv-sb-cards cv-sb-cards--compact">{outcomes}</div> : null}
        {hasWaiting || input.view.overviewFailed ? null : input.view.reading ? <LoadingState testId="decisions-reading" label={t("studio.core.loading")} rows={1} /> : <div className="cv-sb-decisions-empty" data-testid="decisions-empty">
          <EmptyState variant="inline" as="p" className="cv-sb-empty" message={t("studio.decisions.empty")} />
        </div>}</>}
      decisions={<div data-testid="decisions-waiting" className="cv-sb-cards cv-sb-cards--compact">
        {outcomes}
        {cards}
      </div>} />}
    {elsewhere.length ? <section data-testid="decisions-elsewhere" aria-label={t("studio.decisions.elsewhere")} className="cv-sb-decisions-elsewhere">
      {elsewhere.map(project => <Button key={project.workspaceId} variant="native" size="unstyled" type="button" className={cn("cv-sb-decision-row", PLATFORM_FOCUS_RING_INSET_CLASS)}
        data-testid="decisions-elsewhere-row" onClick={() => input.onOpenProject(project.workspaceId)}>
        <span className="cv-sb-decision-row-title">{project.name}</span><StatusPill tone="warning">{formatCodevalancheStudioNumber(project.count)}</StatusPill>
      </Button>)}
    </section> : null}
  </div>
}
