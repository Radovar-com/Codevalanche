import { notifyCodevalancheDesktopEvent, signalCodevalancheConversationChange } from "../../../lib/desktop/codevalancheDesktopNotificationsClient.ts"
import { notificationSessionScope } from "../../../lib/desktop/notifications/notificationStateRead.ts"
import type { ProjectsOverviewView } from "../../../lib/projects/codevalancheProjectsView.ts"
import { readStudioEngineRunningWork, readStudioEngineWorkspaceOverviews } from "./codevalancheStudioEngineState.ts"

import { childCompletion, missionCompletion, type Completion } from "./runningWorkResultNotifications.ts"
import { missionBusy } from "./runningWorkResult.ts"

type QueuedCompletion = Completion & { expected: number }

const completionWindowMs = 400
const pending = new Map<string, { events: QueuedCompletion[]; done: Promise<void> }>()

function hasNoActiveRun(workspaceId: string, conversationId: string) {
  return !readStudioEngineRunningWork().items.some(row => row.workspaceId === workspaceId &&
    row.conversationId === conversationId && (row.liveness === "live" || row.activeChildCount > 0))
}

async function publish({ workspaceId, workspaceName, providerTaskId, conversationId }: Completion) {
  await notifyCodevalancheDesktopEvent({
    soundStillRelevant: () => hasNoActiveRun(workspaceId, conversationId),
    workspaceId, workspaceName, providerTaskId, conversationId, event: "finished", eventId: `codevalanche-run-completed:${providerTaskId}`,
  })
}

function members(view: ProjectsOverviewView) {
  return new Set([view.coordinatorConversationId, ...view.threads.map(thread => thread.conversationId),
    ...(view.tasks ?? []).filter(task => task.activeAssignment && !task.stale).map(task => task.conversationId)])
}

function expectedChildren(event: Completion) {
  const row = readStudioEngineRunningWork().items.find(item => item.workspaceId === event.workspaceId &&
    item.runId === event.providerTaskId)
  return row?.childCount ?? row?.activeChildCount ?? 0
}

// A successful turn is not proof that the rest of the mission has stopped.
// Recheck the latest observations at delivery, including work started during the burst.
async function deliver(workspaceId: string, events: QueuedCompletion[]) {
  const missions = readStudioEngineWorkspaceOverviews(workspaceId).map(view => ({ view, ids: members(view) }))
  const runs = readStudioEngineRunningWork().items.filter(item => item.workspaceId === workspaceId)
  const groups = new Map<string, { events: QueuedCompletion[]; mission?: typeof missions[number] }>()
  for (const event of events) {
    const identified = missionCompletion(event)
    if (identified) { await identified; continue }
    const children = childCompletion(event, Math.max(event.expected, expectedChildren(event)))
    if (children) { await children; continue }
    const matches = missions.filter(mission => mission.ids.has(event.conversationId))
    const mission = matches.length === 1 ? matches[0] : undefined
    const key = mission ? "mission:" + mission.view.coordinatorConversationId : "chat:" + event.conversationId
    let group = groups.get(key)
    if (!group) groups.set(key, group = { events: [], mission })
    group.events.push(event)
  }
  await Promise.all([...groups.values()].map(({ events, mission }) => {
    const latest = events[events.length - 1]!
    const ids = mission?.ids ?? new Set([latest.conversationId])
    const completed = new Set(events.map(event => event.providerTaskId))
    if ((mission && missionBusy(mission.view)) ||
        runs.some(row => (completed.has(row.runId) || (row.conversationId && ids.has(row.conversationId))) &&
          (row.activeChildCount > 0 || (row.liveness === "live" && (!completed.has(row.runId) || row.needsAttention))))) {
      signalCodevalancheConversationChange()
      return
    }
    // A single destination keeps its own deep link. Only a proven shared
    // mission may route multiple distinct conversations to the coordinator.
    if (!mission || events.every(event => event.conversationId === latest.conversationId)) return publish(latest)
    const conversationId = mission.view.coordinatorConversationId
    return publish(events.findLast(event => event.conversationId === conversationId) ?? { ...latest, conversationId })
  }))
}

export function queueRunningWorkCompletion(event: Completion): Promise<void> {
  const scope = notificationSessionScope()
  if (!scope) return publish(event)
  const identified = missionCompletion(event)
  if (identified) return identified
  const key = JSON.stringify([scope, event.workspaceId])
  // A removed parent is not evidence that all its children have finished.
  const queued = { ...event, expected: expectedChildren(event) }
  const existing = pending.get(key)
  if (existing) {
    existing.events.push(queued)
    return existing.done
  }
  const events = [queued]
  // Fixed window from the first completion. A busy project cannot starve delivery.
  const done = new Promise<void>(resolve => setTimeout(resolve, completionWindowMs)).then(() => {
    pending.delete(key)
    if (notificationSessionScope() === scope) return deliver(event.workspaceId, events)
  }).catch(() => { /* Desktop notifications are best effort. */ })
  pending.set(key, { events, done })
  return done
}

export function notifyRunningWorkFailure(event: Completion) {
  return missionCompletion(event) ?? childCompletion(event, expectedChildren(event), true) ?? notifyCodevalancheDesktopEvent({
    ...event, soundStillRelevant: () => hasNoActiveRun(event.workspaceId, event.conversationId),
    event: "failure", eventId: `codevalanche-run-failed:${event.providerTaskId}`,
  })
}
