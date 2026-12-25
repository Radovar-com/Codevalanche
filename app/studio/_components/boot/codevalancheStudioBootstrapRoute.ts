import type { CodevalancheStudioShellProps } from "../codevalancheStudioShellProps.ts"
import { DRAFT_WORKSPACE_CONVERSATION_ID } from "../../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"

type MountedRouteInput = {
  loadedSearch: string
  search: string
  selected: CodevalancheStudioShellProps["selected"]
}

/** Keep the active run owner while new same-project route props are read. */
export function canCodevalancheStudioKeepMountedWorkspaceRoute(input: MountedRouteInput): boolean {
  if (!input.selected) return false
  const requested = new URLSearchParams(input.search)
  const workspaceId = requested.get("workspaceId")?.trim()
  // Back to the queryless launch URL revalidates its durable restore before
  // changing project. Its current run remains mounted while that read settles.
  return workspaceId
    ? workspaceId === input.selected.workspace.id
    : !requested.get("project")?.trim()
}

/** Live thread history already belongs to the mounted shell's bounded cache. */
export function canCodevalancheStudioUseMountedConversationRoute(input: MountedRouteInput): boolean {
  if (!input.selected || !canCodevalancheStudioKeepMountedWorkspaceRoute(input)) return false
  const loaded = new URLSearchParams(input.loadedSearch)
  const requested = new URLSearchParams(input.search)
  if (requested.get("workspaceId") !== input.selected.workspace.id) return false
  // Route options need fresh props while their same-workspace run owner stays
  // mounted, including a Files link that drops its start's project context.
  for (const key of ["path", "tab", "project", "spec", "projectScoped"]) {
    if (loaded.get(key) !== requested.get(key)) return false
  }
  const conversationId = requested.get("conversationId")
  if (!conversationId || conversationId === DRAFT_WORKSPACE_CONVERSATION_ID) return false
  return input.selected.conversationSummaries.some((conversation) => conversation.id === conversationId && !conversation.archived)
}

/** New task of the mounted project needs no answer to be shown, unless the link names a start of its own. */
export function canCodevalancheStudioShowNewTaskUnread(input: Pick<MountedRouteInput, "search" | "selected">): boolean {
  const requested = new URLSearchParams(input.search)
  return Boolean(input.selected) && requested.get("workspaceId")?.trim() === input.selected?.workspace.id
    && requested.get("conversationId") === DRAFT_WORKSPACE_CONVERSATION_ID
    && !["project", "spec", "path"].some((key) => requested.has(key))
}
