import { getCodevalancheSessionSnapshot } from "../../../lib/codevalanche/session/codevalancheSessionStore.ts"
import { notificationSessionScope } from "../../../lib/desktop/notifications/notificationStateRead.ts"
import { notifyCodevalancheDesktopEvent, signalCodevalancheConversationChange } from "../../../lib/desktop/codevalancheDesktopNotificationsClient.ts"
import type { ProjectsOverviewView } from "../../../lib/projects/codevalancheProjectsView.ts"
import {
  readStudioEngineObservedMissions, readStudioEngineRunningWork,
  readStudioEngineWorkspaceOverviews, subscribeStudioEngineProjectOverviews, subscribeStudioEngineRun,
} from "./codevalancheStudioEngineState.ts"
import { loadCodevalancheSubagentSummaries } from "./codevalancheSubagentTranscriptStore.ts"
import { awaitingChildren, readWorkerVerdicts, rememberChildren, summaries } from "./runningWorkResultChildren.ts"
import { watchObservedRunningWork } from "./codevalancheObservedRunningWork.ts"
import { runningWorkStreamEnabled, subscribeCodevalancheRunningWorkAnswers } from "./useCodevalancheRunningWork.ts"
import { observeClosedProjects } from "./runningWorkClosedProjects.ts"
import { publishProjectNotifications, publishRunningWorkNotifications, watchProjectNotificationFocus } from "./useCodevalancheStudioProjectsNotifications.ts"
import { missionWorkResult } from "./runningWorkResult.ts"
import { readCodevalancheWebStorageItem, writeCodevalancheWebStorageItem } from "../../../lib/ui/codevalancheRenamedWebStorage.ts"

export type Completion = {
  workspaceId: string
  workspaceName: string
  conversationId: string
  providerTaskId: string
}

type Destination = Pick<Completion, "workspaceId" | "conversationId">
const pending = new Set<string>()
const awaitingRun = new Map<string, Map<string, string>>()
const awaitingRemoval = new Set<string>()
const delivered = new Set<string>()
const watching = new Map<string, () => void>()
let owner: string | null = null

function currentScope() {
  const scope = notificationSessionScope()
  if (owner !== scope) {
    owner = scope
    pending.clear()
    awaitingRun.clear()
    awaitingRemoval.clear()
    delivered.clear()
    for (const stop of watching.values()) stop()
    watching.clear()
  }
  return scope
}

function keyOf({ workspaceId, conversationId }: Destination) {
  return JSON.stringify([workspaceId, conversationId])
}

// A small receipt history also covers out-of-order replays after a retry.
// Persist only opaque identifiers, never names, run details or conclusions.
const receiptLimit = 64
async function digest(parts: string[]) {
  const bytes = new TextEncoder().encode(JSON.stringify(parts))
  const hash = await globalThis.crypto?.subtle?.digest("SHA-256", bytes).catch(() => null)
  return hash && Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("")
}

async function announce(target: Destination, identity: string, failure: boolean, missionResult: boolean, soundStillRelevant: () => boolean, soundRunId?: string) {
  const scope = currentScope()
  const session = getCodevalancheSessionSnapshot().session
  if (!scope || !session) return
  const subject = [session.tenantId, session.userId, keyOf(target)]
  const [destination, receipt] = await Promise.all([digest(subject), digest([...subject, identity])])
  if (notificationSessionScope() !== scope) return
  const key = receipt || JSON.stringify([...subject, identity])
  if (delivered.has(key)) return
  delivered.add(key)
  if (delivered.size > receiptLimit) delivered.delete(delivered.values().next().value!)
  if (destination && receipt) {
    // Without storage the session still remembers (`delivered` above).
    const storageKey = "codevalanche.workResult:" + destination
    const previous = readCodevalancheWebStorageItem(() => window.localStorage, storageKey)?.split(",") ?? []
    if (previous.includes(receipt)) return
    writeCodevalancheWebStorageItem(() => window.localStorage, storageKey, [receipt, ...previous].slice(0, receiptLimit).join(","))
  }
  const id = "work-result:" + (receipt || Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-"))
  // Keep the private project label in Activity, even when a worker callback
  // (rather than the overview) supplied the destination.
  await notifyCodevalancheDesktopEvent({
    workspaceId: target.workspaceId, conversationId: target.conversationId,
    missionResult, soundStillRelevant, soundRunId,
    event: failure ? "failure" : "finished", eventId: id, providerTaskId: id,
  })
}

// Keep the existing cursor-driven reader alive only for known children.
// The final verdict must arrive even when the Activity panel is closed.
function watchChildren(key: string, runId: string, check: () => void) {
  if (watching.has(key)) return
  const stop = subscribeStudioEngineRun(runId, check)
  const release = runningWorkStreamEnabled && readStudioEngineRunningWork().cursor
    ? watchObservedRunningWork(runId, () => loadCodevalancheSubagentSummaries(runId, { force: true }),
      { readOnMount: true, hasWorkingChild: () => true }) : undefined
  watching.set(key, () => { stop(); release?.(); watching.delete(key) })
}

/** F06: work nobody checked yet, or whose check runs now or no longer holds, holds the final alert (what waits for the owner has its own). */
function checkUnconfirmed(view: ProjectsOverviewView) {
  return !!view.tasks?.some(task => !task.stale && (task.check?.checking || task.check?.rerunning || task.ownerStatus?.group === "to_check"))
}

function considerMission(target: Destination, view: ProjectsOverviewView, receipt = false) {
  const key = keyOf(target)
  awaitingRemoval.delete(key)
  const expected = awaitingRun.get(key)
  if (expected) {
    for (const [conversation, run] of expected) {
      const worker = view.missionResult?.workers.find(item => item.conversationId === conversation)
      if (worker?.runId === run || worker?.previous?.some(item => item.runId === run)) expected.delete(conversation)
    }
    if (expected.size) return
    awaitingRun.delete(key)
  }
  const running = readStudioEngineRunningWork().items
  for (const row of running) {
    if (row.workspaceId === target.workspaceId && row.activeChildCount > 0 &&
        view.missionResult?.workers.some(worker => worker.runId === row.runId && worker.conversationId === row.conversationId)) {
      rememberChildren(target.workspaceId, row.runId, row.childCount || row.activeChildCount)
    }
  }
  const result = missionWorkResult(view)
  if (!result || checkUnconfirmed(view)) {
    pending.add(key)
    return
  }
  if (!receipt && !pending.has(key)) return // Opening an already settled project is silent.
  if (running.some(row => row.workspaceId === target.workspaceId && row.conversationId &&
      result.conversations.has(row.conversationId) && (row.liveness === "live" || row.activeChildCount > 0))) {
    pending.add(key)
    awaitingRemoval.add(key)
    return
  }
  const { waiting, totals } = readWorkerVerdicts(target.workspaceId, result)
  if (waiting) {
    pending.add(key)
    const scope = currentScope()
    const watchKey = JSON.stringify([key, waiting])
    watchChildren(watchKey, waiting, () => {
      if (currentScope() !== scope || awaitingChildren(target.workspaceId, waiting)) return
      watching.get(watchKey)?.()
      const latest = readStudioEngineWorkspaceOverviews(target.workspaceId)
        .find(item => item.coordinatorConversationId === target.conversationId)
      if (pending.has(key)) void considerMission(target, latest ?? view)
    })
    return
  }
  pending.delete(key)
  const failure = !!(totals.failed || totals.stopped || totals.denied)
  return announce(target, result.identity, failure, true, () => {
    const latest = readStudioEngineWorkspaceOverviews(target.workspaceId)
      .find(item => item.coordinatorConversationId === target.conversationId)
    if (!latest || checkUnconfirmed(latest) || pending.has(key) || awaitingRun.has(key)) return false
    const next = missionWorkResult(latest)
    if (!next || next.identity !== result.identity || readStudioEngineRunningWork().items.some(row =>
      row.workspaceId === target.workspaceId && row.conversationId && next.conversations.has(row.conversationId) &&
      (row.liveness === "live" || row.activeChildCount > 0))) return false
    const verdict = readWorkerVerdicts(target.workspaceId, next)
    if (verdict.waiting || verdict.totals.stopped || verdict.totals.denied) return false
    return failure ? verdict.totals.failed > 0 : verdict.totals.failed === 0 && verdict.totals.done === next.workers.length
  })
}

// Called by the existing Studio-lifetime running-work notice. No extra poll.
export function observeRunningWorkResults() {
  const consider = (workspaceId: string, view: ProjectsOverviewView, runsOnly = false) => {
    if (!runsOnly) publishProjectNotifications({ workspaceId, coordinatorConversationId: view.coordinatorConversationId, overview: view })
    const target = { workspaceId, conversationId: view.coordinatorConversationId }
    if (view.missionResult?.workers.length && (!runsOnly || awaitingRemoval.has(keyOf(target)))) void considerMission(target, view)
    return pending.has(keyOf(target))
  }
  // No pane follows a closed project: what it asks and its end are read when its runs change.
  const closed = observeClosedProjects((workspaceId, view) => !!currentScope() && consider(workspaceId, view))
  const update = (runsOnly = false) => {
    if (!currentScope()) return
    for (const { workspaceId, view } of readStudioEngineObservedMissions()) {
      if (!closed.reads(workspaceId)) consider(workspaceId, view, runsOnly)
    }
  }
  const releaseFocus = watchProjectNotificationFocus()
  const release = subscribeStudioEngineProjectOverviews(() => update())
  const releaseRuns = subscribeCodevalancheRunningWorkAnswers(items => { publishRunningWorkNotifications(items); closed.runs(items); if (awaitingRemoval.size) update(true) })
  update()
  return () => { release(); releaseRuns(); closed.release(); releaseFocus() }
}

/** Only an identified attempt can claim a worker event. Old attempts stay silent. */
export function missionCompletion(event: Completion): Promise<void> | null {
  if (!currentScope()) return null
  const matches = readStudioEngineWorkspaceOverviews(event.workspaceId).filter(view =>
    view.missionResult?.workers.length && (view.coordinatorConversationId === event.conversationId ||
      view.missionResult.workers.some(worker => worker.conversationId === event.conversationId)))
  if (matches.length !== 1) return null
  const view = matches[0]!
  const worker = view.missionResult!.workers.find(item => item.conversationId === event.conversationId)
  const target = { workspaceId: event.workspaceId, conversationId: view.coordinatorConversationId }
  signalCodevalancheConversationChange()
  if (worker && worker.runId !== event.providerTaskId) {
    if (!worker.previous?.some(prior => prior.runId === event.providerTaskId)) {
      const key = keyOf(target)
      const expected = awaitingRun.get(key) ?? new Map<string, string>()
      expected.set(event.conversationId, event.providerTaskId)
      awaitingRun.set(key, expected)
      pending.add(key)
    }
    return Promise.resolve()
  }
  const identified = !!worker || view.threads.some(thread => thread.startedByRunId === event.providerTaskId)
  return considerMission(target, view, identified) ?? Promise.resolve()
}

// Background children can outlive the parent row. Their existing transcript
// store emits the final native verdict even when the parent has disappeared.
export function childCompletion(event: Completion, expected: number, failed = false): Promise<void> | null {
  const scope = currentScope()
  if (!scope) return null
  const { workspaceId, providerTaskId: runId } = event
  const key = JSON.stringify([workspaceId, event.conversationId, runId])
  if (watching.has(key)) return Promise.resolve()
  const children = summaries(workspaceId, runId)
  if (!expected && !children.length) return null
  const known = new Set(children.map(child => child.childId))
  function check() {
    if (notificationSessionScope() !== scope) { currentScope(); return }
    const current = summaries(workspaceId, runId)
    for (const child of current) known.add(child.childId)
    if (current.length < Math.max(expected, known.size) || current.some(child => child.status === "working")) return
    watching.get(key)?.()
    const failure = failed || current.some(child => child.status === "failed" || child.status === "stopped")
    return announce(event, key, failure, false, () => {
      const latest = summaries(workspaceId, runId)
      return latest.length >= Math.max(expected, known.size) && latest.every(child => child.status !== "working" && child.status !== "stopped")
        && (failed || latest.some(child => child.status === "failed")) === failure
        && !readStudioEngineRunningWork().items.some(row => row.workspaceId === workspaceId &&
          row.conversationId === event.conversationId && row.liveness === "live")
    }, runId)
  }
  const ready = check()
  if (ready) return ready
  signalCodevalancheConversationChange()
  watchChildren(key, runId, check)
  return Promise.resolve()
}
