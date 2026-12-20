"use client"

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { getCodevalancheSessionSnapshot, subscribeToCodevalancheSession } from "@/lib/codevalanche/session/codevalancheSessionStore"
import { notificationSessionScope } from "@/lib/desktop/notifications/notificationStateRead"
import { createCoalescedRouterRefresh } from "./containers/coalescedRouterRefresh.ts"

import {
  CODEVALANCHE_RUNNING_WORK_NOTICE_POLL_MS,
  readCurrentRunningWorkSnapshot,
  refreshCodevalancheRunningWork,
  retainCodevalancheRunningWorkAbsenceConfirmation,
  runningWorkStreamEnabled,
  subscribeCodevalancheRunningWork,
  subscribeCodevalancheRunningWorkAnswers,
} from "./useCodevalancheRunningWork"
import {
  advanceCodevalancheStudioSidebarTransientRunMisses,
  buildCodevalancheStudioSidebarAttentionKey,
  buildCodevalancheStudioSidebarLiveRunKey,
  didCodevalancheStudioSidebarRunEnd,
  dropCodevalancheStudioSidebarDisownedTransientRuns,
  listCodevalancheStudioSidebarWorkingConversations,
  readCodevalancheStudioSidebarAttention,
  readCodevalancheStudioSidebarLiveRunKeys,
  type CodevalancheStudioSidebarTransientState,
} from "./codevalancheStudioSidebarRowActivity.ts"

const EMPTY_SIDEBAR_ACTIVITY = '["",""]'
const readEmptySidebarActivity = () => EMPTY_SIDEBAR_ACTIVITY

type LocalRunMarks = Readonly<Record<string, CodevalancheStudioSidebarTransientState>>
type StreamRunMarks = Readonly<{
  scope: string | null
  observed: ReadonlyMap<string, "working" | "ended">
}>

const EMPTY_STREAM_MARKS: StreamRunMarks = { scope: null, observed: new Map() }

function observeStreamRunMarks(
  current: StreamRunMarks,
  scope: string,
  local: LocalRunMarks,
  working: ReadonlySet<string>,
  confirmed: boolean,
): StreamRunMarks {
  const previous = current.scope === scope ? current.observed : EMPTY_STREAM_MARKS.observed
  const observed = new Map<string, "working" | "ended">()
  for (const [conversationId, localState] of Object.entries(local)) {
    if (localState !== "running") continue
    const known = previous.get(conversationId)
    if (known === "ended" || (confirmed && known === "working" && !working.has(conversationId))) {
      observed.set(conversationId, "ended")
    } else if (known === "working" || working.has(conversationId)) {
      observed.set(conversationId, "working")
    }
  }
  if (current.scope === scope && observed.size === previous.size
    && [...observed].every(([id, state]) => previous.get(id) === state)) return current
  return { scope, observed }
}

function readStreamRunMarks(local: LocalRunMarks, observation: StreamRunMarks, scope: string | null): LocalRunMarks {
  if (!scope || scope !== observation.scope) return local
  const ended = [...observation.observed].filter(([id, state]) => state === "ended" && local[id] === "running")
  if (ended.length === 0) return local
  const visible = { ...local }
  for (const [id] of ended) delete visible[id]
  return visible
}

/**
 * The conversations with a live run, from the window's single running-work owner.
 *
 * No new poll: the background notice keeps that poll alive for the whole
 * Studio session at the notice cadence, and a subscriber at the same cadence
 * neither adds a request nor speeds the poll up. The subscription stops with
 * the sidebar (the poller is reference-counted and pauses while the window is
 * hidden). The sidebar reads a stable projection directly, so unchanged
 * indicators do not re-render it when the clock advances.
 *
 * A run THIS window drove reports its own end at once; the snapshot may still
 * call it live for one poll interval. So a running -> not-running transition
 * asks the same poll for ONE fresh answer, instead of leaving a spinner on a
 * finished row for up to fifteen seconds. One request per run end, never a loop.
 *
 * It also returns the window's own marks without a "running" that two answers
 * in a row did not list (owner report, 22 Oct 2026): a run that ended while
 * the window looked elsewhere no longer keeps its row turning. An unchanged
 * answer (304) counts as an answer. On the stream, a mark the engine has seen
 * ends on the first confirmed removal. A local mark still awaiting admission
 * has no engine run to remove yet.
 */
export function useCodevalancheStudioSidebarLiveRuns(
  transientStates: Readonly<Record<string, CodevalancheStudioSidebarTransientState>>,
  coordinator?: { subject: { tenantId: string; userId: string }; onCoordinatorSummaryChange(): void },
): { liveRunKeys: ReadonlySet<string>; attention: ReadonlyMap<string, "approval" | "question">; transientStates: Readonly<Record<string, CodevalancheStudioSidebarTransientState>> } {
  const [misses, setMisses] = useState<ReadonlyMap<string, number>>(() => new Map())
  const [streamMarks, setStreamMarks] = useState(EMPTY_STREAM_MARKS)
  const transientRef = useRef(transientStates)
  transientRef.current = transientStates
  const callback = useRef(coordinator); callback.current = coordinator
  const subject = coordinator ? JSON.stringify([coordinator.subject.tenantId, coordinator.subject.userId]) : ""
  const scope = useSyncExternalStore(subscribeToCodevalancheSession, notificationSessionScope, () => null)
  const subscribe = useCallback((notify: () => void) => {
    if (scope !== notificationSessionScope()) return () => {}
    let previous: string | null | undefined
    const refresh = createCoalescedRouterRefresh(() => callback.current?.onCoordinatorSummaryChange())
    const release = subscribeCodevalancheRunningWork(snapshot => {
      notify()
      const hint = snapshot.coordinatorSummaryHint
      if (!snapshot.loaded || snapshot.error || !hint || JSON.stringify([hint.tenantId, hint.userId]) !== subject) return
      if (previous !== undefined && previous !== hint.revision) refresh.refresh()
      previous = hint.revision // The first answer is a baseline, with no extra startup refresh.
    }, CODEVALANCHE_RUNNING_WORK_NOTICE_POLL_MS)
    return () => { release(); refresh.cancel() }
  }, [subject, scope])
  const activityKey = useSyncExternalStore(subscribe, () => {
    const activeSession = getCodevalancheSessionSnapshot().session
    if (subject && (!activeSession || subject !== JSON.stringify([activeSession.tenantId, activeSession.userId]))) {
      return EMPTY_SIDEBAR_ACTIVITY
    }
    const { items } = readCurrentRunningWorkSnapshot()
    return JSON.stringify([buildCodevalancheStudioSidebarLiveRunKey(items), buildCodevalancheStudioSidebarAttentionKey(items)])
  }, readEmptySidebarActivity)
  // Misses count confirmed ANSWERS, 304s included (review A2-01): a quiet
  // window answers 304 forever and publishes nothing, which left a finished
  // row at one miss and turning for hours. The list stored at subscribe time
  // is not an answer either, so mounting the sidebar costs no mark a miss.
  useEffect(() => subscribeCodevalancheRunningWorkAnswers((items) => {
    const listed = listCodevalancheStudioSidebarWorkingConversations(items)
    if (runningWorkStreamEnabled) {
      const liveScope = notificationSessionScope()
      const snapshot = readCurrentRunningWorkSnapshot()
      if (!liveScope || snapshot.sessionScope !== liveScope || !snapshot.loaded || snapshot.error) return
      const local = transientRef.current
      setStreamMarks(current => observeStreamRunMarks(current, liveScope, local, listed, true))
      return
    }
    setMisses((current) => advanceCodevalancheStudioSidebarTransientRunMisses(current, transientRef.current, listed))
  }), [])
  const previousRef = useRef(transientStates)
  const streamScope = runningWorkStreamEnabled ? scope : null
  useEffect(() => {
    const previous = previousRef.current
    previousRef.current = transientStates
    if (runningWorkStreamEnabled) {
      if (!streamScope) {
        setStreamMarks(EMPTY_STREAM_MARKS)
        return
      }
      const snapshot = readCurrentRunningWorkSnapshot()
      const working = snapshot.sessionScope === streamScope && snapshot.loaded && !snapshot.error
        ? listCodevalancheStudioSidebarWorkingConversations(snapshot.items)
        : new Set<string>()
      // An already visible engine row can establish presence on mount. Only a
      // newly confirmed image can establish its absence.
      setStreamMarks(current => observeStreamRunMarks(current, streamScope, transientStates, working, false))
      return
    }
    if (didCodevalancheStudioSidebarRunEnd(previous, transientStates)) void refreshCodevalancheRunningWork()
    // A conversation sent again starts its count afresh, so its new run turns at once.
    const restarted = Object.keys(transientStates).filter((id) => transientStates[id] === "running" && previous[id] !== "running")
    if (restarted.length) setMisses((current) => restarted.some((id) => current.has(id))
      ? new Map([...current].filter(([id]) => !restarted.includes(id))) : current)
  }, [transientStates, streamScope])
  const { liveRunKeys, attention } = useMemo(() => {
    const [key, attentionKey] = JSON.parse(activityKey) as [string, string]
    return { liveRunKeys: readCodevalancheStudioSidebarLiveRunKeys(key), attention: readCodevalancheStudioSidebarAttention(attentionKey) }
  }, [activityKey])
  const effective = useMemo(() => runningWorkStreamEnabled
    ? readStreamRunMarks(transientStates, streamMarks, streamScope)
    : dropCodevalancheStudioSidebarDisownedTransientRuns(transientStates, misses), [transientStates, misses, streamMarks, streamScope])
  const confirmationKey = JSON.stringify(Object.keys(effective).filter(id => effective[id] === "running").sort())
  useEffect(() => {
    if (runningWorkStreamEnabled) return
    const marked = JSON.parse(confirmationKey) as string[]
    if (!marked.length) return
    return retainCodevalancheRunningWorkAbsenceConfirmation(items => {
      const listed = listCodevalancheStudioSidebarWorkingConversations(items)
      return marked.some(id => !listed.has(id))
    })
  }, [confirmationKey])
  return { liveRunKeys, attention, transientStates: effective }
}
