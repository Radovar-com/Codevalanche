"use client"

import { requestCompletedVisualProof } from "../codevalancheVisualProofClient.ts"
import { visualProofChangesForWatchedTransition } from "../../../../lib/codevalanche/workspace/workspaceVisualProofPolicy.ts"

import { useEffect, useMemo, useRef, useState } from "react"
import type { StudioAction, StudioChatState } from "@/app/studio/_state/studioReducer"
import type { CodevalancheAgentEvent } from "@/lib/agent/codevalancheAgentWireTypes.ts"
import type { CodevalancheWorkspaceConversationReport, CodevalancheWorkspaceManifest } from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import { isCodevalancheAgentStudioRestoreDefinitive, restoreCodevalancheAgentStudioRun } from "@/lib/agent/codevalancheAgentStudioClient"
import { codevalancheRunStreamSeats } from "@/lib/client-runtime/codevalancheRunStreamSeats.ts"
import { resolveCodevalancheDesktopStudioWorkspaceRoot } from "@/lib/desktop/codevalancheDesktopStudioWorkspace"
import { getStateNotificationClient } from "@/lib/desktop/notifications/stateNotificationClient.ts"
import { pendingDesktopJournalVerifications } from "@/lib/desktop/codevalancheDesktopQuickAsk.ts"
import { clearStoredDesktopAgentRunId, readDesktopAgentRunIdFromUrl, readStoredDesktopAgentRunId, shouldPollCodevalancheDesktopAgentProjection, shouldRestoreCodevalancheDesktopAgentProjection, writeStoredDesktopAgentRunId } from "./codevalancheDesktopAgentRunStorage"
import type { CodevalancheAgentStudioProjection } from "@/lib/agent/codevalancheAgentStudioProjectionTypes.ts"
import { readCodevalancheAgentRunStatusOutcome, readCodevalancheAgentStudioLifecycleStatus } from "@/lib/agent/codevalancheAgentRunStatusTable.ts"
import { buildAgentChatDesktopRunOpenRestoreKey, buildAgentChatInterruptedRunRefreshKey, doesAgentChatHistoryRunHoldTurn, isAgentChatRunAnswerMissingFromTranscript, isAgentChatRunHydrationTerminalStatus, selectAgentChatOpenRunToHydrate, selectAgentChatUnobservedTerminalRunToHydrate } from "./agentChatInterruptedRunHydration.ts"
import { didCodevalancheDesktopAgentRunSettle, shouldAgentChatObserveDesktopRun } from "./agentChatRunActivity.ts"
import { readAgentChatWatchedRunEvidence } from "./agentChatWatchedRun.ts"
import { createAgentChatWatchedRunSerialRead, drawAgentChatWatchedRunEvents, isAgentChatWatchedRunReadComplete, resolveAgentChatWatchedRunLedger, settleAgentChatWatchedRunAssistantEntry, startAgentChatWatchedRunLive } from "./agentChatWatchedRunLive.ts"
import { observeAgentChatWatchedRun, readAgentChatWatchedRun, resetAgentChatWatchedRunTelemetry } from "./agentChatWatchedRunWiring.ts"
import { shouldAgentChatPollRefreshSettledRun } from "./agentChatSettledRunRefresh.ts"
import { createAgentChatSettledRunTranscriptReader, type AgentChatSettledRunTranscriptReader } from "./agentChatSettledRunTranscriptRead.ts"
import { readAgentChatKeptTurnRunIds } from "./agentChatRunLifecycleEntries.ts"
import { persistStudioChatWatchedRunSteerCut } from "./agentChatLocalEntriesOwner"
import { useAgentChatHarnessTurnDiscovery } from "./useAgentChatHarnessTurnDiscovery.ts"
import { useAgentChatAutomationRunFollow } from "./useAgentChatAutomationRunFollow.ts"
import type { AgentChatRunPollRead } from "./agentChatRunReadAfterAnswer.ts"
import { isOlderAgentChatHandoffProjection, type AgentChatRunHandoff } from "./agentChatRunHandoff.ts"
import type { AgentChatHarnessTelemetry } from "./agentChatRunEventHandlers"
import type { AgentChatQueueClaimLedger } from "./agentChatQueueSettlement.ts"
import type { StudioActiveRunRegistry, StudioAgentRunContext } from "./useStudioRunController"
import type { StudioConversationChatAuthorityTicket } from "./useStudioConversationChatStates"

type RunActions = ReturnType<typeof import("./useCodevalancheDesktopAgentRunActions").useCodevalancheDesktopAgentRunActions>
type RunObservationPorts = Pick<RunActions, "desktopAgentProjection" | "readDesktopAgentProjection" | "setDesktopAgentProjection" |
  "setDesktopAgentProjectionForConversation" | "desktopAgentRunHistory" | "refreshDesktopAgentRunHistory"> & {
  input: { selectedWorkspace: Pick<CodevalancheWorkspaceManifest, "id" | "rootDir">;
    conversationId: string; conversation: CodevalancheWorkspaceConversationReport | null; observeCoordinatorWorkerRun?: boolean
    /** The run the app reports live for this conversation, whoever started it. */
    liveRunId?: string | null
    requestedNativeRunId?: string | null
    onConversationRunStateChange?: (conversationId: string, state: "running" | "completed" | "idle") => void }
  activeConversationKey: string
  activeConversationKeyRef: { current: string }
  modelAuthorityEpoch: string
  modelAuthorityIdentity: string
  captureModelAuthorityTicket: () => StudioConversationChatAuthorityTicket
  isModelAuthorityTicketCurrent: (ticket: StudioConversationChatAuthorityTicket) => boolean
  requestSettledRunRefresh: (runId: string | null) => unknown
  requestProjectsActionRefresh?: () => void
  chat: Pick<StudioChatState, "isRunningAgent" | "selectedChatModelId" | "localEntries">
  agentChatRunActivity: { isRunning: boolean }
  handoff?: AgentChatRunHandoff
  activeStudioRunRegistry: StudioActiveRunRegistry
  harnessTelemetryByConversationRef: { current: Map<string, AgentChatHarnessTelemetry> }
  getConversationChatState: (conversationKey: string) => StudioChatState
  dispatchChatActionForConversation: (conversationKey: string, action: StudioAction) => void
  handleCodevalancheDesktopProtocolStreamEvent: (conversationKey: string, entryId: string, event: CodevalancheAgentEvent, skipApprovalWaitingLabel?: true) => unknown
  getActiveRunContext: () => StudioAgentRunContext
  queueClaimLedgerRef: { current: AgentChatQueueClaimLedger }
  reportRunOutcome: ReturnType<typeof import("./agentChatQueueSettlement.ts").createAgentChatQueueSettlement>["reportRunOutcome"]
}

/** Owns opened-run restore, interrupted hydration, watched-run reads, and settled-turn observation. */
export function useAgentChatRunObservation(ports: RunObservationPorts) {
  const { input, activeConversationKey, activeConversationKeyRef, modelAuthorityEpoch, modelAuthorityIdentity,
    captureModelAuthorityTicket, isModelAuthorityTicketCurrent, requestSettledRunRefresh, requestProjectsActionRefresh, chat, agentChatRunActivity,
    activeStudioRunRegistry, harnessTelemetryByConversationRef, getConversationChatState,
    dispatchChatActionForConversation, handleCodevalancheDesktopProtocolStreamEvent,
    getActiveRunContext, queueClaimLedgerRef, reportRunOutcome, desktopAgentProjection, readDesktopAgentProjection, setDesktopAgentProjection,
    setDesktopAgentProjectionForConversation, desktopAgentRunHistory, refreshDesktopAgentRunHistory, handoff } = ports
  const followAutomationRun = useAgentChatAutomationRunFollow({ liveRunId: input.liveRunId, runHistory: desktopAgentRunHistory, refreshRunHistory: refreshDesktopAgentRunHistory })
  const observeLiveRun = input.observeCoordinatorWorkerRun || followAutomationRun
  const pendingHandoff = handoff?.read() ?? null
  // The runs of the conversation on screen are the ones read live.
  const screenPlaceRef = useRef({})
  useEffect(() => {
    const place = screenPlaceRef.current
    codevalancheRunStreamSeats.show(place, activeConversationKey)
    return () => codevalancheRunStreamSeats.show(place, null)
  }, [activeConversationKey])
  const desktopRunIdUrlAuthorityRef = useRef<string | null>(null)
  // H102: the open (conversation + authority epoch) whose stored-run-id restore
  // below has answered. The history hydration after it waits for this, so the
  // two never both write the projection of one open.
  const [desktopRunOpenRestoreSettledKey, setDesktopRunOpenRestoreSettledKey] = useState<string | null>(null)
  // H102: the interrupted runs this container has already asked for, per
  // conversation. One read per run, never a loop.
  const interruptedRunHydrationAttemptsRef = useRef(new Set<string>())
  const interruptedRunHydrationRetriesRef = useRef(new Set<string>())
  const [interruptedRunHydrationRetryVersion, setInterruptedRunHydrationRetryVersion] = useState(0)
  const completedWatchedRunRef = useRef<{ conversationKey: string; modelAuthorityEpoch: string; runId: string } | null>(null)
  const watchedRunLedgerRef = useRef<ReturnType<typeof resolveAgentChatWatchedRunLedger> | null>(null)
  const openingRunRef = useRef<{ key: string; runId: string; controller: AbortController } | null>(null)
  const [openingRunKey, setOpeningRunKey] = useState<string | null>(null)
  const observationScopeKey = buildAgentChatDesktopRunOpenRestoreKey(activeConversationKey, modelAuthorityEpoch)
  const ledgerScopeRef = useRef(observationScopeKey)
  const resolveLedger = (runId: string) => {
    if (ledgerScopeRef.current !== observationScopeKey) {
      watchedRunLedgerRef.current = null
      ledgerScopeRef.current = observationScopeKey
    }
    return resolveAgentChatWatchedRunLedger(watchedRunLedgerRef, runId)
  }
  useEffect(() => () => {
    const opening = openingRunRef.current
    if (opening?.key === observationScopeKey) {
      opening.controller.abort()
      openingRunRef.current = null
    }
  }, [observationScopeKey])
  const beginOpeningRead = (runId: string, ticket: StudioConversationChatAuthorityTicket) => {
    const session = { key: observationScopeKey, runId, controller: new AbortController() }
    openingRunRef.current?.controller.abort()
    openingRunRef.current = session
    setOpeningRunKey(observationScopeKey)
    const ledger = resolveLedger(runId)
    const isCurrent = () => !session.controller.signal.aborted && openingRunRef.current === session
      && activeConversationKeyRef.current === activeConversationKey && isModelAuthorityTicketCurrent(ticket)
    const canPublish = (projection: CodevalancheAgentStudioProjection, partial = false) => {
      if (!isCurrent()) return false
      const nextSeq = projection.nativeSnapshotSeq
      if (nextSeq === undefined) return true
      // Allow an answer read to advance the displayed state while opening pages
      // continue feeding the transcript. Compare the synchronous scoped record.
      const current = readDesktopAgentProjection(activeConversationKey)
      const currentSeq = current?.runId === runId ? current.nativeSnapshotSeq : undefined
      return currentSeq === undefined || nextSeq > currentSeq || (!partial && nextSeq === currentSeq)
    }
    return {
      canPublish,
      abort: () => session.controller.abort(),
      finish: () => {
        if (openingRunRef.current !== session) return
        openingRunRef.current = null
        setOpeningRunKey(null)
      },
      promise: restoreCodevalancheAgentStudioRun({ runId, pageEvents: {}, ledger,
        signal: session.controller.signal, isCurrent,
        expectedScope: { workspaceId: input.selectedWorkspace.id, conversationId: input.conversationId },
        onSnapshot: projection => {
          if (canPublish(projection, true) && !activeStudioRunRegistry.isActive(activeConversationKey)) {
            setDesktopAgentProjectionForConversation(activeConversationKey, projection)
          }
        },
        onNewEvents: events => {
          if (!isCurrent() || activeStudioRunRegistry.isActive(activeConversationKey)) return
          drawAgentChatWatchedRunEvents({ runId, ledger, events, fallbackModelId: chat.selectedChatModelId ?? "",
            hasEntry: entryId => getConversationChatState(activeConversationKey).localEntries.some(entry => entry.id === entryId),
            hasUserEntryForRun: id => getConversationChatState(activeConversationKey).localEntries.some(entry => entry.role === "user" && entry.runId === id),
            hasAssistantEntryForRun: (id, watchedId) => getConversationChatState(activeConversationKey).localEntries.some(entry => entry.role === "assistant" && entry.runId === id && entry.id !== watchedId),
            putEntry: entry => dispatchChatActionForConversation(activeConversationKey, { type: "chat/addLocalEntries", entries: [entry] }),
            resetRunTelemetry: () => resetAgentChatWatchedRunTelemetry(harnessTelemetryByConversationRef.current.get(activeConversationKey), runId),
            handleEvent: (entryId, event, skip) => { handleCodevalancheDesktopProtocolStreamEvent(activeConversationKey, entryId, event, skip) },
          })
        },
      }).then(result => {
        const status = readCodevalancheAgentStudioLifecycleStatus(result.projection)
        if (result.ok && isAgentChatRunHydrationTerminalStatus(status) && canPublish(result.projection)
          && !activeStudioRunRegistry.isActive(activeConversationKey)) {
          completedWatchedRunRef.current = { conversationKey: activeConversationKey, modelAuthorityEpoch, runId }
          if (settleAgentChatWatchedRunAssistantEntry({ runId, status,
            findEntry: entryId => getConversationChatState(activeConversationKey).localEntries.find(entry => entry.id === entryId),
            putEntry: entry => dispatchChatActionForConversation(activeConversationKey, { type: "chat/addLocalEntries", entries: [entry] }),
            removeEntry: entryId => dispatchChatActionForConversation(activeConversationKey, { type: "chat/removeLocalEntries", entryIds: [entryId] }),
            sendSteerCut: entries => persistStudioChatWatchedRunSteerCut({ modelAuthorityIdentity, workspaceId: input.selectedWorkspace.id, conversationId: input.conversationId, entries }),
          })) dispatchChatActionForConversation(activeConversationKey, { type: "chat/resetRunningProgress" })
          requestSettledRunRefresh(runId)
          void refreshDesktopAgentRunHistory()
        }
        return result
      }),
    }
  }
  const reportObservedActivity = useRef(input.onConversationRunStateChange)
  reportObservedActivity.current = input.onConversationRunStateChange
  useEffect(() => {
    // A delegated/native run has no local submit lifecycle to publish its
    // activity. Its scoped projection must keep the shell's observer alive,
    // including after the worker pane is hidden, until its actual settlement.
    if (!desktopAgentProjection?.runId || activeConversationKeyRef.current !== activeConversationKey
      || chat.isRunningAgent || activeStudioRunRegistry.isActive(activeConversationKey)) return
    const ticket = captureModelAuthorityTicket()
    if (!isModelAuthorityTicketCurrent(ticket)) return
    reportObservedActivity.current?.(input.conversationId, agentChatRunActivity.isRunning ? "running"
      : readCodevalancheAgentRunStatusOutcome(readCodevalancheAgentStudioLifecycleStatus(desktopAgentProjection)) === "succeeded" ? "completed" : "idle")
  }, [activeConversationKey, modelAuthorityEpoch, input.conversationId, desktopAgentProjection?.runId,
    desktopAgentProjection?.status, desktopAgentProjection?.nativeRunStatus, desktopAgentProjection?.pendingApproval, desktopAgentProjection?.pendingRemoteApproval,
    agentChatRunActivity.isRunning, chat.isRunningAgent])
  useEffect(() => {
    const modelAuthorityTicket = captureModelAuthorityTicket()
    void refreshDesktopAgentRunHistory()
    const openRestoreKey = buildAgentChatDesktopRunOpenRestoreKey(activeConversationKey, modelAuthorityEpoch)
    const workspaceRoot = resolveCodevalancheDesktopStudioWorkspaceRoot({
      id: input.selectedWorkspace.id,
      rootDir: input.selectedWorkspace.rootDir,
    })
    if (!workspaceRoot) {
      setDesktopAgentProjection(null)
      return
    }
    const urlRunId = readDesktopAgentRunIdFromUrl()
    if (urlRunId && !desktopRunIdUrlAuthorityRef.current) {
      desktopRunIdUrlAuthorityRef.current = modelAuthorityIdentity
    }
    const requestedRunId = input.requestedNativeRunId
      ?? (desktopRunIdUrlAuthorityRef.current === modelAuthorityIdentity ? urlRunId : null)
    if (requestedRunId && !input.requestedNativeRunId) {
      writeStoredDesktopAgentRunId(
        input.selectedWorkspace.id,
        input.conversationId,
        workspaceRoot,
        requestedRunId,
        modelAuthorityIdentity,
      )
    }
    const storedRunId = requestedRunId || readStoredDesktopAgentRunId(
      input.selectedWorkspace.id,
      input.conversationId,
      workspaceRoot,
      modelAuthorityIdentity,
    )
    if (!storedRunId) {
      setDesktopAgentProjection(null)
      setDesktopRunOpenRestoreSettledKey(openRestoreKey)
      return
    }
    let cancelled = false
    const opening = beginOpeningRead(storedRunId, modelAuthorityTicket)
    void opening.promise
      .then((result) => {
        if (cancelled || !isModelAuthorityTicketCurrent(modelAuthorityTicket)) return
        // N28, 13 Oct 2026: a paused run whose resume was refused (its pause's
        // protection data gone) answers with its own history and the refusal.
        // Ignored, the conversation reopened blank. It is shown, not judged by
        // the clock, and the history hydration below is told it was read: a
        // second read would only ask for the same refused resume again.
        if (result.quotaPauseRefusal) interruptedRunHydrationAttemptsRef.current.add(`${activeConversationKey}\u001fterminal:${storedRunId}`)
        if (result.ok || result.quotaCheckpoint || result.quotaPauseRefusal) {
          if (!opening.canPublish(result.projection)) return
          // Audit CT-07: a run paused on its quota is judged by its checkpoint, not by the clock.
          if (!requestedRunId && !result.quotaPauseRefusal && !shouldRestoreCodevalancheDesktopAgentProjection(result.projection, Date.now(), result.quotaCheckpoint ?? null)) {
            clearStoredDesktopAgentRunId(
              input.selectedWorkspace.id,
              input.conversationId,
              workspaceRoot,
              modelAuthorityIdentity,
            )
            setDesktopAgentProjection(null)
            return
          }
          setDesktopAgentProjection(result.projection)
          return
        }
        // A RESTORE THAT COULD NOT BE READ IS NOT A RUN THAT DOES NOT EXIST
        // (mandate 13.2/13.4, lot D14). Deleting the stored run id on any
        // unsuccessful restore erased the one breadcrumb that leads back to a
        // run the server is still executing, for a transport hiccup. The id is
        // now dropped only on a definitive answer — this tenant may not read the
        // run, or the durable log has no such run. A transient failure keeps the
        // id and leaves the projection alone so the next restore reattaches.
        if (!isCodevalancheAgentStudioRestoreDefinitive(result.restoreState)) return
        clearStoredDesktopAgentRunId(
          input.selectedWorkspace.id,
          input.conversationId,
          workspaceRoot,
          modelAuthorityIdentity,
        )
        setDesktopAgentProjection(null)
      })
      .catch(() => {
        // Restore no longer throws for a failed read; anything that reaches here
        // is a defect in this effect, and it is not evidence about the run.
        if (cancelled || !isModelAuthorityTicketCurrent(modelAuthorityTicket)) return
      })
      .finally(() => {
        opening.finish()
        if (cancelled || !isModelAuthorityTicketCurrent(modelAuthorityTicket)) return
        setDesktopRunOpenRestoreSettledKey(openRestoreKey)
      })
    return () => {
      cancelled = true
      opening.abort()
    }
  }, [
    activeConversationKey,
    input.conversationId,
    input.requestedNativeRunId,
    input.selectedWorkspace.id,
    input.selectedWorkspace.rootDir,
    modelAuthorityEpoch,
    modelAuthorityIdentity,
  ])
  // H102, THE STUDIO HALF (see agentChatInterruptedRunHydration.ts). A run lost
  // in a hard crash comes back `interrupted` and waits for Continue / Verify /
  // Repeat / Stop, but the stored run id above is a localStorage write the
  // crash may have eaten -- measured on 0.2.7793: no stored id, no read of the
  // run, and a conversation showing only the prompt. The run history the open
  // just asked for names the conversation's newest run and its status; when
  // that run is interrupted and nothing on screen shows it, its state is read
  // ONCE and the existing recovery row draws from it. A terminal native run
  // represented by its R14 prompt can also need its answer refetched when it
  // finished before this window observed the queue claim, including a first
  // claim read already terminal while the opened history still says running.
  // No timer: this runs when the history, the projection or the open changes.
  useEffect(() => {
    const openRestoreKey = buildAgentChatDesktopRunOpenRestoreKey(activeConversationKey, modelAuthorityEpoch)
    if (desktopRunOpenRestoreSettledKey !== openRestoreKey) return
    // A snapshot or a history refresh may re-run this selector while its
    // opening reader is held. That same scoped session keeps ownership.
    if (openingRunRef.current?.key === openRestoreKey) return
    const conversationKey = activeConversationKey
    const attempts = interruptedRunHydrationAttemptsRef.current
    const observed = completedWatchedRunRef.current
    const openRunId = selectAgentChatOpenRunToHydrate({
      conversationId: input.conversationId,
      projection: desktopAgentProjection,
      runHistory: desktopAgentRunHistory,
      observeLive: observeLiveRun,
      isAlreadyAttempted: (candidate) => attempts.has(`${conversationKey}\u001f${candidate}`),
    })
    const terminalRunId = openRunId ? null : selectAgentChatUnobservedTerminalRunToHydrate({
      workspaceId: input.selectedWorkspace.id, conversationId: input.conversationId,
      projection: desktopAgentProjection, runHistory: desktopAgentRunHistory,
      entries: input.conversation?.entries, lifecycleOwnsRun: activeStudioRunRegistry.isActive(conversationKey),
      observedRunId: observed?.conversationKey === conversationKey && observed.modelAuthorityEpoch === modelAuthorityEpoch ? observed.runId : null,
      isAlreadyAttempted: candidate => attempts.has(`${conversationKey}\u001fterminal:${candidate}`),
    })
    const runId = openRunId || terminalRunId
    if (!runId) return
    const liveHydration = doesAgentChatHistoryRunHoldTurn(desktopAgentRunHistory.find(run => run.runId === openRunId))
    const scopedHydration = Boolean(terminalRunId) || liveHydration
    if (liveHydration && activeStudioRunRegistry.isActive(conversationKey)) return
    const workspaceId = input.selectedWorkspace.id
    const conversationId = input.conversationId
    const workspaceRoot = resolveCodevalancheDesktopStudioWorkspaceRoot({
      id: workspaceId,
      rootDir: input.selectedWorkspace.rootDir,
    })
    if (!workspaceRoot) return
    const attemptKey = `${conversationKey}\u001f${terminalRunId ? "terminal:" : ""}${runId}`
    attempts.add(attemptKey)
    const modelAuthorityTicket = captureModelAuthorityTicket()
    // What the page was showing when this open asked. Checked again only for
    // the conversation still on screen.
    const entriesOnScreen = input.conversation?.entries ?? []
    let cancelled = false
    let scopedHydrationApplied = false
    const opening = beginOpeningRead(runId, modelAuthorityTicket)
    void opening.promise
      .then((result) => {
        if (!isModelAuthorityTicketCurrent(modelAuthorityTicket) || activeConversationKeyRef.current !== conversationKey || cancelled) {
          attempts.delete(attemptKey)
          return
        }
        if (!result.ok && !result.quotaCheckpoint && !result.quotaPauseRefusal) { // N28: a refused resume is an answer
          // Same rule as the stored-id restore: a read that failed says
          // nothing about the run, so the next history answer may ask again.
          if (!isCodevalancheAgentStudioRestoreDefinitive(result.restoreState)) attempts.delete(attemptKey)
          return
        }
        if (result.projection.runId !== runId || !opening.canPublish(result.projection)) return
        if (scopedHydration && activeStudioRunRegistry.isActive(conversationKey)) return
        const terminal = isAgentChatRunHydrationTerminalStatus(readCodevalancheAgentStudioLifecycleStatus(result.projection))
        // History can report an applied diff before the native run is finished.
        const live = shouldPollCodevalancheDesktopAgentProjection(result.projection)
        if (scopedHydration ? !terminal && !(live && (!terminalRunId || result.nativeRunStatus))
          : result.projection.status !== "interrupted") return
        scopedHydrationApplied = scopedHydration
        writeStoredDesktopAgentRunId(workspaceId, conversationId, workspaceRoot, runId, modelAuthorityTicket.modelAuthorityIdentity)
        setDesktopAgentProjectionForConversation(conversationKey, result.projection)
        // The page was rendered before the reconciliation wrote this run's turn
        // ("The run was interrupted before it produced an answer."), so its
        // answer row is not on screen. Read the conversation once, under a key
        // of its own so the run's END keeps its own one refresh.
        if (
          !liveHydration && !terminalRunId && activeConversationKeyRef.current === conversationKey
          && isAgentChatRunAnswerMissingFromTranscript({ runId, entries: entriesOnScreen })
        ) {
          requestSettledRunRefresh(buildAgentChatInterruptedRunRefreshKey(runId))
        }
      })
      .catch(() => {
        attempts.delete(attemptKey)
      })
      .finally(() => {
        opening.finish()
        if (!scopedHydration || !cancelled || scopedHydrationApplied) return
        attempts.delete(attemptKey)
        const retryKey = `${openRestoreKey}\u001f${runId}`
        if (!isModelAuthorityTicketCurrent(modelAuthorityTicket) || activeConversationKeyRef.current !== conversationKey
          || interruptedRunHydrationRetriesRef.current.has(retryKey)) return
        interruptedRunHydrationRetriesRef.current.add(retryKey)
        setInterruptedRunHydrationRetryVersion(version => version + 1)
      })
    // The session is cancelled by the scope effect, not by projection updates
    // produced by its own incremental callbacks. Existing terminal hydration
    // still defers to a newly rendered answer or a newer writer.
    if (scopedHydration && !liveHydration) return () => { cancelled = true; opening.abort() }
  }, [
    activeConversationKey,
    desktopAgentProjection,
    desktopAgentRunHistory,
    desktopRunOpenRestoreSettledKey,
    input.conversation?.entries,
    input.conversationId,
    observeLiveRun,
    input.selectedWorkspace.id,
    input.selectedWorkspace.rootDir,
    modelAuthorityEpoch,
    interruptedRunHydrationRetryVersion,
  ])
  // Lot C — C7 (RC-5): the events of the run read below, kept across re-runs of the effect.
  // Lot G — G3 (TR-13d): the running poll's own read, for the answer handlers.
  const desktopAgentRunPollReadRef = useRef<(AgentChatRunPollRead & {
    invalidate: () => void
    markReadiness: (replaceActiveRead: boolean) => void
    reconcileVerifiedJournal: (revision?: string) => void
  }) | null>(null)
  useEffect(() => {
    const modelAuthorityTicket = captureModelAuthorityTicket()
    const pendingObservation = pendingHandoff?.needsObservation ? pendingHandoff : null
    const runId = pendingObservation?.runId ?? desktopAgentProjection?.runId ?? ""
    const shouldPoll = shouldAgentChatObserveDesktopRun({
      runId,
      pendingObservation: Boolean(pendingObservation),
      pendingHandoff: Boolean(pendingHandoff),
      isRunning: agentChatRunActivity.isRunning,
      projection: desktopAgentProjection,
      ownedRunId: activeStudioRunRegistry.getServerRunId(activeConversationKey),
      opening: openingRunKey === observationScopeKey || openingRunRef.current?.key === observationScopeKey,
    })
    if (!shouldPoll) return
    let cancelled = false
    let observedStatus = readCodevalancheAgentStudioLifecycleStatus(desktopAgentProjection?.runId === runId ? desktopAgentProjection : null)
    // Lot C — C7 (RC-5): each read asks only for the events after the ones this
    // view holds, and a run this view did not start is drawn live, through the
    // same handler as a started run, into an answer entry of its own.
    const watchedConversationKey = activeConversationKey
    const ledger = resolveLedger(runId)
    const isReadCurrent = () => !cancelled && isModelAuthorityTicketCurrent(modelAuthorityTicket)
      && (handoff?.read() ?? null) === pendingHandoff
    const drawsWatchedRun = () => isReadCurrent()
      && !activeStudioRunRegistry.isActive(watchedConversationKey)
    const drawWatchedRunEvents = (events: readonly CodevalancheAgentEvent[]) => {
      if (!drawsWatchedRun()) return
      drawAgentChatWatchedRunEvents({
        runId, ledger, events, fallbackModelId: chat.selectedChatModelId ?? "",
        hasEntry: (entryId) => getConversationChatState(watchedConversationKey).localEntries.some((entry) => entry.id === entryId),
        hasUserEntryForRun: (observedRunId) => getConversationChatState(watchedConversationKey).localEntries.some((entry) => entry.role === "user" && entry.runId === observedRunId),
        hasAssistantEntryForRun: (observedRunId, watchedId) => getConversationChatState(watchedConversationKey).localEntries.some((entry) => entry.role === "assistant" && entry.runId === observedRunId && entry.id !== watchedId),
        putEntry: (entry) => dispatchChatActionForConversation(watchedConversationKey, { type: "chat/addLocalEntries", entries: [entry] }),
        resetRunTelemetry: () => resetAgentChatWatchedRunTelemetry(harnessTelemetryByConversationRef.current.get(watchedConversationKey), runId),
        handleEvent: (entryId, event, skip) => { handleCodevalancheDesktopProtocolStreamEvent(watchedConversationKey, entryId, event, skip) },
      })
    }
    // Lot G — G3 (TR-13d): what the last read answered, for an answer handler that asked for it.
    type WatchedRunReadValue = Awaited<ReturnType<typeof readAgentChatWatchedRun>> | null
    type AnswerWaiter = (result: WatchedRunReadValue) => void
    let readFailures = 0
    let retryAfterMs = 0
    let activeRead: { controller: AbortController; answerWaiters: AnswerWaiter[]; verifiedAtStart: string[] } | null = null
    let pendingAnswerWaiters: AnswerWaiter[] = []
    let signalPending = false
    let readinessPending = false
    let safetyReadTimer: number | undefined
    let safetyWindowStarted = performance.now()
    let lastLiveEventAt = -Infinity
    const deferFailedRead = () => {
      retryAfterMs = Date.now() + Math.min(30_000, 5_000 * 2 ** Math.min(readFailures++, 3))
    }
    // Lot fidelity F-C: the ledger is kept across re-runs of this effect, and
    // the next read starts after its last event, so it may only grow through a
    // read whose events this run of the effect still draws. RETIRED HERE: a
    // read that answered after the cleanup (a status change, a switch away and
    // back) put its events in the ledger and then drew nothing -- those deltas
    // never reached the screen, and no later read asked for them again.
    async function refreshActiveDesktopAgentRun() {
      const readOnSignal = signalPending
      const readOnReadiness = readinessPending
      const answerWaiters = pendingAnswerWaiters
      signalPending = false
      readinessPending = false
      pendingAnswerWaiters = []
      // A read queued before the cleanup (`createAgentChatWatchedRunSerialRead`) is not sent.
      if (!isReadCurrent() || (!readOnReadiness && Date.now() < retryAfterMs)) {
        for (const resolve of answerWaiters) resolve(null)
        return
      }
      const controller = new AbortController()
      const attempt = { controller, answerWaiters, verifiedAtStart: pendingDesktopJournalVerifications() }
      activeRead = attempt
      const isAttemptCurrent = () => !controller.signal.aborted && isReadCurrent()
      let answerResult: WatchedRunReadValue = null
      try {
        const result = await readAgentChatWatchedRun({ ledger, onNewEvents: drawWatchedRunEvents, isCurrent: isAttemptCurrent, signal: controller.signal })
        if (!isAttemptCurrent()) return
        answerResult = result
        // P09 P5: the watch ends on the engine's verdict in this read, not on events drawn from its page.
        if (drawsWatchedRun() && isAgentChatWatchedRunReadComplete(result)) {
          completedWatchedRunRef.current = { conversationKey: watchedConversationKey, modelAuthorityEpoch, runId }
        }
        if (!result.ok && !result.quotaCheckpoint && !result.quotaPauseRefusal) {
          if (isCodevalancheAgentStudioRestoreDefinitive(result.restoreState)) {
            // The authority refused this exact identity. Stop this observer;
            // transport failures alone must keep its last known projection.
            cancelled = true
            window.clearTimeout(safetyReadTimer)
            live?.stop()
            if (pendingObservation) handoff?.clear(pendingObservation)
            else setDesktopAgentProjection(result.projection)
          } else deferFailedRead()
          return
        }
        if (pendingObservation && result.projection.runId !== runId) {
          deferFailedRead()
          return
        }
        if (pendingObservation && isOlderAgentChatHandoffProjection(result.projection, readDesktopAgentProjection(activeConversationKey))) {
          handoff?.clear(pendingObservation)
          return
        }
        readFailures = 0
        retryAfterMs = 0
        if (readOnSignal) armSafetyRead()
        if (
          !cancelled &&
          isModelAuthorityTicketCurrent(modelAuthorityTicket) &&
          (result.ok || result.quotaCheckpoint || result.quotaPauseRefusal) // N28
        ) {
          setDesktopAgentProjection(result.projection)
          // The projection poll already supplies live state. Re-reading every
          // historical run is only needed when this run changes status.
          const nextStatus = readCodevalancheAgentStudioLifecycleStatus(result.projection)
          if (nextStatus !== observedStatus) {
            const settledFrom = observedStatus
            observedStatus = nextStatus
            // Lot C — C7: the watched answer entry ends as a started run's does, and the label it left goes.
            if (drawsWatchedRun() && settleAgentChatWatchedRunAssistantEntry({
              runId, status: nextStatus,
              findEntry: (entryId) => getConversationChatState(watchedConversationKey).localEntries.find((entry) => entry.id === entryId),
              putEntry: (entry) => dispatchChatActionForConversation(watchedConversationKey, { type: "chat/addLocalEntries", entries: [entry] }),
              removeEntry: (entryId) => dispatchChatActionForConversation(watchedConversationKey, { type: "chat/removeLocalEntries", entryIds: [entryId] }),
              // #75: the cut answer is saved now, so a reload keeps the words written before a steer above it.
              sendSteerCut: (entries) => persistStudioChatWatchedRunSteerCut({ modelAuthorityIdentity, workspaceId: input.selectedWorkspace.id, conversationId: input.conversationId, entries }),
            })) dispatchChatActionForConversation(watchedConversationKey, { type: "chat/resetRunningProgress" })
            void refreshDesktopAgentRunHistory()
            // ...but the run HISTORY is not the TRANSCRIPT. For a run this view
            // is only watching -- re-entered from another conversation, stopped
            // from the Running panel, or claimed off the queue -- there is no
            // lifecycle here to ask the server for the turn it persisted, so the
            // conversation kept showing the prompt with nothing after it until an
            // unrelated navigation refetched the route (registry H96). The poll
            // is the only witness such a run has, so it asks — once per run,
            // and never for a run whose lifecycle is attached here: that one
            // settles its own run (lane L2-A, round 6).
            if (shouldAgentChatPollRefreshSettledRun({
              settled: didCodevalancheDesktopAgentRunSettle(settledFrom, nextStatus),
              lifecycleOwnsRun: activeStudioRunRegistry.isActive(getActiveRunContext().conversationKey),
            })) {
              requestSettledRunRefresh(runId)
            }
            // Astra 63: optional visual proof, asked after the run's own state is settled here.
            if (!result.nativeRunStatus || isAgentChatRunHydrationTerminalStatus(nextStatus)) void requestCompletedVisualProof({ workspaceId: input.selectedWorkspace.id, conversationId: input.conversationId, runId,
              changedPaths: visualProofChangesForWatchedTransition(settledFrom, result.projection, activeStudioRunRegistry.isActive(watchedConversationKey)),
            })
          }
          const runContext = getActiveRunContext()
          const claimedRun = queueClaimLedgerRef.current.get(runContext.conversationKey) // Lot E — E1 (R2 S1b)
          const claimedRunId = claimedRun?.serverRunId
          const claimedRunKind = claimedRun?.serverRunKind
          if (claimedRunId === runId && claimedRunKind === "desktop_agent" &&
            !activeStudioRunRegistry.isActive(runContext.conversationKey)) {
            if (nextStatus === "finished") {
              void reportRunOutcome(runContext, true, undefined, { observedRunId: runId })
            } else if (nextStatus === "failed" || nextStatus === "cancelled") {
              void reportRunOutcome(runContext, false, nextStatus, { observedRunId: runId })
            }
          }
          if (pendingObservation) handoff?.clear(pendingObservation)
        }
      } catch {
        // Live desktop agent refresh is opportunistic; action handlers still load final state.
        if (isAttemptCurrent()) deferFailedRead()
      } finally {
        activeRead = null
        for (const resolve of attempt.answerWaiters) resolve(answerResult)
      }
    }
    // Lot C — C7 (RC-5): one read at a time; a watched run is also attached live
    // (the attachment only reads: it never owns, settles or cancels the run).
    const refresh = createAgentChatWatchedRunSerialRead(refreshActiveDesktopAgentRun)
    const refreshOnSignal = () => {
      signalPending = true
      return refresh()
    }
    const quietReadMs = 5_000
    const maxReadGapMs = 30_000
    // Sequenced live events keep an active run visible without opening another
    // response. Keep a quiet fallback and a slower deadline for fields that
    // still need the canonical projection while events keep arriving.
    function armSafetyRead() {
      window.clearTimeout(safetyReadTimer)
      safetyWindowStarted = performance.now()
      scheduleSafetyRead(quietReadMs)
    }
    function scheduleSafetyRead(delayMs: number) {
      safetyReadTimer = window.setTimeout(() => {
        if (!isReadCurrent()) return
        const dueAt = Math.min(lastLiveEventAt + quietReadMs, safetyWindowStarted + maxReadGapMs)
        const remainingMs = dueAt - performance.now()
        if (remainingMs > 0) {
          scheduleSafetyRead(remainingMs)
          return
        }
        armSafetyRead()
        // An in-flight read already covers this tick. Only a real invalidation
        // or an answer is allowed to queue a fresh read behind it.
        if (!activeRead) return refresh()
      }, Math.ceil(delayMs))
    }
    armSafetyRead()
    function markReadiness(replaceActiveRead: boolean) {
      readinessPending = true
      if (!replaceActiveRead || !activeRead) return
      pendingAnswerWaiters = [...activeRead.answerWaiters, ...pendingAnswerWaiters]
      activeRead.answerWaiters = []
      activeRead.controller.abort()
    }
    // Lot G — G3 (TR-13d): after Allow, Deny or an answer the handlers ask this
    // poll to read now (a read of its own, after any in flight) instead of
    // reading the whole run (`readAgentChatRunAfterAnswer`).
    const pollRead = {
      runId,
      read: () => new Promise<WatchedRunReadValue>(resolve => {
        pendingAnswerWaiters.push(resolve)
        void refreshOnSignal()
      }),
      invalidate: () => { if (isReadCurrent()) void refreshOnSignal() },
      markReadiness,
      reconcileVerifiedJournal: (revision?: string) => {
        if (!isReadCurrent() || revision && activeRead?.verifiedAtStart.includes(revision)) return
        // A read opened before journal verification may hold a provisional snapshot.
        // Let the serial reader start its replacement only after the old attempt unwinds.
        markReadiness(true)
        void refreshOnSignal()
      },
    }
    desktopAgentRunPollReadRef.current = pollRead
    const startLive = () => startAgentChatWatchedRunLive({
      ledger, catchUp: refreshOnSignal, observe: observeAgentChatWatchedRun(runId, change => {
        if (change.runId === runId && drawsWatchedRun()) requestProjectsActionRefresh?.()
      }),
      onEvents: (events) => {
        lastLiveEventAt = performance.now()
        drawWatchedRunEvents(events)
      },
      onProjectionEvent: pollRead.invalidate,
    })
    // Without a seat, the reads below keep the run current until it gets one.
    let live: ReturnType<typeof startLive> | null = null
    const attach = (seated: boolean) => {
      if (!seated || !drawsWatchedRun()) { live?.stop(); live = null }
      else live ??= startLive()
    }
    const seat = drawsWatchedRun() ? codevalancheRunStreamSeats.claim({ conversationKey: watchedConversationKey, onChange: attach }) : null
    if (seat?.seated()) attach(true)
    else void refresh()
    return () => {
      cancelled = true
      activeRead?.controller.abort()
      window.clearTimeout(safetyReadTimer)
      seat?.release()
      live?.stop()
      if (desktopAgentRunPollReadRef.current === pollRead) desktopAgentRunPollReadRef.current = null // Lot G — G3 (TR-13d)
    }
  }, [
    activeConversationKey,
    agentChatRunActivity.isRunning,
    chat.isRunningAgent,
    desktopAgentProjection?.runId,
    desktopAgentProjection?.status,
    modelAuthorityEpoch,
    modelAuthorityIdentity,
    openingRunKey,
    pendingHandoff,
  ])
  useEffect(() => {
    const pollRead = desktopAgentRunPollReadRef.current
    if (!pollRead) return
    // The shared stream invalidates on reconnect as well as on change. Its
    // payload is only a hint: read this run through its scoped serial reader.
    const notifications = getStateNotificationClient()
    let transportReady = notifications.healthy()
    // The first Ready can also overtake a read started during an outage.
    let replaceReadOnReady = true
    const releaseRunning = notifications.subscribe("running", sources => {
      // A frame carrying both sources needs only the read requested by journal readiness.
      if (!sources?.has("journal-ready")) pollRead.invalidate()
    }, () => {
      const ready = notifications.healthy()
      // Consume readiness inside the serial read so even a previous in-flight
      // read's failure cannot suppress the reconnect invalidation.
      if (ready && !transportReady) {
        pollRead.markReadiness(replaceReadOnReady)
        replaceReadOnReady = true
      }
      transportReady = ready
    })
    const releaseJournal = notifications.subscribe("journal-ready", (_, revision) => {
      // Verification while disconnected already requested a current read.
      if (!transportReady) replaceReadOnReady = false
      pollRead.reconcileVerifiedJournal(revision)
    })
    return () => { releaseJournal(); releaseRunning() }
  }, [activeConversationKey, agentChatRunActivity.isRunning, chat.isRunningAgent,
    desktopAgentProjection?.runId, desktopAgentProjection?.status, modelAuthorityEpoch, modelAuthorityIdentity, openingRunKey, pendingHandoff])
  // F3 follow-up (live #14 fidelity): a turn Claude Code started by itself, in
  // the process it kept for background work, is a run nothing here started.
  // #171: and the background work such a process carried when the app last went away.
  const droppedBackgroundWork = useAgentChatHarnessTurnDiscovery({
    workspaceId: input.selectedWorkspace.id,
    conversationId: input.conversationId,
    conversationKey: activeConversationKey,
    runActive: agentChatRunActivity.isRunning,
    projectionRunId: desktopAgentProjection?.runId ?? null,
    follow: (runId, signal) => {
      const conversationKey = activeConversationKey
      const workspaceId = input.selectedWorkspace.id
      const conversationId = input.conversationId
      const workspaceRoot = resolveCodevalancheDesktopStudioWorkspaceRoot({ id: workspaceId, rootDir: input.selectedWorkspace.rootDir })
      if (!workspaceRoot) return
      const modelAuthorityTicket = captureModelAuthorityTicket()
      const isCurrent = () => !signal.aborted && isModelAuthorityTicketCurrent(modelAuthorityTicket)
        && activeConversationKeyRef.current === conversationKey
      void restoreCodevalancheAgentStudioRun({ runId, signal, isCurrent }).then((result) => {
        if (!isCurrent()) return
        if (!(result.ok || result.quotaCheckpoint || result.quotaPauseRefusal) || result.projection.runId !== runId) return // N28
        writeStoredDesktopAgentRunId(workspaceId, conversationId, workspaceRoot, runId, modelAuthorityTicket.modelAuthorityIdentity)
        setDesktopAgentProjectionForConversation(conversationKey, result.projection)
        if (isAgentChatRunHydrationTerminalStatus(readCodevalancheAgentStudioLifecycleStatus(result.projection))) {
          requestSettledRunRefresh(runId)
          void refreshDesktopAgentRunHistory()
        }
      }).catch(() => undefined)
    },
    refresh: (runId) => {
      requestSettledRunRefresh(runId)
      void refreshDesktopAgentRunHistory()
    },
  })
  // Lot E — E4 (Q103): while a stopped turn is shown without the server's copy
  // -- its run's state says `cancelled`, or this view kept the turn at its own
  // Stop -- the conversation is read again (through the one-refresh-per-run
  // gate) with the run history beside it, right after the Stop and on every
  // return to the conversation; bounded, see agentChatSettledRunTranscriptRead.ts.
  // Lot fidelity F-C: likewise a turn this view kept at its run's end (finished
  // or interrupted) until the server's copy of it is on the page.
  const settledRunTranscriptReaderRef = useRef<AgentChatSettledRunTranscriptReader | null>(null)
  if (!settledRunTranscriptReaderRef.current) {
    settledRunTranscriptReaderRef.current = createAgentChatSettledRunTranscriptReader({
      request: (key) => {
        requestSettledRunRefresh(key)
        void refreshDesktopAgentRunHistory()
      },
    })
  }
  useEffect(() => () => settledRunTranscriptReaderRef.current?.cancel(), [])
  const stoppedTurnRunIdsKey = readAgentChatKeptTurnRunIds(chat.localEntries).join("\u001f")
  useEffect(() => {
    settledRunTranscriptReaderRef.current?.observe({
      conversationKey: activeConversationKey,
      projection: desktopAgentProjection,
      serverEntries: input.conversation?.entries,
      localEntries: chat.localEntries,
    })
  }, [
    activeConversationKey,
    desktopAgentProjection?.runId,
    desktopAgentProjection?.status, desktopAgentProjection?.nativeRunStatus,
    input.conversation?.entries,
    stoppedTurnRunIdsKey,
  ])
  const watchedLedger = watchedRunLedgerRef.current
  const watchedEvents = watchedLedger && ledgerScopeRef.current === observationScopeKey
    && watchedLedger.runId === desktopAgentProjection?.runId ? watchedLedger.events : null
  // The ledger is contiguous from seq 1. Render only evidence covered by the published native head.
  const watchedEventCount = watchedEvents ? Math.min(watchedEvents.length, desktopAgentProjection?.nativeSnapshotSeq ?? watchedEvents.length) : 0
  const watchedRunEvidence = useMemo(() => {
    if (!desktopAgentProjection?.runId || !watchedEvents || watchedEventCount === 0) return null
    const events = watchedEventCount === watchedEvents.length ? watchedEvents : watchedEvents.slice(0, watchedEventCount)
    return readAgentChatWatchedRunEvidence({ runId: desktopAgentProjection.runId, events, projection: desktopAgentProjection })
  }, [desktopAgentProjection, watchedEvents, watchedEventCount])
  return { desktopAgentRunPollReadRef, droppedBackgroundWork, watchedRunEvidence }
}
