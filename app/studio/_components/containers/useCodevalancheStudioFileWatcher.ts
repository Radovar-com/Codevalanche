"use client"

import { readResponseBody } from "../../../../lib/client-runtime/codevalancheResponseBody.ts"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRouteFetchWithin } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"

// 28 Nov 2026 (Ș3): through the door, so a request the engine never answers ends at 35 s.
const requestRouteWithin = codevalancheRouteFetchWithin(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)
// Bounded watcher for external changes to the file open in the editor.
// Reads the files/status probe (never file bodies) for the selected file
// only, one request in flight at a time, paused while the tab is hidden or a
// save is in flight. It reads when the desktop says a project's files changed
// (the `files` state notification), and once a minute besides, for a folder
// the system could not watch. Without the notification stream it reads every
// five seconds, as it always did. When a genuine external change is detected it asks the
// container to reconcile - the reconcile state machine owns what happens to
// the buffer; this hook never touches editor state itself.

import { useEffect, useRef } from "react"

import { readWorkspaceFileProbe } from "../codevalancheStudioWorkspaceRequest.ts"
import { scopeCodevalancheAgentCopyUrl } from "../codevalancheStudioAgentCopyScope.ts"
import { digestCodevalancheStudioFileContentSha256 } from "../CodevalancheStudioCodeWorkspace.helpers.ts"
import { observeStateWithQuietFallback } from "../../../../lib/desktop/notifications/observeStateWithQuietFallback.ts"
import { codevalancheWorkspaceFileStatusRequests } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

const CODEVALANCHE_STUDIO_FILE_WATCH_INTERVAL_MS = 5_000
/** With the notification stream up: the read that covers a folder the system could not watch. */
const CODEVALANCHE_STUDIO_FILE_WATCH_NOTIFIED_INTERVAL_MS = 60_000

export type CodevalancheStudioFileWatchStatus =
  | { state: "absent" }
  | {
    state: "present"
    kind: "text" | "binary" | "not_utf8" | "too_large"
    sizeBytes: number
    sha256: string | null
  }

export function parseCodevalancheStudioFileWatchStatus(
  value: unknown,
): CodevalancheStudioFileWatchStatus | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (record.state === "absent") {
    return hasExactKeys(record, ["state"]) ? { state: "absent" } : null
  }
  if (
    record.state !== "present"
    || !hasExactKeys(record, ["kind", "sha256", "sizeBytes", "state"])
    || (record.kind !== "text" && record.kind !== "binary" && record.kind !== "not_utf8" && record.kind !== "too_large")
    || !Number.isSafeInteger(record.sizeBytes)
    || (record.sizeBytes as number) < 0
  ) {
    return null
  }
  if (record.kind === "too_large") {
    if (record.sha256 !== null) return null
  } else if (typeof record.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(record.sha256)) {
    return null
  }
  return {
    state: "present",
    kind: record.kind,
    sizeBytes: record.sizeBytes as number,
    sha256: record.sha256 as string | null,
  }
}

export function shouldTriggerFileWatchReconcile(input: {
  status: CodevalancheStudioFileWatchStatus
  baselineSha256: string | null
  pendingSaveSha256: string | null
  baselineIsAbsent: boolean
}): boolean {
  if (input.status.state === "absent") {
    return !input.baselineIsAbsent
  }
  if (input.status.sha256 === null) {
    // Oversized files carry no hash; a text baseline turning oversized is an
    // external change worth reconciling exactly once.
    return !input.baselineIsAbsent && input.baselineSha256 !== null
  }
  if (input.status.sha256 === input.baselineSha256) return false
  if (input.pendingSaveSha256 !== null && input.status.sha256 === input.pendingSaveSha256) {
    return false
  }
  return true
}

export function useCodevalancheStudioFileWatcher(input: {
  workspaceId: string | null
  path: string | null
  /** The conversation whose agent copy holds the file; null for the project folder. */
  agentCopy: string | null
  baselineContent: string
  baselineIsAbsent: boolean
  pendingSaveContent: string | null
  isSaving: boolean
  onExternalChange: () => void | Promise<void>
  /** The conversation's files are now another folder's: its copy was made or removed. */
  onFolderChange: () => void
  intervalMs?: number
}) {
  const onExternalChangeRef = useRef(input.onExternalChange)
  onExternalChangeRef.current = input.onExternalChange
  const onFolderChangeRef = useRef(input.onFolderChange)
  onFolderChangeRef.current = input.onFolderChange
  const baselineRef = useRef<{ content: string; sha256: string } | null>(null)
  const pendingRef = useRef<{ content: string; sha256: string } | null>(null)

  const { workspaceId, path, agentCopy, baselineContent, baselineIsAbsent, pendingSaveContent, isSaving } = input
  const intervalMs = input.intervalMs ?? CODEVALANCHE_STUDIO_FILE_WATCH_INTERVAL_MS

  useEffect(() => {
    if (!workspaceId || !path || isSaving) return
    const { path: route, method } = codevalancheWorkspaceFileStatusRequests.GET(workspaceId)
    const watcher = observeStateWithQuietFallback("files", async (signal) => {
      const baselineSha256 = baselineIsAbsent
        ? null
        : await resolveDigest(baselineRef, baselineContent)
      const pendingSaveSha256 = pendingSaveContent === null
        ? null
        : await resolveDigest(pendingRef, pendingSaveContent)
      if (signal.aborted || document.visibilityState === "hidden") return
      const response = await requestRouteWithin(
        scopeCodevalancheAgentCopyUrl(`${route}?path=${encodeURIComponent(path)}`),
        { method, cache: "no-store", signal },
      )
      if (!response.ok || signal.aborted) return
      const payload = readWorkspaceFileProbe(await readResponseBody(response), path)
      if (!payload || signal.aborted) return
      const status = parseCodevalancheStudioFileWatchStatus(payload.probe)
      if (!status) return
      if (payload.agentCopy !== agentCopy) {
        onFolderChangeRef.current()
        return
      }
      if (shouldTriggerFileWatchReconcile({
        status,
        baselineSha256,
        pendingSaveSha256,
        baselineIsAbsent,
      })) {
        await onExternalChangeRef.current()
      }
    }, intervalMs, undefined, {
      visibility: document,
      delayWhenReadyMs: Math.max(intervalMs, CODEVALANCHE_STUDIO_FILE_WATCH_NOTIFIED_INTERVAL_MS),
    })
    return watcher.release
  }, [workspaceId, path, agentCopy, baselineContent, baselineIsAbsent, pendingSaveContent, isSaving, intervalMs])
}

function hasExactKeys(record: Record<string, unknown>, expected: string[]) {
  const actual = Object.keys(record).sort()
  if (actual.length !== expected.length) return false
  return actual.every((key, index) => key === expected[index])
}

async function resolveDigest(
  cache: { current: { content: string; sha256: string } | null },
  content: string,
) {
  if (cache.current?.content === content) return cache.current.sha256
  const sha256 = await digestCodevalancheStudioFileContentSha256(content)
  cache.current = { content, sha256 }
  return sha256
}
