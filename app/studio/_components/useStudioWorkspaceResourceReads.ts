import { useEffect, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react"
import { readStudioFilesSelection, readStudioPanelStatus } from "./studioWorkspaceResourceReplies.ts"
import type { WorkspaceRecovery } from "./codevalancheStudioWorkspaceDurability"
import { createCodevalancheStudioMessage, type CodevalancheStudioDisplayMessage } from "@/lib/localization/codevalancheStudioLocalization"
import { runCodevalancheStudioPayloadRead } from "@/lib/ui/codevalancheStudioBackgroundReads"
import { isTransientStudioReadFailure, recoverStudioRead, readStudioJson, StudioReadFailure } from "./boot/codevalancheStudioReadRecovery.ts"
import {
  isStudioWorkspaceFilesFailureKey,
  shouldFetchStudioWorkspaceFiles,
  studioWorkspaceFilesFailureKey,
  STUDIO_REVIEW_FAILURE_KEY,
  type buildStudioWorkspacePanelsRequest,
  type StudioWorkspaceFilesRequest,
} from "./containers/studioWorkspaceFilesRequest"
import type {
  CodevalancheStudioResolvedWorkspaceFiles,
  CodevalancheStudioResolvedWorkspacePanels,
} from "./codevalancheStudioShellProps"

export type StudioFilesRetryAfterFailure = { identity: string; offline: boolean } | null

export function useStudioWorkspaceFilesRead({
  filesRequest, resolvedFiles, filesRetryAfterFailureRef, setResolvedFiles, setError, getFetch,
}: {
  filesRequest: StudioWorkspaceFilesRequest | null
  resolvedFiles: CodevalancheStudioResolvedWorkspaceFiles
  filesRetryAfterFailureRef: RefObject<StudioFilesRetryAfterFailure>
  setResolvedFiles: Dispatch<SetStateAction<CodevalancheStudioResolvedWorkspaceFiles>>
  setError: Dispatch<SetStateAction<CodevalancheStudioDisplayMessage | null>>
  getFetch: () => typeof fetch
}) {
  const filesInFlightRef = useRef<string | null>(null)
  useEffect(() => {
    if (!shouldFetchStudioWorkspaceFiles({
      request: filesRequest,
      resolvedIdentity: resolvedFiles?.identity ?? null,
      inFlightIdentity: filesInFlightRef.current,
    })) return
    const request = filesRequest!
    filesInFlightRef.current = request.identity
    let active = true
    const controller = new AbortController()
    const isOffline = () => navigator.onLine === false
    void recoverStudioRead(async (signal) => {
      const result = await readStudioJson(request.url, { signal, cache: "no-store" }, getFetch())
      const selection = readStudioFilesSelection(result, request.url)
      const details = result && typeof result === "object" && "details" in result ? result.details : null
      if (!selection || !details || typeof details !== "object") throw new StudioReadFailure(200, "studio_files_response_invalid")
      const reports = ("intakeReport" in details && details.intakeReport != null)
        || ("latestReviewCompare" in details && details.latestReviewCompare != null)
        ? (await import("../../../lib/codevalanche/workspace/schemas/studioFileReports.ts")).readReadableStudioFileReports(details)
        : { intakeReport: null, latestReviewCompare: null, reviewUnread: false }
      if (!reports) throw new StudioReadFailure(200, "studio_files_response_invalid")
      const { reviewUnread, ...read } = reports
      return { details: { ...details, ...selection, ...read }, reviewUnread }
    }, {
      signal: controller.signal,
      shouldRetry: error => isTransientStudioReadFailure(error) && !isOffline(),
    }).then((result) => {
      if (!active) return
      filesInFlightRef.current = null
      filesRetryAfterFailureRef.current = null
      setResolvedFiles({ identity: request.identity, requestUrl: request.url, details: result.details })
      if (result.reviewUnread) setError(createCodevalancheStudioMessage(STUDIO_REVIEW_FAILURE_KEY))
      else setError((current) => current && typeof current === "object" && "key" in current && isStudioWorkspaceFilesFailureKey(current.key) ? null : current)
    }, (error) => {
      if (!active) return
      filesInFlightRef.current = null
      filesRetryAfterFailureRef.current = { identity: request.identity, offline: isTransientStudioReadFailure(error) && isOffline() }
      setResolvedFiles((current) => ({
        identity: request.identity,
        requestUrl: request.url,
        details: current?.requestUrl === request.url ? current?.details ?? null : null,
      }))
      setError(createCodevalancheStudioMessage(studioWorkspaceFilesFailureKey(error)))
    })
    return () => {
      active = false
      if (filesInFlightRef.current === request.identity) filesInFlightRef.current = null
      controller.abort()
    }
  }, [filesRequest, resolvedFiles?.identity])
}

/** Read Preview, Activity, the newest snapshot and workspace durability. */
export function useStudioWorkspacePanelsRead({
  panelsRequest: initialRequest, resolvedPanels, setResolvedPanels, getFetch,
}: {
  panelsRequest: ReturnType<typeof buildStudioWorkspacePanelsRequest>
  resolvedPanels: CodevalancheStudioResolvedWorkspacePanels
  setResolvedPanels: Dispatch<SetStateAction<CodevalancheStudioResolvedWorkspacePanels>>
  getFetch: () => typeof fetch
}): WorkspaceRecovery {
  // Retry the same project/PC through the normal read budget and cancellation
  // path. A navigation or a different snapshot cannot inherit this action.
  const [retry, setRetry] = useState<{ identity: string; revision: number; snapshot: string | null } | null>(null)
  const current = retry && retry.identity === initialRequest?.identity ? retry : null
  useEffect(() => {
    if (retry && !current) setRetry(null)
  }, [retry, current])
  const revision = current?.revision
  const panelsRequest = useMemo(() => initialRequest && revision
    ? { ...initialRequest, verifyRecovery: true, identity: JSON.stringify([initialRequest.identity, "retry", revision]) }
    : initialRequest, [initialRequest, revision])
  const panelsInFlightRef = useRef<string | null>(null)
  useEffect(() => {
    if (!panelsRequest) return
    if (panelsRequest.identity === resolvedPanels?.identity) return
    if (panelsRequest.identity === panelsInFlightRef.current) return
    const request = panelsRequest
    panelsInFlightRef.current = request.identity
    let active = true
    const controller = new AbortController()
    // THE PAYLOAD READ, not a background one. `previewSession` travels in this
    // answer and the server render sends `null` for it,
    // so this is the read that first gives the Browser panel a page URL — and
    // the inspector resets on every `pageUrl` transition. Behind the boot
    // barrier that reset landed mid-annotation; see the module comment on
    // `runCodevalancheStudioPayloadRead`. The two-slot budget it always had
    // stays.
    void runCodevalancheStudioPayloadRead(() => recoverStudioRead(async signal => {
      const result = await readStudioJson(request.url, { signal, cache: "no-store" }, getFetch())
      const status = readStudioPanelStatus(result, request.url)
      if (!status) throw new StudioReadFailure(200, "studio_panels_response_invalid")
      return { panels: status }
    }, { signal: controller.signal }), controller.signal)
      .then((result) => {
        if (!active) return
        panelsInFlightRef.current = null
        setResolvedPanels({ identity: request.identity, resourceKey: request.resourceKey, panels: result.panels })
      }, () => {
        if (!active) return
        panelsInFlightRef.current = null
        // A panel that cannot be read settles as "asked and unavailable": the
        // conversation stays, and the same PC/workspace keeps its last real
        // report marked unavailable, rather than fabricating an empty answer.
        setResolvedPanels(current => ({ identity: request.identity, resourceKey: request.resourceKey,
          panels: current?.resourceKey === request.resourceKey ? current.panels : null, unavailable: true }))
      })
    return () => {
      active = false
      if (panelsInFlightRef.current === request.identity) panelsInFlightRef.current = null
      controller.abort()
    }
  }, [panelsRequest, resolvedPanels?.identity])

  const checking = Boolean(panelsRequest && panelsRequest.identity !== resolvedPanels?.identity)
  const panels = resolvedPanels?.resourceKey === panelsRequest?.resourceKey ? resolvedPanels?.panels : null
  const status = panels?.workspaceDurability
  const clear = !checking && !resolvedPanels?.unavailable && status?.interruptedMutation === false
    && status.journalStatus === "clear"
  return {
    checking,
    retry() {
      if (!initialRequest || checking || !status?.interruptedMutation) return
      setRetry({
        identity: initialRequest.identity,
        revision: (revision ?? 0) + 1,
        snapshot: status.journalStatus === "present" ? panels?.latestWorkspaceSnapshotId ?? null : null,
      })
    },
    restoreId: clear && current?.snapshot && current.snapshot === panels?.latestWorkspaceSnapshotId
      ? current.snapshot : null,
    dismiss: () => setRetry(value => value && { ...value, snapshot: null }),
  }
}
