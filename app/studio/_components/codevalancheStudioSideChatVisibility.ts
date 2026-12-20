/**
 * Which conversation the side chat is bound to, and when the project list may
 * show it (Q48, QA night 25 Sep 2026).
 *
 * THE DEFECT. Merely opening Side chat put an empty "Side chat" conversation in
 * the project's list: the side panel mounts a real composer (model, approvals,
 * queue, run lifecycle), that composer runs against a real conversation, and
 * the conversation was listed from the moment it existed.
 *
 * THE RULE NOW. The side chat's conversation joins the project's list with its
 * first message, not before. Until then it is the side panel's own: every list
 * leaves it out while it has never run and carries no activity. It is reused
 * the next time a side chat is asked for (remembered on this computer; since
 * 14 Oct 2026 each conversation has its own side chats, and a closed one is
 * kept as a spare for the project), so opening and closing Side chat never
 * piles up empty rows anywhere.
 *
 * IN EVERY WINDOW (20 Oct 2026). What this computer remembers lives in one
 * browser's storage, so another window (the app beside a browser, a second
 * profile) listed every unused side chat. A side chat is now also born marked
 * (`sideChat` on the conversation, set by the server at creation), and an
 * unused marked one is left out wherever the list is read.
 *
 * WHY THE RECORD STILL EXISTS BEFORE THE FIRST MESSAGE. The New task page's
 * "created on first message" path is keyed on the single `draft-new`
 * conversation per project — its stored composer draft, its prompt queue and
 * its navigation to the new conversation — and that key is the main
 * composer's. A second composer on the same key would share New task's draft
 * text and queue. So the side chat keeps its own record and this module keeps
 * it out of sight until it has something in it.
 */

import type { CodevalancheWorkspaceConversationSummary } from "../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import {
  buildCodevalancheStudioSideChatStorageKey,
  listCodevalancheStudioSideChatConversationIds,
  readCodevalancheStudioSideChatTabs,
} from "./codevalancheStudioSideChatTabs.ts"

export { buildCodevalancheStudioSideChatStorageKey }

type ReadableStorage = Pick<Storage, "getItem">

function defaultStorage(): ReadableStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage
  } catch {
    return null
  }
}

export function readCodevalancheStudioSideChatConversationId(
  workspaceId: string,
  storage: ReadableStorage | null = defaultStorage(),
): string | null {
  if (!storage) return null
  try {
    const stored = storage.getItem(buildCodevalancheStudioSideChatStorageKey(workspaceId))
    return stored && stored.trim() ? stored.trim() : null
  } catch {
    return null
  }
}

/**
 * Every side chat of the project (owner, 14 Oct 2026: the Side chat pane has
 * tabs, and each conversation has its own): every conversation's tabs and the
 * spare ones (codevalancheStudioSideChatTabs.ts).
 */
export function readCodevalancheStudioSideChatConversationIds(
  workspaceId: string,
  storage: ReadableStorage | null = defaultStorage(),
): string[] {
  return listCodevalancheStudioSideChatConversationIds(readCodevalancheStudioSideChatTabs(workspaceId, storage))
}

/** A conversation that has never run and never recorded any activity. */
function hasNoActivity(conversation: Pick<CodevalancheWorkspaceConversationSummary, "lastRunId" | "lastActivityId">): boolean {
  return conversation.lastRunId === null && conversation.lastActivityId === null
}

type SideChatVisibilityRow = Pick<CodevalancheWorkspaceConversationSummary, "id" | "lastRunId" | "lastActivityId" | "sideChat">
  & Partial<Pick<CodevalancheWorkspaceConversationSummary, "forkedFromConversationId" | "forkedFromRunId" | "title">>

/** The title the Side chat pane gives every conversation it creates (useCodevalancheStudioSideChat.ts). */
const SIDE_CHAT_TITLE = "Side chat"

/**
 * A side chat born before the mark existed (20 Oct 2026) carries no `sideChat`
 * and was held back only by this computer's memory. When that memory is gone
 * (a new window, a reset storage), the empty row came back into the project's
 * list (Maintainer, 22 Nov 2026). Such a row is still recognisable: it kept the
 * pane's own title and never ran, so it is held back like a marked one.
 */
function isLegacyUnusedSideChat(conversation: SideChatVisibilityRow): boolean {
  return conversation.sideChat === undefined && conversation.title === SIDE_CHAT_TITLE
    && !conversation.forkedFromConversationId && hasNoActivity(conversation)
}

/**
 * A side chat copied from a conversation (owner, 2 Nov 2026) is born holding
 * its source's messages, so its activity is the copy's: its last run is the
 * one it was forked from. It is still unused until a run of its own.
 */
function hasNoOwnActivity(conversation: SideChatVisibilityRow): boolean {
  if (conversation.sideChat === true && conversation.forkedFromConversationId) {
    return conversation.lastRunId === null || conversation.lastRunId === (conversation.forkedFromRunId ?? null)
  }
  return hasNoActivity(conversation)
}

/**
 * The project list without the side chats' conversations while they are still
 * empty. Every other conversation — empty or not — is left exactly as it was:
 * only the ones the Side chat pane created (marked, or remembered here) are
 * held back.
 */
export function hideCodevalancheStudioUnusedSideChatConversation<T extends SideChatVisibilityRow>(
  conversations: readonly T[],
  sideChatConversationIds: string | readonly string[] | null,
): T[] {
  const held = new Set(typeof sideChatConversationIds === "string" ? [sideChatConversationIds] : sideChatConversationIds ?? [])
  return conversations.filter((conversation) =>
    !(held.has(conversation.id) || conversation.sideChat === true || isLegacyUnusedSideChat(conversation)) || !hasNoOwnActivity(conversation))
}

/** The same rule for a map of project id -> conversations. */
export function hideCodevalancheStudioUnusedSideChatConversations<T extends SideChatVisibilityRow>(
  conversationsByWorkspace: Readonly<Record<string, readonly T[]>>,
  readSideChatConversationId: (workspaceId: string) => string | readonly string[] | null = (workspaceId) =>
    readCodevalancheStudioSideChatConversationIds(workspaceId),
): Record<string, T[]> {
  return Object.fromEntries(Object.entries(conversationsByWorkspace).map(([workspaceId, conversations]) => [
    workspaceId,
    hideCodevalancheStudioUnusedSideChatConversation(conversations, readSideChatConversationId(workspaceId)),
  ]))
}
