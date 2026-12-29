"use client"

import { readActivityContext } from "./codevalancheStudioActivityReplies.ts"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRouteFetchWithin } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { codevalancheWorkspaceConversationActivityContextRequests } from "../../../lib/generated/contracts/workspace-routes/index.ts"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { createCodevalancheStudioRequestError } from "./codevalancheStudioFailureMessage.ts" // #155 (b)
import { CODEVALANCHE_STUDIO_ERROR_CODE, CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import {
  createCodevalancheStudioActivityContextClientState,
  projectCodevalancheStudioActivityContextMutation,
  reduceCodevalancheStudioActivityContextClientState,
  type CodevalancheStudioActivityContextClientAction,
  type CodevalancheStudioActivityContextClientSnapshot,
  type CodevalancheStudioActivityContextClientState,
  type CodevalancheStudioActivityContextMutation,
} from "./codevalancheStudioActivityContextClient"

// 28 Nov 2026 (Ș3): through the door, so a request the engine never answers ends at 35 s.
const requestRouteWithin = codevalancheRouteFetchWithin(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)

export type CodevalancheStudioActivityContextController = Readonly<{
  context: CodevalancheStudioActivityContextClientSnapshot | null
  loading: boolean
  saving: boolean
  error: string | null
  refresh(): Promise<void>
  mutate(mutation: CodevalancheStudioActivityContextMutation): Promise<CodevalancheStudioActivityContextClientSnapshot>
  pinMessage(messageId: string): Promise<void>
  updatePin(pinId: string, update: { label?: string; done?: boolean }): Promise<void>
  unpinMessage(pinId: string): Promise<void>
  createMarker(input: {
    markerId?: string
    messageId: string
    startOffset: number
    endOffset: number
    style: "highlight" | "underline"
    color: "yellow" | "green" | "blue" | "purple" | "red"
  }): Promise<void>
  updateMarker(markerId: string, update: { label?: string; done?: boolean }): Promise<void>
  deleteMarker(markerId: string): Promise<void>
}>

export function useCodevalancheStudioActivityContext(input: {
  workspaceId: string
  conversationId: string
  enabled?: boolean
}): CodevalancheStudioActivityContextController {
  const enabled = input.enabled ?? true
  const identity = `${input.workspaceId}\u0000${input.conversationId}`
  const visit = useMemo(() => ({ identity, enabled }), [identity, enabled])
  const activeVisitRef = useRef<typeof visit | null>(visit)
  const readRequestIdRef = useRef(0)
  const requestIdRef = useRef(0)
  const stateRef = useRef<CodevalancheStudioActivityContextClientState | null>(null)
  const [state, setState] = useState<CodevalancheStudioActivityContextClientState | null>(null)
  const [loading, setLoading] = useState(enabled)
  const [loadError, setLoadError] = useState<string | null>(null)

  const applyAction = useCallback((action: CodevalancheStudioActivityContextClientAction) => {
    const current = stateRef.current
    if (!current) return
    const next = reduceCodevalancheStudioActivityContextClientState(current, action)
    stateRef.current = next
    setState(next)
  }, [])

  const adoptInitialSnapshot = useCallback((snapshot: CodevalancheStudioActivityContextClientSnapshot) => {
    const next = createCodevalancheStudioActivityContextClientState(snapshot)
    stateRef.current = next
    setState(next)
  }, [])

  const load = useCallback(async (signal?: AbortSignal) => {
    if (!enabled || activeVisitRef.current !== visit) return
    const readRequestId = ++readRequestIdRef.current
    const isCurrent = () => activeVisitRef.current === visit && readRequestIdRef.current === readRequestId && !signal?.aborted
    setLoading(true)
    setLoadError(null)
    try {
      const { path, method } = codevalancheWorkspaceConversationActivityContextRequests.GET(input.workspaceId, input.conversationId)
      const response = await requestRouteWithin(path, { method, cache: "no-store", signal })
      const payload = await readActivityContextResponse(response, { workspaceId: input.workspaceId, conversationId: input.conversationId })
      if (!isCurrent()) return
      if (!response.ok || !payload.context) {
        throw createCodevalancheStudioRequestError(payload, studioT("studio.activityContext.loadFailed"))
      }
      if (stateRef.current) {
        applyAction({ type: "remote/adopt", snapshot: payload.context })
      } else {
        adoptInitialSnapshot(payload.context)
      }
    } catch (error) {
      if (!isCurrent()) return
      setLoadError(toActivityContextError(error, studioT("studio.activityContext.loadFailed")))
    } finally {
      if (isCurrent()) setLoading(false)
    }
  }, [adoptInitialSnapshot, applyAction, enabled, visit, input.conversationId, input.workspaceId])

  useEffect(() => {
    activeVisitRef.current = visit
    stateRef.current = null
    setState(null)
    setLoadError(null)
    setLoading(enabled)
    if (!enabled) return
    const controller = new AbortController()
    void load(controller.signal)
    return () => {
      if (activeVisitRef.current === visit) activeVisitRef.current = null
      controller.abort()
    }
  }, [enabled, visit, load])

  const mutate = useCallback(async (mutation: CodevalancheStudioActivityContextMutation) => {
    const current = stateRef.current
    if (
      !enabled
      || activeVisitRef.current !== visit
      || !current
      || current.snapshot.workspaceId !== input.workspaceId
      || current.snapshot.conversationId !== input.conversationId
    ) {
      throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.activityContextNotReady, studioT("studio.activityContext.notReady"))
    }
    // The ref changes synchronously, before React withdraws pending controls.
    // Two real clicks in the same render must not publish two mutations.
    if (current.pendingRequestId !== null) return current.snapshot
    const requestId = ++requestIdRef.current
    applyAction({
      type: "mutation/begin",
      requestId,
      optimistic: projectCodevalancheStudioActivityContextMutation(current.snapshot, mutation),
    })

    try {
      const submitted = mutation.kind === "set_notes" ? { field: "notes", text: mutation.text } as const
        : mutation.kind === "set_project_instructions" ? { field: "projectInstructions", text: mutation.text } as const
        : null
      const { path, method } = codevalancheWorkspaceConversationActivityContextRequests.PATCH(input.workspaceId, input.conversationId)
      const response = await requestRouteWithin(path, {
        method,
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedRevision: current.snapshot.revision, mutation }),
      })
      const payload = await readActivityContextResponse(response, { workspaceId: input.workspaceId, conversationId: input.conversationId }, current.snapshot)
      if (!response.ok || !payload.context || (submitted && payload.context[submitted.field] !== submitted.text)) {
        throw new CodevalancheStudioActivityContextRequestError(
          payload.error || studioT("studio.activityContext.saveFailed"),
          response.status,
        )
      }
      if (activeVisitRef.current === visit) {
        applyAction({ type: "mutation/resolved", requestId, snapshot: payload.context })
      }
      return payload.context
    } catch (error) {
      if (activeVisitRef.current === visit) {
        applyAction({
          type: "mutation/rejected",
          requestId,
          error: toActivityContextError(error, studioT("studio.activityContext.saveFailed")),
        })
        if (error instanceof CodevalancheStudioActivityContextRequestError && error.status === 409) {
          await load()
        }
      }
      throw error
    }
  }, [applyAction, enabled, visit, input.conversationId, input.workspaceId, load])

  const mutateVoid = useCallback(async (mutation: CodevalancheStudioActivityContextMutation) => {
    await mutate(mutation)
  }, [mutate])

  return useMemo(() => ({
    context: state?.snapshot ?? null,
    loading,
    saving: state?.pendingRequestId !== null && state?.pendingRequestId !== undefined,
    error: state?.error ?? loadError,
    refresh: () => load(),
    mutate,
    pinMessage: (messageId: string) => mutateVoid({ kind: "pin_message", messageId }),
    updatePin: (pinId: string, update: { label?: string; done?: boolean }) => mutateVoid({
      kind: "update_pin",
      pinId,
      ...update,
    }),
    unpinMessage: (pinId: string) => mutateVoid({ kind: "unpin_message", pinId }),
    createMarker: (marker: {
      markerId?: string
      messageId: string
      startOffset: number
      endOffset: number
      style: "highlight" | "underline"
      color: "yellow" | "green" | "blue" | "purple" | "red"
    }) => mutateVoid({ kind: "create_marker", ...marker }),
    updateMarker: (markerId: string, update: { label?: string; done?: boolean }) => mutateVoid({
      kind: "update_marker",
      markerId,
      ...update,
    }),
    deleteMarker: (markerId: string) => mutateVoid({ kind: "delete_marker", markerId }),
  }), [load, loadError, loading, mutate, mutateVoid, state])
}

async function readActivityContextResponse(
  response: Response, input: { workspaceId: string; conversationId: string }, previous?: CodevalancheStudioActivityContextClientSnapshot,
): Promise<ReturnType<typeof readActivityContext>> {
  try {
    return readActivityContext(await response.json(), input, previous, response.status)
  } catch {
    return {}
  }
}

class CodevalancheStudioActivityContextRequestError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = "CodevalancheStudioActivityContextRequestError"
    this.status = status
  }
}

function toActivityContextError(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}
