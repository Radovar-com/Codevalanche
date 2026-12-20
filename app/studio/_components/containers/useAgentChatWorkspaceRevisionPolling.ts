"use client"

import { useEffect, useRef } from "react"
import { studioRequest } from "../../../../lib/client-runtime/studioRequest.ts"
import type { CodevalancheWorkspaceAgentCoordinationDecision } from "../../../../lib/codevalanche/workspace/workspaceRevision.ts"
import { getStateNotificationClient } from "../../../../lib/desktop/notifications/stateNotificationClient.ts"
import { scheduleQuietStateRead } from "../../../../lib/desktop/notifications/observeStateWithQuietFallback.ts"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

type WorkspaceRevisionObservation = {
  workspaceRevision: string
  workspaceUpdatedAt: string
  coordination?: CodevalancheWorkspaceAgentCoordinationDecision
}

type PollingTarget = Pick<Window, "addEventListener" | "removeEventListener">
/**
 * The page's own answer to "is anyone looking at this?".
 *
 * Injected rather than read off the global so the polling contract can be
 * exercised without a DOM, exactly like `target`.
 */
type PollingVisibilitySource = Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">
type RevisionPollingInput = {
  workspaceId: string
  baselineRevision: string
  selectedPath?: string | null
  onResponse: (baselineRevision: string, response: WorkspaceRevisionObservation) => void
}

const WORKSPACE_REVISION_FALLBACK_MS = 20_000
const WORKSPACE_REVISION_MIN_NOTIFICATION_GAP_MS = 5_000

/** One advisory request at a time; disposal also invalidates fetches that ignore abort. */
export function startAgentChatWorkspaceRevisionPolling(input: RevisionPollingInput & {
  target?: PollingTarget
  visibilitySource?: PollingVisibilitySource
  fetchImpl?: typeof fetch
  notifications?: Pick<ReturnType<typeof getStateNotificationClient>, "subscribe">
  scheduleFallback?: typeof scheduleQuietStateRead
}): () => void {
  const target = input.target ?? window
  const visibility = input.visibilitySource
    ?? (typeof document === "undefined" ? null : document)
  const controller = new AbortController()
  const notifications = input.notifications ?? (typeof document === "undefined" ? null : getStateNotificationClient())
  const scheduleFallback = input.scheduleFallback ?? scheduleQuietStateRead
  const isVisible = () => visibility?.visibilityState !== "hidden"
  let cancelFallback: (() => void) | undefined
  let notificationTimer: ReturnType<typeof setTimeout> | null = null
  let lastReadAt = Number.NEGATIVE_INFINITY
  let inFlight = false
  let invalidatedDuringRead = false
  let notificationQueued = false

  function clearNotificationTimer() {
    if (notificationTimer !== null) clearTimeout(notificationTimer)
    notificationTimer = null
  }

  function stopFallback() {
    cancelFallback?.()
    cancelFallback = undefined
  }

  function armFallback() {
    if (cancelFallback || inFlight || controller.signal.aborted || !isVisible()) return
    cancelFallback = scheduleFallback(() => {
      cancelFallback = undefined
      checkWhenVisible()
    }, WORKSPACE_REVISION_FALLBACK_MS)
  }

  async function check() {
    if (!isVisible() || controller.signal.aborted || inFlight) return
    clearNotificationTimer()
    stopFallback()
    inFlight = true
    lastReadAt = Date.now()
    try {
      const query = new URLSearchParams({ workspaceRevision: input.baselineRevision })
      if (input.selectedPath) query.set("selectedPath", input.selectedPath)
      const route = codevalancheRoutePath("/api/codevalanche/workspaces/:param/agent-coordination", input.workspaceId)
      const response = await studioRequest<Partial<WorkspaceRevisionObservation> | null>(
        `${route}?${query.toString()}`,
        { cache: "no-store", signal: controller.signal, fetchImpl: input.fetchImpl },
      )
      if (!response.ok) return
      const payload = response.body
      if (controller.signal.aborted || !payload
        || typeof payload.workspaceRevision !== "string" || !payload.workspaceRevision
        || typeof payload.workspaceUpdatedAt !== "string" || !payload.workspaceUpdatedAt) return
      input.onResponse(input.baselineRevision, payload as WorkspaceRevisionObservation)
    } catch {
      // Advisory only. Submit/write admission still enforces the actual revision.
    } finally {
      inFlight = false
      if (invalidatedDuringRead) {
        invalidatedDuringRead = false
        checkOnNotification()
      }
      armFallback()
    }
  }
  function checkWhenVisible() {
    void check()
  }

  function checkOnNotification() {
    if (!isVisible() || controller.signal.aborted || notificationTimer !== null) return
    if (inFlight) {
      invalidatedDuringRead = true
      return
    }
    // These sources cover every project. Merge bursts without holding up
    // explicit focus and visibility checks.
    // The next read is due one gap after the last one: a wait until that moment, not a period.
    const dueAt = lastReadAt + WORKSPACE_REVISION_MIN_NOTIFICATION_GAP_MS
    if (dueAt <= Date.now()) {
      void check()
      return
    }
    notificationTimer = setTimeout(() => {
      notificationTimer = null
      void check()
    }, dueAt - Date.now())
  }

  function onNotification() {
    if (!isVisible() || controller.signal.aborted || notificationQueued) return
    notificationQueued = true
    queueMicrotask(() => {
      notificationQueued = false
      checkOnNotification()
    })
  }

  function onVisibilityChange() {
    if (isVisible()) {
      checkWhenVisible()
    } else {
      stopFallback()
      clearNotificationTimer()
    }
  }

  // Running observes registry metadata; files also covers watched legacy project
  // folders. Keep the deadline for changes neither source can promise to report.
  const unsubscribeRunning = notifications?.subscribe("running", onNotification)
  const unsubscribeFiles = notifications?.subscribe("files", onNotification)
  checkWhenVisible()
  target.addEventListener("focus", checkWhenVisible)
  visibility?.addEventListener("visibilitychange", onVisibilityChange)
  return () => {
    controller.abort()
    unsubscribeRunning?.()
    unsubscribeFiles?.()
    clearNotificationTimer()
    stopFallback()
    target.removeEventListener("focus", checkWhenVisible)
    visibility?.removeEventListener("visibilitychange", onVisibilityChange)
  }
}

/** Text edits update the callback, not the polling lifetime. */
export function useAgentChatWorkspaceRevisionPolling(input: RevisionPollingInput & {
  enabled: boolean
  scopeKey: string
}): void {
  const onResponse = useRef(input.onResponse)
  onResponse.current = input.onResponse
  const { enabled, scopeKey, workspaceId, baselineRevision, selectedPath } = input
  useEffect(() => {
    if (!enabled) return
    return startAgentChatWorkspaceRevisionPolling({
      workspaceId,
      baselineRevision,
      selectedPath,
      onResponse: (baseline, response) => onResponse.current(baseline, response),
    })
  }, [enabled, scopeKey, workspaceId, baselineRevision, selectedPath])
}
