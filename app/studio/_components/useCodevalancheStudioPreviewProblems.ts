"use client"

import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, requestCodevalancheRoute } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { codevalancheWorkspacePreviewLogsRequests } from "../../../lib/generated/contracts/workspace-routes/index.ts"
import { useCallback, useEffect, useMemo, useReducer, useRef, type RefObject } from "react"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { CODEVALANCHE_STUDIO_ERROR_CODE, CodevalancheStudioError } from "./codevalancheStudioErrors.ts"

import {
  buildCodevalanchePreviewProblemLaunch,
  buildCodevalanchePreviewProblemsBadge,
  createInitialCodevalanchePreviewProblemsState,
  MAX_CODEVALANCHE_PREVIEW_PROBLEM_LOG_LINES,
  reduceCodevalanchePreviewProblems,
  selectActiveCodevalanchePreviewProblems,
  summarizeCodevalanchePreviewProblemHistory,
} from "@/lib/codevalanche/workspace/workspacePreviewProblems.ts"
import { isCodevalanchePreviewInspectorFrameMessage, isCodevalancheOwnFrameMessageEvent, type CodevalanchePreviewInspectorFrameMessage } from "@/lib/codevalanche/workspace/workspacePreviewInspectorProtocol.ts"
import type { CodevalancheWorkspacePreviewSession } from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import { startVisibleCompletionScheduledBrowserPoll } from "@/lib/ui/browserTimer"

const PREVIEW_PROBLEM_LOG_POLL_INTERVAL_MS = 5_000

type PreviewLogsResponse = {
  launch?: {
    error?: string | null
    launchId?: string | null
    startedAt?: string | null
    status?: CodevalancheWorkspacePreviewSession["status"]
    url?: string | null
    workspaceId?: string
  } | null
  log?: string
  ok?: boolean
  unavailableReason?: string | null
}

/**
 * Preview problems are ingested from the authorities that already exist: the
 * preview session record, the preview log route, and the preview page's own
 * diagnostics. Nothing else is read, and every event carries the launch it came
 * from so a retired launch cannot speak for the current one.
 */
export function useCodevalancheStudioPreviewProblems(input: {
  previewIframeRef: RefObject<HTMLIFrameElement | null>
  session: CodevalancheWorkspacePreviewSession | null
  workspaceId: string
  /** A directly viewed native page has no managed log or iframe authority. */
  transport?: "preview" | "native"
  /** An explicit result from the selected native page's local listener probe. */
  nativeReachability?: boolean | null
}) {
  const [state, dispatch] = useReducer(
    reduceCodevalanchePreviewProblems,
    undefined,
    createInitialCodevalanchePreviewProblemsState,
  )
  const activeLaunchKeyRef = useRef<string | null>(null)
  activeLaunchKeyRef.current = state.activeLaunchKey

  const sessionStatus = input.session?.status ?? null
  const sessionUrl = input.session?.url ?? null
  const sessionLaunchId = input.session?.launchId ?? null
  const sessionError = input.session?.error ?? null

  useEffect(() => {
    dispatch({ type: "reset" })
  }, [input.workspaceId])

  useEffect(() => {
    dispatch({ now: new Date().toISOString(), session: input.session, type: "session_snapshot" })
    // The session object identity changes on every poll; the fields below are
    // what actually decides whether this is a new launch or a new failure.
  }, [sessionError, sessionLaunchId, sessionStatus, sessionUrl])

  useEffect(() => {
    if (input.transport !== "native" || typeof input.nativeReachability !== "boolean") return
    const launch = buildCodevalanchePreviewProblemLaunch(input.session)
    if (!launch) return
    dispatch({ type: "native_reachability", launchKey: launch.launchKey, reachable: input.nativeReachability, now: new Date().toISOString() })
  }, [input.nativeReachability, input.transport, sessionLaunchId, sessionStatus, sessionUrl])

  useEffect(() => {
    if (input.transport === "native" || !input.workspaceId || !sessionStatus || sessionStatus === "idle") {
      return
    }
    let cancelled = false
    const controller = new AbortController()

    async function readPreviewProblemEvidence() {
      try {
        const { path, method } = codevalancheWorkspacePreviewLogsRequests.GET(input.workspaceId)
        const response = await requestCodevalancheRoute(
          `${path}?lines=${MAX_CODEVALANCHE_PREVIEW_PROBLEM_LOG_LINES}`,
          { method, cache: "no-store", signal: controller.signal, timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS },
        )
        if (!response.ok) {
          throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.previewLogReadFailed, studioT("studio.preview.logReadFailed", { status: response.status }))
        }
        const payload = await response.json() as PreviewLogsResponse
        if (cancelled) return
        const launch = payload.launch
          ? buildCodevalanchePreviewProblemLaunch({
            ...(input.session ?? {}),
            launchId: payload.launch.launchId ?? undefined,
            startedAt: payload.launch.startedAt ?? null,
            status: payload.launch.status ?? "idle",
            url: payload.launch.url ?? null,
            workspaceId: payload.launch.workspaceId || input.workspaceId,
          } as CodevalancheWorkspacePreviewSession)
          : null
        if (!launch || !payload.log) return
        dispatch({
          launchKey: launch.launchKey,
          logTail: payload.log,
          now: new Date().toISOString(),
          type: "log_snapshot",
        })
      } catch (error) {
        if (cancelled || (error instanceof DOMException && error.name === "AbortError")) return
        dispatch({
          // Ș3: a log read the engine never answered says so in the person's language.
          message: (error as { code?: unknown } | null)?.code === "native_request_timeout" ? studioT("studio.failure.appBusy") : error instanceof Error ? error.message : studioT("studio.previewEvidence.readFailed"),
          now: new Date().toISOString(),
          type: "transport_failure",
        })
      }
    }

    // D3: stops when the preview is idle or the hook unmounts (the effect's
    // cleanup), and while the window is hidden — zero log reads then; one read
    // on the way back. Serialized: a slow log read never overlaps the next.
    const cancelPoll = startVisibleCompletionScheduledBrowserPoll(readPreviewProblemEvidence, PREVIEW_PROBLEM_LOG_POLL_INTERVAL_MS)
    return () => {
      cancelled = true
      controller.abort()
      cancelPoll()
    }
  }, [input.transport, input.workspaceId, sessionStatus, sessionLaunchId, sessionUrl])

  const onPreviewDiagnostic = useCallback((message: Extract<CodevalanchePreviewInspectorFrameMessage, { type: "preview_diagnostic" | "runtime_error" }>) => {
    const launchKey = activeLaunchKeyRef.current
    if (!launchKey) return
    dispatch({
      launchKey,
      level: message.type === "preview_diagnostic" ? message.diagnostic.level : "error",
      message: message.type === "preview_diagnostic" ? message.diagnostic.message : message.message,
      now: new Date().toISOString(),
      source: message.type === "preview_diagnostic" ? message.diagnostic.source : message.source,
      type: "page_diagnostic",
    })
  }, [])

  useEffect(() => {
    if (input.transport === "native") return
    function handleMessage(event: MessageEvent) {
      // CV-026: this frame (source) at its sandboxed origin, nothing else.
      if (!isCodevalancheOwnFrameMessageEvent(event, input.previewIframeRef.current?.contentWindow)) return
      if (!isCodevalanchePreviewInspectorFrameMessage(event.data)) return
      if (event.data.type === "preview_diagnostic" || event.data.type === "runtime_error") {
        onPreviewDiagnostic(event.data)
      }
    }

    window.addEventListener("message", handleMessage)
    return () => window.removeEventListener("message", handleMessage)
  }, [input.previewIframeRef, input.transport, onPreviewDiagnostic])

  const activeProblems = useMemo(() => selectActiveCodevalanchePreviewProblems(state), [state])
  const badge = useMemo(() => buildCodevalanchePreviewProblemsBadge(state), [state])
  const history = useMemo(() => summarizeCodevalanchePreviewProblemHistory(state), [state])
  const reset = useCallback(() => dispatch({ type: "reset" }), [])

  return { activeProblems, badge, history, onPreviewDiagnostic, reset, state }
}
