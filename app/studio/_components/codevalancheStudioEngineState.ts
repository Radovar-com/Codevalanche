import type { CodevalancheAgentRunStepFold, CodevalancheAgentRunStepsSnapshot } from "@/lib/agent/codevalancheAgentRunSteps"
import type { CodevalancheAgentRunStatus } from "../../../lib/agent/codevalancheAgentWireTypes.ts"
import type { CodevalancheAgentSubagentSummary, CodevalancheAgentSubagentTranscript, CodevalancheAgentSubagentTranscriptFold } from "@/lib/agent/codevalancheAgentSubagentTranscripts"
import type { CodevalancheRunningWorkItem, CodevalancheRunningWorkObservationFrame } from "@/lib/agent/codevalancheAgentRunningWork.ts"
import type { WorkspaceCoordinatorSummaryHint } from "@/lib/codevalanche/workspace/workspaceCoordinatorSummary.ts"
import { subscribeToCodevalancheSessionScope } from "../../../lib/codevalanche/session/codevalancheSessionStore.ts"
import { notificationSessionScope } from "../../../lib/desktop/notifications/notificationStateRead.ts"
import type { ProjectsAttentionDiscovery, ProjectsAttentionView } from "../../../lib/projects/codevalancheProjectsAttentionView.ts"
import type { ProjectsLibraryView, ProjectsOverviewView } from "../../../lib/projects/codevalancheProjectsView.ts"
import type { createCodevalancheStudioProjectsAttentionStore } from "./codevalancheStudioProjectsAttentionStore.ts"
import type { CodevalancheRunningWorkClock } from "./codevalancheRunningWorkPresentation.ts"

type StepsAvailability = "idle" | "loading" | "loaded" | "error"
type SubagentAvailability = StepsAvailability | "missing"

export type CodevalancheAgentRunStepsView = {
  snapshot: CodevalancheAgentRunStepsSnapshot | null
  nativeSettlement: CodevalancheAgentRunStepsSnapshot | null
  source: "live" | "fetched" | null
  loadState: StepsAvailability
}

export type CodevalancheSubagentTranscriptView = {
  transcript: CodevalancheAgentSubagentTranscript | null
  source: "live" | "fetched" | null
  loadState: SubagentAvailability
}

export const EMPTY_STUDIO_RUN_STEPS: CodevalancheAgentRunStepsView = Object.freeze({ snapshot: null, nativeSettlement: null, source: null, loadState: "idle" })
export const EMPTY_STUDIO_SUBAGENTS: ReadonlyMap<string, CodevalancheAgentSubagentSummary> = new Map()

export type CodevalancheRunningWorkSnapshotState = {
  items: CodevalancheRunningWorkItem[]
  cursor?: RunningWorkObservationCursor
  clock: CodevalancheRunningWorkClock
  /** False until the first answer lands, so a surface can say "loading". */
  loaded: boolean
  error: string | null
  coordinatorSummaryHint?: WorkspaceCoordinatorSummaryHint | null
  sessionScope: string | null
}

export const EMPTY_STUDIO_RUNNING_WORK: CodevalancheRunningWorkSnapshotState = {
  items: [], clock: { serverNowMs: 0, fetchedAtClientMs: 0 }, loaded: false, error: null, sessionScope: null,
}

type RunningWorkObservationCursor = Readonly<{
  epoch: string
  seq: number
}>

type RunningWorkObservationAttachment = {
  phase: "initial" | "observing" | "resync"
}

function uniqueRunningWorkRows(rows: readonly CodevalancheRunningWorkItem[]) {
  const ids = new Set(rows.map(row => row.runId))
  return ids.size === rows.length && !ids.has("")
}

function applyRunningWorkDelta(
  items: CodevalancheRunningWorkItem[],
  delta: Extract<CodevalancheRunningWorkObservationFrame, { kind: "delta" }>,
) {
  if (!uniqueRunningWorkRows(delta.changed) || new Set(delta.deleted).size !== delta.deleted.length) return null
  if (!delta.changed.length && !delta.deleted.length && !delta.runOrder) return items

  const byId = new Map(items.map(item => [item.runId, item]))
  const removed = new Set(delta.deleted)
  for (const id of removed) {
    if (!byId.delete(id)) return null
  }
  for (const row of delta.changed) {
    if (removed.has(row.runId)) return null
    byId.set(row.runId, row)
  }
  if (!delta.runOrder) return [...byId.values()]
  if (delta.runOrder.length !== byId.size || new Set(delta.runOrder).size !== byId.size) return null
  const ordered: CodevalancheRunningWorkItem[] = []
  for (const id of delta.runOrder) {
    const row = byId.get(id)
    if (!row) return null
    ordered.push(row)
  }
  return ordered
}

type Fetched<Value> = { value: Value | null; loadState: SubagentAvailability; inFlight: Promise<void> | null }
type StudioEngineSubagents = {
  fold: CodevalancheAgentSubagentTranscriptFold | null
  transcripts: Map<string, Fetched<CodevalancheAgentSubagentTranscript>>
  summaries: Fetched<readonly CodevalancheAgentSubagentSummary[]> & { requestedAt: number | null; readWhileLive: boolean }
  views: Map<string, { key: string; view: CodevalancheSubagentTranscriptView }>
  summaryView: {
    live: readonly CodevalancheAgentSubagentSummary[] | null
    fetched: readonly CodevalancheAgentSubagentSummary[] | null
    map: ReadonlyMap<string, CodevalancheAgentSubagentSummary>
  }
}

export type StudioEngineRun = {
  runId: string
  workspaceId: string | null
  streamScope?: { conversationKey: string; sessionScope: string }
  settledAt?: string
  fold: CodevalancheAgentRunStepFold | null
  /** P09 P7: the engine's latest state of the run, handed to its live fold (also one made later). */
  engineRunState?: { status: CodevalancheAgentRunStatus; finishedAt: string | null }
  /** The conversation whose stream showed the run: told when the engine settles it. */
  conversationKey?: string
  fetched: CodevalancheAgentRunStepsSnapshot | null
  preferFetched: boolean
  loadState: StepsAvailability
  inFlight: Promise<void> | null
  view: CodevalancheAgentRunStepsView
  viewKey: string
  subagents: StudioEngineSubagents | null
  listeners: Set<() => void>
  notifyTimer: ReturnType<typeof setTimeout> | null
}

const MAX_REMEMBERED_RUNS = 48
const MAX_RUNS_WITH_SUBAGENTS = 8
const LIVE_NOTIFY_INTERVAL_MS = 150
type StudioEngineProjectStore = ReturnType<typeof createCodevalancheStudioProjectsAttentionStore>
export type StudioProjectsAttentionState = Readonly<{
  phase: "loading" | "ready" | "stale" | "denied"
  view: ProjectsAttentionView | null
}>
export type StudioProjectsPanelSnapshot = {
  phase: "loading" | "ready" | "error" | "denied"
  overview: ProjectsOverviewView | null
  library: ProjectsLibraryView | null
  /** When the shown view was read. */
  readAtMs?: number
  /** The last re-read failed: the view shown is the one of `readAtMs`. */
  refreshFailed?: true
}
export type StudioEngineProjectDisplay = {
  attention: StudioProjectsAttentionState
  overview: StudioProjectsPanelSnapshot | null
  library: StudioProjectsPanelSnapshot | null
}
export const EMPTY_STUDIO_PROJECTS_ATTENTION: StudioProjectsAttentionState = Object.freeze({ phase: "loading", view: null })

export function createStudioEngineProjectDisplay(): StudioEngineProjectDisplay {
  return { attention: EMPTY_STUDIO_PROJECTS_ATTENTION, overview: null, library: null }
}

type StudioEngineProject = {
  descriptor: ProjectsAttentionDiscovery
  display: StudioEngineProjectDisplay
  store: StudioEngineProjectStore
  overviewOrder: number
}
export type StudioWorkspaceBranchLabels = import("./codevalancheStudioEnvironmentPickerModel").EnvironmentCheckouts & {
  current: string | null
}
export type StudioWorkspaceBranchesDisplay = { view: StudioWorkspaceBranchLabels | null }
type StudioWorkspaceBranchesReader = {
  getSnapshot(): StudioWorkspaceBranchLabels | null
  read(): Promise<StudioWorkspaceBranchLabels | null>
  subscribe(listener: () => void): () => void
  dispose(): void
}
type StudioWorkspaceBranchesEntry = { display: StudioWorkspaceBranchesDisplay; reader: StudioWorkspaceBranchesReader }
const engineState = {
  sessionScope: null as string | null,
  runs: new Map<string, StudioEngineRun>(),
  projects: new Map<string, StudioEngineProject>(),
  workspaceBranches: new Map<string, StudioWorkspaceBranchesEntry>(),
  runningWork: EMPTY_STUDIO_RUNNING_WORK,
  runningWorkObservation: null as RunningWorkObservationAttachment | null,
  overviewVersion: 0,
  overviewOrder: 0,
}
const overviewListeners = new Set<() => void>()

function cancelNotification(run: StudioEngineRun) {
  if (run.notifyTimer !== null) clearTimeout(run.notifyTimer)
  run.notifyTimer = null
}

function currentEngineState() {
  const scope = notificationSessionScope()
  if (engineState.sessionScope !== scope) {
    engineState.sessionScope = scope
    for (const run of engineState.runs.values()) cancelNotification(run)
    engineState.runs.clear()
    for (const project of engineState.projects.values()) project.store.stop()
    engineState.projects.clear()
    for (const branches of engineState.workspaceBranches.values()) branches.reader.dispose()
    engineState.workspaceBranches.clear()
    engineState.runningWork = EMPTY_STUDIO_RUNNING_WORK
    engineState.runningWorkObservation = null
    engineState.overviewVersion++
  }
  return engineState
}

export function readStudioEngineRunningWork() {
  return currentEngineState().runningWork
}

/** Publishes a native list or its read error only into the scope that still owns it. */
export function publishStudioEngineRunningWork(next: CodevalancheRunningWorkSnapshotState) {
  const current = currentEngineState()
  if (next.sessionScope !== current.sessionScope) return false
  current.runningWork = next
  return true
}

/** A new attachment requires a complete image and invalidates callbacks from the old transport. */
export function attachStudioEngineRunningWorkObservation(sessionScope: string) {
  const current = currentEngineState()
  if (current.sessionScope !== sessionScope) return null
  const attachment: RunningWorkObservationAttachment = { phase: "initial" }
  current.runningWorkObservation = attachment

  const needsSnapshot = () => {
    if (attachment.phase === "observing") attachment.phase = "resync"
    return "needs-snapshot" as const
  }

  return {
    apply(frame: CodevalancheRunningWorkObservationFrame, fetchedAtClientMs: number) {
      const state = currentEngineState()
      if (state.sessionScope !== sessionScope || state.runningWorkObservation !== attachment) return "ignored"
      if (!frame.epoch || !Number.isSafeInteger(frame.seq) || frame.seq < 0) return needsSnapshot()
      const cursor = attachment.phase === "initial" ? undefined : state.runningWork.cursor
      if (cursor && (frame.epoch !== cursor.epoch || frame.seq <= cursor.seq)) return "ignored"
      if (frame.kind === "delta" && (attachment.phase !== "observing" || !cursor || frame.seq !== cursor.seq + 1)) return needsSnapshot()
      if (frame.serverNowMs !== undefined && !Number.isFinite(frame.serverNowMs)) return needsSnapshot()

      const previous = state.runningWork
      const items = frame.kind === "snapshot"
        ? (uniqueRunningWorkRows(frame.rows) ? [...frame.rows] : null)
        : applyRunningWorkDelta(previous.items, frame)
      if (items === null) return needsSnapshot()

      const clock = frame.serverNowMs === undefined ? previous.clock : { serverNowMs: frame.serverNowMs, fetchedAtClientMs }
      const coordinatorSummaryHint = frame.kind === "delta" && frame.coordinatorSummaryHint === undefined
        ? previous.coordinatorSummaryHint
        : frame.coordinatorSummaryHint
      state.runningWork = { items, cursor: { epoch: frame.epoch, seq: frame.seq },
        clock, coordinatorSummaryHint, loaded: true, error: null, sessionScope }
      attachment.phase = "observing"
      return "applied"
    },
    close() {
      const state = currentEngineState()
      if (state.runningWorkObservation === attachment) state.runningWorkObservation = null
    },
  }
}

export function ensureStudioEngineWorkspaceBranches(
  workspaceId: string,
  rootDir: string,
  create: (sessionScope: string, display: StudioWorkspaceBranchesDisplay) => StudioWorkspaceBranchesReader,
) {
  const { sessionScope, workspaceBranches } = currentEngineState()
  if (!sessionScope) return null
  const key = JSON.stringify([workspaceId, rootDir])
  const existing = workspaceBranches.get(key)
  if (existing) return existing.reader
  const display: StudioWorkspaceBranchesDisplay = { view: null }
  const entry: StudioWorkspaceBranchesEntry = { display, reader: create(sessionScope, display) }
  workspaceBranches.set(key, entry)
  return entry.reader
}

function currentRuns() {
  return currentEngineState().runs
}

export function ensureStudioEngineProject(
  descriptor: ProjectsAttentionDiscovery,
  create: (display: StudioEngineProjectDisplay, observed: () => void, changed: () => void) => StudioEngineProjectStore,
): StudioEngineProjectStore {
  const { projects } = currentEngineState()
  const key = JSON.stringify([descriptor.scopeKey, descriptor.workspaceId, descriptor.conversationId])
  const existing = projects.get(key)
  if (existing) return existing.store

  const changed = () => {
    if (currentEngineState().projects.get(key) !== project) return
    engineState.overviewVersion++
    for (const listener of [...overviewListeners]) listener()
  }
  const observed = () => {
    if (project.overviewOrder) return
    project.overviewOrder = ++engineState.overviewOrder
    changed()
  }
  const display = createStudioEngineProjectDisplay()
  const project: StudioEngineProject = { descriptor, display, store: create(display, observed, changed), overviewOrder: 0 }
  projects.set(key, project)
  return project.store
}

/** A tab selects the last observed scope for its coordinator without acquiring a transport. */
export function readStudioEngineProjectOverview(workspaceId: string, conversationId: string) {
  let latest: StudioEngineProject | undefined
  for (const project of currentEngineState().projects.values()) {
    if (project.descriptor.workspaceId === workspaceId && project.descriptor.conversationId === conversationId
      && project.overviewOrder > (latest?.overviewOrder ?? 0)) latest = project
  }
  return latest?.display.overview?.overview ?? null
}

/** Activity and notifications share the same authorized images, even when
 * a coordinator pane is no longer mounted. Never open a second transport. */
export function readStudioEngineObservedMissions(workspaceId?: string) {
  const latest = new Map<string, StudioEngineProject>()
  for (const project of currentEngineState().projects.values()) {
    const descriptor = project.descriptor
    if (!project.overviewOrder || (workspaceId !== undefined && descriptor.workspaceId !== workspaceId)) continue
    const key = JSON.stringify([descriptor.workspaceId, descriptor.conversationId])
    if (project.overviewOrder > (latest.get(key)?.overviewOrder ?? 0)) latest.set(key, project)
  }
  return [...latest.values()].flatMap(project => {
    const panel = project.display.overview
    return panel?.phase === "ready" && panel.overview?.coordinatorConversationId === project.descriptor.conversationId
      ? [{ workspaceId: project.descriptor.workspaceId, view: panel.overview }] : []
  })
}

/** A pane follows this project now, so its overview is kept current; a closed one keeps only the last one read. */
export function isStudioEngineProjectFollowed(workspaceId: string) {
  return [...currentEngineState().projects.values()].some(({ descriptor, display, overviewOrder }) =>
    !!overviewOrder && descriptor.workspaceId === workspaceId && display.attention !== EMPTY_STUDIO_PROJECTS_ATTENTION)
}

export function readStudioEngineWorkspaceOverviews(workspaceId: string) {
  return readStudioEngineObservedMissions(workspaceId).map(item => item.view)
}

export function readStudioEngineProjectOverviewVersion() {
  return currentEngineState().overviewVersion
}

export function subscribeStudioEngineProjectOverviews(listener: () => void) {
  overviewListeners.add(listener)
  const releaseSession = subscribeToCodevalancheSessionScope(listener)
  return () => { overviewListeners.delete(listener); releaseSession() }
}

export function readStudioEngineRun(runId: string) {
  return currentRuns().get(runId)
}

export function studioEngineRuns() {
  return currentRuns().values()
}

export function evictStudioEngineRuns(protectedRunId?: string) {
  const entries = currentRuns()
  if (entries.size <= MAX_RUNS_WITH_SUBAGENTS) return
  let subagentRuns = Array.from(entries.values()).filter(run => run.subagents !== null).length
  for (const run of entries.values()) {
    if (entries.size <= MAX_REMEMBERED_RUNS && subagentRuns <= MAX_RUNS_WITH_SUBAGENTS) break
    if (run.runId === protectedRunId || run.listeners.size > 0) continue
    if (run.subagents && (subagentRuns > MAX_RUNS_WITH_SUBAGENTS || entries.size > MAX_REMEMBERED_RUNS)) {
      run.subagents = null
      subagentRuns--
    }
    if (entries.size <= MAX_REMEMBERED_RUNS || run.inFlight || (run.fold && !run.fold.settled)) continue
    cancelNotification(run)
    entries.delete(run.runId)
  }
}

export function ensureStudioEngineRun(runId: string): StudioEngineRun {
  const entries = currentRuns()
  const existing = entries.get(runId)
  const run = existing ?? {
    runId, workspaceId: null, fold: null, fetched: null, preferFetched: false,
    loadState: "idle", inFlight: null, view: EMPTY_STUDIO_RUN_STEPS, viewKey: "", subagents: null,
    listeners: new Set(), notifyTimer: null,
  }
  entries.delete(runId)
  entries.set(runId, run)
  if (!existing) evictStudioEngineRuns(runId)
  return run
}

export function ensureStudioEngineSubagents(run: StudioEngineRun): StudioEngineSubagents {
  if (!run.subagents) {
    run.subagents = {
      fold: null, transcripts: new Map(), views: new Map(),
      summaries: { value: null, loadState: "idle", inFlight: null, requestedAt: null, readWhileLive: false },
      summaryView: { live: null, fetched: null, map: EMPTY_STUDIO_SUBAGENTS },
    }
    evictStudioEngineRuns(run.runId)
  }
  return run.subagents
}

export function notifyStudioEngineRun(run: StudioEngineRun) {
  cancelNotification(run)
  if (readStudioEngineRun(run.runId) !== run) return
  for (const listener of [...run.listeners]) listener()
}

export function scheduleStudioEngineRunNotification(run: StudioEngineRun) {
  if (run.notifyTimer !== null || run.listeners.size === 0) return
  run.notifyTimer = setTimeout(() => notifyStudioEngineRun(run), LIVE_NOTIFY_INTERVAL_MS)
}

export function subscribeStudioEngineRun(runId: string, onChange: () => void): () => void {
  const listener = () => onChange()
  let run = ensureStudioEngineRun(runId)
  run.listeners.add(listener)
  const release = () => {
    run.listeners.delete(listener)
    if (run.listeners.size === 0) cancelNotification(run)
  }
  const releaseSession = subscribeToCodevalancheSessionScope(() => {
    const current = ensureStudioEngineRun(runId)
    if (run === current) return
    release()
    run = current
    run.listeners.add(listener)
    listener()
  })
  return () => { releaseSession(); release(); evictStudioEngineRuns() }
}

export function resetStudioEngineRunsForTests() {
  for (const run of engineState.runs.values()) cancelNotification(run)
  engineState.runs.clear()
}
