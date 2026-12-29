"use client"
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"
import { AgentChatContainer } from "./containers/AgentChatContainer"
import { CodevalancheStudioPaneHeader } from "./CodevalancheStudioPaneChrome"
import { CodevalancheStudioCompanionSuppressedContext } from "./codevalancheStudioCompanionSuppression"
import { CodevalancheStudioDisplayMessageText } from "./CodevalancheStudioFailureText"
import { Button } from "@/components/ui/button"
import { ArrowLeft } from "@/components/ui/icons"
import { ErrorState, LoadingState } from "@/components/ui/screen-states"
import { translateCodevalancheStudio as t, type CodevalancheStudioDisplayMessage } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheWorkspaceAgentLoopRun, CodevalancheWorkspaceConversationReport } from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/schemas/manifest.ts"
import { readNativeRequestRunId } from "@/lib/agent/codevalancheAgentHumanRequestOccurrence.ts"
import { CodevalancheStudioPaneConversationPicker, useCodevalancheStudioPanePickerRows } from "./CodevalancheStudioPaneConversationPicker"
import { CodevalancheConversationOptionsMenu } from "./CodevalancheConversationOptionsMenu"
import type { CodevalancheProjectWorkerOpenRequest } from "./codevalancheStudioProjectWorkerOpenRequest.ts"
import { CodevalancheStudioTeamThreadDetails } from "./CodevalancheStudioTeamThreadDetails"
import { useAppIconBadgeCurrentConversation } from "./CodevalancheAppIconBadge"
import { useCodevalancheStudioAgentWindowCoordinator } from "./CodevalancheStudioAgentWindowCoordinator.tsx"
import { useStudioConversationHistory } from "./containers/useStudioConversationHistory"
import { applyStudioConversationHistoryCompletion, mergeStudioConversationHistoryPage, type StudioSelectedWorkspacePayload } from "./containers/studioConversationResource.ts"
import { readConversationHistoryResponse } from "../../../lib/generated/contracts/workspace-routes/conversation-report.ts"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

type ChatProps = Parameters<typeof AgentChatContainer>[0]
type Props = Pick<ChatProps, "composerDraftStorageSubject" | "workspaces" | "selectedWorkspace" | "previewSession"
  | "workspaceModelPreference" | "intakeReport" | "latestWorkspaceSnapshotId" | "onConversationRunStateChange"
  | "readOnlyReason" | "onOpenCodeReview"> & { target: CodevalancheProjectWorkerOpenRequest; controls: ReactNode; visible?: boolean
  /** SPEC-DECISIONS §4: the header's conversation picker (the Coordinator first, then TASKS order). */
  /** Back to the project panel's list, at the place it was left. */
  onBack?: () => void
  conversations?: CodevalancheWorkspaceConversationSummary[]
  onChooseConversation?: (conversationId: string) => void
  /** The Coordinator is open in the main pane beside this one, so the picker leaves it out. */
  coordinatorShownBeside?: boolean
  /**
   * Execuție 36 (Neon Coordonator 10): the window's latest review as this task may show it, given its
   * conversation and its runs (`codevalancheStudioPaneLatestReview`): its own, or none. Never another agent's.
   */
  latestReview?: (conversationId: string, history: readonly { id: string }[]) => { compare: ChatProps["latestReviewCompare"]; runId: string | null } }

// The existing history merger reads only this conversation address and report.
function historyPayload(target: CodevalancheProjectWorkerOpenRequest, report: CodevalancheWorkspaceConversationReport): StudioSelectedWorkspacePayload {
  return { workspace: { id: target.workspaceId }, selectedConversationId: target.conversationId, conversationReport: report } as StudioSelectedWorkspacePayload
}

type LoadedWorkerReport = {
  key: string
  report: CodevalancheWorkspaceConversationReport
  history: CodevalancheWorkspaceAgentLoopRun[]
}

const MAX_CACHED_WORKER_REPORTS = 16
const workerReportCache = new Map<string, LoadedWorkerReport>()

function readCachedWorkerReport(key: string): LoadedWorkerReport | null {
  const entry = workerReportCache.get(key)
  if (!entry) return null
  // Refresh LRU recency.
  workerReportCache.delete(key)
  workerReportCache.set(key, entry)
  return entry
}

function writeCachedWorkerReport(entry: LoadedWorkerReport): void {
  workerReportCache.delete(entry.key)
  workerReportCache.set(entry.key, entry)
  while (workerReportCache.size > MAX_CACHED_WORKER_REPORTS) {
    const oldestKey = workerReportCache.keys().next().value
    if (oldestKey === undefined) break
    workerReportCache.delete(oldestKey)
  }
}

/** An existing task's own report, composer and runtime. No side-chat creation or inherited model. */
export function CodevalancheStudioProjectWorkerPanel(input: Props) {
  const { target } = input
  const key = JSON.stringify([target.tenantId, target.userId, target.workspaceId, target.conversationId])
  const [loaded, setLoaded] = useState<LoadedWorkerReport | null>(() => readCachedWorkerReport(key))
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null)
  const [composerFailure, setComposerFailure] = useState<{ key: string; message: CodevalancheStudioDisplayMessage } | null>(null)
  const error = failure?.key === key ? failure.message : null
  const composerError = composerFailure?.key === key ? composerFailure.message : null
  const setComposerError = (message: CodevalancheStudioDisplayMessage | null) => setComposerFailure(message === null ? null : { key, message })
  const [revision, setRevision] = useState(0)
  const refresh = useCallback(() => setRevision(value => value + 1), [])
  // The coordinator's task list as both of its windows have it: its chat's surface, or the agent window's light one.
  const coordinator = useCodevalancheStudioAgentWindowCoordinator()
  const task = coordinator?.workspaceId === target.workspaceId && coordinator.conversationId === target.coordinatorConversationId
    && input.composerDraftStorageSubject?.tenantId === target.tenantId && input.composerDraftStorageSubject?.userId === target.userId
    ? coordinator.overview?.tasks?.find(task => task.conversationId === target.conversationId) : null
  // The shared native Attention view already follows this worker. Progress updates
  // also advance its revision; only lifecycle changes and settled revisions read a report.
  const externalConversationRevision = task ? JSON.stringify([task.assignmentId, task.state, task.nativeWorking,
    task.nativeWorking ? null : task.taskRevision ?? task.assignmentRevision]) : null
  const cached = loaded?.key === key ? loaded : readCachedWorkerReport(key)
  const observedRevision = useRef<{ key: string; revision: string } | null>(null)
  useEffect(() => {
    if (externalConversationRevision === null) return
    const previous = observedRevision.current
    observedRevision.current = { key, revision: externalConversationRevision }
    if (previous?.key === key ? previous.revision !== externalConversationRevision : cached?.key === key) refresh()
  }, [key, externalConversationRevision, cached?.key, refresh])
  useAppIconBadgeCurrentConversation(input.visible === false ? null : target.workspaceId, input.visible === false ? null : target.conversationId, "project-worker")
  const runState = useRef<{ key: string; state: string } | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    let current = true
    setFailure(null); setComposerFailure(null)
    const warm = readCachedWorkerReport(key)
    if (warm) setLoaded(previous => (previous?.key === key ? previous : warm))
    void requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche/workspaces/:param/conversations/:param/report", target.workspaceId, target.conversationId),
      { cache: "no-store", credentials: "same-origin", signal: controller.signal })
      .then(async response => {
        const payload = readConversationHistoryResponse(response.ok, await response.json(), target, "worker")
        if (!payload.ok) throw Error("unavailable")
        if (payload.damaged && current && !controller.signal.aborted) setFailure({ key, message: t("studio.sideChat.loadFailed") })
        if (current && !controller.signal.aborted) setLoaded(previous => {
          const prior = previous?.key === key ? previous : readCachedWorkerReport(key)
          const fresh = historyPayload(target, payload.report)
          const completed = prior ? { workspaceId: target.workspaceId, conversationId: target.conversationId,
            slice: { selectedConversationId: target.conversationId, selectedConversationArchived: false, startProvenance: null,
              conversationReport: prior.report, agentLoopHistory: prior.history } } : null
          const report = applyStudioConversationHistoryCompletion(fresh, completed)!.conversationReport
          const next: LoadedWorkerReport = { key, report, history: payload.agentLoopHistory }
          if (!payload.damaged) writeCachedWorkerReport(next)
          return next
        })
      }).catch(() => { if (current && !controller.signal.aborted) setFailure({ key, message: t("studio.sideChat.loadFailed") }) })
    return () => { current = false; controller.abort() }
  }, [key, revision, target.workspaceId, target.conversationId])
  const own = cached
  const oldest = own?.report.entries[0]
  const history = useStudioConversationHistory({ workspaceId: target.workspaceId, conversationId: target.conversationId,
    entriesShown: own?.report.entries.length ?? 0, entryTotal: own?.report.entryTotal ?? null,
    oldestEntryId: oldest?.id ?? null, oldestEntryCreatedAt: oldest?.createdAt ?? null,
    onPage: answer => setLoaded(previous => {
      const prior = previous?.key === key ? previous : readCachedWorkerReport(key)
      if (!prior) return previous
      const merged = mergeStudioConversationHistoryPage(historyPayload(target, prior.report), answer)
      if (!merged) return prior
      const next: LoadedWorkerReport = { ...prior, report: merged.conversationReport }
      writeCachedWorkerReport(next)
      return next
    }) })
  // SPEC-DECISIONS §4: the picker's rows and each one's state, from what the app already reads.
  const { rows: pickerRows, stateOf } = useCodevalancheStudioPanePickerRows({ workspaceId: target.workspaceId,
    coordinatorId: target.coordinatorConversationId, conversations: input.conversations, enabled: !!input.onChooseConversation,
    coordinatorShownBeside: input.coordinatorShownBeside })
  const [menuOpen, setMenuOpen] = useState(false)
  // F01: Escape goes back to the list, last of all: whatever inside has its own Escape (Stop, a menu, a recording, the
  // maximized pane) marked it handled before it got here. In another field it is that field's, as it always was.
  const panel = useRef<HTMLDivElement>(null), back = useRef(input.onBack)
  back.current = input.visible === false ? undefined : input.onBack
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const from = event.target
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
        || !back.current || !(from instanceof HTMLElement) || !panel.current?.contains(from)) return
      const field = from.closest("input, textarea, select, [contenteditable]")
      if (field && !field.closest('[data-testid="codevalanche-composer-editor-row"]') || from.closest('[role="dialog"], [role="menu"], [role="listbox"]')) return
      event.preventDefault()
      back.current()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [])
  const review = own && input.latestReview ? input.latestReview(target.conversationId, own.history) : { compare: null, runId: null }
  const menuConversation = input.conversations?.find(row => row.id === target.conversationId) ?? null
  // The target captured the old name when the pane opened. Routing stays on its id.
  const title = menuConversation?.title?.trim() || task?.title?.trim() || target.title
  return <div ref={panel} data-testid="project-worker-panel" inert={input.readOnlyReason ? true : undefined} className="flex min-h-0 flex-1 flex-col overflow-hidden">
    <CodevalancheStudioPaneHeader controls={input.controls}>{input.onBack ? <Button type="button" variant="ghost" size="icon-sm" data-testid="project-worker-back"
      aria-label={t("studio.coordinator.team.back")} title={t("studio.coordinator.team.back")} onClick={input.onBack}><ArrowLeft aria-hidden className="size-4 rtl:-scale-x-100" /></Button> : null}{input.onChooseConversation ? <CodevalancheStudioPaneConversationPicker
      title={title} currentId={target.conversationId} rows={pickerRows} stateOf={stateOf} onChoose={input.onChooseConversation}
      menuOpen={menuOpen} menu={menuConversation && input.selectedWorkspace ? <CodevalancheConversationOptionsMenu workspaceId={target.workspaceId}
        workspace={input.selectedWorkspace as CodevalancheWorkspaceSummary} conversations={input.conversations ?? []} conversation={menuConversation}
        isActive stillWorking={stateOf(menuConversation.id) === "working"} onOpenChange={setMenuOpen} align="start" triggerLabel={t("studio.componentCopy.conversationOptions", { title: menuConversation.title })}
        triggerClassName="size-[var(--cv-control-sm)] rounded-md text-[var(--cv-fg-muted)] ui-hover-surface" /> : null} />
      : <h2 className="min-w-0 truncate px-2 text-platform-label" title={title}>{title}</h2>}</CodevalancheStudioPaneHeader>
    <CodevalancheStudioTeamThreadDetails conversationId={target.conversationId} task={task} />
    {error ? <ErrorState presentation="panel" message={error} retryLabel={t("studio.core.tryAgain")} onRetry={refresh} /> : null}
    {composerError ? <p role="alert" className="px-3 py-2 text-platform-caption"><CodevalancheStudioDisplayMessageText message={composerError} /></p> : null}
    {!own ? !error ? <LoadingState label={t("studio.core.loadingChatHistory")} className="flex-1 p-4" /> : null
      : <CodevalancheStudioCompanionSuppressedContext.Provider value><AgentChatContainer
        key={key} composerDraftStorageSubject={input.composerDraftStorageSubject} workspaces={input.workspaces}
        selectedWorkspace={input.selectedWorkspace} previewSession={input.previewSession} workspaceModelPreference={input.workspaceModelPreference}
        selectedPath={null} conversationId={target.conversationId} intakeReport={input.intakeReport}
        readOnlyReason={input.readOnlyReason}
        requestedNativeRunId={input.readOnlyReason ? null : readNativeRequestRunId(target.requestEventRef)}
        historyIncomplete={history.status === "incomplete"} historyOlderRemaining={history.olderRemaining}
        historyLoading={history.status === "loading"} onRetryHistory={history.retry}
        onRequestOlderHistory={history.requestOlder} onRequestWholeHistory={history.requestWhole}
        conversation={own.report} agentLoopHistory={own.history} activityLedger={null}
        preserveConversationModelChoice
        externalConversationRevision={externalConversationRevision}
        latestReviewCompare={review.compare} latestReviewRunId={review.runId} onOpenCodeReview={input.onOpenCodeReview}
        latestWorkspaceSnapshotId={input.latestWorkspaceSnapshotId}
        setError={setComposerError} onProjectsActionChanged={refresh} onProjectsAttentionMaterialized={refresh}
        onConversationRunStateChange={(conversationId, state) => {
          const previous = runState.current?.key === key ? runState.current.state : null
          runState.current = { key, state }
          input.onConversationRunStateChange?.(conversationId, state)
          if (previous === "running" && state !== "running") refresh()
        }}
      >{() => null}</AgentChatContainer></CodevalancheStudioCompanionSuppressedContext.Provider>}
  </div>
}
