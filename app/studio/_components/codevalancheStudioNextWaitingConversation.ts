import type { CodevalancheUnreadConversationTarget, CodevalancheUnreadNotification } from "../../../lib/codevalanche/workspace/workspaceUnreadNotifications.ts"

/**
 * "Take me to the next conversation that needs me" (Maintainer's idea, 2 Nov 2026).
 *
 * The new bar already counts what waits ("3 te așteaptă" on Home and on each
 * project tab) and the boards filter by it. What was missing is the jump: one
 * shortcut that opens the next conversation waiting on the person, in order of
 * urgency, across every project and the tasks of no project.
 *
 * Order: a run that asks a question or waits for an approval first (the agent
 * is stopped until the person answers), then conversations with an unseen
 * result. Within each kind the order the sources give is kept. Pure on purpose:
 * the Shell's keymap decides the chord, the tab bar (which already reads both
 * sources) answers it through `registerCodevalancheStudioNextWaitingHandler`,
 * and with the New bar off a component that draws nothing answers it the same
 * way (bug hunt 1.1.10: with the bar off the shortcut did nothing).
 */

type CodevalancheStudioWaitingConversation = CodevalancheUnreadConversationTarget & {
  reason: "attention" | "unread"
  /** The conversation's title when a source knows it, for the tab that opens before the conversation loads. */
  title: CodevalancheUnreadNotification["title"] | null
}

export type { CodevalancheStudioWaitingConversation }

/** `needsAttention` names what the run waits for ("approval", "question", …); anything set means it waits on the person. */
type RunningInput = { workspaceId?: string | null; conversationId?: string | null; needsAttention?: string | boolean | null }
type UnreadInput = CodevalancheUnreadConversationTarget & { title?: CodevalancheUnreadNotification["title"] | null }

export function orderCodevalancheStudioWaitingConversations(input: {
  running: readonly RunningInput[]
  unread: readonly UnreadInput[]
}): CodevalancheStudioWaitingConversation[] {
  const seen = new Set<string>()
  const ordered: CodevalancheStudioWaitingConversation[] = []
  const add = (workspaceId: string | null | undefined, conversationId: string | null | undefined, reason: CodevalancheStudioWaitingConversation["reason"], title: string | null) => {
    const workspace = workspaceId?.trim()
    const conversation = conversationId?.trim()
    // A run nobody can place in a conversation has nowhere to be opened.
    if (!workspace || !conversation) return
    const key = `${workspace}\u0000${conversation}`
    if (seen.has(key)) return
    seen.add(key)
    ordered.push({ workspaceId: workspace, conversationId: conversation, reason, title })
  }
  const titles = new Map(input.unread.map((item) => [`${item.workspaceId}\u0000${item.conversationId}`, item.title?.trim() || null]))
  for (const item of input.running) {
    if (!item.needsAttention) continue
    add(item.workspaceId, item.conversationId, "attention", titles.get(`${item.workspaceId?.trim()}\u0000${item.conversationId?.trim()}`) ?? null)
  }
  for (const item of input.unread) add(item.workspaceId, item.conversationId, "unread", item.title?.trim() || null)
  return ordered
}

/**
 * The one to open: the entry after the conversation on screen (wrapping), or
 * the first when the one on screen is not waiting. Null when nothing else waits.
 */
export function pickNextCodevalancheStudioWaitingConversation(
  ordered: readonly CodevalancheStudioWaitingConversation[],
  current: { workspaceId: string | null; conversationId: string | null },
): CodevalancheStudioWaitingConversation | null {
  const index = ordered.findIndex((entry) => entry.workspaceId === current.workspaceId && entry.conversationId === current.conversationId)
  if (index === -1) return ordered[0] ?? null
  if (ordered.length === 1) return null
  return ordered[(index + 1) % ordered.length] ?? null
}

/**
 * The conversation the shortcut opens and the project it lives in, or null
 * when nothing else waits or its project is not one this window knows. The
 * same rule answers with the New bar on or off.
 */
export function resolveCodevalancheStudioNextWaitingTarget<W extends { id: string }>(input: {
  running: readonly RunningInput[]
  unread: readonly UnreadInput[]
  workspaces: readonly W[]
  current: { workspaceId: string | null; conversationId: string | null }
}): { next: CodevalancheStudioWaitingConversation; workspace: W } | null {
  const byId = new Map(input.workspaces.map(workspace => [workspace.id, workspace]))
  const next = pickNextCodevalancheStudioWaitingConversation(
    orderCodevalancheStudioWaitingConversations(input).filter(item => byId.has(item.workspaceId)),
    input.current,
  )
  const workspace = next ? byId.get(next.workspaceId) : undefined
  return next && workspace ? { next, workspace } : null
}

type Handler = () => boolean
let handler: Handler | null = null

/** The tab bar answers the shortcut; the last mounted one wins and unregistering only removes itself. */
export function registerCodevalancheStudioNextWaitingHandler(next: Handler): () => void {
  handler = next
  return () => { if (handler === next) handler = null }
}

/** True when a conversation was opened; false leaves the key to the page (nothing waits, or no bar). */
export function requestCodevalancheStudioNextWaitingConversation(): boolean {
  try {
    return handler?.() ?? false
  } catch {
    return false
  }
}
