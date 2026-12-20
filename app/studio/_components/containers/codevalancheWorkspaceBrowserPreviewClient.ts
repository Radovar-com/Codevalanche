import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, requestCodevalancheRoute } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { codevalancheWorkspacePreviewRequests } from "../../../../lib/generated/contracts/workspace-routes/index.ts"
import { STUDIO_CONTAINER_ERROR_CODE, StudioContainerError } from "./studioContainerErrors.ts"

/**
 * Browser-preview HTTP client for Codevalanche Studio chat: start/read a workspace
 * preview session, poll until it is reachable, read its log tail, and format its
 * progress. Extracted from AgentChatContainer so the container stays under the
 * per-file ratchet; these helpers take explicit arguments and hold no React or
 * component state.
 */

import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheWorkspacePreviewSession } from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import type { CodevalancheStudioPreviewStartApproval } from "../../../../lib/codevalanche/studio/codevalancheStudioTechnicalApprovals.ts"
import { CodevalancheStudioServerRefusalError } from "../codevalancheStudioFailureMessage.ts" // Lot G — G1 (UI-14 part 2)

type CodevalancheWorkspacePreviewActionResponse = {
  ok?: boolean
  session?: CodevalancheWorkspacePreviewSession
  error?: string
}

const CODEVALANCHE_WORKSPACE_BROWSER_PREVIEW_TIMEOUT_MS = 120_000
const CODEVALANCHE_WORKSPACE_BROWSER_PREVIEW_POLL_INTERVAL_MS = 5_000

export async function startCodevalancheWorkspaceBrowserPreviewSession(
  workspaceId: string,
  signal: AbortSignal,
  permissionGrant: CodevalancheStudioPreviewStartApproval,
): Promise<CodevalancheWorkspacePreviewSession> {
  const { path, method } = codevalancheWorkspacePreviewRequests.POST(workspaceId)
  const response = await requestCodevalancheRoute(path, {
    method,
    headers: { "Content-Type": "application/json" },
    signal,
    body: JSON.stringify({
      action: "start",
      permissionGrant,
    }),
  })
  const payload = await response.json().catch(() => ({})) as CodevalancheWorkspacePreviewActionResponse
  if (!response.ok || !payload.session) {
    // Lot G — G1 (UI-14 part 2): same message as before; the server's words ride along
    // so the chat shows its own sentence followed by them.
    throw new CodevalancheStudioServerRefusalError(payload.error || studioT("studio.previewPanel.startFailed"), payload.error)
  }
  return payload.session
}

async function fetchCodevalancheWorkspaceBrowserPreviewSession(
  workspaceId: string,
  signal: AbortSignal,
): Promise<CodevalancheWorkspacePreviewSession> {
  const { path, method } = codevalancheWorkspacePreviewRequests.GET(workspaceId)
  const response = await requestCodevalancheRoute(path, {
    method,
    cache: "no-store",
    signal,
    timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS,
  })
  const payload = await response.json().catch(() => ({})) as CodevalancheWorkspacePreviewActionResponse
  if (!response.ok || !payload.session) {
    throw new StudioContainerError(STUDIO_CONTAINER_ERROR_CODE.previewReadSessionFailed, payload.error || studioT("studio.preview.readSessionFailed"))
  }
  return payload.session
}

export async function waitForCodevalancheWorkspaceBrowserPreviewReady(input: {
  workspaceId: string
  initialSession: CodevalancheWorkspacePreviewSession
  signal: AbortSignal
  onSession: (session: CodevalancheWorkspacePreviewSession) => void
}): Promise<CodevalancheWorkspacePreviewSession> {
  let session = input.initialSession
  const startedAt = Date.now()

  while (Date.now() - startedAt < CODEVALANCHE_WORKSPACE_BROWSER_PREVIEW_TIMEOUT_MS) {
    input.onSession(session)
    if (session.status === "running" && session.url) {
      return session
    }
    // Stop pressed (by the person or the agent) while this start waited: the
    // server ends that launch "stopped" with no reason. A launch that could
    // not run is "failed", or "stopped" with the server's own reason.
    if (session.status === "stopped" && !session.error) {
      throw new DOMException("Preview start stopped.", "AbortError")
    }
    if (["failed", "stopped", "idle"].includes(session.status)) {
      throw new StudioContainerError(STUDIO_CONTAINER_ERROR_CODE.previewStartFailed, session.error || studioT("studio.previewPanel.startFailed"))
    }
    await delayCodevalancheWorkspaceBrowserPreviewPoll(input.signal)
    session = await fetchCodevalancheWorkspaceBrowserPreviewSession(input.workspaceId, input.signal)
  }

  throw new StudioContainerError(STUDIO_CONTAINER_ERROR_CODE.previewUnreachable, studioT("studio.preview.unreachable"))
}

function delayCodevalancheWorkspaceBrowserPreviewPoll(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Preview start stopped.", "AbortError"))
      return
    }
    let timeout: number
    const abort = () => {
      window.clearTimeout(timeout)
      reject(new DOMException("Preview start stopped.", "AbortError"))
    }
    timeout = window.setTimeout(() => {
      signal.removeEventListener("abort", abort)
      resolve()
    }, CODEVALANCHE_WORKSPACE_BROWSER_PREVIEW_POLL_INTERVAL_MS)
    signal.addEventListener("abort", abort, { once: true })
  })
}
