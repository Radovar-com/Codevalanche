import type { StudioAction, StudioChatRunLocalEntry, StudioChatState } from "@/app/studio/_state/studioReducer"
import type { AgentChatContainerProps } from "./AgentChatContainer"
import type { StudioActiveRunRegistry, StudioAgentRunContext, StudioRunAuthorityFence } from "./useStudioRunController"
import type { CodevalancheAgentStudioProjection } from "@/lib/agent/codevalancheAgentStudioProjection.ts"
import type { AgentChatRunPollRead } from "./agentChatRunReadAfterAnswer"
import { isCodevalancheAgentStudioRestoreDefinitive, restoreCodevalancheAgentStudioRun } from "@/lib/agent/codevalancheAgentStudioClient"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { readCodevalancheAgentRunStatusOutcome, readCodevalancheAgentStudioLifecycleStatus } from "@/lib/agent/codevalancheAgentRunStatusTable"
import { createCodevalancheStudioMessage, translateCodevalancheStudioMessage } from "@/lib/localization/codevalancheStudioLocalization"
import { resolveCodevalancheDesktopStudioWorkspaceRoot } from "@/lib/desktop/codevalancheDesktopStudioWorkspace"
import { writeStoredDesktopAgentRunId } from "./codevalancheDesktopAgentRunStorage"
import { requestAgentChatInterruptedRunChoice } from "./agentChatInterruptedRunChoice.ts"
import { didCodevalancheDesktopAgentRunSettle } from "./agentChatRunActivity.ts"
import { shouldAgentChatPollRefreshSettledRun } from "./agentChatSettledRunRefresh.ts"
import { readAgentChatRunAfterAnswer } from "./agentChatRunReadAfterAnswer.ts"
import { buildAgentChatWatchedRunAssistantEntryId } from "./agentChatWatchedRunLive.ts"
import { sendCodevalancheAgentApprovalAnswer, sendCodevalancheAgentElicitationAnswer, sendCodevalancheAgentQuestionAnswer, type CodevalancheAgentAnswerOutcome } from "./agentChatHumanAnswerSend"
import { formatCodevalancheStudioFailure, readCodevalancheStudioFailureReason } from "../codevalancheStudioFailureMessage"
import { persistStudioChatLocalEntries } from "./studioChatLocalEntriesStorage"
import { notifyCodevalancheDesktopRunCompleted } from "./agentChatContainerHelpers"
import { CODEVALANCHE_CONTINUED_AFTER_ANSWER_LABEL } from "../codevalancheLiveStatusLabels.ts"
import { createAgentChatRunHandoffOwner, isOlderAgentChatHandoffProjection, type AgentChatRunHandoff } from "./agentChatRunHandoff.ts"

type Ports = {
  input: Pick<AgentChatContainerProps, "selectedWorkspace" | "conversationId" | "setError">
  activeConversationKey: string
  desktopAgentProjection: CodevalancheAgentStudioProjection | null
  activeStudioRunRegistry: Pick<StudioActiveRunRegistry, "getServerRunId" | "getController" | "isActive">
  captureModelAuthorityTicket: StudioRunAuthorityFence["captureModelAuthorityTicket"]
  isModelAuthorityTicketCurrent: StudioRunAuthorityFence["isModelAuthorityTicketCurrent"]
  handoff?: AgentChatRunHandoff
  readDesktopAgentProjection?: () => CodevalancheAgentStudioProjection | null
  setDesktopAgentProjection: (projection: CodevalancheAgentStudioProjection | null) => void
  requestSettledRunRefresh: (runId: string | null, options?: { answerOnScreen?: boolean }) => void
  refreshDesktopAgentRunHistory: () => void
  dispatch: (action: StudioAction) => void
  desktopAgentRunPollReadRef: { current: AgentChatRunPollRead | null }
  answerReadScope?: { readonly current: AbortSignal | null }
  getConversationChatState: (conversationKey: string) => StudioChatState
  chat: Pick<StudioChatState, "selectedChatModelId">
  dispatchChatActionForConversation: (conversationKey: string, action: StudioAction) => void
  reportRunOutcome: (context: StudioAgentRunContext, completed: boolean, settledAs?: "failed" | "cancelled", options?: { directTurn?: boolean; observedRunId?: string }) => void | Promise<unknown>
  getActiveRunContext: () => StudioAgentRunContext
}

export function createAgentChatDesktopRunControlActions(ports: Ports) {
  // The send itself is shared with the project's DECISIONS list (agentChatHumanAnswerSend).
  const {
    input, activeConversationKey, desktopAgentProjection, activeStudioRunRegistry,
    captureModelAuthorityTicket, isModelAuthorityTicketCurrent, setDesktopAgentProjection,
    requestSettledRunRefresh, refreshDesktopAgentRunHistory, dispatch, desktopAgentRunPollReadRef,
    getConversationChatState, chat, dispatchChatActionForConversation, reportRunOutcome, getActiveRunContext,
  } = ports
  const handoff = ports.handoff ?? createAgentChatRunHandoffOwner().forScope(activeConversationKey)
  const captureAnswerPublicationOwner = (runId: string, ticket = captureModelAuthorityTicket()) => {
    const controller = activeStudioRunRegistry.getController(activeConversationKey)
    return () => {
      const currentRunId = activeStudioRunRegistry.getServerRunId(activeConversationKey)
      const currentController = activeStudioRunRegistry.getController(activeConversationKey)
      return isModelAuthorityTicketCurrent(ticket)
        && (!currentRunId || currentRunId === runId)
        && (!currentController || currentController === controller)
    }
  }
  const captureAnswerRead = (runId: string, isPublicationOwnerCurrent: () => boolean) => {
    const scopeSignal = ports.answerReadScope?.current
    const isCurrent = () => scopeSignal !== null && !scopeSignal?.aborted && isPublicationOwnerCurrent()
    return {
      isCurrent,
      read: (unconfirmed = false) => readAgentChatRunAfterAnswer({
        runId, poll: desktopAgentRunPollReadRef.current, isCurrent,
        readWholeRun: () => restoreCodevalancheAgentStudioRun({
          runId, isCurrent, signal: scopeSignal ?? undefined,
          ...(unconfirmed ? { observeOnly: true, expectedScope: {
            workspaceId: input.selectedWorkspace.id, conversationId: input.conversationId,
          } } : {}),
          fetchImpl: async (route, init) => {
            const response = await requestCodevalancheRoute(route, { ...init, signal: scopeSignal ?? init?.signal })
            return unconfirmed && !response.ok ? Response.error() : response
          },
        }),
      }),
    }
  }
  // A choice -- or an answer nobody waited for -- carried by a new run in this
  // conversation: this view follows that run.
  const followHandedOffRun = async (
    runId: string, nextRunId: string, request: number,
    modelAuthorityTicket: ReturnType<typeof captureModelAuthorityTicket>, isRecoveryOwnerCurrent: () => boolean,
  ) => {
    if (!isRecoveryOwnerCurrent()) return
    // The receipt names an admitted run. Its lifecycle comes from the read.
    const pending = handoff.admit(request, nextRunId)
    if (!pending) return
    const isCurrent = () => isRecoveryOwnerCurrent() && handoff.read() === pending
    const workspaceRoot = resolveCodevalancheDesktopStudioWorkspaceRoot(input.selectedWorkspace)
    if (workspaceRoot) {
      writeStoredDesktopAgentRunId(input.selectedWorkspace.id, input.conversationId, workspaceRoot, nextRunId, modelAuthorityTicket.modelAuthorityIdentity)
    }
    const restoredNext = await restoreCodevalancheAgentStudioRun({
      runId: nextRunId, fetchImpl: requestCodevalancheRoute, isCurrent,
      expectedScope: { workspaceId: input.selectedWorkspace.id, conversationId: input.conversationId },
    }).catch(() => null)
    if (!isCurrent()) {
      handoff.clear(pending)
      return
    }
    if (restoredNext?.ok && restoredNext.projection.runId === nextRunId) {
      if (!isOlderAgentChatHandoffProjection(restoredNext.projection, ports.readDesktopAgentProjection?.())) {
        setDesktopAgentProjection(restoredNext.projection)
      }
      handoff.clear(pending)
    } else if (restoredNext && isCodevalancheAgentStudioRestoreDefinitive(restoredNext.restoreState)) {
      handoff.clear(pending)
    } else {
      handoff.observe(pending)
      input.setError(formatCodevalancheStudioFailure("studio.runFlow.outcomeUnconfirmed", readCodevalancheStudioFailureReason(restoredNext?.error)))
    }
    requestSettledRunRefresh(runId)
    void refreshDesktopAgentRunHistory()
  }
  async function handleRecoverDesktopAgentRun(
    decision: "continue" | "verify" | "repeat" | "stop",
    targetRunId?: string,
  ): Promise<"did_not_start" | "outcome_unknown" | void> {
    const runId = targetRunId || desktopAgentProjection?.runId
      || activeStudioRunRegistry.getServerRunId(activeConversationKey)
    if (!runId) return
    const statusBefore = desktopAgentProjection?.runId === runId ? readCodevalancheAgentStudioLifecycleStatus(desktopAgentProjection) : null
    const modelAuthorityTicket = captureModelAuthorityTicket()
    const isRecoveryOwnerCurrent = captureAnswerPublicationOwner(runId, modelAuthorityTicket)
    if (!isRecoveryOwnerCurrent()) return
    const handoffRequest = handoff.beginRequest()
    // H112: Continue and Repeat (and a Verify that asks the agent) are carried
    // by a NEW run in this conversation, which the server starts and waits for
    // (bounded); the interrupted run then ends, pointing at it. This view
    // follows the new run. A Verify of the run's own record leaves the run
    // waiting, with what it found on the row. Every other outcome
    // -- a refusal, a choice that did not start, no answer in time -- changed
    // nothing, and the row says so and keeps its choices. RETIRED HERE: the
    // Repeat's own `/run` call on the interrupted run, and the raw error code
    // shown for a failed choice.
    const outcome = await requestAgentChatInterruptedRunChoice({
      runId,
      decision,
      // The words the conversation shows for the new run's prompt, if the
      // choice is carried by one (Continue; Verify for a harness that keeps
      // no record of its steps).
      displayPrompt: decision === "continue" || decision === "verify"
        ? translateCodevalancheStudioMessage(createCodevalancheStudioMessage(
          decision === "verify" ? "studio.recovery.verifyPrompt" : "studio.recovery.continuePrompt",
        ))
        : null,
      fetchImpl: requestCodevalancheRoute,
    })
    if (!isRecoveryOwnerCurrent()) return
    if (outcome.kind === "handed_off") {
      await followHandedOffRun(runId, outcome.nextRunId, handoffRequest, modelAuthorityTicket, isRecoveryOwnerCurrent)
      return
    }
    if (outcome.kind === "did_not_start" || outcome.kind === "outcome_unknown") {
      const current = outcome.current
      if (current?.ok && isRecoveryOwnerCurrent()) {
        setDesktopAgentProjection(current.projection)
        // Ended elsewhere meanwhile: nothing is waiting on a choice any more.
        if (current.projection.status !== "interrupted") return
      }
      return outcome.kind
    }
    const restored = await restoreCodevalancheAgentStudioRun({ runId, fetchImpl: requestCodevalancheRoute })
    if (!isRecoveryOwnerCurrent()) return
    setDesktopAgentProjection(restored.projection)
    if (decision === "stop") dispatch({ type: "chat/setRunning", isRunning: false })
    // H102: Stop ends an interrupted run, and the read above is where the
    // server writes its turn again with the Stop's terminal evidence. A run
    // found after a restart has no lifecycle here to read that turn, so this
    // asks once, through the same one-refresh-per-settled-run gate the poll
    // uses. A Verify leaves the run interrupted with what it found on the row.
    if (restored.ok && shouldAgentChatPollRefreshSettledRun({
      settled: didCodevalancheDesktopAgentRunSettle(statusBefore, readCodevalancheAgentStudioLifecycleStatus(restored.projection)),
      lifecycleOwnsRun: activeStudioRunRegistry.isActive(activeConversationKey),
    })) {
      requestSettledRunRefresh(runId)
      void refreshDesktopAgentRunHistory()
    }
  }
    async function handleSubmitDesktopAgentUserQuestion(
    answers: import("@/lib/agent/codevalancheAgentWireTypes").CodevalancheAgentUserQuestionAnswers,
  ) {
    await answerDesktopAgentQuestion(projection => sendCodevalancheAgentQuestionAnswer({ projection, answers }))
  }
  /** n10 V5: an MCP server's form or link, answered as a question is (same fence, reread and settle). */
  async function handleAnswerDesktopAgentElicitation(
    answer: import("@/lib/agent/codevalancheAgentWireTypes").CodevalancheAgentElicitationAnswer,
  ) {
    const outcome = await answerDesktopAgentQuestion(projection => sendCodevalancheAgentElicitationAnswer({ projection, answer }))
    return outcome && !outcome.ok && outcome.problem ? { problem: outcome.problem } : undefined
  }
  async function answerDesktopAgentQuestion<T extends CodevalancheAgentAnswerOutcome & { problem?: { field: string; rule: string } }>(
    send: (projection: CodevalancheAgentStudioProjection) => Promise<T | null>,
  ): Promise<T | null> {
    const runId = desktopAgentProjection?.runId
    const requestId = desktopAgentProjection?.pendingUserQuestion?.requestId
    if (!runId || !requestId) return null
    const ticket = captureModelAuthorityTicket()
    const isPublicationOwnerCurrent = captureAnswerPublicationOwner(runId, ticket)
    const answerRead = captureAnswerRead(runId, isPublicationOwnerCurrent)
    const handoffRequest = handoff.beginRequest()
    const outcome = await send(desktopAgentProjection!)
    if (!outcome || !answerRead.isCurrent()) return outcome
    // f67: nobody waited for the answer any more: a new turn in this conversation carries it.
    if (outcome.ok && outcome.nextRunId) {
      await followHandedOffRun(runId, outcome.nextRunId, handoffRequest, ticket, isPublicationOwnerCurrent)
      return outcome
    }
    if (!outcome.ok) {
      // Lot G — G1 (UI-14 part 2): an answer nothing waits for any more (the run ended, the
      // question was answered or replaced) says so; any other refusal is the reader's
      // sentence with the server's reason. The run is reread either way (TR-11), so
      // the question card is drawn as the server has it.
      // n10 V5: a field the server refused is said under that field, not on the error line.
      if (!("problem" in outcome && outcome.problem)) input.setError(outcome.notice ?? outcome.message)
      const current = await answerRead.read(outcome.unconfirmed).catch(() => null)
      if (answerRead.isCurrent() && current?.projection?.runId === runId
        && (!outcome.unconfirmed || current.ok)) setDesktopAgentProjection(current.projection)
      return outcome
    }
    // Lot G — G3 (TR-13d): the poll that follows the run reads it; the whole read only without one.
    const restored = await answerRead.read()
    if (!restored || !answerRead.isCurrent()) return outcome
    setDesktopAgentProjection(restored.projection)
    void refreshDesktopAgentRunHistory()
    // The attached lifecycle owns transcript adoption and terminal settlement.
    // A question reply only supplies the answer; it cannot settle the same run twice.
    if (activeStudioRunRegistry.isActive(activeConversationKey)) return outcome
    const assistantBody = restored.projection.assistantMessage?.trim() || ""
    // Lot C — C7: a run drawn live here already shows its answer as it continues.
    const drawnLive = getConversationChatState(activeConversationKey).localEntries.some((entry) => entry.id === buildAgentChatWatchedRunAssistantEntryId(runId))
    const selection = restored.projection.modelChoice ? { modelChoice: restored.projection.modelChoice }
      : typeof chat.selectedChatModelId === "string" ? { modelId: chat.selectedChatModelId } : null
    if (assistantBody && !drawnLive && selection) {
      const entry: StudioChatRunLocalEntry = {
        id: `desktop-question:${runId}:${requestId}:assistant`,
        role: "assistant",
        title: "Codevalanche",
        body: assistantBody,
        createdAt: new Date().toISOString(),
        ...selection,
        runId,
        status: "done",
        // Persisted with the row: the English token, painted in the reader's language on screen (chatTimelineModel).
        statusLabel: CODEVALANCHE_CONTINUED_AFTER_ANSWER_LABEL,
      }
      dispatchChatActionForConversation(activeConversationKey, { type: "chat/addLocalEntries", entries: [entry] })
      // #90: to the server now, label and all (the outbox keeps it until the server accepts it).
      void persistStudioChatLocalEntries(input.selectedWorkspace.id, input.conversationId, [entry]).catch(() => false)
    }
    // The turn ended well: `finished`, or a native turn that changed files (the one status table).
    if (readCodevalancheAgentRunStatusOutcome(readCodevalancheAgentStudioLifecycleStatus(restored.projection)) === "succeeded") {
      void notifyCodevalancheDesktopRunCompleted({
        workspaceId: input.selectedWorkspace.id,
        conversationId: input.conversationId,
        providerTaskId: runId,
        workspaceName: input.selectedWorkspace.name,
      })
      void reportRunOutcome(getActiveRunContext(), true, undefined, { observedRunId: runId })
    }
    return outcome
  }
    async function handleApproveDesktopAgentApproval(
    approvalId: string,
    scope: string,
    // `batched` is the "Always allow" answer (a Computer Use app question).
    options?: { batched?: boolean },
  ) {
    const runId = desktopAgentProjection?.runId
    if (!runId || !approvalId) return
    const ticket = captureModelAuthorityTicket()
    const isPublicationOwnerCurrent = captureAnswerPublicationOwner(runId, ticket)
    const answerRead = captureAnswerRead(runId, isPublicationOwnerCurrent)
    const handoffRequest = handoff.beginRequest()
    const outcome = await sendCodevalancheAgentApprovalAnswer({ projection: desktopAgentProjection!, approvalId, scope,
      choice: options?.batched ? "always" : "once" })
    if (!outcome || !answerRead.isCurrent()) return
    // Nobody waited for the answer any more: a new turn in this conversation carries it.
    if (outcome.ok && outcome.nextRunId) return followHandedOffRun(runId, outcome.nextRunId, handoffRequest, ticket, isPublicationOwnerCurrent)
    if (!outcome.ok) {
      // Lot G — G1 (TR-10b): an answer nothing waits for any more (the run ended,
      // the request was answered, its agent is gone) is a sentence, not the code.
      input.setError(outcome.notice ?? outcome.message)
      // Audit TR-11: a refused answer (the agent that asked is gone) leaves the
      // run as the server knows it; the card is redrawn from that.
      const current = await answerRead.read(outcome.unconfirmed).catch(() => null)
      if (answerRead.isCurrent() && current?.projection?.runId === runId
        && (!outcome.unconfirmed || current.ok)) setDesktopAgentProjection(current.projection)
      return
    }
    // Lot G — G3 (TR-13d): the poll that follows the run reads it; the whole read only without one.
    const restored = await answerRead.read()
    if (!restored || !answerRead.isCurrent()) return
    setDesktopAgentProjection(restored.projection)
  }
    async function handleDenyDesktopAgentApproval(approvalId: string, scope: string, reason?: string) {
    const runId = desktopAgentProjection?.runId
    if (!runId || !approvalId) return
    const ticket = captureModelAuthorityTicket()
    const isPublicationOwnerCurrent = captureAnswerPublicationOwner(runId, ticket)
    const answerRead = captureAnswerRead(runId, isPublicationOwnerCurrent)
    const handoffRequest = handoff.beginRequest()
    const outcome = await sendCodevalancheAgentApprovalAnswer({ projection: desktopAgentProjection!, approvalId, scope, choice: "deny", reason })
    if (!outcome || !answerRead.isCurrent()) return
    if (outcome.ok && outcome.nextRunId) return followHandedOffRun(runId, outcome.nextRunId, handoffRequest, ticket, isPublicationOwnerCurrent)
    if (!outcome.ok) {
      input.setError(outcome.notice ?? outcome.message) // Lot G — G1 (TR-10b, UI-14 part 2)
      const current = await answerRead.read(outcome.unconfirmed).catch(() => null)
      if (answerRead.isCurrent() && current?.projection?.runId === runId
        && (!outcome.unconfirmed || current.ok)) setDesktopAgentProjection(current.projection)
      return
    }
    // Lot G — G3 (TR-13d): the poll that follows the run reads it; the whole read only without one.
    const restored = await answerRead.read()
    if (!restored || !answerRead.isCurrent()) return
    setDesktopAgentProjection(restored.projection)
  }
  return {
    handleRecoverDesktopAgentRun, handleSubmitDesktopAgentUserQuestion, handleAnswerDesktopAgentElicitation,
    handleApproveDesktopAgentApproval, handleDenyDesktopAgentApproval,
  }
}
