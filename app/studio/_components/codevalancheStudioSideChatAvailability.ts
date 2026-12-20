import type { CodevalancheStudioPaneKind } from "./codevalancheStudioPaneRegistry"

/**
 * Whether a side chat is offered beside a conversation. Maintainer, 13 Nov 2026:
 * not on a project's Coordinator (a copy of it reads as the Coordinator but
 * can steer no agent). Simple chats and task conversations keep it. This is
 * the one place to widen: every entry point (the pane bar, its shortcuts,
 * "Open in side chat" on a queued message) asks it. Side chats already made
 * from a Coordinator stay on disk; they are only no longer offered there.
 */
export function isCodevalancheStudioSideChatOffered(conversation: { coordinatorIntent?: unknown } | null | undefined): boolean {
  return !conversation?.coordinatorIntent
}

const NO_KINDS: readonly CodevalancheStudioPaneKind[] = []
const SIDE_CHAT: readonly CodevalancheStudioPaneKind[] = ["chat"]
const FOLDER_KINDS: readonly CodevalancheStudioPaneKind[] = ["files", "changes", "terminal"]
const FOLDER_KINDS_AND_SIDE_CHAT: readonly CodevalancheStudioPaneKind[] = [...FOLDER_KINDS, ...SIDE_CHAT]

/**
 * A new task with no folder chosen yet (audit 23 Nov 2026, Maintainer said yes on
 * 26 Nov): the draft sits in Codevalanche's own Tasks place, so Files,
 * Changes and Terminal would only show the app's own folder. They come back
 * once the task is sent or a project is chosen.
 */
export function isCodevalancheStudioDraftWithoutFolder(input: {
  readonly isDraftConversation: boolean
  readonly workspace: { readonly id: string; readonly reservedRole?: string | null } | null | undefined
  readonly tasksHomeWorkspaceId: string | null | undefined
}): boolean {
  if (!input.isDraftConversation || !input.workspace) return false
  return Boolean(input.workspace.reservedRole) || input.workspace.id === input.tasksHomeWorkspaceId
}

/** The pane kinds this conversation does not offer (for the pane bar and the panes' open/toggle). */
export function codevalancheStudioUnofferedPaneKinds(
  conversation: { coordinatorIntent?: unknown } | null | undefined,
  place: { readonly draftWithoutFolder?: boolean } = {},
): readonly CodevalancheStudioPaneKind[] {
  const sideChat = isCodevalancheStudioSideChatOffered(conversation)
  if (place.draftWithoutFolder) return sideChat ? FOLDER_KINDS : FOLDER_KINDS_AND_SIDE_CHAT
  return sideChat ? NO_KINDS : SIDE_CHAT
}
