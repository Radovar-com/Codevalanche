"use client"

/**
 * ONE poll of `/api/codevalanche-desktop/agent/running` for the whole window,
 * however many surfaces read it.
 *
 * The singleton is the point. The automations panel once opened 33 concurrent
 * requests on a 3 s timer and saturated the browser's six connections to the
 * origin, at which point icons, dynamic chunks and dialogs all appeared dead
 * (project_gui_fixes_tauri_frontend_20260831). Two surfaces read this list —
 * the Running panel and the background-approval notice — and a hook that
 * fetched per consumer would be that mistake again, in miniature. So the
 * poller lives at module scope, is reference-counted by its subscribers, and:
 *   - keeps at most one request in flight, skipping a tick if the previous one
 *     has not answered;
 *   - stops while the window is hidden and refreshes once on the way back;
 *   - stops entirely when the last subscriber unmounts.
 *
 * THE CADENCE IS THE SUBSCRIBER'S, and the poller runs at the FASTEST one
 * currently mounted. The first pass ran everything at 4 s, and the notice is
 * mounted for the life of every studio session whether or not anyone opens the
 * panel — so a request that costs hundreds of milliseconds of replay on a
 * 102 MB log ran fifteen times a minute, forever, to update a count. The panel
 * still asks for 4 s while it is on screen and open, because that is a list of
 * timers somebody is watching. The notice asks for 15 s: an approval announced
 * within fifteen seconds instead of four is the same announcement, and it is
 * the difference between a background surface that costs something and one
 * that costs almost nothing.
 *
 * `clock` is what makes the timers honest: `serverNowMs` from the response
 * paired with the client time the response ARRIVED. Everything downstream
 * reads elapsed through that offset.
 */
import { studioRequest } from "@/lib/client-runtime/studioRequest"
import { observeCodevalancheAgentRunningWorkStream } from "../../../lib/agent/codevalancheAgentProtocolStreamClient.ts"
import featureFlagDefaults from "../../../lib/desktop/codevalancheFeatureFlagDefaults.json" with { type: "json" }
import type { AgentScreenData } from "../../../lib/agent/codevalancheAgentScreen.ts"
import { liveStreamPolicy } from "../../../lib/agent/codevalancheLiveStream.ts"
import { detailedRunningFrame, runningAnswer, runningPolicy } from "../../../lib/agent/codevalanchePassiveReads.ts"
import { agentMessageRoutes } from "../../../lib/generated/contracts/agent-message/index.ts"
import { codevalancheRunStreamSeats } from "../../../lib/client-runtime/codevalancheRunStreamSeats.ts"
import { useCallback, useMemo, useSyncExternalStore } from "react"
import {
  beginCodevalancheSessionBoundRequest,
  getCodevalancheSessionSnapshot,
  mayCodevalancheSessionBoundRequestPublish,
  subscribeToCodevalancheSession,
  subscribeToCodevalancheSessionScope,
} from "@/lib/codevalanche/session/codevalancheSessionStore"
import { notificationSessionScope } from "@/lib/desktop/notifications/notificationStateRead"
import { getStateNotificationClient } from "@/lib/desktop/notifications/stateNotificationClient"
import { codevalancheStudioBrowserAgentActivity } from "./codevalancheStudioBrowserAgentActivity.ts"
import {
  EMPTY_STUDIO_RUNNING_WORK,
  attachStudioEngineRunningWorkObservation,
  publishStudioEngineRunningWork,
  readStudioEngineRunningWork as readCurrentRunningWorkSnapshot,
  type CodevalancheRunningWorkSnapshotState,
} from "./codevalancheStudioEngineState.ts"
import { hasCodevalancheRunningWorkLiveInWorkspace } from "./codevalancheStudioEmbeddedBrowserRunLive"
import { isCodevalancheStudioConversationWorkingRun } from "./codevalancheStudioSidebarRowActivity.ts"

import type { CodevalancheRunningWorkItem } from "@/lib/agent/codevalancheAgentRunningWork.ts"
import { hasCodevalancheAgentRunStatusCapability } from "@/lib/agent/codevalancheAgentRunStatusTable.ts"
import { runAfterCodevalancheStudioBootAdmission } from "@/lib/ui/codevalancheStudioBackgroundReads"
import { resolveCodevalancheRunningWorkPollMs } from "./codevalancheRunningWorkPresentation.ts"

/** The panel's cadence: a list of running timers somebody is looking at. */
const CODEVALANCHE_RUNNING_WORK_POLL_MS = 5000
// The PC-native host owns this stream. Web Remote only exposes buffered reads.
export const runningWorkStreamEnabled = featureFlagDefaults.agentLiveRunningWork === true
  && (globalThis as { codevalancheDesktop?: { enabled?: unknown } }).codevalancheDesktop?.enabled === true
const RUNNING_WORK_RECONNECT_DELAY_MS = liveStreamPolicy.deadlines.reconnect.value

/** The background notice's cadence: a count nobody is staring at. */
export const CODEVALANCHE_RUNNING_WORK_NOTICE_POLL_MS = 15000

export { readCurrentRunningWorkSnapshot, type CodevalancheRunningWorkSnapshotState }

export type CodevalancheRunningWorkState = CodevalancheRunningWorkSnapshotState & {
  refresh: () => void
}

const subscribers = new Map<(next: CodevalancheRunningWorkSnapshotState) => void, number>()
let pollTimer: number | null = null
let pollTimerMs: number | null = null
let pollDueAt: number | null = null
let inFlight = false
let visibilityBound = false
let releaseNotifications: (() => void) | null = null
let notificationsHealthy = false

function observeNotifications() {
  if (releaseNotifications) return
  releaseNotifications = () => {}
  releaseNotifications = getStateNotificationClient().subscribe('running', () => {
    if (document.visibilityState !== 'hidden') void runAfterCodevalancheStudioBootAdmission(() => refreshRunningWork(true))
  }, healthy => {
    notificationsHealthy = healthy
    syncPolling()
  })
}

function publish(next: CodevalancheRunningWorkSnapshotState) {
  const previousItems = readCurrentRunningWorkSnapshot().items
  if (!publishStudioEngineRunningWork(next)) return
  notifyPublished(next, previousItems)
}

function notifyPublished(next: CodevalancheRunningWorkSnapshotState, previousItems?: CodevalancheRunningWorkSnapshotState["items"]) {
  if (next.items !== previousItems) codevalancheStudioBrowserAgentActivity.notifyRunIdentitiesChanged()
  for (const notify of subscribers.keys()) notify(next)
}

/**
 * Readers that count ANSWERS, not changes (review A2-01, 22 Oct 2026): the
 * sidebar drops a "running" mark after two answers in a row that do not list
 * the conversation, and on a quiet window every answer after the first is a
 * 304 that publishes nothing. Called on every confirmed answer, 200 or 304,
 * with the list that answer stands for; never on a failed read (a failure is
 * not an answer) and never on subscribe (the stored list was not asked for).
 */
const answerSubscribers = new Set<(items: readonly CodevalancheRunningWorkItem[]) => void>()
const absenceConfirmations = new Set<(items: readonly CodevalancheRunningWorkItem[]) => boolean>()

function notifyAnswer(items: readonly CodevalancheRunningWorkItem[]) {
  for (const notify of answerSubscribers) notify(items)
}

type RunningWorkStreamOwner = {
  scope: string
  stop: AbortController
  connection: AbortController | null
  cursor?: CodevalancheRunningWorkSnapshotState["cursor"]
  snapshot: PromiseWithResolvers<void>
  receivedSnapshot: boolean
  refreshRequested: boolean
  wakeReconnect: (() => void) | null
}

let liveOwner: RunningWorkStreamOwner | null = null
let liveTail: Promise<void> = Promise.resolve()
let releaseLiveScope: (() => void) | null = null

function waitForRunningWorkReconnect(owner: RunningWorkStreamOwner) {
  if (owner.stop.signal.aborted) return Promise.resolve()
  return new Promise<void>(resolve => {
    const finish = () => {
      clearTimeout(timer)
      owner.stop.signal.removeEventListener("abort", finish)
      owner.wakeReconnect = null
      resolve()
    }
    const timer = setTimeout(finish, RUNNING_WORK_RECONNECT_DELAY_MS)
    owner.wakeReconnect = finish
    owner.stop.signal.addEventListener("abort", finish, { once: true })
  })
}

async function watchLiveRunningWork(owner: RunningWorkStreamOwner) {
  const releaseSeat = codevalancheRunStreamSeats.holdFixed()
  try {
    await keepWatching()
  } finally {
    releaseSeat()
  }
  async function keepWatching() { while (!owner.stop.signal.aborted && owner.scope === notificationSessionScope()) {
    const attachment = attachStudioEngineRunningWorkObservation(owner.scope)
    if (!attachment) return
    const connection = new AbortController()
    owner.connection = connection
    owner.receivedSnapshot = false
    const result = await observeCodevalancheAgentRunningWorkStream({
      after: owner.cursor,
      signal: AbortSignal.any([owner.stop.signal, connection.signal]),
      onFrame(received) {
        if (!detailedRunningFrame(received)) return "resnapshot"
        const frame: AgentScreenData<"live.stream"> = received
        // A new native generation can begin on the same connection. The old
        // attachment ignores foreign epochs. Ask for a new full image instead.
        if (owner.receivedSnapshot && frame.epoch !== owner.cursor?.epoch) return "resnapshot"
        const previousItems = readCurrentRunningWorkSnapshot().items
        const verdict = attachment.apply(frame, Date.now())
        if (verdict === "needs-snapshot") return "resnapshot"
        if (verdict === "applied") {
          const next = readCurrentRunningWorkSnapshot()
          owner.cursor = next.cursor
          if (frame.kind === "snapshot") {
            owner.receivedSnapshot = true
            owner.snapshot.resolve()
          }
          notifyPublished(next, previousItems)
          notifyAnswer(next.items)
        }
        return "accepted"
      },
    })
    attachment.close()
    owner.connection = null
    if (owner.stop.signal.aborted || owner.scope !== notificationSessionScope()) return
    if (result.kind === "unavailable" && liveStreamPolicy.values.retire.some(status => status === result.status)) {
      publish({ ...EMPTY_STUDIO_RUNNING_WORK, sessionScope: owner.scope, error: `http_${result.status}` })
      return
    }
    if (result.kind === "lagged") owner.cursor = undefined
    if (owner.refreshRequested) {
      owner.refreshRequested = false
      continue
    }
    owner.snapshot.resolve()
    owner.snapshot = Promise.withResolvers<void>()
    await waitForRunningWorkReconnect(owner)
  } }
}

function syncLiveRunningWork() {
  const scope = subscribers.size ? notificationSessionScope() : null
  if (liveOwner && liveOwner.scope === scope) return liveOwner
  const replacedScope = liveOwner !== null && subscribers.size > 0
  liveOwner?.stop.abort()
  liveOwner = null
  if (!scope) {
    if (replacedScope) notifyPublished(readCurrentRunningWorkSnapshot())
    return null
  }
  const owner: RunningWorkStreamOwner = {
    scope, stop: new AbortController(), connection: null,
    snapshot: Promise.withResolvers<void>(), receivedSnapshot: false, refreshRequested: false, wakeReconnect: null,
  }
  liveOwner = owner
  // Cancellation is observed by the previous reader before another connection can start.
  liveTail = liveTail.then(() => watchLiveRunningWork(owner)).finally(() => {
    owner.snapshot.resolve()
    if (liveOwner === owner) liveOwner = null
  })
  if (replacedScope) notifyPublished(readCurrentRunningWorkSnapshot())
  return owner
}

/** This connection already applied a native snapshot for this session. */
export function hasCodevalancheRunningWorkStreamSnapshot(sessionScope: string): boolean {
  const owner = liveOwner
  return owner?.scope === sessionScope && owner.receivedSnapshot && owner.connection?.signal.aborted === false
}

function refreshLiveRunningWork() {
  const owner = syncLiveRunningWork()
  if (!owner) return Promise.resolve()
  if (owner.receivedSnapshot && owner.connection && !owner.refreshRequested) {
    owner.snapshot = Promise.withResolvers<void>()
    owner.refreshRequested = true
    owner.connection.abort()
  }
  owner.wakeReconnect?.()
  return owner.snapshot.promise
}

/**
 * Every confirmed answer of the shared poll, 304s included. It adds no request
 * and no cadence of its own: pair it with `subscribeCodevalancheRunningWork`,
 * which keeps the poll alive.
 */
export function subscribeCodevalancheRunningWorkAnswers(
  notify: (items: readonly CodevalancheRunningWorkItem[]) => void,
): () => void {
  const subscriber = (items: readonly CodevalancheRunningWorkItem[]) => notify(items)
  answerSubscribers.add(subscriber)
  return () => { answerSubscribers.delete(subscriber) }
}

/** Keeps the shared cadence while a reader still needs an independent absence answer. */
export function retainCodevalancheRunningWorkAbsenceConfirmation(
  needed: (items: readonly CodevalancheRunningWorkItem[]) => boolean,
): () => void {
  if (runningWorkStreamEnabled) {
    if (needed(readCurrentRunningWorkSnapshot().items)) void refreshLiveRunningWork()
    return () => {}
  }
  absenceConfirmations.add(needed)
  syncPolling()
  return () => { absenceConfirmations.delete(needed); syncPolling() }
}

/**
 * The validator of the last answer, so an unchanged list is a 304 and not
 * 13 847 bytes re-serialized, re-sent, re-parsed and re-published to every
 * subscriber.
 *
 * Dropped whenever an answer fails, so a recovery always asks for the full
 * list. The server's validator covers everything except the three clock fields
 * this hook can derive from `clock`, liveness INCLUDED, so a 304 genuinely means
 * "the rows and their liveness are what you already have".
 */
let lastEtag: string | null = null

/** The read in flight, so an explicit refresh can follow it instead of returning early. */
let currentRead: Promise<void> | null = null
let currentReadScope: string | null = null
/** At most ONE read queued behind it, however many callers asked. */
let queuedRead: Promise<void> | null = null
let queuedFromNotification = false

function loadRunningWork(fromNotification = false): Promise<void> {
  if (inFlight) return Promise.resolve()
  currentReadScope = notificationSessionScope()
  const read = readRunningWorkOnce(fromNotification, currentReadScope).finally(() => { if (currentRead === read) currentRead = null })
  currentRead = read
  return read
}

async function readRunningWorkOnce(fromNotification: boolean, sessionScope: string | null) {
  inFlight = true
  const sessionRequest = beginCodevalancheSessionBoundRequest()
  const previous = readCurrentRunningWorkSnapshot()
  const etagAtStart = previous.loaded && previous.sessionScope === sessionScope ? lastEtag : null
  const startedAt = performance.now()
  let unchangedNotificationStartedAt: number | undefined
  try {
    // studioRequest's time limit matters here: `inFlight` gates every later
    // poll, so one request that never answered used to stop polling for good.
    const result = await studioRequest<unknown>(agentMessageRoutes["runs.running"].path, {
      method: agentMessageRoutes["runs.running"].method,
      timeoutMs: runningPolicy.deadlines.clientAttempt.value,
      cache: "no-store",
      ...(etagAtStart ? { headers: { "if-none-match": etagAtStart } } : {}),
    })
    if (!mayCodevalancheSessionBoundRequestPublish(sessionRequest) || sessionScope !== notificationSessionScope()) return
    if (result.status === runningPolicy.unchanged && etagAtStart && result.response?.headers.get("etag") === etagAtStart) {
      // Nothing to publish: the items are unchanged, and the clock they are
      // rendered through is the one stored with the last body. A 304 with no
      // subscriber notification is the whole saving. Answer counters still
      // hear it: "unchanged" is an answer, and the one a quiet window gets.
      getStateNotificationClient().reportRead('running', true)
      if (fromNotification && lastEtag) unchangedNotificationStartedAt = startedAt
      notifyAnswer(readCurrentRunningWorkSnapshot().items)
      return
    }
    const payload = runningAnswer(result.body, result.status)
    if (!result.ok || !payload.ok) {
      // The last good list stays on screen. A poll that failed once is not
      // evidence that the runs stopped, and blanking the panel would say so.
      // The validator goes, though: the next attempt must ask for everything.
      lastEtag = null
      getStateNotificationClient().reportRead('running', false)
      const reason = !result.ok && result.failure !== "http" ? result.failure : `http_${result.status}`
      const snapshot = readCurrentRunningWorkSnapshot()
      const current = snapshot.sessionScope === sessionScope ? snapshot : EMPTY_STUDIO_RUNNING_WORK
      // Only a complete poll can evict a run, change its accepted facts or
      // confirm absence to the sidebar. A damaged page may add new rows.
      const partial = result.ok && !payload.ok && "partial" in payload ? (payload.partial ?? []) : []
      const known = new Set(current.items.map(row => row.runId))
      const additions = partial.filter(row => !known.has(row.runId))
      const now = Date.now()
      publish({
        ...current, sessionScope,
        items: additions.length ? [...current.items, ...additions] : current.items,
        loaded: current.loaded || additions.length > 0,
        clock: !current.loaded && additions.length ? { serverNowMs: now, fetchedAtClientMs: now } : current.clock,
        error: (!result.ok && result.failure !== "http") ? reason : (!payload.ok && payload.error) || reason,
      })
      return
    }
    const etag = result.response.headers.get("etag")
    if (fromNotification && etag !== null && etag === lastEtag) unchangedNotificationStartedAt = startedAt
    lastEtag = etag
    getStateNotificationClient().reportRead('running', true)
    publish({
      items: payload.runs,
      // The pair is set together on purpose: a serverNowMs kept next to a stale
      // arrival time is exactly the drift this is meant to remove.
      clock: {
        serverNowMs: typeof payload.serverNowMs === "number" ? payload.serverNowMs : Date.now(),
        fetchedAtClientMs: Date.now(),
      },
      loaded: true,
      error: null,
      coordinatorSummaryHint: payload.coordinatorSummaryHint,
      sessionScope,
    })
    notifyAnswer(readCurrentRunningWorkSnapshot().items)
  } finally {
    inFlight = false
    if (notificationsHealthy) syncPolling({ unchangedNotificationStartedAt })
  }
}

function clearPollTimer() {
  if (pollTimer !== null) window.clearTimeout(pollTimer)
  pollTimer = null
  pollDueAt = null
}

function onVisibilityChange() {
  if (document.visibilityState === "hidden") {
    clearPollTimer()
  } else {
    syncPolling({ fetchImmediately: true })
  }
}

/**
 * Brings the timer in line with whoever is mounted right now.
 *
 * A confirmed unchanged notification replaces the next periodic read. Its
 * start time bounds the next lease read even if its response took a while.
 * Keep the earlier deadline while the sidebar is confirming an absent run.
 */
function syncPolling(options?: { fetchImmediately?: boolean; unchangedNotificationStartedAt?: number }) {
  const nextPollMs = resolveCodevalancheRunningWorkPollMs([...subscribers.values()])
  if (nextPollMs === null) {
    stopPolling()
    return
  }
  const previousPollMs = pollTimerMs
  pollTimerMs = nextPollMs
  const { items } = readCurrentRunningWorkSnapshot()
  const waitingForAbsence = [...absenceConfirmations].some(needed => needed(items))
  const visible = document.visibilityState !== "hidden"
  if (!visible || (notificationsHealthy && items.length === 0 && !waitingForAbsence)) {
    clearPollTimer()
  } else {
    const now = performance.now()
    const currentDeadline = previousPollMs === nextPollMs ? pollDueAt : null
    let deadline = currentDeadline ?? now + nextPollMs
    if (currentDeadline !== null && !waitingForAbsence && options?.unchangedNotificationStartedAt !== undefined) {
      deadline = Math.max(deadline, options.unchangedNotificationStartedAt + nextPollMs)
    }
    if (deadline !== pollDueAt) {
      clearPollTimer()
      pollDueAt = deadline
      pollTimer = window.setTimeout(() => {
        clearPollTimer()
        syncPolling()
        if (pollTimer !== null) void loadRunningWork()
      }, Math.max(0, deadline - performance.now()))
    }
  }
  if (!visibilityBound) {
    document.addEventListener("visibilitychange", onVisibilityChange)
    visibilityBound = true
  }
  // Fetch now when the poller has just started, or when a faster subscriber
  // arrived and would otherwise read a list up to the SLOW interval old. A
  // subscriber leaving slows the poll down and needs nothing fetched for it.
  if (visible && (previousPollMs === null || nextPollMs < previousPollMs || options?.fetchImmediately)) {
    void loadRunningWorkAfterBoot()
  }
}

/**
 * The FIRST read of a boot, behind the boot's request budget.
 *
 * The notice is mounted for the life of every studio session, so "the poller
 * has just started" is a boot event: on 0.2.7717 this request was on the wire
 * from 620 ms of page clock and answered 647-2 048 ms later, in the exact
 * window the composer was waiting for its permission answer. A count of
 * background runs is not worth a connection the first prompt needs. The
 * interval keeps calling `loadRunningWork` directly: its first tick is five
 * seconds away and the barrier is long open by then.
 */
function loadRunningWorkAfterBoot(): Promise<void> {
  return runAfterCodevalancheStudioBootAdmission(() =>
    currentRead && currentReadScope !== notificationSessionScope() ? refreshRunningWork(false) : loadRunningWork(),
  )
}

function stopPolling() {
  releaseNotifications?.()
  releaseNotifications = null
  notificationsHealthy = false
  clearPollTimer()
  pollTimerMs = null
  if (visibilityBound) {
    document.removeEventListener("visibilitychange", onVisibilityChange)
    visibilityBound = false
  }
}

/**
 * The same shared list, for a reader that keeps only a fact derived from it
 * (lot C · C6: the shell's browser worker asks "is a run of this project
 * live?"). It re-renders nobody by itself, and at the notice's cadence it adds
 * no request: the notice is mounted for the whole Studio session at 15 s.
 */
export function subscribeCodevalancheRunningWork(
  notify: (next: CodevalancheRunningWorkSnapshotState) => void,
  pollMs: number = CODEVALANCHE_RUNNING_WORK_NOTICE_POLL_MS,
): () => void {
  const subscriber = () => notify(readCurrentRunningWorkSnapshot())
  subscribers.set(subscriber, pollMs)
  if (runningWorkStreamEnabled) {
    releaseLiveScope ??= subscribeToCodevalancheSessionScope(syncLiveRunningWork)
    syncLiveRunningWork()
    subscriber()
    return () => {
      subscribers.delete(subscriber)
      if (subscribers.size === 0) {
        releaseLiveScope?.()
        releaseLiveScope = null
        syncLiveRunningWork()
      }
    }
  }
  observeNotifications()
  syncPolling({ fetchImmediately: !readCurrentRunningWorkSnapshot().loaded })
  subscriber()
  return () => {
    subscribers.delete(subscriber)
    syncPolling()
  }
}

/**
 * One run, told when what it is changes (its state, a request for the person, its
 * end), not when it only writes. `healthy`: a change is told as it happens.
 */
export function watchCodevalancheRunningWorkRun(runId: string, onChange: () => void): { healthy(): boolean; release(): void } {
  // Without a window there is no shared list to watch: the run is read at its own pace.
  if (typeof document === "undefined") return { healthy: () => false, release() {} }
  const read = (items: readonly CodevalancheRunningWorkItem[]) => {
    const run = items.find(item => item.runId === runId)
    return run ? JSON.stringify([run.status, run.needsAttention, run.attentionId, run.attentionRevision, run.attentionCount, run.liveness]) : ""
  }
  let last: string | null = null
  const release = subscribeCodevalancheRunningWork(next => {
    const now = read(next.items)
    if (last !== null && now !== last) onChange()
    last = now
  })
  return {
    healthy: () => {
      const scope = notificationSessionScope()
      return runningWorkStreamEnabled && scope !== null && hasCodevalancheRunningWorkStreamSnapshot(scope)
    },
    release,
  }
}

/**
 * One read now, between two ticks; settles when the answer (a 304 included) is in.
 *
 * A read already in flight may have been asked before the change the caller
 * knows about (a run that just ended), so its answer is not enough: ONE more
 * read follows it, shared by every caller that asks meanwhile. A tick still
 * skips an in-flight read; only an explicit refresh queues.
 */
export function refreshCodevalancheRunningWork(): Promise<void> {
  return runningWorkStreamEnabled ? refreshLiveRunningWork() : refreshRunningWork(false)
}

function refreshRunningWork(fromNotification: boolean): Promise<void> {
  const inFlightRead = currentRead
  if (!inFlightRead) return loadRunningWork(fromNotification)
  queuedFromNotification ||= fromNotification
  queuedRead ??= inFlightRead.then(() => {
    queuedRead = null
    const announced = queuedFromNotification
    queuedFromNotification = false
    // A tick that started in between began after the change: that read is the answer.
    return currentRead ?? loadRunningWork(announced)
  })
  return queuedRead
}

/**
 * The conversation a run belongs to, from the same shared list: read once more
 * when the run is not on it yet (it started since the last tick). Null when the
 * list cannot tell (owner, 12 Oct 2026: the agent's browser tabs are its
 * conversation's, so a run nobody can place gets no tab anywhere).
 */
export async function resolveCodevalancheRunningWorkConversationId(runId: string): Promise<string | null> {
  const find = () => readCurrentRunningWorkSnapshot().items.find((item) => item.runId === runId)?.conversationId ?? null
  if (find()) return find()
  await refreshCodevalancheRunningWork()
  return find()
}

const ignoreWorkspaceSubscription = () => () => {}
const readNoWorkspaceRun = () => false

/** The worker and pane bar share this native answer, regardless of tab activity or the actor cache. */
export function useCodevalancheRunningWorkWorkspaceLive(workspaceId: string | null): boolean {
  const hasWorkspace = workspaceId !== null
  const scope = useSyncExternalStore(
    hasWorkspace ? subscribeToCodevalancheSession : ignoreWorkspaceSubscription,
    notificationSessionScope,
    () => null,
  )
  const subscribe = useCallback((notify: () => void) => {
    if (!scope || !hasWorkspace) return ignoreWorkspaceSubscription()
    return subscribeCodevalancheRunningWork(notify)
  }, [scope, hasWorkspace])
  return useSyncExternalStore(subscribe, () => {
    const snapshot = readCurrentRunningWorkSnapshot()
    return scope !== null && snapshot.sessionScope === scope
      && hasCodevalancheRunningWorkLiveInWorkspace(snapshot.items, workspaceId)
  }, readNoWorkspaceRun)
}

type ConversationActivity = "running" | "awaiting_approval"
const readNoConversationActivity = () => "[]"

const activityKeyCache = new WeakMap<readonly CodevalancheRunningWorkItem[], Map<string, string>>()

export function useCodevalancheRunningWorkConversationActivity(
  subject: { tenantId: string; userId: string },
  workspaceId: string | undefined,
): ReadonlyMap<string, ConversationActivity> {
  const scope = useSyncExternalStore(subscribeToCodevalancheSession, notificationSessionScope, () => null)
  const session = getCodevalancheSessionSnapshot().session
  const activityScope = session?.tenantId === subject.tenantId && session.userId === subject.userId ? scope : null
  const subscribe = useCallback((notify: () => void) => {
    if (!workspaceId || !activityScope) return () => {}
    return subscribeCodevalancheRunningWork(notify)
  }, [workspaceId, activityScope])
  const key = useSyncExternalStore(subscribe, () => {
    const snapshot = readCurrentRunningWorkSnapshot()
    if (!workspaceId || !activityScope || snapshot.sessionScope !== activityScope) return readNoConversationActivity()
    let byWorkspace = activityKeyCache.get(snapshot.items)
    if (!byWorkspace) {
      byWorkspace = new Map()
      activityKeyCache.set(snapshot.items, byWorkspace)
    }
    const cached = byWorkspace.get(workspaceId)
    if (cached !== undefined) return cached
    const activity = new Map<string, ConversationActivity>()
    for (const item of snapshot.items) {
      const id = item.conversationId?.trim()
      if (item.workspaceId !== workspaceId || !id) continue
      if (item.needsAttention === "approval") activity.set(id, "awaiting_approval")
      else if (isCodevalancheStudioConversationWorkingRun(item) && !activity.has(id)) activity.set(id, "running")
    }
    const serialized = JSON.stringify([...activity].sort(([a], [b]) => a.localeCompare(b)))
    byWorkspace.set(workspaceId, serialized)
    return serialized
  }, readNoConversationActivity)
  return useMemo(() => new Map(JSON.parse(key) as [string, ConversationActivity][]), [key])
}

type CodevalancheRunningWorkConversationReceipt = Readonly<{
  epoch: string
  seq: number
  runId: string | null
  status: CodevalancheRunningWorkItem["status"] | null
}>

/** Select the current turn. Stream-only callers also read the cursor of the same accepted image. */
export function useCodevalancheRunningWorkConversationRun(input: {
  workspaceId: string
  conversationId: string | null
  subject?: { tenantId: string; userId: string }
  streamOnly?: boolean
}) {
  const { workspaceId, conversationId, subject, streamOnly = false } = input
  const enabled = conversationId !== null && subject !== undefined && (!streamOnly || runningWorkStreamEnabled)
  const scope = useSyncExternalStore(
    enabled ? subscribeToCodevalancheSession : ignoreWorkspaceSubscription,
    notificationSessionScope,
    () => null,
  )
  const session = getCodevalancheSessionSnapshot().session
  const sessionScope = enabled && session?.tenantId === subject.tenantId && session.userId === subject.userId ? scope : null
  const subscribe = useCallback((notify: () => void) =>
    sessionScope ? subscribeCodevalancheRunningWork(notify) : ignoreWorkspaceSubscription(),
  [sessionScope])
  const value = useSyncExternalStore(subscribe, () => {
    const snapshot = readCurrentRunningWorkSnapshot()
    if (!sessionScope || snapshot.sessionScope !== sessionScope) return null
    const { cursor } = snapshot
    if (streamOnly && (!cursor || !snapshot.loaded || snapshot.error)) return null
    let latest: CodevalancheRunningWorkItem | undefined
    for (const item of snapshot.items) {
      if (item.workspaceId !== workspaceId || item.conversationId !== conversationId || item.liveness !== "live"
        || !hasCodevalancheAgentRunStatusCapability(item.status, "occupiesTurn")) continue
      if (!latest || (item.startedAt ?? "") > (latest.startedAt ?? "")) latest = item
    }
    const runId = latest?.runId ?? null
    return streamOnly ? JSON.stringify({ ...cursor, runId, status: latest?.status ?? null }) : runId
  }, () => null)
  const receipt = useMemo(() => streamOnly && value !== null
    ? JSON.parse(value) as CodevalancheRunningWorkConversationReceipt : null, [streamOnly, value])
  return { runId: streamOnly ? receipt?.runId ?? null : value, sessionScope, streamEnabled: runningWorkStreamEnabled, receipt }
}

type RunningWorkOptions = { enabled?: boolean; pollMs?: number }
type Field = keyof CodevalancheRunningWorkItem
type RunningSelection = {
  fields: readonly Field[]
  workspaceId?: string
  conversationId?: string
}

// Many coordinator cards read the same image. Index it once, keeping the
// feed's first match within each workspace, even across a full resnapshot.
const byConversation = new WeakMap<CodevalancheRunningWorkItem[], Map<string, Map<string, CodevalancheRunningWorkItem>>>()
function firstRun(items: CodevalancheRunningWorkItem[], workspaceId: string, conversationId: string) {
  let index = byConversation.get(items)
  if (!index) {
    index = new Map()
    for (const item of items) {
      if (!item.workspaceId || !item.conversationId) continue
      let project = index.get(item.workspaceId)
      if (!project) index.set(item.workspaceId, project = new Map())
      if (!project.has(item.conversationId)) project.set(item.conversationId, item)
    }
    byConversation.set(items, index)
  }
  return index.get(workspaceId)?.get(conversationId)
}

// Only the selected fields are exposed by the overload. The engine retains
// every clock, cursor and receipt, including frames that do not repaint a view.
function selectedRunningWork({ fields, workspaceId, conversationId }: RunningSelection) {
  let source: CodevalancheRunningWorkItem[] | undefined
  let selected = EMPTY_STUDIO_RUNNING_WORK
  return () => {
    const snapshot = readCurrentRunningWorkSnapshot()
    if (source === snapshot.items && selected.sessionScope === snapshot.sessionScope && selected.loaded === snapshot.loaded) return selected
    source = snapshot.items
    let items = source
    if (workspaceId !== undefined && conversationId !== undefined) {
      const row = firstRun(source, workspaceId, conversationId)
      items = row ? [row] : []
    } else if (workspaceId !== undefined) {
      items = source.filter(row => row.workspaceId === workspaceId)
    }
    const previous = selected.items
    if (selected.sessionScope !== snapshot.sessionScope || selected.loaded !== snapshot.loaded || previous.length !== items.length ||
      items.some((row, i) => row !== previous[i] && fields.some(field => row[field] !== previous[i]![field]))) {
      selected = { ...snapshot, items }
    }
    return selected
  }
}

export function useCodevalancheRunningWork<const K extends Field>(
  input: RunningWorkOptions & RunningSelection & { fields: readonly K[] },
): { items: readonly Pick<CodevalancheRunningWorkItem, K>[]; loaded: boolean; refresh: () => void }
export function useCodevalancheRunningWork(input?: RunningWorkOptions): CodevalancheRunningWorkState
export function useCodevalancheRunningWork(input?: RunningWorkOptions & Partial<RunningSelection>) {
  const enabled = input?.enabled ?? true
  const pollMs = input?.pollMs ?? CODEVALANCHE_RUNNING_WORK_POLL_MS
  const scope = useSyncExternalStore(subscribeToCodevalancheSession, notificationSessionScope, () => null)
  const subscribe = useCallback((notify: () => void) =>
    enabled && scope === notificationSessionScope()
      ? subscribeCodevalancheRunningWork(notify, pollMs)
      : ignoreWorkspaceSubscription(),
  [enabled, pollMs, scope])
  const { fields, workspaceId, conversationId } = input ?? {}
  const read = useMemo(() => fields ? selectedRunningWork({ fields, workspaceId, conversationId }) : readCurrentRunningWorkSnapshot,
    [fields, workspaceId, conversationId, scope])
  const state = useSyncExternalStore(subscribe, read, () => EMPTY_STUDIO_RUNNING_WORK)

  return { ...state, refresh: () => { void (runningWorkStreamEnabled ? refreshLiveRunningWork() : loadRunningWork()) } }
}
