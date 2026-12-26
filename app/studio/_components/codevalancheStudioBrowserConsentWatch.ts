"use client"

import { useCallback, useEffect, useState, useSyncExternalStore } from "react"

import {
  decideCodevalancheDesktopBrowserConsentViaApi,
  fetchPendingCodevalancheDesktopBrowserConsentsViaApi,
  waitForCodevalancheDesktopBrowserConsentChangeViaApi,
} from "@/lib/desktop/codevalancheDesktopBrowserDataClient"
import {
  CODEVALANCHE_DESKTOP_BROWSER_CONSENT_NO_REQUESTS,
  createCodevalancheDesktopBrowserConsentWatch,
  readCodevalancheBrowserConsentDeadline,
  type CodevalancheBrowserConsentDeadline,
  type CodevalancheDesktopBrowserConsentRequests,
  type CodevalancheDesktopBrowserConsentWatch,
} from "@/lib/desktop/codevalancheDesktopBrowserConsentWatch"
import { openStateAnnouncements } from "@/lib/desktop/notifications/stateAnnouncements"
import { startCompletionScheduledBrowserPoll, startVisibleCompletionScheduledBrowserPoll } from "@/lib/ui/browserTimer"

export {
  describeCodevalancheBrowserConsentAnswerFailure,
  formatCodevalancheBrowserConsentRemaining,
} from "@/lib/desktop/codevalancheDesktopBrowserConsentWatch"

/**
 * The Studio's one watch over the questions the agent's browser is waiting on.
 *
 * This is the Browser panel's existing consent poll, moved here unchanged (same
 * five-second cadence, same completion-scheduled timer, same route) so the
 * conversation reads the same list instead of starting a second poll. The
 * panel holds it while it is mounted, as before; the open conversation holds
 * it while its run is live, the only time the agent can be waiting on an
 * answer. See `lib/desktop/codevalancheDesktopBrowserConsentWatch.ts`.
 *
 * CU-W10 B04: while the conversation's run is live it holds the project as a
 * LIVE holder, and the five-second read becomes one held ask that the server
 * answers the moment a question is asked or answered. The five seconds stay
 * the wait after a failed ask and the Browser panel's read with no live run.
 */
const BROWSER_CONSENT_POLL_MS = 5_000

export const codevalancheStudioBrowserConsentWatch: CodevalancheDesktopBrowserConsentWatch =
  createCodevalancheDesktopBrowserConsentWatch({
    fetchPending: (workspaceId) => fetchPendingCodevalancheDesktopBrowserConsentsViaApi({ workspaceId }),
    waitForChange: (input) => waitForCodevalancheDesktopBrowserConsentChangeViaApi(input),
    announcements: (onHealthy) => openStateAnnouncements("browser-consent", onHealthy),
    decide: (input) => decideCodevalancheDesktopBrowserConsentViaApi(input),
    startPoll: (task) => startVisibleCompletionScheduledBrowserPoll(task, BROWSER_CONSENT_POLL_MS),
    startLivePoll: (task) => startCompletionScheduledBrowserPoll(task, BROWSER_CONSENT_POLL_MS),
  })

/**
 * The questions pending for one project. `active` decides whether THIS surface
 * keeps the shared poll running; a surface that is not active still sees what
 * another surface's poll found. `live` (CU-W10 B04): this surface holds the
 * project for a live run, so the shared poll is a held ask while it does.
 */
export function useCodevalancheStudioBrowserConsentRequests(input: {
  workspaceId: string | null
  active: boolean
  live?: boolean
  watch?: CodevalancheDesktopBrowserConsentWatch
}): CodevalancheDesktopBrowserConsentRequests {
  const watch = input.watch ?? codevalancheStudioBrowserConsentWatch
  const workspaceId = input.workspaceId || null
  const live = input.live === true
  const subscribe = useCallback((listener: () => void) => watch.subscribe(workspaceId, listener), [watch, workspaceId])
  const read = useCallback(() => watch.read(workspaceId), [watch, workspaceId])
  const requests = useSyncExternalStore(subscribe, read, () => CODEVALANCHE_DESKTOP_BROWSER_CONSENT_NO_REQUESTS)
  useEffect(() => {
    if (!input.active || !workspaceId) return
    return watch.retain(workspaceId, { live })
  }, [watch, workspaceId, input.active, live])
  return requests
}

/**
 * #198 (13 Oct 2026): the clock of a browser question, as the clock moves.
 * Ticks once a second only while a deadline is counting down; a question
 * without one (every question a run asks) sets no timer at all. The pure
 * reading and the late-answer sentences live beside the watch
 * (`lib/desktop/codevalancheDesktopBrowserConsentWatch.ts`).
 */
export function useCodevalancheBrowserConsentDeadline(expiresAt: string | null | undefined): CodevalancheBrowserConsentDeadline {
  const [nowMs, setNowMs] = useState(() => Date.now())
  useEffect(() => {
    const current = readCodevalancheBrowserConsentDeadline(expiresAt, nowMs)
    if (current.kind !== "counting") return
    // Wake on the countdown's next whole second, which is also the deadline itself.
    const timer = window.setTimeout(() => setNowMs(Date.now()), current.remainingMs % 1_000 || 1_000)
    return () => window.clearTimeout(timer)
  }, [expiresAt, nowMs])
  return readCodevalancheBrowserConsentDeadline(expiresAt, nowMs)
}
