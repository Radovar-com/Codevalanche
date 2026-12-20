import { DEFAULT_WORKSPACE_CONVERSATION_ID } from "./workspaceConversationTypes.ts"

type ConversationMessageLike = {
  id: string
  conversationId: string
  role: "user" | "assistant"
  runId: string | null
}

export class CodevalancheWorkspaceConversationMessageCapacityError extends Error {
  readonly code = "conversation_message_capacity_exhausted"

  constructor() {
    super("Conversation message capacity is exhausted by active Codex CLI turns.")
    this.name = "CodevalancheWorkspaceConversationMessageCapacityError"
  }
}

/**
 * Retains whole logical turns. Active run fences are non-evictable; if
 * they alone consume the budget, the next write fails instead of deleting an
 * in-flight execution fence.
 */
export function retainWorkspaceConversationMessageGroups<T extends ConversationMessageLike>(
  entries: T[],
  max: number,
): T[] {
  const groups = new Map<string, { entries: T[]; lastIndex: number; activeRunFence: boolean }>()
  entries.forEach((entry, index) => {
    const key = entry.runId
      ? `${normalizeConversationId(entry.conversationId)}:run:${entry.runId}`
      : `${normalizeConversationId(entry.conversationId)}:message:${entry.id}`
    const group = groups.get(key) ?? { entries: [], lastIndex: index, activeRunFence: false }
    group.entries.push(entry)
    group.lastIndex = index
    groups.set(key, group)
  })

  for (const group of groups.values()) {
    group.activeRunFence = group.entries.some((entry) =>
      entry.role === "user" && Boolean(entry.runId)
    ) && !group.entries.some((entry) => entry.role === "assistant")
  }

  const active = [...groups.entries()].filter(([, group]) => group.activeRunFence)
  const newest = [...groups.entries()].sort((left, right) => right[1].lastIndex - left[1].lastIndex)[0]
  const required = new Map(active)
  if (newest) required.set(newest[0], newest[1])
  const requiredSize = [...required.values()].reduce((total, group) => total + group.entries.length, 0)
  if (requiredSize > max) throw new CodevalancheWorkspaceConversationMessageCapacityError()

  const selected = new Set(required.keys())
  let retainedSize = requiredSize
  const newestFirst = [...groups.entries()]
    .filter(([key]) => !required.has(key))
    .sort((left, right) => right[1].lastIndex - left[1].lastIndex)
  for (const [key, group] of newestFirst) {
    if (retainedSize + group.entries.length > max) continue
    selected.add(key)
    retainedSize += group.entries.length
  }

  return entries.filter((entry) => selected.has(entry.runId
    ? `${normalizeConversationId(entry.conversationId)}:run:${entry.runId}`
    : `${normalizeConversationId(entry.conversationId)}:message:${entry.id}`))
}

function normalizeConversationId(value: string) {
  return value.trim() || DEFAULT_WORKSPACE_CONVERSATION_ID
}
