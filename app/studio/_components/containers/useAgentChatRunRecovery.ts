"use client"

// Moved out of AgentChatContainer.tsx (chat split B, 3 Dec 2026): the recovery
// of an interrupted run, the answer-read scope, the projection reset before a
// new run and the run presentation scope. Same code, same hook order; the
// container calls each piece where the code used to be.
import { useEffect, useLayoutEffect, useRef } from "react"
import type { CodevalancheAgentStudioProjection } from "../../../../lib/agent/codevalancheAgentStudioProjection.ts"
import { readCodevalancheAgentStudioDisplayStatus } from "../../../../lib/agent/codevalancheAgentRunStatusTable.ts"
import { resolveCodevalancheDesktopStudioWorkspaceRoot } from "../../../../lib/desktop/codevalancheDesktopStudioWorkspace.ts"
import type { AgentChatContainerProps } from "./agentChatContainerProps.ts"
import { useAgentChatPendingRecoveryChoices, recoverAgentChatPendingChoice } from "./agentChatPendingRecoveryChoice.ts"
import { createAgentChatRunPresentationScope } from "./agentChatRunPresentationScope.ts"
import { clearStoredDesktopAgentRunId } from "./codevalancheDesktopAgentRunStorage.ts"
import { announceCodevalancheRecoveryAnswered, answerCodevalancheRecoveryContinue, CODEVALANCHE_RECOVERY_CONTINUE_EVENT } from "./codevalancheRecoveryContinueBridge.ts"
import { buildStudioChatConversationKey } from "./studioConversationChatState.ts"
import type { StudioAgentRunContext as AgentRunContext } from "./useStudioRunController.ts"

type AgentChatRecoveryDecision = "continue" | "verify" | "repeat" | "stop"
type AgentChatRecoveryOutcome = "did_not_start" | "outcome_unknown" | void
type AgentChatRecoveryProjection = Pick<CodevalancheAgentStudioProjection, "status" | "nativeRunStatus" | "runId">

/** P09: the run whose recovery choice is on screen -- the one the ENGINE calls interrupted. */
export function readAgentChatInterruptedRunId(projection: AgentChatRecoveryProjection | null | undefined): string | null {
  return readCodevalancheAgentStudioDisplayStatus(projection) === "interrupted" ? projection?.runId || null : null
}

export function useAgentChatRunRecovery(input: {
  activeConversationKey: string
  activeConversationKeyRef: { readonly current: string }
  desktopAgentProjection: AgentChatRecoveryProjection | null | undefined
  /** Read at the moment of the click: the run control actions are built further down the container. */
  readRecover: () => (decision: AgentChatRecoveryDecision, runId?: string) => Promise<AgentChatRecoveryOutcome>
}) {
  const { activeConversationKey, activeConversationKeyRef, desktopAgentProjection } = input
  const pendingRecoveryChoices = useAgentChatPendingRecoveryChoices<"did_not_start" | "outcome_unknown" | void>()
  async function handleRecoverDesktopAgentRun(
    decision: "continue" | "verify" | "repeat" | "stop",
  ): Promise<"did_not_start" | "outcome_unknown" | void> {
    return recoverAgentChatPendingChoice({
      decision, conversationKey: activeConversationKey,
      currentConversationKey: activeConversationKeyRef.current,
      interruptedRunId: readAgentChatInterruptedRunId(desktopAgentProjection),
      pendingRecoveryChoices,
      recover: input.readRecover(),
    })
  }
  // The window's recovery banner hands its Continue to the conversation showing the run (codevalancheRecoveryContinueBridge.ts).
  const recoveryContinueRef = useRef(handleRecoverDesktopAgentRun)
  recoveryContinueRef.current = handleRecoverDesktopAgentRun
  const shownInterruptedRunId = readAgentChatInterruptedRunId(desktopAgentProjection)
  useEffect(() => {
    if (!shownInterruptedRunId) return
    const onRequest = (event: Event) => answerCodevalancheRecoveryContinue(event, shownInterruptedRunId, () => recoveryContinueRef.current("continue"))
    window.addEventListener(CODEVALANCHE_RECOVERY_CONTINUE_EVENT, onRequest)
    return () => window.removeEventListener(CODEVALANCHE_RECOVERY_CONTINUE_EVENT, onRequest)
  }, [shownInterruptedRunId])
  // A newer run of this conversation answers it too: Continue would send the older request again over it.
  const cutRun = useRef<{ conversationKey: string; runId: string } | null>(null)
  const shownRunId = desktopAgentProjection?.runId || null
  useEffect(() => {
    if (shownInterruptedRunId) {
      cutRun.current = { conversationKey: activeConversationKey, runId: shownInterruptedRunId }
      return
    }
    const cut = cutRun.current
    if (!cut || (cut.conversationKey === activeConversationKey && !shownRunId)) return
    cutRun.current = null
    if (cut.conversationKey === activeConversationKey && shownRunId !== cut.runId) announceCodevalancheRecoveryAnswered(cut.runId)
  }, [activeConversationKey, shownInterruptedRunId, shownRunId])
  async function chooseOnRunCard(decision: AgentChatRecoveryDecision): Promise<AgentChatRecoveryOutcome> {
    const outcome = await handleRecoverDesktopAgentRun(decision)
    if (outcome === undefined && shownInterruptedRunId) announceCodevalancheRecoveryAnswered(shownInterruptedRunId)
    return outcome
  }
  return { pendingRecoveryChoices, handleRecoverDesktopAgentRun: chooseOnRunCard }
}

export function createAgentChatDesktopAgentProjectionReset(deps: {
  input: Pick<AgentChatContainerProps, "selectedWorkspace">
  modelAuthorityIdentity: string
  setDesktopAgentProjectionForConversation: (conversationKey: string, projection: null) => void
}) {
  const { input, modelAuthorityIdentity, setDesktopAgentProjectionForConversation } = deps
  function resolveDesktopAgentProjectionWorkspaceRoot() {
    return resolveCodevalancheDesktopStudioWorkspaceRoot({
      id: input.selectedWorkspace.id,
      rootDir: input.selectedWorkspace.rootDir,
    })
  }
  function clearDesktopAgentProjectionForNewRun(conversationId: string) {
    const workspaceRoot = resolveDesktopAgentProjectionWorkspaceRoot()
    if (workspaceRoot) {
      clearStoredDesktopAgentRunId(
        input.selectedWorkspace.id,
        conversationId,
        workspaceRoot,
        modelAuthorityIdentity,
      )
    }
    setDesktopAgentProjectionForConversation(
      buildStudioChatConversationKey(input.selectedWorkspace.id, conversationId),
      null,
    )
  }
  return { resolveDesktopAgentProjectionWorkspaceRoot, clearDesktopAgentProjectionForNewRun }
}

export function createAgentChatRunPresentationScopes<TToast, TError>(deps: {
  isAgentRunContextRendered: (runContext: AgentRunContext) => boolean
  activeConversationKeyRef: { readonly current: string }
  setError: (message: TError | null) => void
  setToast: (toast: TToast) => void
}) {
  const { isAgentRunContextRendered, activeConversationKeyRef } = deps
  function createRunPresentationScope(runContext: AgentRunContext) {
    return createAgentChatRunPresentationScope({
      runContext,
      isRunContextRendered: () => isRunPresentationCurrent(runContext),
      setError: deps.setError,
      setToast: deps.setToast,
    })
  }
  function isRunPresentationCurrent(runContext: AgentRunContext) {
    return isAgentRunContextRendered(runContext) || Boolean(
      runContext.presentationConversationKey && !runContext.presentationReleased &&
      activeConversationKeyRef.current === runContext.presentationConversationKey
    )
  }
  return { createRunPresentationScope, isRunPresentationCurrent }
}

export function useAgentChatAnswerReadScope(activeConversationKey: string, modelAuthorityEpoch: string) {
  const answerReadScope = useRef<AbortSignal | null>(null)
  useLayoutEffect(() => {
    const controller = new AbortController()
    answerReadScope.current = controller.signal
    return () => controller.abort()
  }, [activeConversationKey, modelAuthorityEpoch])
  return answerReadScope
}
