import type { CodevalancheUnreadConversationTarget } from "../../../lib/codevalanche/workspace/workspaceUnreadNotifications.ts"

/**
 * Which unread conversations the person is looking at (bug hunt 1.1.10).
 *
 * Seeing a conversation reads it. The main conversation on screen was the
 * only one that counted, so a side chat's own reply stayed unread while it sat
 * in the Side chat pane beside it: the project tab, the app icon and
 * Ctrl+Shift+A kept pointing at a reply already on screen. Each place that
 * shows a conversation holds its own slot; every conversation in a slot reads.
 */
export type CodevalancheSeenConversationSlot = "main" | "side-chat" | "project-worker"

type CodevalancheSeenConversation = Readonly<CodevalancheUnreadConversationTarget> | null

export type { CodevalancheSeenConversation }

export type CodevalancheSeenConversations = Readonly<Partial<Record<CodevalancheSeenConversationSlot, CodevalancheSeenConversation>>>

/** The same map with one slot changed; the same object when nothing changed (no re-render). */
export function setCodevalancheSeenConversation(
  current: CodevalancheSeenConversations,
  slot: CodevalancheSeenConversationSlot,
  value: CodevalancheSeenConversation,
): CodevalancheSeenConversations {
  const before = current[slot] ?? null
  if (before === value || (before && value && before.workspaceId === value.workspaceId && before.conversationId === value.conversationId)) return current
  return { ...current, [slot]: value }
}

/** The unread items shown in any slot, each once. */
export function selectCodevalancheSeenUnreadItems<T extends Readonly<CodevalancheUnreadConversationTarget>>(
  items: readonly T[] | null | undefined,
  seen: CodevalancheSeenConversations,
): T[] {
  const shown = Object.values(seen).filter((entry): entry is NonNullable<CodevalancheSeenConversation> => Boolean(entry))
  if (shown.length === 0) return []
  return (items ?? []).filter((item) => shown.some((entry) => entry.workspaceId === item.workspaceId && entry.conversationId === item.conversationId))
}
