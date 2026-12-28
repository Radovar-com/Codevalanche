"use client"

import { VercelResultCard } from "./CodevalancheVercelCards.tsx"
import { startVisibleCompletionScheduledBrowserPoll } from "@/lib/ui/browserTimer"

import { useContext, useEffect, useState } from "react"
import { useAgentChatBlockingSlot } from "./containers/agentChatBlockingSlot"
import { studioRequestDraftKeys } from "./codevalancheStudioRequestDrafts"
import { AgentChatStopFeedbackContext, presentAgentChatStopFeedback } from "./containers/agentChatStopFeedback"
import type {
  CodevalancheAgentElicitationAnswer,
  CodevalancheAgentUserQuestionAnswers,
} from "@/lib/agent/codevalancheAgentWireTypes"
import type {
  CodevalancheAgentStudioProjection,
  CodevalancheAgentStudioRunHistoryItem,
} from "@/lib/agent/codevalancheAgentStudioProjection"
import type {
  CodevalancheWorkspaceAgentRequestMode,
  CodevalancheWorkspaceRunningReview,
} from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import type { CodevalancheProviderDriverId } from "@/lib/ai/providerIdentity.ts"
import { readCodevalancheAgentStudioDisplayStatus, resolveCodevalancheLiveStepsRunId } from "../../../lib/agent/codevalancheAgentRunStatusTable.ts"
import { readAgentRunOwnProviderDriverId, useLatchedAgentRunProviderDriverId } from "./AgentWorkingMark.tsx"
import type { CodevalancheDesktopAgentRevertUiState } from "./containers/codevalancheDesktopAgentRevertState"
import {
  buildCodevalancheResponseTimelineParts,
  isCodevalancheConversationRunLive,
  selectCodevalancheBrowserConsentsForConversation,
  type CodevalancheResponseTimelinePart,
} from "./codevalancheResponseTimelineModel"
import { BrowserConsentRow } from "./CodevalancheResponseTimelineBrowserConsentRow"
import {
  codevalancheStudioBrowserConsentWatch,
  useCodevalancheStudioBrowserConsentRequests,
} from "./codevalancheStudioBrowserConsentWatch"
import type { CodevalancheDesktopBrowserConsentDecision } from "@/lib/desktop/codevalancheDesktopBrowserConsent"
import {
  InterruptedRecoveryRow,
  RevisionRow,
} from "./CodevalancheResponseTimelineRecoveryRows"
import { createPortal } from "react-dom"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"

import { CollapsibleProviderQuestion as ProviderQuestionRow } from "./CollapsibleProviderQuestion"
import { CodevalancheStudioElicitationCard, type CodevalancheStudioElicitationSendResult } from "./CodevalancheStudioElicitationCard"
import { readCodevalancheAgentElicitation } from "@/lib/agent/codevalancheAgentElicitation"
import { AgentRunStepsLiveSlot } from "./CodevalancheAgentRunSteps"
import { useCodevalancheCoordinatorStepsPlan } from "./useCodevalancheCoordinatorStepsPlan.ts"
import {
  applyCodevalanchePlanAfterMessage,
  compareCodevalanchePlanAfterMessage,
  rememberCodevalanchePlanBeforeMessage,
  type CodevalanchePlanBeforeMessage,
} from "./codevalanchePlanAfterMessageModel.ts"
import { studioRequestAnchorId, studioRunDecisionRef } from "./codevalancheStudioRequestAnchor"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { agentMessageRoutes } from "@/lib/generated/contracts/agent-message/index.ts"
import { getRecoveryState, recoveryPolicy, type RecoveryStateAnswer } from "@/lib/agent/codevalancheRunRecoveryRead"

/**
 * H112: a recovery choice answers `"did_not_start"` when it did not happen
 * (nothing was changed, the row keeps its choices); anything else means it
 * happened and the run's own state now shows it.
 */
type CodevalancheRecoverDesktopAgentRunOutcome = "did_not_start" | "outcome_unknown" | void
export type CodevalancheRecoverDesktopAgentRunHandler = (
  decision: "continue" | "verify" | "repeat" | "stop",
) => CodevalancheRecoverDesktopAgentRunOutcome | Promise<CodevalancheRecoverDesktopAgentRunOutcome>
import {
  ChangesRow,
  LiveRow,
  PlanRow,
  RunningReviewRow,
  ApprovalRow,
  BackgroundWorkRow,
  SubagentGroupRow,
} from "./CodevalancheResponseTimelineRunRows"
import type { CodevalancheStudioWorkspaceRevisionNotice } from "./workspaceRevisionNoticeModel"
import type {
  CodevalancheStudioBackgroundWorkActionKind,
  CodevalancheStudioBackgroundWorkRow,
} from "./codevalancheStudioBackgroundWorkActions.ts"

export function CodevalancheResponseTimeline(input: {
  projection: CodevalancheAgentStudioProjection | null
  liveStepsRunId?: string | null
  runHistory: CodevalancheAgentStudioRunHistoryItem[]
  revertState: CodevalancheDesktopAgentRevertUiState | null
  isRunningAgent: boolean
  runningMode: CodevalancheWorkspaceAgentRequestMode
  runningStatusLabel: string
  runningElapsedMs: number
  /**
   * The provider the composer currently has selected. The live row does NOT
   * read it directly — the run's own identity names the vendor, and the
   * selection is used only at a run start this mount saw, because the picker
   * stays usable mid-run and, on the render that brings a conversation back,
   * still shows the previous conversation's choice.
   */
  selectedProviderDriverId?: CodevalancheProviderDriverId | null
  /**
   * The driver this conversation's pending turn was bound to when it was sent
   * (its draft's `modelChoice`). Names the run from the first frame of a send,
   * before the run's record has been read.
   */
  pendingPromptProviderDriverId?: CodevalancheProviderDriverId | null
  showLiveStatus: boolean
  showChanges?: boolean
  runningReviewCompare: CodevalancheWorkspaceRunningReview | null
  workspaceRevisionNotice: CodevalancheStudioWorkspaceRevisionNotice | null
  /** W2-A04: what is holding the turn, as one quiet line (and "Move to preview"). */
  backgroundWorkRow?: CodevalancheStudioBackgroundWorkRow | null
  onBackgroundWorkAction?: (kind: CodevalancheStudioBackgroundWorkActionKind) => void | Promise<void>
  onCancelDesktopAgentRun: () => void | Promise<void>
  onRecoverDesktopAgentRun: CodevalancheRecoverDesktopAgentRunHandler
  onReviewRunningChanges: () => void
  onSubmitProviderQuestion: (answers: CodevalancheAgentUserQuestionAnswers) => void | Promise<void>
  /** n10 V5: an MCP server's form or link; without it the question's fallback row is drawn, as before. */
  onAnswerElicitation?: (answer: CodevalancheAgentElicitationAnswer) => Promise<CodevalancheStudioElicitationSendResult>
  onApproveAgentRequest: (approvalId: string, scope: string, options?: { batched?: boolean }) => void | Promise<void>
  onDenyAgentRequest: (approvalId: string, scope: string, reason?: string) => void | Promise<void>
  onRefreshWorkspaceRevisionNotice: () => void
  onDismissWorkspaceRevisionNotice: () => void
  /**
   * The conversation's project. While its run is live, the built-in browser's
   * questions for this project (open a site, save a file) are shown here as
   * approval-style rows, so the person answers where the agent asked.
   */
  workspaceId?: string | null
  /** Lane ST: with `workspaceId`, names the conversation whose live run's steps show under the status line. */
  conversationId?: string | null
  /** The account, project and conversation an unsent answer is kept for; without it, it lasts as long as its row. */
  requestDraftScope?: string | null
  /** Plan in chat 4.1: a message of the person's is delivered to this run and not read yet. */
  unreadMidRunMessage?: boolean
  /** Plan in chat 4.2: a message of the person's is on its way to this run or with it, not read yet. */
  midRunMessageWaiting?: boolean
}) {
  const [pendingAction, setPendingAction] = useState<string | null>(null)
  const requestDrafts = studioRequestDraftKeys(input.requestDraftScope, input.projection)
  // H112: the recovery row whose last choice did not start. Cleared by the next choice.
  const [recoveryNoticePartId, setRecoveryNoticePartId] = useState<string | null>(null)
  const [recoveryRead, setRecoveryRead] = useState<{ key: string; choices: RecoveryStateAnswer["choices"] } | null>(null)
  const workspaceId = input.workspaceId || null
  const runLive = isCodevalancheConversationRunLive({ isRunningAgent: input.isRunningAgent, projection: input.projection })
  // The run's record, on its own: live only while IT says the run may still act.
  const projectionRunLive = isCodevalancheConversationRunLive({ isRunningAgent: false, projection: input.projection })
  // CU-W10 B04: held for a live run, so its question arrives as an event, not at the next read.
  const pendingBrowserConsents = useCodevalancheStudioBrowserConsentRequests({ workspaceId, active: runLive, live: runLive })
  const browserConsents = selectCodevalancheBrowserConsentsForConversation({
    requests: pendingBrowserConsents,
    runLive,
    runId: input.projection?.runId ?? null,
  })
  // Without a mounted owner slot the question remains visible inline.
  const { slot: blockingSlot } = useAgentChatBlockingSlot()
  // The Working mark names the RUN's provider (owner, 11 Oct 2026: a running
  // Claude turn drew the Codex mark after Codex was picked in another
  // conversation). See `useLatchedAgentRunProviderDriverId` for the order.
  const runProviderDriverId = useLatchedAgentRunProviderDriverId({
    runDriverId: readAgentRunOwnProviderDriverId({
      liveRunDriverId: projectionRunLive ? input.projection?.runProviderDriverId : null,
      pendingTurnDriverId: input.pendingPromptProviderDriverId,
    }),
    selectedDriverId: input.selectedProviderDriverId ?? null,
    isRunning: runLive,
  })
  // Plan in chat 4.2/4.3: the last list written before the person's message
  // was read, kept for this run; the next run starts without it.
  const [planBeforeMessage, setPlanBeforeMessage] = useState<CodevalanchePlanBeforeMessage>({ runId: null, steps: null })
  const currentPlanSteps = (input.projection?.agentPlan?.steps ?? []).filter((step) => step.state === "pending" || step.state === "in_progress" || step.state === "done")
    .map((step) => ({ id: step.id, title: step.title, state: step.state as "pending" | "in_progress" | "done" }))
  const messageWaiting = Boolean(input.midRunMessageWaiting)
  const keptPlan = rememberCodevalanchePlanBeforeMessage(planBeforeMessage, { runId: input.projection?.runId ?? null, steps: currentPlanSteps, messageWaiting })
  if (keptPlan !== planBeforeMessage) setPlanBeforeMessage(keptPlan)
  const planAfterMessage = messageWaiting ? null : compareCodevalanchePlanAfterMessage(keptPlan.steps, currentPlanSteps)
  const stopFeedbackRunId = useContext(AgentChatStopFeedbackContext)
  const stopPresentation = presentAgentChatStopFeedback(input.projection, stopFeedbackRunId, input.showLiveStatus)
  const parts = buildCodevalancheResponseTimelineParts({
    ...stopPresentation,
    runHistory: input.runHistory,
    isRunningAgent: input.isRunningAgent,
    runningMode: input.runningMode,
    runningStatusLabel: input.runningStatusLabel,
    runningElapsedMs: input.runningElapsedMs,
    runningReviewCompare: input.runningReviewCompare,
    workspaceRevisionNotice: input.workspaceRevisionNotice,
    backgroundWorkRow: input.backgroundWorkRow ?? null,
    browserConsents,
    unreadMidRunMessage: input.unreadMidRunMessage ?? false,
  }).filter((part) => input.showChanges !== false || part.kind !== "changes")
    .map((part) => (part.kind === "plan" ? applyCodevalanchePlanAfterMessage(part, planAfterMessage) : part))
  const recoveryPartId = parts.find(part => part.kind === "recovery")?.id ?? null
  const interruptedRunId = readCodevalancheAgentStudioDisplayStatus(input.projection) === "interrupted" ? input.projection?.runId ?? null : null
  const recoveryReadKey = recoveryPartId && JSON.stringify([
    workspaceId, input.conversationId, recoveryPartId, input.projection?.nativeSnapshotSeq,
  ])
  const scopedRecoveryRead = recoveryRead?.key === recoveryReadKey ? recoveryRead : null
  const legacyRecovery = scopedRecoveryRead
    ? scopedRecoveryRead.choices === undefined
    : input.projection?.nativeRunStatus === undefined
  useEffect(() => {
    if (!interruptedRunId || !recoveryPartId || !recoveryReadKey) return
    let cancelled = false
    let choicesWithheld = false
    const read = async () => {
      try {
        const answer = await getRecoveryState(interruptedRunId, agentMessageRoutes["runs.recoveryState"], requestCodevalancheRoute)
        if (cancelled || answer.kind === "failed") return
        if (answer.kind === "forbidden") {
          choicesWithheld = true
          setRecoveryRead({ key: recoveryReadKey, choices: [] })
          return
        }
        const { result } = answer
        // An older reply can omit the list. Only an explicit list can reopen
        // choices withdrawn during this poll.
        if (result.choices !== undefined) choicesWithheld = result.choices.length === 0
        setRecoveryRead({ key: recoveryReadKey, choices: choicesWithheld ? [] : result.choices })
        setRecoveryNoticePartId(current => result.outcomeUnknown
          ? `unknown:${recoveryPartId}`
          : current === `unknown:${recoveryPartId}` && (result.outcomeUnknown === false || result.choices === undefined)
            ? null : current)
      } catch { return /* keep the last recovery state after a failed read */ }
    }
    const cancelPoll = startVisibleCompletionScheduledBrowserPoll(read, recoveryPolicy.deadlines.poll.value)
    return () => { cancelled = true; cancelPoll() }
  }, [interruptedRunId, recoveryPartId, recoveryReadKey])
  // Lane ST: the running turn's steps (or alone, when the status line stands
  // down while the answer streams). Owner, 9 Oct 2026 ("exactly like Claude"):
  // they sit ABOVE the turn's status lines -- what holds the turn, then the
  // live line -- so the live line is the last line under the transcript.
  const stepsRunId = input.liveStepsRunId === undefined ? resolveCodevalancheLiveStepsRunId(input.projection) : input.liveStepsRunId
  // 4.1: the line that only says a message waits beside an approval anchors no steps.
  const stepsAnchor = parts.find((part) => (part.kind === "background_work" || part.kind === "live" || part.kind === "plan") && !part.id.startsWith("unread-message:")) ?? null
  const stepsAnchorPartId = stepsAnchor?.id ?? null
  // Plan in chat 2.2 (Maintainer, 7 Dec 2026): under a working status line the steps
  // open from the line itself and stand under it.
  const stepsUnderStatusLine = stepsAnchor?.kind === "live" || (stepsAnchor?.kind === "plan" && stepsAnchor.running)
  const stepsSlot = stepsRunId ? <AgentRunStepsLiveSlot key="agent-run-steps" runLive projectionRunId={stepsRunId} underStatusLine={stepsUnderStatusLine} /> : null
  const runStatus = input.projection?.nativeRunStatus ?? input.projection?.status
  const arcadeElapsedMs = runLive && !pendingAction && !messageWaiting && !input.unreadMidRunMessage
    && (runStatus === undefined || runStatus === "running" || runStatus === "running_external_agent")
    ? input.runningElapsedMs : undefined

  // Nothing else to show: the steps alone (they draw nothing until a step exists).
  if (parts.length === 0 && !input.projection?.vercelResults?.length) return stepsSlot

  function runAction(key: string, action: () => void | Promise<void>) {
    // Stop can overtake admission of Continue for this same interrupted run.
    // The container also routes composer Escape through this durable choice,
    // keyed to the interrupted run until the replacement has answered.
    if (pendingAction && !(pendingAction === "recovery:continue" && key === "recovery:stop")) return
    const result = action()
    if (result instanceof Promise) {
      setPendingAction(key)
      void result.finally(() => {
        setPendingAction((current) => (current === key ? null : current))
      })
    }
  }

  // Through the shared watch, so the same question also leaves the Browser
  // panel's banner the moment it is answered here.
  function decideBrowserConsent(
    requestId: string,
    decision: CodevalancheDesktopBrowserConsentDecision,
    saveDirectory: string | null,
  ): Promise<boolean> {
    if (!workspaceId) return Promise.resolve(false)
    return codevalancheStudioBrowserConsentWatch.decide({ workspaceId, requestId, decision, saveDirectory })
  }

  return (
    <article className="group/message" data-testid="codevalanche-response-timeline">
      <div className="flex justify-start">
        <div className="w-full max-w-[var(--cv-size-reading-column)] space-y-2">
          {input.projection?.vercelResults?.map((result,index)=><VercelResultCard key={`vercel-${index}`} result={result}/>)}
          {parts.map((part) => {
            // A provider question and an approval both STOP the run: nothing
            // else happens until the user answers, and until today the ask
            // sat at its chronological place in the transcript, which is
            // wherever the user happened not to be looking. Sticking it to
            // the bottom of the scroller parks it directly above the
            // composer -- where the user's attention already is -- for as
            // long as it is unanswered, and lets it drop back into the
            // record the moment it resolves and stops being a part.
            const blocksTheRun = part.kind === "provider-question" || part.kind === "approval" || part.kind === "browser-consent"
            const requestCard = part.kind === "provider-question" ? part.question : part.kind === "approval"
              ? [...input.projection?.olderPendingApprovals ?? [], input.projection?.pendingApproval, input.projection?.pendingRemoteApproval]
                .find(card => card?.approvalId === part.approvalId && card.scope === part.scope) : null
            // Activity knows the request ID. Keep the native occurrence as the
            // canonical deep link and expose the other name on the same card.
            const decisionRef = part.kind === "provider-question" ? studioRunDecisionRef("question", part.question.requestId)
              : part.kind === "approval" ? studioRunDecisionRef("approval", part.approvalId) : undefined
            const requestRef = requestCard?.expectedRequestEventRef ?? decisionRef
            const node = (
            <div
              key={part.id}
              id={requestRef ? studioRequestAnchorId(requestRef) : undefined}
              data-run-decision-ref={decisionRef}
              data-timeline-part-blocking={blocksTheRun ? "true" : undefined}
            >
            <TimelinePart
              parentEnded={!runLive}
              part={part.kind === "recovery" && !legacyRecovery ? { ...part, choices: scopedRecoveryRead?.choices ?? [] } : part}
              workspaceId={workspaceId}
              conversationId={input.conversationId || null}
              providerDriverId={runProviderDriverId}
              arcadeElapsedMs={arcadeElapsedMs}
              requestDrafts={requestDrafts}
              pendingAction={pendingAction}
              revertState={input.revertState}
              onRunAction={runAction}
              onCancelDesktopAgentRun={input.onCancelDesktopAgentRun}
              onRecoverDesktopAgentRun={input.onRecoverDesktopAgentRun}
              recoveryNoticePartId={recoveryNoticePartId}
              legacyRecovery={legacyRecovery}
              onRecoveryNotice={setRecoveryNoticePartId}
              onReviewRunningChanges={input.onReviewRunningChanges}
              onSubmitProviderQuestion={input.onSubmitProviderQuestion}
              onAnswerElicitation={input.onAnswerElicitation}
              onApproveAgentRequest={input.onApproveAgentRequest}
              onDenyAgentRequest={input.onDenyAgentRequest}
              onRefreshWorkspaceRevisionNotice={input.onRefreshWorkspaceRevisionNotice}
              onDismissWorkspaceRevisionNotice={input.onDismissWorkspaceRevisionNotice}
              onBackgroundWorkAction={input.onBackgroundWorkAction}
              onDecideBrowserConsent={decideBrowserConsent}
            />
            </div>
            )
            const placed = blocksTheRun && blockingSlot ? createPortal(node, blockingSlot) : node
            return part.id === stepsAnchorPartId ? (stepsUnderStatusLine ? [placed, stepsSlot] : [stepsSlot, placed]) : placed
          })}
          {stepsAnchorPartId === null ? stepsSlot : null}
        </div>
      </div>
    </article>
  )
}

function TimelinePart(input: {
  parentEnded: boolean
  arcadeElapsedMs?: number
  part: CodevalancheResponseTimelinePart
  workspaceId: string | null
  conversationId: string | null
  providerDriverId: CodevalancheProviderDriverId | null
  requestDrafts: ReturnType<typeof studioRequestDraftKeys>
  pendingAction: string | null
  revertState: CodevalancheDesktopAgentRevertUiState | null
  onRunAction: (key: string, action: () => void | Promise<void>) => void
  onCancelDesktopAgentRun: () => void | Promise<void>
  onRecoverDesktopAgentRun: CodevalancheRecoverDesktopAgentRunHandler
  recoveryNoticePartId: string | null
  legacyRecovery: boolean
  onRecoveryNotice: (partId: string | null) => void
  onReviewRunningChanges: () => void
  onSubmitProviderQuestion: (answers: CodevalancheAgentUserQuestionAnswers) => void | Promise<void>
  /** n10 V5: an MCP server's form or link; without it the question's fallback row is drawn, as before. */
  onAnswerElicitation?: (answer: CodevalancheAgentElicitationAnswer) => Promise<CodevalancheStudioElicitationSendResult>
  onApproveAgentRequest: (approvalId: string, scope: string, options?: { batched?: boolean }) => void | Promise<void>
  onDenyAgentRequest: (approvalId: string, scope: string, reason?: string) => void | Promise<void>
  onRefreshWorkspaceRevisionNotice: () => void
  onDismissWorkspaceRevisionNotice: () => void
  onBackgroundWorkAction?: (kind: CodevalancheStudioBackgroundWorkActionKind) => void | Promise<void>
  onDecideBrowserConsent: (
    requestId: string,
    decision: CodevalancheDesktopBrowserConsentDecision,
    saveDirectory: string | null,
  ) => Promise<boolean>
}) {
  const part = input.part
  // Plan in chat 5.1: in an agent's window the Coordinator's steps are the plan; its own stays out.
  const coordinatorPlan = useCodevalancheCoordinatorStepsPlan(input.conversationId)
  if (part.kind === "children") return <SubagentGroupRow part={part} parentEnded={input.parentEnded} />
  if (part.kind === "browser-consent") {
    return (
      <BrowserConsentRow
        part={part}
        pendingAction={input.pendingAction}
        onRunAction={input.onRunAction}
        onDecide={(decision, saveDirectory) => input.onDecideBrowserConsent(part.request.id, decision, saveDirectory)}
      />
    )
  }
  if (part.kind === "background_work") {
    return (
      <BackgroundWorkRow
        part={part}
        pendingAction={input.pendingAction}
        onRunAction={input.onRunAction}
        onAction={(kind) => input.onBackgroundWorkAction?.(kind)}
      />
    )
  }
  if (part.kind === "live") {
    return (
      <LiveRow
        arcadeElapsedMs={part.headline && part.tone === "running" && !part.cancelRequested ? input.arcadeElapsedMs : undefined}
        part={part}
        providerDriverId={input.providerDriverId}
      />
    )
  }
  if (part.kind === "plan") {
    return (
      <PlanRow
        arcadeElapsedMs={part.running && !part.cancelRequested ? input.arcadeElapsedMs : undefined}
        part={part}
        providerDriverId={input.providerDriverId}
        ownPlanHidden={coordinatorPlan !== null}
      />
    )
  }
  if (part.kind === "recovery") {
    return (
      <InterruptedRecoveryRow
        part={part}
        pendingAction={input.pendingAction}
        outcomeUnknown={input.legacyRecovery && input.recoveryNoticePartId === `unknown:${part.id}`}
        notice={input.recoveryNoticePartId === `unknown:${part.id}`
          ? studioT("studio.recovery.outcomeUnknown")
          : input.recoveryNoticePartId === part.id ? studioT("studio.recovery.choiceDidNotStart") : null}
        onAction={(decision) => input.onRunAction(
          `recovery:${decision}`,
          async () => {
            // H112: a choice either happens or the row says it did not start
            // and keeps its choices -- it never waits on nothing.
            input.onRecoveryNotice(null)
            const outcome = await input.onRecoverDesktopAgentRun(decision)
            if (outcome === "did_not_start") input.onRecoveryNotice(part.id)
            if (outcome === "outcome_unknown") input.onRecoveryNotice(`unknown:${part.id}`)
          },
        )}
      />
    )
  }
  if (part.kind === "approval") {
    return (
      <ApprovalRow
        key={input.requestDrafts.approvals.get(part.approvalId)}
        draftKey={input.requestDrafts.approvals.get(part.approvalId)}
        part={part}
        pendingAction={input.pendingAction}
        onRunAction={input.onRunAction}
        onApproveOnce={() => input.onApproveAgentRequest(part.approvalId, part.scope)}
        onAlwaysAllow={() => input.onApproveAgentRequest(part.approvalId, part.scope, { batched: true })}
        onDeny={(reason) => input.onDenyAgentRequest(part.approvalId, part.scope, reason)}
      />
    )
  }
  if (part.kind === "changes") {
    return (
      <ChangesRow
        part={part}
        workspaceId={input.workspaceId}
        conversationId={input.conversationId}
      />
    )
  }
  if (part.kind === "review") {
    return <RunningReviewRow part={part} onReview={input.onReviewRunningChanges} />
  }
  if (part.kind === "provider-question") {
    // n10 V5: an MCP server's form or link is answered on its own card, never through the fallback question.
    const elicitation = input.onAnswerElicitation ? readCodevalancheAgentElicitation(part.question.elicitation) : null
    if (elicitation && input.onAnswerElicitation) {
      const answerElicitation = input.onAnswerElicitation
      const key = `provider-question:${part.question.requestId}`
      return (
        <CodevalancheStudioElicitationCard
          key={input.requestDrafts.question}
          draftKey={input.requestDrafts.question}
          elicitation={elicitation}
          isSubmitting={input.pendingAction === key}
          onAnswer={(answer) => new Promise<CodevalancheStudioElicitationSendResult>(resolve => input.onRunAction(key, async () => {
            resolve(await answerElicitation(answer))
          }))}
        />
      )
    }
    return (
      <ProviderQuestionRow
        key={input.requestDrafts.question}
        draftKey={input.requestDrafts.question}
        question={part.question}
        isSubmitting={input.pendingAction === `provider-question:${part.question.requestId}`}
        onSubmit={(answers) => input.onRunAction(
          `provider-question:${part.question.requestId}`,
          () => input.onSubmitProviderQuestion(answers),
        )}
        onCancel={() => input.onRunAction(
          `provider-question:${part.question.requestId}`,
          input.onCancelDesktopAgentRun,
        )}
      />
    )
  }
  if (part.kind === "revision") {
    return (
      <RevisionRow
        notice={part.notice}
        onRefresh={input.onRefreshWorkspaceRevisionNotice}
        onDismiss={input.onDismissWorkspaceRevisionNotice}
      />
    )
  }
  return null
}
