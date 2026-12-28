import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { cancelCodevalancheAgentStudioRun, fetchCodevalancheAgentStudioRunHistory } from "@/lib/agent/codevalancheAgentStudioClient"
import { resolveCodevalancheDesktopStudioWorkspaceRoot } from "@/lib/desktop/codevalancheDesktopStudioWorkspace"
import {
  normalizeCodevalancheAgentStudioWorkspaceRoot, resolveCodevalancheAgentStudioWorkspaceRootFromRef,
} from "../../../../lib/agent/codevalancheAgentStudioProjection.ts"
import type { CodevalancheAgentStudioProjection, CodevalancheAgentStudioRunHistoryItem } from "@/lib/agent/codevalancheAgentStudioProjection"
import { historyPolicy } from "../../../../lib/agent/codevalancheProtocolReads.ts"
import { mergePublishedRunHistoryItem, mergeRunHistoryRead } from "../../../../lib/agent/codevalancheAgentStudioHistoryMerge.ts"
import { holdCodevalancheAgentStudioEngineVerdict } from "../../../../lib/agent/codevalancheAgentStudioEngineVerdict.ts"
import type { StudioAction, StudioChatState } from "@/app/studio/_state/studioReducer"
import { translateCodevalancheStudio as studioT, type CodevalancheStudioDisplayMessage } from "@/lib/localization/codevalancheStudioLocalization"
import { isCodevalancheContextOccupancyInvalidated, keepReportedContextWindow } from "../contextWindowUsage"
import { acceptCodevalancheAgentRunStepsEngineState } from "../codevalancheAgentRunStepsStore"
import {
  buildStudioConversationAuthorityProjectionKey,
  selectStudioConversationOwnedValue,
  updateStudioConversationOwnedValue,
  useStudioConversationOwnedRecord,
} from "./studioConversationProjectionState"
import { isCodevalancheDesktopAgentRunAuthorityCurrent } from "./codevalancheDesktopAgentRunAuthority"
import {
  cancelCodevalancheDesktopAgentRun,
  type CodevalancheDesktopAgentRunCancelOutcome,
} from "./agentChatDesktopRunCancel"

const EMPTY_RUN_HISTORY: readonly CodevalancheAgentStudioRunHistoryItem[] = []

/** Presentation state for native harness runs; only explicit cancellation mutates a run. */
export function useCodevalancheDesktopAgentRunActions(input: {
  workspace: { id: string; rootDir?: string | null }
  conversationId: string
  conversationKey: string
  modelAuthorityIdentity: string
  externalConversationRevision?: string | null
  coordinatorWorkerKey?: string | null
  setError: (message: CodevalancheStudioDisplayMessage | null) => void
  setStudioFeedbackToast: (toast: { kind: "success" | "error"; message: string }) => void
  getActiveConversationKey: () => string
  dispatchChatActionForConversation: (conversationKey: string, action: StudioAction) => void
  getConversationChatState: (conversationKey: string) => StudioChatState
  onDesktopAgentDiffApplied?: (input: { runId: string | null; projection: CodevalancheAgentStudioProjection }) => Promise<void> | void
}) {
  const latestIdentityRef = useRef(input.modelAuthorityIdentity)
  latestIdentityRef.current = input.modelAuthorityIdentity
  const isCurrent = (identity: string) => isCodevalancheDesktopAgentRunAuthorityCurrent(identity, latestIdentityRef.current)

  type ContextOccupancySnapshot = {
    occupancy: NonNullable<CodevalancheAgentStudioProjection["contextOccupancy"]>
    status: "live" | "completed"
    // The meter may keep an older reading. Only its own run can offer a Claude continuation.
    runId: string | null
  }
  const authorityKey = buildStudioConversationAuthorityProjectionKey(input.conversationKey, input.modelAuthorityIdentity)
  const workspaceRoot = resolveCodevalancheDesktopStudioWorkspaceRoot(input.workspace)
  const historyAuthorityKey = JSON.stringify([input.workspace.id, workspaceRoot, input.modelAuthorityIdentity])
  const historyScopeRef = useRef<{
    key: string
    historyAuthorityKey: string
    conversationId: string
    foreignRuns?: ReadonlySet<string>
  }>({ key: authorityKey, historyAuthorityKey, conversationId: input.conversationId })
  if (historyScopeRef.current.key !== authorityKey || historyScopeRef.current.historyAuthorityKey !== historyAuthorityKey
    || historyScopeRef.current.conversationId !== input.conversationId) {
    historyScopeRef.current = { key: authorityKey, historyAuthorityKey, conversationId: input.conversationId }
  }
  const historyScope = historyScopeRef.current
  const historyRequestRef = useRef<{
    scope: typeof historyScope
    promise: Promise<void>
    refreshRequested: boolean
    publishedDuringRead: Set<string>
  } | null>(null)
  // Both records are written for EVERY run in the workspace but read only under
  // `authorityKey`, so they are held outside React state for the keys nothing is
  // reading -- see `useStudioConversationOwnedRecord`.
  const projectionRecord = useStudioConversationOwnedRecord<CodevalancheAgentStudioProjection>(authorityKey)
  const occupancyRecord = useStudioConversationOwnedRecord<ContextOccupancySnapshot>(authorityKey)
  const desktopAgentProjection = projectionRecord.value
  const desktopAgentContextOccupancy = occupancyRecord.value
  const readProjection = projectionRecord.read
  const readDesktopAgentProjection = useCallback((conversationKey = input.conversationKey) => (
    readProjection(buildStudioConversationAuthorityProjectionKey(conversationKey, input.modelAuthorityIdentity))
  ), [input.conversationKey, input.modelAuthorityIdentity, readProjection])
  const writeProjection = projectionRecord.write
  const readOccupancy = occupancyRecord.read
  const writeOccupancy = occupancyRecord.write
  const writeReportedOccupancy = useCallback((
    key: string, occupancy: ContextOccupancySnapshot["occupancy"], status: ContextOccupancySnapshot["status"], runId: string | null,
  ) => {
    const previous = readOccupancy(key)?.occupancy ?? null
    writeOccupancy(key, { occupancy: keepReportedContextWindow(occupancy, previous) ?? occupancy, status, runId })
  }, [readOccupancy, writeOccupancy])
  const setDesktopAgentProjectionForConversation = useCallback((conversationKey: string, incoming: CodevalancheAgentStudioProjection | null) => {
    const key = buildStudioConversationAuthorityProjectionKey(conversationKey, input.modelAuthorityIdentity)
    // P09: a late or older answer never takes the window off the engine's verdict.
    const projection = holdCodevalancheAgentStudioEngineVerdict(readProjection(key), incoming)
    writeProjection(key, projection)
    // P09 P7: the run's live steps close, stop and reopen from the engine's state the window now shows.
    acceptCodevalancheAgentRunStepsEngineState(projection)
    if (isCodevalancheContextOccupancyInvalidated(projection)) {
      // Native compaction changed the retained context. A previous reading is
      // no longer evidence; absent fresh native usage, the meter is unknown.
      writeOccupancy(key, null)
    } else if (projection?.contextOccupancy) {
      writeReportedOccupancy(key, projection.contextOccupancy, "completed", projection.runId)
    }
  }, [input.modelAuthorityIdentity, readProjection, writeProjection, writeOccupancy, writeReportedOccupancy])
  const setLiveContextOccupancyForConversation = useCallback((
    conversationKey: string,
    occupancy: CodevalancheAgentStudioProjection["contextOccupancy"],
  ) => {
    if (!occupancy) return
    const key = buildStudioConversationAuthorityProjectionKey(conversationKey, input.modelAuthorityIdentity)
    writeReportedOccupancy(key, occupancy, "live", null)
  }, [input.modelAuthorityIdentity, writeReportedOccupancy])
  // L7: a finished run's reading read only for the meter. It fills an empty meter and never replaces a reading
  // a live or restored run wrote meanwhile.
  const setSettledContextOccupancyForConversation = useCallback((
    conversationKey: string,
    occupancy: CodevalancheAgentStudioProjection["contextOccupancy"],
    runId: string,
  ) => {
    if (!occupancy) return
    const key = buildStudioConversationAuthorityProjectionKey(conversationKey, input.modelAuthorityIdentity)
    if (readOccupancy(key)) return
    writeOccupancy(key, { occupancy, status: "completed", runId })
  }, [input.modelAuthorityIdentity, readOccupancy, writeOccupancy])
  const setDesktopAgentProjection = useCallback((projection: CodevalancheAgentStudioProjection | null) => {
    setDesktopAgentProjectionForConversation(input.conversationKey, projection)
  }, [input.conversationKey, setDesktopAgentProjectionForConversation])

  const [histories, setHistories] = useState<Record<string, CodevalancheAgentStudioRunHistoryItem[]>>({})
  const workspaceHistory = selectStudioConversationOwnedValue(histories, historyAuthorityKey) ?? EMPTY_RUN_HISTORY
  const desktopAgentRunHistory = useMemo(() =>
    workspaceHistory.filter(row => row.conversationId === input.conversationId),
  [workspaceHistory, input.conversationId])

  const publishDesktopAgentRunHistoryItem = useCallback((item: CodevalancheAgentStudioRunHistoryItem) => {
    if (!isCodevalancheDesktopAgentRunAuthorityCurrent(input.modelAuthorityIdentity, latestIdentityRef.current)
      || (item.workspaceId && item.workspaceId !== input.workspace.id)) return
    const row = item.conversationId?.trim() ? item : { ...item, conversationId: input.conversationId }
    const refresh = historyRequestRef.current
    if (refresh?.scope.historyAuthorityKey === historyAuthorityKey && refresh.scope.conversationId === row.conversationId) {
      refresh.publishedDuringRead.add(row.runId)
    }
    setHistories((current) => {
      const previous = selectStudioConversationOwnedValue(current, historyAuthorityKey) ?? EMPTY_RUN_HISTORY
      const next = mergePublishedRunHistoryItem(previous, row)
      return next ? updateStudioConversationOwnedValue(current, historyAuthorityKey, next) : current
    })
  }, [historyAuthorityKey, input.modelAuthorityIdentity, input.workspace.id, input.conversationId])

  const resetProjections = projectionRecord.reset
  const resetOccupancies = occupancyRecord.reset
  useEffect(() => {
    resetProjections()
    resetOccupancies()
    setHistories({})
  }, [input.workspace.id, resetProjections, resetOccupancies])

  const warnedHistoryScope = useRef<typeof historyScope | null>(null)
  async function refreshDesktopAgentRunHistoryInScope() {
    if (historyScopeRef.current !== historyScope) return
    if (historyRequestRef.current?.scope === historyScope) {
      historyRequestRef.current.refreshRequested = true
      return historyRequestRef.current.promise
    }
    const identity = input.modelAuthorityIdentity
    if (!workspaceRoot) return
    const refresh = { scope: historyScope, promise: Promise.resolve(), refreshRequested: false, publishedDuringRead: new Set<string>() }
    historyRequestRef.current = refresh
    const request = (async () => {
      do {
        refresh.refreshRequested = false
        const publishedDuringRead = new Set<string>()
        refresh.publishedDuringRead = publishedDuringRead
        const response = await fetchCodevalancheAgentStudioRunHistory({ workspaceRoot })
        if (historyScopeRef.current !== historyScope || !isCurrent(identity)) return
        // Two projects can share a folder: a run that names the other one is not this project's, and nothing is missing.
        const own = response.runs.filter(row => !row.workspaceId || row.workspaceId === input.workspace.id)
        // A row from another folder, or an ambiguous one, cannot prove that a run disappeared from this workspace.
        const root = normalizeCodevalancheAgentStudioWorkspaceRoot(workspaceRoot)
        const seen = new Set<string>()
        const repeated = new Set<string>()
        const key = (row: CodevalancheAgentStudioRunHistoryItem) => JSON.stringify([row.conversationId || input.conversationId, row.runId])
        const foreignRuns = new Set(response.runs
          .filter(row => row.workspaceId && row.workspaceId !== input.workspace.id)
          .map(key))
        const scoped = own.filter(row => {
          // A missing workspace cannot reclaim a run just rejected for this visit.
          if (!row.workspaceId && (foreignRuns.has(key(row)) || historyScope.foreignRuns?.has(key(row)))) {
            foreignRuns.add(key(row))
            return false
          }
          const ref = resolveCodevalancheAgentStudioWorkspaceRootFromRef(row.workspaceRootRef ?? null)
          if (row.workspaceRoot && normalizeCodevalancheAgentStudioWorkspaceRoot(row.workspaceRoot) !== root) return false
          if (ref && normalizeCodevalancheAgentStudioWorkspaceRoot(ref) !== root) return false
          const id = key(row)
          if (seen.has(id)) repeated.add(id)
          seen.add(id)
          return true
        })
        if (response.ok) historyScope.foreignRuns = foreignRuns
        const rows = repeated.size ? scoped.filter(row => !repeated.has(key(row))) : scoped
        const result = rows.length === own.length ? response : { ok: false, runs: rows, error: historyPolicy.errors[1] }
        if (result.ok) warnedHistoryScope.current = null
        else if (result.error === historyPolicy.errors[1] && warnedHistoryScope.current !== historyScope) {
          warnedHistoryScope.current = historyScope
          input.setStudioFeedbackToast({ kind: "error", message: studioT("studio.handoff.historyFailed") })
        }
        if (result.ok || result.runs.length) setHistories(current => {
          const previous = selectStudioConversationOwnedValue(current, historyAuthorityKey) ?? EMPTY_RUN_HISTORY
          const next = mergeRunHistoryRead(previous, rows, publishedDuringRead, input.conversationId, result.ok)
          return updateStudioConversationOwnedValue(current, historyAuthorityKey, next)
        })
        // Coalesce overlapping explicit actions into one trailing read. A run
        // can complete while the first response still describes its start.
      } while (refresh.refreshRequested)
    })()
    refresh.promise = request
    try {
      await request
    } finally {
      if (historyRequestRef.current?.promise === request) historyRequestRef.current = null
    }
  }
  // Lot D — D3 (Q75): the history is always re-read for the conversation on
  // screen NOW. A run keeps the function of the render that started it, and
  // the first turn of a New task is started from the New task page: when it
  // ended, that render's scope was no longer current, the call returned before
  // reading anything, and the turn's "Worked for … · N steps" line (which needs
  // the run in this history) stayed missing until the conversation was opened
  // again. The current conversation starts a read of the shared workspace
  // history. A late response from an earlier visit is discarded.
  const refreshDesktopAgentRunHistoryInScopeRef = useRef(refreshDesktopAgentRunHistoryInScope)
  refreshDesktopAgentRunHistoryInScopeRef.current = refreshDesktopAgentRunHistoryInScope
  const refreshDesktopAgentRunHistory = useCallback(
    () => refreshDesktopAgentRunHistoryInScopeRef.current(),
    [],
  )

  const { externalConversationRevision, coordinatorWorkerKey } = input
  const externalConversationRevisionRef = useRef(externalConversationRevision)
  useEffect(() => {
    if (externalConversationRevision == null) return
    const previous = externalConversationRevisionRef.current
    externalConversationRevisionRef.current = externalConversationRevision
    if (previous !== externalConversationRevision) void refreshDesktopAgentRunHistory()
  }, [externalConversationRevision, refreshDesktopAgentRunHistory])
  // 1.1.73.4: an agent window open while the Coordinator starts its turn reads
  // its runs again, so the live turn (text and Stop) shows at once.
  const coordinatorWorkerKeyRef = useRef(coordinatorWorkerKey)
  useEffect(() => {
    const previous = coordinatorWorkerKeyRef.current
    coordinatorWorkerKeyRef.current = coordinatorWorkerKey
    if (coordinatorWorkerKey != null && previous !== coordinatorWorkerKey) void refreshDesktopAgentRunHistory()
  }, [coordinatorWorkerKey, refreshDesktopAgentRunHistory])

  /**
   * Cancel the desktop run and REPORT what the server said (Lot D6, 18.1).
   *
   * The body moved to `agentChatDesktopRunCancel.ts` so the goal controller can
   * await a typed confirmed/pending/failed outcome instead of a `void` that
   * swallowed a refusal.
   */
  async function handleCancelDesktopAgentRun(target?: {
    projection: CodevalancheAgentStudioProjection
    /** The page lists this run but has not read it yet, so it shows another one or none. */
    unread?: boolean
    conversationKey: string
    isAuthorityCurrent: () => boolean
    fetchImpl: typeof fetch
    setError: typeof input.setError
  }): Promise<CodevalancheDesktopAgentRunCancelOutcome> {
    const identity = input.modelAuthorityIdentity
    const conversationKey = target?.conversationKey ?? input.getActiveConversationKey()
    const projection = target?.projection ?? desktopAgentProjection
    const hasAuthority = target?.isAuthorityCurrent ?? (() => isCurrent(identity))
    const isAuthorityCurrent = () => hasAuthority()
      && (target?.unread || readDesktopAgentProjection(conversationKey)?.runId === projection?.runId)
    if (!projection || !isAuthorityCurrent()) return { status: "not_required" }
    return cancelCodevalancheDesktopAgentRun({
      projection,
      conversationKey,
      isAuthorityCurrent,
      readRunningElapsedMs: () => input.getConversationChatState(conversationKey).runningElapsedMs,
      cancelRun: (projection) => cancelCodevalancheAgentStudioRun({ projection, fetchImpl: target?.fetchImpl }),
      setDesktopAgentProjection: target
        // A refusal hands back the run as it was given: for an unread run that is not something to show.
        ? next => { if (!target.unread || next !== projection) setDesktopAgentProjectionForConversation(conversationKey, next) }
        : setDesktopAgentProjection,
      refreshRunHistory: () => { void refreshDesktopAgentRunHistory() },
      setError: target?.setError ?? input.setError,
      dispatchChatActionForConversation: input.dispatchChatActionForConversation,
    })
  }

  return {
    desktopAgentProjection,
    readDesktopAgentProjection,
    desktopAgentContextOccupancy,
    setDesktopAgentProjection,
    setDesktopAgentProjectionForConversation,
    setLiveContextOccupancyForConversation,
    setSettledContextOccupancyForConversation,
    desktopAgentRevertState: null,
    desktopAgentRunHistory,
    publishDesktopAgentRunHistoryItem,
    refreshDesktopAgentRunHistory,
    handleCancelDesktopAgentRun,
  }
}
