"use client"

import { useEffect, useReducer, useRef } from "react"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { localizeCodevalancheFailure } from "@/lib/localization/codevalancheLocalizedFailure.ts"
import { isAbortError } from "@/lib/ai/abort.ts"
import { STUDIO_CONTAINER_ERROR_CODE, StudioContainerError } from "./studioContainerErrors.ts"

import {
  createInitialStudioState,
  selectStudioInspectorState,
  selectStudioPreviewState,
  studioReducer,
} from "@/app/studio/_state/studioReducer"
import type { CodevalancheStudioPreviewStartApproval } from "@/lib/codevalanche/studio/codevalancheStudioTechnicalApprovals.ts"
import type { CodevalancheWorkspacePreviewSession } from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import { waitForCodevalancheWorkspaceBrowserPreviewReady } from "./codevalancheWorkspaceBrowserPreviewClient"
import { subscribeCodevalancheStudioPreviewControllerRefresh } from "../codevalancheStudioWorkspacePreviewRefresh"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { codevalancheWorkspacePreviewRequests } from "../../../../lib/generated/contracts/workspace-routes/index.ts"
import {
  CODEVALANCHE_WORKSPACE_AUTHORITY_FIELD,
  isCodevalancheWorkspaceResponseCurrent,
} from "@/lib/codevalanche/workspace/codevalancheWorkspaceRequestAuthority.ts"

export type PreviewActionResult =
  | { ok: true; session: CodevalancheWorkspacePreviewSession }
  | { ok: false; error: string }

export type PreviewControllerInput = {
  workspaceId: string | null
  selectedPreviewSession: CodevalancheWorkspacePreviewSession | null
  setError: (message: string | null) => void
}

export function needsPreviewPolling(session: CodevalancheWorkspacePreviewSession | null): boolean {
  return session === null || ["installing", "starting", "running"].includes(session.status)
}

export function createPreviewPollingController(input: {
  read: () => Promise<CodevalancheWorkspacePreviewSession | null>
  onSession: (session: CodevalancheWorkspacePreviewSession) => boolean | void
  intervalMs?: number
  setTimeoutImpl?: (callback: () => void | Promise<void>, delayMs: number) => unknown
  clearTimeoutImpl?: (handle: unknown) => void
}) {
  // Lot E — E2 (the Studio's 5 s poll law): the preview status fallback never
  // re-arms under five seconds, even when asked to. What moves a preview is
  // already an event here — the start/stop answers, the refresh subscription,
  // and "after every run" — so this is only the safety net for what nothing
  // here sees. A local constant: the preview-polling test loads these two
  // declarations on their own. RETIRED HERE: a 3 s default.
  const PREVIEW_STATUS_FALLBACK_POLL_MS = 5_000
  const intervalMs = Math.max(PREVIEW_STATUS_FALLBACK_POLL_MS, input.intervalMs ?? PREVIEW_STATUS_FALLBACK_POLL_MS)
  const setTimeoutImpl = input.setTimeoutImpl
    ?? ((callback: () => void | Promise<void>, delayMs: number) =>
      globalThis.setTimeout(() => { void callback() }, delayMs))
  const clearTimeoutImpl = input.clearTimeoutImpl
    ?? ((handle: unknown) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>))
  let running = false
  let generation = 0
  let timeout: unknown = null
  let inFlight: Promise<void> | null = null

  const clearScheduledRefresh = () => {
    if (timeout === null) return
    clearTimeoutImpl(timeout)
    timeout = null
  }
  const scheduleRefresh = () => {
    clearScheduledRefresh()
    if (!running) return
    timeout = setTimeoutImpl(() => {
      timeout = null
      return refresh()
    }, intervalMs)
  }
  const observe = (session: CodevalancheWorkspacePreviewSession) => {
    if (!running) return
    clearScheduledRefresh()
    if (needsPreviewPolling(session)) scheduleRefresh()
  }
  const refresh = () => {
    clearScheduledRefresh()
    if (!running) return Promise.resolve()
    if (inFlight) return inFlight
    const expectedGeneration = generation
    let current!: Promise<void>
    current = Promise.resolve()
      .then(input.read)
      .then((session) => {
        if (!running || generation !== expectedGeneration) return
        if (session === null) {
          scheduleRefresh()
          return
        }
        if (input.onSession(session) === false) return
        observe(session)
      })
      .catch(() => {
        if (running && generation === expectedGeneration) scheduleRefresh()
      })
      .finally(() => {
        if (inFlight === current) inFlight = null
      })
    inFlight = current
    return current
  }

  return {
    start() {
      if (running) return inFlight ?? Promise.resolve()
      running = true
      generation += 1
      return refresh()
    },
    refresh,
    observe,
    stop() {
      running = false
      generation += 1
      clearScheduledRefresh()
      inFlight = null
    },
  }
}

export function usePreviewController(input: PreviewControllerInput) {
  const [studioState, studioDispatch] = useReducer(
    studioReducer,
    { previewSession: input.selectedPreviewSession },
    createInitialStudioState,
  )
  const previewState = selectStudioPreviewState(studioState)
  const inspectorState = selectStudioInspectorState(studioState)
  const hasPreviewUrl = Boolean(previewState.session?.url)
  const canStartPreview = !hasPreviewUrl && (!previewState.session || ["idle", "stopped", "failed"].includes(previewState.session.status))
  const canStopPreview = Boolean(
    previewState.session && (hasPreviewUrl || ["installing", "starting", "running"].includes(previewState.session.status)),
  )
  const previewUrl = previewState.session?.url || ""
  const pollingControllerRef = useRef<ReturnType<typeof createPreviewPollingController> | null>(null)
  /**
   * Which workspace this panel is currently about.
   *
   * Preview start takes seconds and its readiness wait takes longer, so a
   * project switch mid-flight used to deliver project A's session into
   * project B's panel. The generation advances on every switch, and every
   * in-flight request is aborted, so a stale answer is both refused and
   * stopped rather than merely ignored.
   */
  const workspaceGenerationRef = useRef(0)
  const workspaceIdRef = useRef(input.workspaceId)
  workspaceIdRef.current = input.workspaceId
  const workspaceAbortRef = useRef<AbortController | null>(null)
  useEffect(() => {
    workspaceGenerationRef.current += 1
    workspaceAbortRef.current?.abort()
    const controller = new AbortController()
    workspaceAbortRef.current = controller
    return () => {
      controller.abort()
      if (workspaceAbortRef.current === controller) workspaceAbortRef.current = null
    }
  }, [input.workspaceId])

  useEffect(() => {
    studioDispatch({ type: "preview/resetForWorkspace", session: input.selectedPreviewSession })
  }, [input.selectedPreviewSession, input.workspaceId])

  useEffect(() => {
    if (!input.workspaceId) {
      return
    }

    const workspaceId = input.workspaceId
    const generation = workspaceGenerationRef.current
    const controller = createPreviewPollingController({
      read: async () => {
        const { path, method } = codevalancheWorkspacePreviewRequests.GET(workspaceId)
        const sessionResponse = await requestCodevalancheRoute(
          `${path}?${CODEVALANCHE_WORKSPACE_AUTHORITY_FIELD}=${encodeURIComponent(workspaceId)}`,
          { method, cache: "no-store", signal: workspaceAbortRef.current?.signal },
        )
        const sessionPayload = await readJsonResponse(sessionResponse)
        if (!sessionResponse.ok || !sessionPayload?.session) {
          throw new StudioContainerError(STUDIO_CONTAINER_ERROR_CODE.previewStatusReadFailed, sessionPayload?.error || studioT("studio.previewPanel.statusReadFailed"))
        }
        // A poll that outlived its workspace answers "nothing to apply"
        // rather than pushing another project's session into this panel.
        if (!isPreviewResponseCurrent(sessionPayload)) return null
        return sessionPayload.session
      },
      onSession: (session) => {
        if (generation !== workspaceGenerationRef.current) return false
        studioDispatch({ type: "preview/setSession", session })
        return true
      },
    })

    function isPreviewResponseCurrent(payload: Record<string, unknown>) {
      return isCodevalancheWorkspaceResponseCurrent({
        requestGeneration: generation,
        currentGeneration: workspaceGenerationRef.current,
        requestWorkspaceId: workspaceId,
        currentWorkspaceId: workspaceIdRef.current,
        payloadWorkspaceId: payload.workspaceId,
      })
    }
    pollingControllerRef.current = controller
    void controller.start()
    // Q13: the poll stops while no preview runs, so a preview someone ELSE
    // started (the agent's `preview_start`) is read on request: from the
    // Browser's new tab while it is on screen, and after every run.
    const unsubscribeRefresh = subscribeCodevalancheStudioPreviewControllerRefresh({
      workspaceId,
      refresh: () => void controller.refresh(),
    })
    return () => {
      unsubscribeRefresh()
      controller.stop()
      if (pollingControllerRef.current === controller) pollingControllerRef.current = null
    }
  }, [input.workspaceId])

  async function handlePreviewAction(
    action: "start" | "stop",
    permissionGrant?: CodevalancheStudioPreviewStartApproval,
  ): Promise<PreviewActionResult> {
    if (!input.workspaceId) {
      return { ok: false, error: studioT("studio.previewPanel.projectFirst") }
    }

    const workspaceId = input.workspaceId
    const generation = workspaceGenerationRef.current
    const isCurrent = (payload?: Record<string, unknown>) =>
      isCodevalancheWorkspaceResponseCurrent({
        requestGeneration: generation,
        currentGeneration: workspaceGenerationRef.current,
        requestWorkspaceId: workspaceId,
        currentWorkspaceId: workspaceIdRef.current,
        payloadWorkspaceId: payload?.workspaceId,
      })

    studioDispatch({ type: "preview/setMutating", isMutating: true })
    input.setError(null)

    try {
      const { path, method } = codevalancheWorkspacePreviewRequests.POST(workspaceId)
      const response = await requestCodevalancheRoute(
        `${path}?${CODEVALANCHE_WORKSPACE_AUTHORITY_FIELD}=${encodeURIComponent(workspaceId)}`,
        {
          method,
          headers: {
            "Content-Type": "application/json",
          },
          signal: workspaceAbortRef.current?.signal,
          body: JSON.stringify({
            action,
            ...(action === "start" && permissionGrant
              ? { permissionGrant }
              : {}),
          }),
        },
      )
      const payload = await readJsonResponse(response)
      if (!response.ok || !payload?.session) {
        throw new StudioContainerError(STUDIO_CONTAINER_ERROR_CODE.previewActionFailed, payload?.error || studioT(action === "start" ? "studio.previewPanel.startFailed" : "studio.previewPanel.stopFailed"))
      }
      // The user switched projects while this was in flight. The action did
      // happen on the workspace it was asked for; what must not happen is
      // painting its session onto the project now on screen.
      if (!isCurrent(payload)) return { ok: false, error: studioT("studio.previewPanel.movedProject") }
      let nextSession = payload.session
      studioDispatch({ type: "preview/setSession", session: nextSession })
      pollingControllerRef.current?.observe(nextSession)
      if (action === "start") {
        nextSession = await waitForCodevalancheWorkspaceBrowserPreviewReady({
          workspaceId,
          initialSession: nextSession,
          // The workspace's own signal, so a project switch ABORTS the
          // readiness wait instead of leaving it polling a dead panel.
          signal: workspaceAbortRef.current?.signal ?? new AbortController().signal,
          onSession: (session) => {
            if (!isCurrent()) return
            studioDispatch({ type: "preview/setSession", session })
            pollingControllerRef.current?.observe(session)
          },
        })
        if (!isCurrent()) return { ok: false, error: studioT("studio.previewPanel.movedProject") }
        studioDispatch({ type: "preview/setSession", session: nextSession })
        pollingControllerRef.current?.observe(nextSession)
      }
      return { ok: true, session: nextSession }
    } catch (previewError) {
      const message = localizeCodevalancheFailure(previewError, `${studioT(action === "start" ? "studio.previewPanel.startFailed" : "studio.previewPanel.stopFailed")} ${studioT("studio.failure.retryHint")}`, studioT)
      // An abort IS the workspace switch: reporting it as a preview failure
      // would put an error banner on a project that never asked for one.
      if (!isCurrent()) return { ok: false, error: message }
      // Stop pressed while this start waited is the person's own choice, not
      // a failure: no banner over the panel they have just stopped.
      if (isAbortError(previewError)) return { ok: false, error: message }
      // eslint-disable-next-line no-console -- the raw cause stays in the log; the person sees the localized sentence
      console.warn("Codevalanche preview action failed", previewError)
      input.setError(message)
      return { ok: false, error: message }
    } finally {
      studioDispatch({ type: "preview/setMutating", isMutating: false })
    }
  }

  return {
    state: previewState,
    inspectorState,
    dispatch: studioDispatch,
    previewUrl,
    canStartPreview,
    canStopPreview,
    onTogglePreviewToolbar: () => studioDispatch({ type: "preview/toggleToolbarExpanded" }),
    onStartPreview: (permissionGrant: CodevalancheStudioPreviewStartApproval) =>
      handlePreviewAction("start", permissionGrant),
    onStopPreview: () => handlePreviewAction("stop"),
    onRefreshPreview: () => studioDispatch({ type: "preview/incrementRefreshKey" }),
  }
}

async function readJsonResponse(
  response: Response,
): Promise<{ error?: string; session?: CodevalancheWorkspacePreviewSession } & Record<string, unknown>> {
  const text = await response.text()
  if (!text.trim()) {
    return {}
  }
  return JSON.parse(text) as { error?: string; session?: CodevalancheWorkspacePreviewSession } & Record<string, unknown>
}
