import type { CodevalancheWorkspaceConversationSummary } from "../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"

export const SIDEBAR_VISIBLE_CONVERSATION_LIMIT = 5

/**
 * Codex-style compaction: long conversation lists collapse behind an explicit
 * "Show N more" row and the active conversation is always kept visible.
 *
 * The toggle renders only when pressing it changes something: collapsed with
 * rows actually hidden ("Show N more"), or expanded past the limit
 * ("Show less"). Keeping the active conversation visible can make a collapsed
 * list complete — e.g. exactly limit+1 rows with the active one last — and
 * then no toggle is rendered at all.
 */
export function buildCodevalancheStudioSidebarConversationList(input: {
  conversations: CodevalancheWorkspaceConversationSummary[]
  expanded: boolean
  activeConversationId: string
  limit?: number
}) {
  const limit = input.limit ?? SIDEBAR_VISIBLE_CONVERSATION_LIMIT
  if (input.expanded || input.conversations.length <= limit) {
    return {
      visible: input.conversations,
      hiddenCount: 0,
      showToggle: input.expanded && input.conversations.length > limit,
    }
  }
  const visible = input.conversations.slice(0, limit)
  if (!visible.some((conversation) => conversation.id === input.activeConversationId)) {
    const active = input.conversations.find((conversation) => conversation.id === input.activeConversationId)
    if (active) visible.push(active)
  }
  const hiddenCount = input.conversations.length - visible.length
  return { visible, hiddenCount, showToggle: hiddenCount > 0 }
}

type SideChatNestingRow = { id: string; sideChat?: boolean; forkedFromConversationId?: string | null }

/**
 * The list with each side chat right under the conversation it was copied
 * from (owner, 2 Nov 2026, as in Claude), several under one conversation in
 * the order the list already had them. A side chat whose conversation is not
 * in this list keeps its own place, as an ordinary row.
 */
export function nestCodevalancheStudioSideChatsUnderSources<T extends SideChatNestingRow>(conversations: readonly T[]): {
  rows: T[]
  sourceOf: ReadonlyMap<string, T>
} {
  const byId = new Map(conversations.map((conversation) => [conversation.id, conversation]))
  const childrenOf = new Map<string, T[]>()
  const sourceOf = new Map<string, T>()
  for (const conversation of conversations) {
    const sourceId = conversation.sideChat === true ? conversation.forkedFromConversationId : null
    const source = sourceId && sourceId !== conversation.id ? byId.get(sourceId) : undefined
    // One level only: a side chat copied from another side chat keeps its own place.
    if (!source || (source.sideChat === true && source.forkedFromConversationId)) continue
    sourceOf.set(conversation.id, source)
    childrenOf.set(source.id, [...childrenOf.get(source.id) ?? [], conversation])
  }
  const rows: T[] = []
  for (const conversation of conversations) {
    if (sourceOf.has(conversation.id)) continue
    rows.push(conversation, ...childrenOf.get(conversation.id) ?? [])
  }
  return { rows, sourceOf }
}
