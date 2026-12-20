/**
 * "Read the project's preview again" — asked for by any surface, answered by
 * the one preview controller (`usePreviewController`).
 *
 * Q13 (QA night, 25 Sep 2026, 0.2.7811): the Browser panel's new tab said
 * "No local servers" while the project's preview (127.0.0.1:3401, started by
 * the agent's `preview_start`) was running. The preview controller polls only
 * while a preview is starting or running; a project whose preview was idle
 * when the studio read it was never read again, so a preview the AGENT started
 * stayed invisible: no preview row on the new tab, no preview tab, no
 * "Preview server" line in Activity. Now the new tab asks for a fresh read
 * while it is on screen, and so does the end of every run (the "project files
 * changed" announcement the run already makes).
 */
import { subscribeCodevalancheStudioWorkspaceFilesChanged } from "./codevalancheStudioWorkspaceFilesEvent.ts"

const CODEVALANCHE_STUDIO_WORKSPACE_PREVIEW_REFRESH_EVENT = "codevalanche:studio-workspace-preview-refresh"

export function requestCodevalancheStudioWorkspacePreviewRefresh(workspaceId?: string | null): void {
  if (typeof window === "undefined") return
  window.dispatchEvent(new CustomEvent(CODEVALANCHE_STUDIO_WORKSPACE_PREVIEW_REFRESH_EVENT, {
    detail: { workspaceId: workspaceId ?? null },
  }))
}

/**
 * What the preview controller of one project listens to: an explicit request
 * for that project (or for whichever project is on screen), and the "project
 * files changed" announcement every settled run makes.
 */
export function subscribeCodevalancheStudioPreviewControllerRefresh(input: {
  workspaceId: string
  refresh: () => void
}): () => void {
  const refreshFor = (requestedWorkspaceId: string | null) => {
    if (requestedWorkspaceId && requestedWorkspaceId !== input.workspaceId) return
    input.refresh()
  }
  const unsubscribeRefresh = subscribeCodevalancheStudioWorkspacePreviewRefresh(refreshFor)
  const unsubscribeFilesChanged = subscribeCodevalancheStudioWorkspaceFilesChanged(refreshFor)
  return () => {
    unsubscribeRefresh()
    unsubscribeFilesChanged()
  }
}

function subscribeCodevalancheStudioWorkspacePreviewRefresh(
  handler: (workspaceId: string | null) => void,
): () => void {
  if (typeof window === "undefined") return () => {}
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<{ workspaceId?: string | null }>).detail
    handler(detail?.workspaceId ?? null)
  }
  window.addEventListener(CODEVALANCHE_STUDIO_WORKSPACE_PREVIEW_REFRESH_EVENT, listener)
  return () => window.removeEventListener(CODEVALANCHE_STUDIO_WORKSPACE_PREVIEW_REFRESH_EVENT, listener)
}
