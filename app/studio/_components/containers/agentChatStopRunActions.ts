import { operationContracts } from "../../../../lib/generated/contracts/agent-actions/index.ts"
import { isAgentRunCancelReceiptConsistent, prepareCodevalancheAgentRunCancel, requestCodevalancheAgentRunCancel, type CodevalancheAgentProtocolFetch } from "../../../../lib/agent/codevalancheAgentProtocolClient.ts"
import { isCodevalancheStopTimeout, readCodevalancheAgentStopResult } from "../../../../lib/agent/codevalancheAgentStopResult.ts"
import { codevalancheRouteFetch } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { createContext, createElement, startTransition, useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react"
import { showStudioFeedbackToast } from "../../../_components/studioFeedbackToast.ts"
import { createRequestId } from "../../../../lib/observability/requestId.ts"
import {
  createCodevalancheStudioMessage,
  translateCodevalancheStudio as studioT,
  translateCodevalancheStudioDisplayMessage,
  type CodevalancheStudioDisplayMessage,
} from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import { dispatchCodevalancheStudioWorkspaceFilesChanged } from "../codevalancheStudioWorkspaceFilesEvent.ts"
import { formatCodevalancheStudioFailure, readCodevalancheStudioFailureReason } from "../codevalancheStudioFailureMessage.ts"
import type { CodevalancheAgentStudioProjection } from "@/lib/agent/codevalancheAgentStudioProjection.ts"
import type { StudioAction } from "@/app/studio/_state/studioReducer"
import { pauseAgentChatConversationQueue } from "./agentChatQueueAuthorityClient.ts"
import { describeAgentChatStopRefusal, isAgentChatStopRefusalRunEnded } from "./agentChatRunRefusalMessage.ts"
import type { AgentChatGoalControlTarget } from "./agentChatGoalControl"
import type { StudioActiveRunRegistry, StudioAgentRunContext } from "./useStudioRunController"
import { isCodevalancheDesktopAgentRunLiveStatus } from "./codevalancheDesktopAgentRunStorage.ts"
import { readCodevalancheAgentStudioLifecycleStatus } from "../../../../lib/agent/codevalancheAgentRunStatusTable.ts"
import { AgentChatStopFeedbackContext } from "./agentChatStopFeedback.ts"
import { noteAgentChatPersonStop } from "./agentChatReturnedFollowUp.ts"
import type { AgentChatRunningWorkReceipt } from "./agentChatRunActivity.ts"

type AgentChatStopRequest = ReturnType<typeof requestCodevalancheAgentRunCancel>
type AgentChatStopCancelResponse = Awaited<AgentChatStopRequest>
type AgentChatStopView = Readonly<{ viewEpoch: string; viewSeq: number }>
export type AgentChatComposerStopTarget = { runId: string; pressedAtMs: number; requestId?: string; view?: AgentChatStopView }
type UnconfirmedStopPress = AgentChatComposerStopTarget & { requestId: string; conversationKey: string; isCurrent: () => boolean }
type StopClick = MouseEvent<HTMLButtonElement>
type StopActivation = (() => void) & { press?: { owner: () => void; target: AgentChatComposerStopTarget } }
type ReadStopClick = (event: StopClick) => StopActivation | undefined
export type ComposerStopHandler = (() => Promise<void>) & {
  captureVisiblePress?: () => (() => Promise<void>) | undefined
  forClick?: (read: ReadStopClick) => (event: StopClick) => void
}
export const AgentChatComposerStopContext = createContext<ComposerStopHandler | null>(null)
type Ports = {
  captureGoalScope: () => AgentChatGoalControlTarget["scope"]
  isGoalScopeCurrent: (scope: AgentChatGoalControlTarget["scope"]) => boolean
  getActiveRunContext: () => StudioAgentRunContext
  input: { setError: (message: CodevalancheStudioDisplayMessage | null) => void }
  activeStudioRunRegistry: Pick<StudioActiveRunRegistry, "getServerRunId" | "getController" | "abort">
  activeConversationKey: string
  desktopAgentProjection: CodevalancheAgentStudioProjection | null
  runningWorkReceipt?: (AgentChatRunningWorkReceipt & Readonly<{ epoch: string; seq: number }>) | null
  readDesktopAgentProjection: (conversationKey?: string) => CodevalancheAgentStudioProjection | null
  setDesktopAgentProjection: (projection: CodevalancheAgentStudioProjection | null) => void
  beginStopFeedback?: (runId: string) => () => void
  dispatchChatActionForConversation: (conversationKey: string, action: StudioAction) => void
  router: { refresh: () => void }
  refreshQueue?: () => Promise<void>
  admissionCancelLatchRef: { current: ReturnType<typeof createAgentChatAdmissionCancelLatch> }
  recovery?: { choices: { hasPending: (conversationKey: string) => boolean }; stop: () => Promise<unknown> }
  readPendingHandoffRunId?: () => string | null | undefined
  /** Settles when this run's durable projection reads `cancelled` (the journal's `run.cancelled`). */
  watchDurableStop?: (conversationKey: string, runId: string) => DurableStopWatch
  now?: () => number
}
type DurableStopWatch = { confirmed: Promise<void>; release: () => void }

/** Only the engine's own `cancelled` confirms a Stop; `cancel_requested` and `interrupted` do not. */
export function isAgentChatRunDurablyCancelled(projection: CodevalancheAgentStudioProjection | null | undefined, runId: string) {
  return projection?.runId === runId && readCodevalancheAgentStudioLifecycleStatus(projection) === operationContracts["runs.cancel"].policy.values.confirmedStatus[0]
}

export function useAgentChatStopRunActions(ports: Ports) {
  const { activeConversationKey } = ports
  const [feedback, setFeedback] = useState<{ conversationKey: string; runId: string } | null>(null)
  // A Stop waiting for its answer is told as soon as its run's durable projection reads `cancelled`.
  const durableStops = useRef(new Set<{ conversationKey: string; runId: string; confirm: () => void }>())
  const { desktopAgentProjection, readDesktopAgentProjection } = ports
  useEffect(() => {
    for (const watch of [...durableStops.current]) {
      if (isAgentChatRunDurablyCancelled(readDesktopAgentProjection(watch.conversationKey), watch.runId)) watch.confirm()
    }
  }, [desktopAgentProjection, readDesktopAgentProjection])
  const actions = createAgentChatStopRunActions({
    ...ports,
    watchDurableStop(conversationKey, runId) {
      return watchAgentChatDurableStop(durableStops.current, conversationKey, runId, readDesktopAgentProjection)
    },
    beginStopFeedback(runId) {
      const request = { conversationKey: activeConversationKey, runId }
      setFeedback(request)
      return () => setFeedback((current) => current === request ? null : current)
    },
  })
  return { ...actions, stopFeedbackRunId: feedback?.conversationKey === activeConversationKey ? feedback.runId : null }
}

/** One waiter in `watches`, settled at once when the run already reads `cancelled`. */
export function watchAgentChatDurableStop(
  watches: Set<{ conversationKey: string; runId: string; confirm: () => void }>,
  conversationKey: string,
  runId: string,
  readDesktopAgentProjection: (conversationKey?: string) => CodevalancheAgentStudioProjection | null,
): DurableStopWatch {
  let confirm!: () => void
  const confirmed = new Promise<void>(resolve => { confirm = resolve })
  const watch = { conversationKey, runId, confirm: () => { watches.delete(watch); confirm() } }
  if (isAgentChatRunDurablyCancelled(readDesktopAgentProjection(conversationKey), runId)) confirm()
  else watches.add(watch)
  return { confirmed, release: () => { watches.delete(watch) } }
}

export function AgentChatStopPresentation({ stop, feedbackRunId, children }: {
  stop: ComposerStopHandler
  feedbackRunId: string | null
  children: ReactNode
}) {
  return createElement(AgentChatComposerStopContext.Provider, { value: stop },
    createElement(AgentChatStopFeedbackContext.Provider, { value: feedbackRunId }, children),
  )
}

export function createAgentChatStopRunActions(ports: Ports) {
  const {
    captureGoalScope, isGoalScopeCurrent, getActiveRunContext, input, activeStudioRunRegistry,
    activeConversationKey, desktopAgentProjection, runningWorkReceipt, readDesktopAgentProjection, setDesktopAgentProjection, beginStopFeedback,
    dispatchChatActionForConversation, router, refreshQueue, admissionCancelLatchRef, recovery, readPendingHandoffRunId, watchDurableStop, now,
  } = ports
  /**
   * The stream image the person saw, sent with Stop only for the run that image LISTED: the engine
   * judges a Stop by that image, so a run the lagging stream had not listed yet would be refused
   * (`stop_view_cursor_invalid`) and keep working after the press (1.1.78.1, proba Stop S2).
   */
  const viewFor = (runId: string | null | undefined) => runningWorkReceipt?.runId && runningWorkReceipt.runId === runId
    ? { viewEpoch: runningWorkReceipt.epoch, viewSeq: runningWorkReceipt.seq } : undefined
  /**
   * The streamed run, or -- while the stream has not listed it yet -- the run of the request this
   * tab still holds open: the composer shows Stop for that request, so Stop must reach it (1.1.78).
   */
  function streamedRunId(): string | null {
    if (runningWorkReceipt?.runId) return runningWorkReceipt.runId
    return activeStudioRunRegistry.getController(activeConversationKey) ? activeStudioRunRegistry.getServerRunId(activeConversationKey) ?? null : null
  }
  async function handleStopAgentRun(
    goalTarget?: AgentChatGoalControlTarget, composerTarget?: AgentChatComposerStopTarget, visiblePointerPress = false,
    readClick?: ReadStopClick, event?: StopClick,
  ): Promise<void> {
    if (readClick && event) {
      let activation: StopActivation | undefined
      try {
        activation = readClick(event)
      } catch {
        // A failed read cannot distinguish Stop from a redirect. Never guess the intent.
        input.setError(AGENT_CHAT_STOP_UNCONFIRMED_MESSAGE)
        return
      }
      if (!activation) return
      if (activation !== handleStopAgentRun) {
        // A redraw between down and click must keep the original owner's scope and registry.
        if (activation.press?.owner !== handleStopAgentRun) return activation()
        composerTarget = activation.press.target
        visiblePointerPress = true
      }
    }
    const pendingHandoffRunId = readPendingHandoffRunId?.()
    if (!goalTarget && !composerTarget && !pendingHandoffRunId && recovery?.choices.hasPending(activeConversationKey)) {
      await recovery.stop()
      return
    }
    const scope = goalTarget?.scope ?? captureGoalScope()
    const canPresent = () => isGoalScopeCurrent(scope)
    if (!canPresent()) return
    const runContext = getActiveRunContext()
    const pendingAttempt = admissionCancelLatchRef.current.attemptFor?.(runContext.conversationKey)
    const pendingDraft = pendingAttempt && runContext.conversationId === "draft-new"
    // The rendered turn can still be on screen after the registry has advanced to the next one.
    // Only a LOADED receipt binds Stop to the stream; one that has not loaded says nothing (1.1.78).
    const streamBound = Boolean(runningWorkReceipt)
    const renderedRunId = streamBound ? streamedRunId() : !pendingDraft
      && isCodevalancheDesktopAgentRunLiveStatus(desktopAgentProjection?.nativeRunStatus ?? desktopAgentProjection?.status)
      ? desktopAgentProjection?.runId : null
    const desktopServerRunId = goalTarget ? goalTarget.desktopRunId : composerTarget?.runId ?? pendingHandoffRunId ?? renderedRunId
      ?? (streamBound || pendingAttempt ? null : activeStudioRunRegistry.getServerRunId(activeConversationKey) ?? desktopAgentProjection?.runId)
    if (streamBound && !goalTarget && !desktopServerRunId && !pendingAttempt) return
    // Messages still on their way now go back to the box instead of the queue, where they could start by themselves.
    if (desktopServerRunId || pendingAttempt) noteAgentChatPersonStop(runContext.conversationKey)
    const previousPress = desktopServerRunId && !goalTarget && (!composerTarget || visiblePointerPress) && !pendingHandoffRunId
      ? admissionCancelLatchRef.current.unconfirmedStopFor(runContext.conversationKey, desktopServerRunId) : undefined
    const pressedAtMs = previousPress?.pressedAtMs ?? composerTarget?.pressedAtMs ?? (now ?? Date.now)()
    const requestId = previousPress?.requestId ?? composerTarget?.requestId ?? createRequestId()
    const observedView = previousPress?.view ?? composerTarget?.view
      ?? (!goalTarget && !pendingHandoffRunId && desktopServerRunId === renderedRunId ? viewFor(desktopServerRunId) : undefined)
    const useNativeQueuePause = visiblePointerPress || (streamBound && !goalTarget && !pendingHandoffRunId && !!desktopServerRunId) || (!goalTarget && !pendingHandoffRunId && !!desktopServerRunId
      && runContext.conversationId !== "draft-new" && runContext.conversationKey === activeConversationKey
      && runContext.workspaceId === scope.workspaceId && runContext.conversationId === scope.conversationId
      && !admissionCancelLatchRef.current.hasPendingInitialStart?.(runContext.conversationKey)
      && (activeStudioRunRegistry.getServerRunId(activeConversationKey) ?? renderedRunId) === desktopServerRunId)
    const pauseQueue = (context: StudioAgentRunContext, fallback?: { isCurrent: () => boolean; reportFailure: boolean }) =>
      pauseAgentChatConversationQueue({
        workspaceId: context.workspaceId, conversationId: context.conversationId,
        ...(fallback ? { isCurrent: fallback.isCurrent } : {}),
      }).catch(() => {
        // Lot G — G1 (UI-14 part 2): the pause refuses with codes only (`queue_pause_failed:…`).
        const visible = fallback ? fallback.reportFailure && fallback.isCurrent() : canPresent()
        if (visible) input.setError(createCodevalancheStudioMessage("studio.runRefusal.queuePauseFailed"))
      })
    // A draft has no queue authority yet. Its Stop travels with the attempt
    // and pauses only the conversation that the server actually admits.
    // An ordinary admitted Stop asks the motor to hold the queue when it cancels.
    const pausedQueue = pendingDraft || useNativeQueuePause ? null : pauseQueue(runContext)
    // Stop ends the turn, not the conversation's queue. Follow-ups queued
    // behind the stopped turn stay queued, as they do in Claude Code; before
    // this, Stop also cancelled the whole queue (owner, 0.2.7055: "dispare si
    // queued").
    const prepareStop = (
      runId: string,
      admittedScope?: { workspaceId: string; conversationId: string; conversationKey: string },
    ) => {
      const targetContext = admittedScope ? { ...runContext, ...admittedScope } : runContext
      const currentBeforeStop = readDesktopAgentProjection(targetContext.conversationKey)
      const endStopFeedback = beginStopFeedback && targetContext.conversationKey === activeConversationKey
        && currentBeforeStop?.runId === runId
        && currentBeforeStop.status !== operationContracts["runs.cancel"].policy.values.pendingStatus[0]
        && isCodevalancheDesktopAgentRunLiveStatus(currentBeforeStop.nativeRunStatus ?? currentBeforeStop.status)
        ? beginStopFeedback(runId) : undefined
      const requestedController = activeStudioRunRegistry.getController(targetContext.conversationKey)
      const scopePause = pausedQueue ?? (useNativeQueuePause ? null : pauseQueue(targetContext))
      // A latched Stop already owns its target. A visible one carries the view and time of the press.
      const command = { runId, requestId, autoCancelIfSafe: true,
        ...(goalTarget || admittedScope ? {} : { pressedAtMs, ...observedView }) }
      return { command, runId, admittedScope, targetContext, requestedController, endStopFeedback, scopePause }
    }
    const finishStop = async (prepared: ReturnType<typeof prepareStop>, request: AgentChatStopRequest) => {
      const { runId, admittedScope, targetContext, requestedController, endStopFeedback } = prepared
      let { scopePause } = prepared
      let response: AgentChatStopCancelResponse | undefined
      // A separate stream or poll might already be presenting the next turn.
      const readCanPresentTarget = () => {
        const currentRunId = activeStudioRunRegistry.getServerRunId(targetContext.conversationKey)
        const currentController = activeStudioRunRegistry.getController(targetContext.conversationKey)
        const currentProjection = readDesktopAgentProjection(targetContext.conversationKey)
        const handoffRunId = readPendingHandoffRunId?.()
        return canPresent()
          && (!handoffRunId || handoffRunId === runId)
          && (!currentRunId || currentRunId === runId)
          && (!currentController || currentController === requestedController && (currentRunId === runId || !!admittedScope))
          && (!isCodevalancheDesktopAgentRunLiveStatus(currentProjection?.nativeRunStatus ?? currentProjection?.status) || currentProjection?.runId === runId)
      }
      const presentStopped = () => {
        const currentProjection = readDesktopAgentProjection(targetContext.conversationKey)
        // Remove the stopped run's approval and question cards while its terminal state is read.
        if (targetContext.conversationKey === runContext.conversationKey
          && currentProjection?.runId === runId && (currentProjection.pendingApproval || currentProjection.pendingUserQuestion)) {
          setDesktopAgentProjection({ ...currentProjection, pendingApproval: null, pendingUserQuestion: null })
        }
        activeStudioRunRegistry.abort(targetContext.conversationKey, "user_cancelled")
        dispatchChatActionForConversation(targetContext.conversationKey, { type: "chat/setRunning", isRunning: false })
        // D59 (2026-09-06): the turn the user just stopped is durable on the server
        // (it reappears after navigating away and back) but the local view dropped
        // it with the aborted stream. Re-read the durable transcript now, the same
        // way the coordination refresh does, so the message and its stop stay visible.
        startTransition(() => { dispatchCodevalancheStudioWorkspaceFilesChanged(); router.refresh() })
      }
      // AWAIT the authoritative server cancellation before declaring anything.
      // Aborting the stream alone deliberately leaves a desktop run alive so
      // navigation/reload can reattach to it — so an unconfirmed Stop must not
      // detach the client or re-enable the composer, or the agent keeps writing
      // files while the UI says it stopped.
      const answered = request.then((received) => (response = received))
      // C0 (1.1.85.2): the engine journals `run.cancelled` 0.15-0.3 s after the press, but answers
      // the Stop only after its bookkeeping for the turn (transcript, custody), 0.3-0.75 s later.
      // The run's own durable `cancelled`, read from this run's stream, is the same confirmation the
      // answer carries; it never comes from a `cancel_requested` or an `interrupted` run.
      let confirmedByJournal = false
      const journalStop = goalTarget || !useNativeQueuePause ? undefined : watchDurableStop?.(targetContext.conversationKey, runId)
      if (journalStop) {
        const first = await Promise.race([
          journalStop.confirmed.then(() => "journal" as const),
          answered.then(() => "answer" as const, () => "answer" as const),
        ])
        journalStop.release()
        if (first === "journal" && readCanPresentTarget()) {
          presentStopped()
          confirmedByJournal = true
        }
      }
      const outcome = await stopAgentChatDesktopRun({ runId, response: answered })
      const currentRunId = activeStudioRunRegistry.getServerRunId(targetContext.conversationKey)
      const currentController = activeStudioRunRegistry.getController(targetContext.conversationKey)
      const currentProjection = readDesktopAgentProjection(targetContext.conversationKey)
      const canPresentTarget = readCanPresentTarget()
      const canRetry = () => {
        const projection = readDesktopAgentProjection(targetContext.conversationKey)
        const owner = activeStudioRunRegistry.getServerRunId(targetContext.conversationKey)
        const controller = activeStudioRunRegistry.getController(targetContext.conversationKey)
        const handoff = readPendingHandoffRunId?.()
        return canPresent() && (!handoff || handoff === runId)
          && controller === requestedController && (owner ?? projection?.runId) === runId
          && (!projection || (projection.runId === runId && isCodevalancheDesktopAgentRunLiveStatus(projection.nativeRunStatus ?? projection.status)))
      }
      const unconfirmed = !confirmedByJournal && (outcome.timedOut || outcome.transportLost)
      if (unconfirmed && !goalTarget && !admittedScope && !pendingHandoffRunId && canRetry()) {
        // The ordinary Stop control can be pressed again after the reply was lost.
        admissionCancelLatchRef.current.rememberUnconfirmedStop({
          conversationKey: targetContext.conversationKey, runId, requestId, pressedAtMs, view: observedView, isCurrent: canRetry,
        })
      } else if (!unconfirmed) {
        admissionCancelLatchRef.current.forgetUnconfirmedStop(targetContext.conversationKey, runId, requestId)
      }
      if (useNativeQueuePause && canPresentTarget && response?.error !== "invalid_agent_protocol_response") {
        const confirmsRun = response?.runId === runId || response?.stoppedRunId === runId
        const contradictoryRun = (response?.runId != null && response.runId !== runId)
          || (response?.stoppedRunId !== undefined && response.stoppedRunId !== runId)
        const refersToLaterRun = outcome.otherTarget
        const pause = response?.queuePause
        const acceptedOrEnded = Boolean(outcome.stopped || outcome.pending || outcome.ended)
        if (!contradictoryRun && !refersToLaterRun) {
          if (confirmsRun && pause?.attempted === true && pause.paused === true) {
            void refreshQueue?.().catch(() => undefined)
          } else if (confirmsRun && pause?.attempted === true && pause.paused === false && acceptedOrEnded) {
            input.setError(createCodevalancheStudioMessage("studio.runRefusal.queuePauseFailed"))
          } else if (!streamBound && (pause === undefined || (confirmsRun && pause?.attempted === false && pause.paused === false))) {
            // A Stop the journal already confirmed released its own stream; that run still owned the queue.
            const sameRunOwner = confirmedByJournal || (currentController === requestedController
              && (currentRunId ?? currentProjection?.runId) === runId)
            if (sameRunOwner) {
              // An older reply or an unavailable Stop still allows the original pause
              // intent while this exact run owns the queue. Keep any Stop refusal visible.
              scopePause = pauseQueue(targetContext, {
                reportFailure: acceptedOrEnded,
                isCurrent: () => {
                  if (!canPresent()) return false
                  const owner = activeStudioRunRegistry.getServerRunId(targetContext.conversationKey)
                  const controller = activeStudioRunRegistry.getController(targetContext.conversationKey)
                  const projection = readDesktopAgentProjection(targetContext.conversationKey)
                  const handoff = readPendingHandoffRunId?.()
                  if ((owner && owner !== runId) || (controller && controller !== requestedController)
                    || (handoff && handoff !== runId)
                    || (isCodevalancheDesktopAgentRunLiveStatus(projection?.nativeRunStatus ?? projection?.status) && projection?.runId !== runId)) return false
                  // A confirmed terminal Stop can retire its own controller
                  // while this read is pending. A new owner never inherits it.
                  return outcome.stopped || outcome.ended === true
                    || (controller === requestedController && (owner ?? projection?.runId) === runId)
                },
              })
            }
          }
        }
      }
      if (confirmedByJournal) {
        // The journal confirmed this Stop and the composer already shows it. The answer only
        // carried the queue's pause above; a late refusal or lost reply cannot undo a durable end.
        await scopePause
        return true
      }
      if (outcome.pending) {
        // The existing projection/follow will publish stopping and then terminal
        // truth. Keep the stream and queued rows while the cancel is unresolved.
        await scopePause
        return false
      }
      if (!outcome.stopped && outcome.ended) {
        // The target ended on its own. Read its durable result without showing an error.
        endStopFeedback?.()
        if (canPresent()) startTransition(() => { router.refresh() })
        await scopePause
        return false
      }
      if (!outcome.stopped) {
        const error = outcome.error ?? AGENT_CHAT_STOP_UNCONFIRMED_MESSAGE
        endStopFeedback?.()
        if (canPresentTarget && !outcome.timedOut) input.setError(error)
        if (canPresentTarget && outcome.timedOut && canRetry()) {
          showStudioFeedbackToast({
            kind: "error",
            message: translateCodevalancheStudioDisplayMessage(error),
            action: {
              label: studioT("studio.core.tryAgain"),
              onClick: () => {
                if (canRetry()) void handleStopAgentRun(goalTarget, { runId, pressedAtMs, requestId, view: observedView }, visiblePointerPress)
              },
            },
          })
          // A pending queue read cannot hold the Stop latch after timeout.
          return false
        }
        await scopePause
        return false
      }
      if (!canPresentTarget) {
        await scopePause
        return true
      }
      presentStopped()
      await scopePause
      return true
    }
    if (desktopServerRunId) {
      // One request in flight per run: a second press joins the first instead of sending again.
      const latch = admissionCancelLatchRef.current
      const existing = latch.inFlight(runContext.conversationKey, desktopServerRunId)
      if (existing) await existing
      else {
        const prepared = prepareStop(desktopServerRunId)
        let request: AgentChatStopRequest
        let started: ReturnType<typeof prepareCodevalancheAgentRunCancel> | undefined
        try {
          started = prepareCodevalancheAgentRunCancel(prepared.command)
          const pending = codevalancheRouteFetch(started.path, started.init)
          request = requestCodevalancheAgentRunCancel({ started, pending }, codevalancheRouteFetch)
        } catch (error) {
          started?.release()
          request = Promise.reject(error)
        }
        await latch.track(runContext.conversationKey, desktopServerRunId, finishStop(prepared, request))
      }
      await pausedQueue
      return
    }
    // The server allocates its run id asynchronously. Preserve the user's Stop
    // intent until that exact id arrives; aborting only the browser stream lets
    // the admitted native run continue detached.
    if (pendingAttempt) {
      const knownRunStop = admissionCancelLatchRef.current.requestAttempt(pendingAttempt, (runId, scope) => {
        const prepared = prepareStop(runId, scope)
        return finishStop(prepared, requestCodevalancheAgentRunCancel(prepared.command, codevalancheRouteFetch))
      })
      if (knownRunStop) await knownRunStop
    } else if (canPresent()) input.setError(AGENT_CHAT_STOP_UNCONFIRMED_MESSAGE)
    if (pausedQueue) await pausedQueue
  }
  function captureVisiblePress() {
    const projection = desktopAgentProjection
    const runId = runningWorkReceipt ? streamedRunId()
      : isCodevalancheDesktopAgentRunLiveStatus(projection?.nativeRunStatus ?? projection?.status) ? projection?.runId : null
    if (!runId || getActiveRunContext().conversationId === "draft-new") return undefined
    const target = { runId, pressedAtMs: (now ?? Date.now)(), view: viewFor(runId) }
    // The motor decides whether the captured run can be stopped and whether to pause its queue.
    return Object.assign(handleStopAgentRun.bind(undefined, undefined, target, true), {
      press: { owner: handleStopAgentRun, target },
    })
  }

  const forClick = (read: ReadStopClick) => handleStopAgentRun.bind(undefined, undefined, undefined, false, read)
  return { handleStopAgentRun: Object.assign(handleStopAgentRun, { captureVisiblePress, forClick }) }
}

// Lot G — G1 (UI-14 part 2): a Studio message, read in the reader's language when it is shown.
export const AGENT_CHAT_STOP_UNCONFIRMED_MESSAGE = createCodevalancheStudioMessage("studio.runRefusal.stopUnconfirmed")

export function createAgentChatAdmissionCancelLatch() {
  const pending = new Map<string, (runId: string) => Promise<boolean>>()
  let unconfirmedStop: UnconfirmedStopPress | undefined
  type AttemptScope = { workspaceId: string; conversationId: string; conversationKey: string }
  type AttemptState =
    | { kind: "awaitingRun" }
    | { kind: "stopRequested"; execute: (runId: string, scope: AttemptScope) => Promise<boolean> }
    | { kind: "admitted"; runId: string; scope: AttemptScope }
  const attemptByConversation = new Map<string, symbol>()
  const attempts = new Map<symbol, AttemptState>()
  const inFlight = new Map<string, Promise<boolean>>()
  const cancellationKey = (conversationKey: string, runId: string) => `${conversationKey}\u0000${runId}`
  /** A Stop for this run is starting: it replaces a latched pre-admission Stop and joins one already in flight. */
  const inFlightCancel = (conversationKey: string, runId: string) => {
    pending.delete(conversationKey)
    return inFlight.get(cancellationKey(conversationKey, runId))
  }
  /** Remember the started Stop request until it settles, so a second press joins it. */
  const track = (conversationKey: string, runId: string, started: Promise<boolean>) => {
    const key = cancellationKey(conversationKey, runId)
    inFlight.set(key, started)
    void started.finally(() => {
      if (inFlight.get(key) === started) inFlight.delete(key)
    }).catch(() => undefined)
    return started
  }
  const cancel = (
    conversationKey: string,
    runId: string,
    execute: (runId: string) => Promise<boolean>,
  ) => {
    const existing = inFlightCancel(conversationKey, runId)
    if (existing) return existing
    let started: Promise<boolean>
    try {
      started = Promise.resolve(execute(runId))
    } catch (error) {
      started = Promise.reject(error)
    }
    return track(conversationKey, runId, started)
  }
  return {
    rememberUnconfirmedStop(press: UnconfirmedStopPress) { unconfirmedStop = press },
    unconfirmedStopFor(conversationKey: string, runId: string) {
      if (unconfirmedStop && !unconfirmedStop.isCurrent()) unconfirmedStop = undefined
      return unconfirmedStop?.conversationKey === conversationKey && unconfirmedStop.runId === runId ? unconfirmedStop : undefined
    },
    forgetUnconfirmedStop(conversationKey: string, runId: string, requestId: string) {
      if (unconfirmedStop?.conversationKey === conversationKey && unconfirmedStop.runId === runId && unconfirmedStop.requestId === requestId) {
        unconfirmedStop = undefined
      }
    },
    markAttempt(conversationKey: string, attempt: symbol) {
      if (!attempts.has(attempt)) attempts.set(attempt, { kind: "awaitingRun" })
      attemptByConversation.set(conversationKey, attempt)
    },
    attemptFor(conversationKey: string) { return attemptByConversation.get(conversationKey) },
    hasPendingInitialStart(conversationKey: string) {
      const attempt = attemptByConversation.get(conversationKey)
      const state = attempt === undefined ? undefined : attempts.get(attempt)
      return state?.kind === "awaitingRun" || state?.kind === "stopRequested"
    },
    hasPendingStop(attempt: symbol) { return attempts.get(attempt)?.kind === "stopRequested" },
    hasPendingStopFor(conversationKey: string) {
      const attempt = attemptByConversation.get(conversationKey)
      return attempt !== undefined && attempts.get(attempt)?.kind === "stopRequested"
    },
    request(conversationKey: string, cancel: (runId: string) => Promise<boolean>) {
      pending.set(conversationKey, cancel)
    },
    requestAttempt(attempt: symbol, execute: (runId: string, scope: AttemptScope) => Promise<boolean>) {
      const state = attempts.get(attempt)
      if (state?.kind === "admitted") {
        return cancel(state.scope.conversationKey, state.runId, (runId) => execute(runId, state.scope))
      }
      if (state?.kind === "awaitingRun") attempts.set(attempt, { kind: "stopRequested", execute })
    },
    async consumeAttempt(attempt: symbol, runId: string, scope: AttemptScope) {
      const state = attempts.get(attempt)
      if (!state || state.kind === "admitted") return false
      const admittedScope = { ...scope }
      attempts.set(attempt, { kind: "admitted", runId, scope: admittedScope })
      if (state.kind !== "stopRequested") return false
      return cancel(admittedScope.conversationKey, runId, (id) => state.execute(id, admittedScope))
    },
    /** The conversation no longer shows this attempt; its run keeps its own Stop. */
    detachAttempt(conversationKey: string, attempt: symbol) {
      if (attemptByConversation.get(conversationKey) === attempt) attemptByConversation.delete(conversationKey)
    },
    clearAttempt(attempt: symbol) {
      attempts.delete(attempt)
      for (const [key, current] of attemptByConversation) if (current === attempt) attemptByConversation.delete(key)
    },
    async consume(conversationKey: string, runId: string) {
      const execute = pending.get(conversationKey)
      if (!execute) return false
      return cancel(conversationKey, runId, execute)
    },
    inFlight: inFlightCancel,
    track,
    cancel,
    clear(conversationKey: string) {
      pending.delete(conversationKey)
    },
  }
}

/**
 * Request Stop and distinguish the server's acknowledgement from its terminal state.
 *
 * Aborting the visible SSE client is not a cancellation: the run deliberately
 * survives a detached stream so navigation or a reload can reattach to it. So
 * cancel_requested keeps the run/stream live while the server cancels it.
 * Only terminal cancelled permits this helper to report stopped; this status
 * distinction does not itself prove native process-tree containment.
 *
 * The optional queue hook runs only on terminal cancellation: a run
 * that is still alive still owns its queue.
 */
export async function stopAgentChatDesktopRun(input: {
  runId: string
  /** The Stop request, already started by the caller: this helper only reads its answer. */
  response: AgentChatStopRequest
  /** Optional transport for the single events read after the last timeout. */
  fetchImpl?: CodevalancheAgentProtocolFetch
  /** Optional: Stop no longer disposes the conversation's queue by default. */
  disposeQueue?: (runId: string) => Promise<unknown>
}): Promise<{
  stopped: boolean
  pending?: boolean
  timedOut?: true
  otherTarget?: true
  transportLost?: true
  /** The run had already ended before the Stop reached it (`run_terminal:…`). */
  ended?: true
  error?: CodevalancheStudioDisplayMessage
}> { // Lot G — G1 (TR-10)
  const codes = operationContracts["runs.cancel"].policy.values
  let response: AgentChatStopCancelResponse
  try {
    response = await input.response
  } catch (error) {
    // The engine may have acted even though the receipt missed the deadline.
    if (isCodevalancheStopTimeout(error)) {
      const result = await readCodevalancheAgentStopResult(input.runId, input.fetchImpl).catch(() => undefined)
      if (result?.state.status === codes.confirmedStatus[0]) {
        if (input.disposeQueue) await input.disposeQueue(input.runId)
        return { stopped: true }
      }
      if (result?.state.status === codes.pendingStatus[0]) return { stopped: false, pending: true }
      return { stopped: false, timedOut: true, error: createCodevalancheStudioMessage("studio.core.agentBackgroundWorkStoppedUnconfirmed") }
    }
    // A transport failure is not a cancellation. Reporting the real cause beats
    // a generic message the user cannot act on.
    // Lot G — G1 (UI-14 part 2): the reader's sentence first, the transport's own words after it.
    const reason = readCodevalancheStudioFailureReason(error instanceof Error ? error.message : String(error))
    return {
      stopped: false,
      transportLost: true,
      error: reason
        ? formatCodevalancheStudioFailure("studio.runRefusal.stopUnreachable", reason)
        : createCodevalancheStudioMessage("studio.runRefusal.stopUnreachable"),
    }
  }
  if (!isAgentRunCancelReceiptConsistent(response, input.runId)) {
    return { stopped: false, error: AGENT_CHAT_STOP_UNCONFIRMED_MESSAGE }
  }
  if (!response.ok) {
    // Lot G — G1 (TR-10): `run_terminal:<runId>:run.finished` (Stop pressed while the
    // server writes the transcript) is a sentence, not the code.
    // Lot G — G1 (UI-14 part 2): any other refusal is the reader's sentence, with the server's reason
    // when it gave one in words (a machine code is not shown).
    const terminal = isAgentChatStopRefusalRunEnded(response.error)
    const otherTarget = response.error === codes.targetStartedAfterPress[0]
      || (terminal && !response.error?.startsWith(`${codes.terminalErrorPrefix[0]}${input.runId}:`))
    const reason = readCodevalancheStudioFailureReason(response.error)
    if (otherTarget && terminal) return { stopped: false, otherTarget: true, error: AGENT_CHAT_STOP_UNCONFIRMED_MESSAGE }
    return {
      stopped: false,
      ...(otherTarget ? { otherTarget: true as const } : {}),
      ...(terminal ? { ended: true as const } : {}),
      error: describeAgentChatStopRefusal(response.error)
        ?? (reason ? formatCodevalancheStudioFailure("studio.runRefusal.stopUnconfirmed", reason) : AGENT_CHAT_STOP_UNCONFIRMED_MESSAGE),
    }
  }
  if (response.state?.status === codes.pendingStatus[0] || response.answerKept === true) return { stopped: false, pending: true }
  if (response.state?.status !== codes.confirmedStatus[0]) {
    return { stopped: false, error: AGENT_CHAT_STOP_UNCONFIRMED_MESSAGE }
  }
  if (input.disposeQueue) await input.disposeQueue(input.runId)
  return { stopped: true }
}
