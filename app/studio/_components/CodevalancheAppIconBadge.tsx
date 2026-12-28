"use client"

// Background synchronization only. Unread notifications are displayed on the
// operating system's app icon; this component must not add in-app controls.

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react"
import { readUnreadNotifications } from "./codevalancheStudioActivityReplies.ts"
import { CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import { desktopBadgeLimit, invokeDesktopBadge } from "../../../lib/desktop/codevalancheDesktopAppearanceContract.ts"
import { startCompletionScheduledBrowserPoll } from "@/lib/ui/browserTimer"
import { getStateNotificationClient, observeWithStateNotifications } from "@/lib/desktop/notifications/stateNotificationClient"
import { runAfterCodevalancheStudioBootAdmission } from "@/lib/ui/codevalancheStudioBackgroundReads"
import { subscribeToCodevalancheWake } from "@/lib/ui/codevalancheWakeSignal"
import type { CodevalancheUnreadNotificationsReport } from "@/lib/codevalanche/workspace/workspaceUnreadNotifications.ts"
import { observeConversationChangesAcrossWindows } from "./codevalancheConversationChanges.ts"
import { mutateConversation } from "./codevalancheStudioConversationData"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { backgroundDemandHeaders, backgroundRetryMs } from "../../../lib/client-runtime/backgroundDemand.ts"
import {
  selectCodevalancheSeenUnreadItems,
  setCodevalancheSeenConversation,
  type CodevalancheSeenConversation,
  type CodevalancheSeenConversations,
  type CodevalancheSeenConversationSlot,
} from "./codevalancheAppIconBadgeSeen.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

const UnreadContext = createContext<((slot: CodevalancheSeenConversationSlot, current: CodevalancheSeenConversation) => void) | null>(null)
type UnreadItems = CodevalancheUnreadNotificationsReport["items"]
/**
 * Owner report 4: the sidebar's per-project lists are read once, so a reply in
 * a project the user is not in never reached its folder. This poll already
 * knows every unread conversation; the sidebar reads the SAME answer (no
 * request of its own). Republished only when the unread set changes, so the
 * 10 s poll re-renders nobody while nothing new arrives.
 */
const UnreadItemsContext = createContext<UnreadItems | null>(null)
const unreadItemsKey = (items: UnreadItems) => items
  .map(item => [
    item.workspaceId, item.conversationId, item.workspaceName, item.title,
    item.lastActivityId ?? "", item.lastActivityOrder ?? "", item.href,
  ].join("\u0000")).join("\n")
const unreadReportKey = (items: UnreadItems) => items
  .map(item => [
    item.workspaceId, item.conversationId, item.workspaceName, item.title,
    item.updatedAt, item.lastActivityId ?? "", item.lastActivityOrder ?? "", item.href,
  ].join("\u0000")).join("\n")
const readReceiptKey = (workspaceId: string, conversationId: string, lastActivityId: string, lastActivityOrder: string | null) =>
  [workspaceId, conversationId, lastActivityId, lastActivityOrder ?? ""].join("\u0000")
const completedRunKey = (workspaceId: string, conversationId: string, runId: string) =>
  [workspaceId, conversationId, runId].join("\u0000")
const MAX_CONFIRMED_READ_RUNS = 128

type ConversationChangedEventDetail = {
  remoteWorkspaceId?: string
  readConversation?: {
    workspaceId: string
    conversationId: string
    lastActivityId: string
    lastActivityOrder: string | null
  }
  conversation?: {
    id?: string
    workspaceId?: string
    lastRunId?: string | null
  }
  completedRun?: {
    workspaceId: string
    conversationId: string
    runId: string
  }
}

let nativeBadgeUpdate = Promise.resolve()
function createNativeBadgeUpdater() {
  // Serialize across sessions, but only reuse a confirmed write from this session.
  let applied: number | null = null
  return (unread: number) => {
    const count = Math.min(unread, desktopBadgeLimit)
    nativeBadgeUpdate = nativeBadgeUpdate.then(async () => {
      if (count === applied) return
      applied = null
      type Icon = { setBadge?: (count: number) => Promise<unknown> }
      const host = (globalThis as unknown as { codevalancheDesktop?: { appIcon?: Icon } }).codevalancheDesktop
      // An interrupted bridge, thrown or rejected, is an unconfirmed write: the next report retries it.
      let result
      try {
        const icon = host?.appIcon
        result = await invokeDesktopBadge(icon?.setBadge?.bind(icon), count)
      } catch { return }
      if (result.ok && result.applied && result.count === count) applied = count
    })
  }
}

export function CodevalancheAppIconBadgeProvider({ children }: { children: ReactNode }) {
  const [report, setReport] = useState<CodevalancheUnreadNotificationsReport | null>(null)
  // Every conversation on screen: the main one and the side chat beside it.
  const [current, setCurrent] = useState<CodevalancheSeenConversations>({})
  const [unreadItems, setUnreadItems] = useState<UnreadItems | null>(null)
  const inFlightMarksRef = useRef(new Set<string>())
  const setCurrentConversation = useCallback((slot: CodevalancheSeenConversationSlot, value: CodevalancheSeenConversation) =>
    setCurrent((seen) => setCodevalancheSeenConversation(seen, slot, value)), [])


  useEffect(() => {
    let active = true, running = false, queued = false
    let revision = 0
    let latest: CodevalancheUnreadNotificationsReport | null = null
    let controller: AbortController | null = null
    let publishedReportKey: string | null = null
    let publishedItemsKey: string | null = null
    const updateNativeBadge = createNativeBadgeUpdater()
    let inFlightReadReceipts: Map<string, string> | null = null
    const confirmedReadRuns = new Set<string>()
    const rememberConfirmedReadRun = (workspaceId: string, conversationId: string, runId: string) => {
      const key = completedRunKey(workspaceId, conversationId, runId)
      if (confirmedReadRuns.has(key)) confirmedReadRuns.delete(key)
      confirmedReadRuns.add(key)
      if (confirmedReadRuns.size > MAX_CONFIRMED_READ_RUNS) {
        const oldest = confirmedReadRuns.values().next().value
        if (oldest !== undefined) confirmedReadRuns.delete(oldest)
      }
    }
    const publish = (next: CodevalancheUnreadNotificationsReport) => {
      latest = next
      const reportKey = unreadReportKey(next.items)
      if (reportKey !== publishedReportKey) {
        publishedReportKey = reportKey
        setReport(next)
      }
      const itemsKey = unreadItemsKey(next.items)
      if (itemsKey !== publishedItemsKey) {
        publishedItemsKey = itemsKey
        setUnreadItems(next.items)
      }
      updateNativeBadge(next.unreadCount)
    }
    let retryAt = 0
    const load = async (external?: AbortSignal, background = false) => {
      if (background && performance.now() < retryAt) return
      if (running) { if (!background) queued = true; return }
      retryAt = 0
      running = true
      const requestedRevision = revision
      const readReceiptsAtStart = new Map<string, string>()
      inFlightReadReceipts = readReceiptsAtStart
      controller = new AbortController()
      const own = controller
      const deadline = setTimeout(() => own.abort(), 20_000)
      // The wake's slot signal is CHAINED onto this read's own controller, not
      // substituted for it (owner review of plan P3): the ceiling only bounds
      // concurrency if the operation stops when its slot expires, and a second
      // controller for the same request would leave two opinions about whether
      // the read is still wanted.
      const abortFromWake = () => own.abort(external?.reason)
      if (external) {
        if (external.aborted) abortFromWake()
        else external.addEventListener("abort", abortFromWake, { once: true })
      }
      try {
        const response = await requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche/unread-notifications"), { cache: "no-store", signal: controller.signal,
          headers: {
            ...(getStateNotificationClient().healthy() ? { 'x-codevalanche-state-notification': '1' } : {}),
            ...(background ? backgroundDemandHeaders : {}),
          },
        })
        if (background) {
          const delay = backgroundRetryMs(response)
          if (delay !== undefined) {
            retryAt = performance.now() + delay
            return
          }
        }
        const data = await readUnreadNotifications(response)
        if (!data || own.signal.aborted) throw new CodevalancheStudioError("unread_unavailable")
        if (!active) return
        // A non-read change or new activity supersedes an in-flight scan.
        if (requestedRevision !== revision) { queued = true; return }
        // Apply exact server-confirmed read receipts that landed while this GET
        // was in flight so a pre-PATCH snapshot never resurrects a cleared item
        // while still retaining newer replies and other projects' notifications.
        let ambiguous = false
        const items: UnreadItems = readReceiptsAtStart.size === 0 ? data.items : data.items.filter((item: UnreadItems[number]) => {
          const receipt = readReceiptsAtStart.get(JSON.stringify([item.workspaceId, item.conversationId]))
          if (receipt === undefined) return true
          if (typeof item.lastActivityId !== "string"
            || (typeof item.lastActivityOrder !== "string" && item.lastActivityOrder !== null)
            || receipt !== readReceiptKey(item.workspaceId, item.conversationId, item.lastActivityId, item.lastActivityOrder)) ambiguous = true
          return false
        })
        // Different replies can arrive in either order. Ask the server once
        // before displaying an old reply or suppressing a newer one.
        if (ambiguous) { queued = true; return }
        publish({ items, unreadCount: items.length })
        getStateNotificationClient().reportRead('unread', true)
      } catch {
        confirmedReadRuns.clear()
        if (active) getStateNotificationClient().reportRead('unread', false)
        // Keep the last known badge count when the read fails.
      }
      finally {
        clearTimeout(deadline)
        external?.removeEventListener("abort", abortFromWake)
        if (inFlightReadReceipts === readReceiptsAtStart) inFlightReadReceipts = null
        running = false
        if (queued && active) { queued = false; void load() }
      }
    }
    const refresh = (event?: Event, external?: AbortSignal) => {
      const detail = (event as CustomEvent<ConversationChangedEventDetail> | undefined)?.detail
      if (detail && !detail.remoteWorkspaceId) {
        const read = detail.readConversation
        // The server confirms exactly which activity was read. Apply that receipt
        // directly instead of issuing a redundant GET for the same state, while
        // reconciling from the server if a different activity is already known.
        if (read && typeof read.workspaceId === "string" && typeof read.conversationId === "string"
          && typeof read.lastActivityId === "string"
          && (typeof read.lastActivityOrder === "string" || read.lastActivityOrder === null)) {
          inFlightReadReceipts?.set(JSON.stringify([read.workspaceId, read.conversationId]),
            readReceiptKey(read.workspaceId, read.conversationId, read.lastActivityId, read.lastActivityOrder))
          const saved = detail.conversation
          const isTerminalActivity = read.lastActivityOrder ? read.lastActivityOrder.split("|")[1] === "1" : true
          if (saved?.workspaceId === read.workspaceId && saved?.id === read.conversationId
            && typeof saved.lastRunId === "string" && saved.lastRunId && isTerminalActivity) {
            rememberConfirmedReadRun(read.workspaceId, read.conversationId, saved.lastRunId)
          }
          if (latest !== null) {
            let hasMismatchedActivity = false
            const items = latest.items.filter((item) => {
              if (item.workspaceId !== read.workspaceId || item.conversationId !== read.conversationId) return true
              if (item.lastActivityId === read.lastActivityId && item.lastActivityOrder === read.lastActivityOrder) return false
              hasMismatchedActivity = true
              return true
            })
            if (items.length !== latest.items.length) publish({ items, unreadCount: items.length })
            if (!hasMismatchedActivity) return Promise.resolve()
          }
        }
        const completedRun = detail.completedRun
        if (completedRun && typeof completedRun.workspaceId === "string" && typeof completedRun.conversationId === "string"
          && typeof completedRun.runId === "string" && latest !== null
          && confirmedReadRuns.has(completedRunKey(completedRun.workspaceId, completedRun.conversationId, completedRun.runId))) {
          return Promise.resolve()
        }
      }
      revision += 1
      // Returned rather than discarded so a wake subscriber can hold its
      // admission slot until the GET lands; the DOM listener below ignores it.
      return load(external)
    }
    // The badge sits on the taskbar, not in anybody's way, and its first read
    // used to go on the wire while the composer was waiting for the permission
    // answer that decides whether it accepts a keystroke. It waits for that
    // fact; every later poll of this same task finds the barrier already open.
    // When push is unavailable, the taskbar still shows the badge while the
    // window is minimized. Keep the fallback read independent of visibility.
    const startPolling = () => {
      confirmedReadRuns.clear()
      // The scheduler invokes once immediately, then on its timer. A failed
      // initial load must not turn every timer into a foreground request.
      let first = latest === null
      return startCompletionScheduledBrowserPoll(
        () => runAfterCodevalancheStudioBootAdmission(() => {
          const background = !first
          first = false
          return load(undefined, background)
        }),
        10_000,
      )
    }
    const stop = observeWithStateNotifications('unread',
      () => { void runAfterCodevalancheStudioBootAdmission(() => refresh()) }, startPolling)
    const stopObserving = observeConversationChangesAcrossWindows()
    window.addEventListener("codevalanche-conversations-changed", refresh)
    // The unread report on a wake goes through the coalesced signal like the
    // read-marking below, so a resume costs one GET however many of the five
    // events it delivers. It is optional work — the badge is on the taskbar,
    // not in anybody's way — so it takes an admission slot rather than jumping
    // the session read.
    const unsubscribeWake = subscribeToCodevalancheWake(({ signal }) => refresh(undefined, signal))
    return () => {
      active = false; stop(); controller?.abort()
      stopObserving()
      window.removeEventListener("codevalanche-conversations-changed", refresh)
      unsubscribeWake()
      updateNativeBadge(0)
    }
  }, [])

  // Seeing a selected conversation counts as reading it only in a visible,
  // focused window. This also works when the sidebar is collapsed. The side
  // chat on screen beside it reads the same way (bug hunt 1.1.10).
  useEffect(() => {
    const seen = selectCodevalancheSeenUnreadItems(report?.items, current)
    if (seen.length === 0) return
    let active = true, reading = false
    const markVisible = async (signal?: AbortSignal) => {
      if (reading || !active || document.visibilityState !== "visible" || !document.hasFocus()) return
      if (document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], dialog[open]')) return
      reading = true
      try {
        for (const item of seen) {
          const markKey = readReceiptKey(item.workspaceId, item.conversationId, item.lastActivityId ?? "", item.lastActivityOrder)
          if (inFlightMarksRef.current.has(markKey)) continue
          inFlightMarksRef.current.add(markKey)
          try {
            await mutateConversation({ workspaceId: item.workspaceId, conversationId: item.conversationId, body: { read: true, readActivity: { id: item.lastActivityId, order: item.lastActivityOrder } }, signal })
          } finally {
            inFlightMarksRef.current.delete(markKey)
          }
        }
      } catch { reading = false }
    }
    void markVisible()
    // ONE WAKE, ONE MARK (plan P3, criterion 3). These were three separate
    // registrations — `focus`, `visibilitychange` and `focusin` — of the SAME
    // handler, so every resume ran it three times and issued three conversation
    // PATCHes; the census at `c0cb79e0e` counted this file as two of the three
    // redundant network calls a wake cost
    // (`_build/plan-20260912/p3/wake-burst-census.json`). The `reading` latch
    // above narrowed the window but did not close it: the three events arrive
    // in the same tick, before the first `await` has set it.
    // Returning the promise is what makes the admission ceiling bind: a listener
    // whose promise is discarded releases its slot the instant it is taken, so
    // four slots would admit everything (see `codevalancheWakeSignal.ts`).
    const unsubscribe = subscribeToCodevalancheWake(({ signal }) => markVisible(signal))
    return () => { active = false; unsubscribe() }
  }, [current, report])

  return <UnreadContext.Provider value={setCurrentConversation}>
    <UnreadItemsContext.Provider value={unreadItems}>{children}</UnreadItemsContext.Provider>
  </UnreadContext.Provider>
}

/** The app-wide unread conversations, or null outside the provider / before the first answer. */
export function useCodevalancheUnreadConversationItems(): UnreadItems | null {
  return useContext(UnreadItemsContext)
}

export function useAppIconBadgeCurrentConversation(workspaceId: string | null, conversationId: string | null, slot: CodevalancheSeenConversationSlot = "main") {
  const setCurrent = useContext(UnreadContext)
  useEffect(() => {
    setCurrent?.(slot, workspaceId && conversationId ? { workspaceId, conversationId } : null)
    return () => setCurrent?.(slot, null)
  }, [setCurrent, workspaceId, conversationId, slot])
}
