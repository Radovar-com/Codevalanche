import { DRAFT_WORKSPACE_CONVERSATION_ID } from "../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import {
  CODEVALANCHE_STUDIO_TASKS_HOME_WORKSPACE_NAME,
  CODEVALANCHE_STUDIO_TASKS_HOME_WORKSPACE_SLUG,
} from "./_components/codevalancheStudioSidebarOrganizerModel.ts"

export type CodevalancheStudioMissingIdentity =
  /** With `folderProblem` the project is still registered: only its folder is not where it was. */
  | { kind: "workspace"; id: string; folderProblem?: "folder_unavailable" | "folder_replaced" }
  | { kind: "conversation"; id: string }

export type CodevalancheStudioRoutableWorkspace = {
  id: string
  slug?: string
  name?: string
  projectContextId?: string | null
}

/**
 * The reserved Tasks workspace homes standalone tasks; it is not a project.
 *
 * The sidebar has always classified it this way (it is excluded from the
 * Projects list and rendered as its own Tasks section), and routing has to
 * agree: seeding that workspace so the rail has context must not also make
 * Codevalanche open into it as if the user had a project. Same rule, one place
 * each — slug first, then the reserved name, so renaming it is safe.
 */
export function isCodevalancheStudioTasksHomeWorkspace(
  workspace: CodevalancheStudioRoutableWorkspace,
): boolean {
  return workspace.slug === CODEVALANCHE_STUDIO_TASKS_HOME_WORKSPACE_SLUG
    || workspace.name === CODEVALANCHE_STUDIO_TASKS_HOME_WORKSPACE_NAME
}

export function resolveCodevalancheStudioWorkspaceRoute(input: {
  workspaces: CodevalancheStudioRoutableWorkspace[]
  requestedWorkspaceId?: string
  projectContext: { projectId: string; specId: string | null } | null
}):
  | { kind: "selected"; workspaceId: string }
  | { kind: "missing"; requestedWorkspaceId: string }
  | { kind: "empty" } {
  const requestedWorkspaceId = input.requestedWorkspaceId?.trim()
  if (requestedWorkspaceId) {
    return input.workspaces.some((workspace) => workspace.id === requestedWorkspaceId)
      ? { kind: "selected", workspaceId: requestedWorkspaceId }
      : { kind: "missing", requestedWorkspaceId }
  }
  if (input.projectContext) {
    const bound = input.workspaces.find(
      (workspace) => workspace.projectContextId === input.projectContext?.projectId,
    )
    if (bound) return { kind: "selected", workspaceId: bound.id }
  }
  // An explicit ?workspaceId= still opens the Tasks workspace; only the
  // implicit "just open something" fallback skips it, which is what keeps the
  // start screen reachable once that workspace exists.
  const firstProjectWorkspace = input.workspaces.find(
    (workspace) => !isCodevalancheStudioTasksHomeWorkspace(workspace),
  )
  return firstProjectWorkspace
    ? { kind: "selected", workspaceId: firstProjectWorkspace.id }
    : { kind: "empty" }
}

/**
 * Resolve which conversation the route asked for.
 *
 * `archivedConversations` is separate from `conversations` on purpose: an
 * archived conversation is NOT a candidate for "just open something", so it can
 * never be picked by the fallback, but it IS a real conversation that must open
 * when its id is asked for by name.
 *
 * The defect this closes (D38, measured on 0.2.6485, 2026-09-04): a row in the
 * sidebar's Archived list links to its conversation, the page listed
 * conversations with archived excluded, this function answered "missing", and
 * the page then redirected to the workspace with the id dropped. The observed
 * behaviour was "clicking a row closes the Archived list" -- the list closed
 * because the sidebar remounted on that redirect, and the conversation never
 * opened at all. Archived rows now open, read-only.
 */
export function resolveCodevalancheStudioConversationRoute(input: {
  conversations: { id: string }[]
  archivedConversations?: { id: string }[]
  requestedConversationId?: string
}):
  | { kind: "selected"; conversationId: string }
  | { kind: "archived"; conversationId: string }
  | { kind: "draft"; conversationId: typeof DRAFT_WORKSPACE_CONVERSATION_ID }
  | { kind: "missing"; requestedConversationId: string } {
  const requestedConversationId = input.requestedConversationId?.trim()
  if (requestedConversationId === DRAFT_WORKSPACE_CONVERSATION_ID) {
    return { kind: "draft", conversationId: DRAFT_WORKSPACE_CONVERSATION_ID }
  }
  if (requestedConversationId) {
    if (input.conversations.some((conversation) => conversation.id === requestedConversationId)) {
      return { kind: "selected", conversationId: requestedConversationId }
    }
    const archived = Array.isArray(input.archivedConversations) ? input.archivedConversations : []
    return archived.some((conversation) => conversation.id === requestedConversationId)
      ? { kind: "archived", conversationId: requestedConversationId }
      : { kind: "missing", requestedConversationId }
  }
  // An empty project shows its empty state and creates nothing; a project with
  // conversations opens the first in sidebar order. No id is preferred: an old
  // "default" row is one conversation among the others (owner, 11 Oct 2026).
  const [first] = input.conversations
  return first
    ? { kind: "selected", conversationId: first.id }
    : { kind: "draft", conversationId: DRAFT_WORKSPACE_CONVERSATION_ID }
}
