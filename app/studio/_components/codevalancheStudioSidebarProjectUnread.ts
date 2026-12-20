import {
  isWorkspaceConversationReplyActivity,
  isWorkspaceConversationUnread,
  type CodevalancheWorkspaceConversationSummary,
} from "../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"

/**
 * Owner report 4 (7 Oct 2026): a reply nobody has read, inside a COLLAPSED
 * project, left no mark on the folder; the bullet lived only on the hidden row.
 *
 * Two halves, both pure:
 *  - the folder aggregates the per-row rule (`isWorkspaceConversationUnread`)
 *    over the conversations the collapse hides. Pinned rows are drawn in the
 *    global Pinned section whatever the folder does, so they carry their own
 *    bullet there; archived and deleted rows are not in the folder at all.
 *  - the per-project lists are read once per mount, so neither a reply landing
 *    in a project the user is not in, nor a reply READ elsewhere (another
 *    window, the phone), reached them. The app-wide unread poll already names
 *    every unread reply; when a loaded list disagrees with it -- the report
 *    names an activity the list does not know, or the list shows an unread
 *    reply the report no longer names -- that one project is read again, once
 *    per (conversation, activity), so the poll can never turn into a read loop.
 */

type ConversationLike = Pick<CodevalancheWorkspaceConversationSummary,
  "id" | "lastActivityId" | "readAt" | "pinned" | "archived" | "deletedAt">

function hiddenByFolder(conversation: ConversationLike) {
  return !conversation.archived && !conversation.deletedAt && !conversation.pinned
}

export function hasCodevalancheStudioSidebarProjectUnread(
  conversations: readonly ConversationLike[] | null | undefined,
): boolean {
  return Boolean(conversations?.some((conversation) =>
    hiddenByFolder(conversation) && isWorkspaceConversationUnread(conversation)))
}

export type CodevalancheStudioSidebarUnreadItem = {
  workspaceId: string
  conversationId: string
  lastActivityId: string | null
}

type ListedConversation = ConversationLike & Pick<CodevalancheWorkspaceConversationSummary, "lastActivityOrder" | "lastRunId">

/**
 * One key per DIRECTION of a disagreement: the same reply can first be missing
 * from a list (it arrived) and later be unread in it while the report dropped
 * it (it was read elsewhere). Each is worth one re-read; neither ever two.
 */
function activityKey(direction: "named" | "dropped", workspaceId: string, conversationId: string, lastActivityId: string | null) {
  return `${direction}\u0000${workspaceId}\u0000${conversationId}\u0000${lastActivityId ?? ""}`
}

export function planCodevalancheStudioSidebarUnreadRefresh(input: {
  items: readonly CodevalancheStudioSidebarUnreadItem[]
  conversationsByWorkspace: Readonly<Record<string, readonly ListedConversation[] | undefined>>
  /** Activities a refresh was already asked for. */
  requested: ReadonlySet<string>
}): { workspaceIds: string[]; requested: Set<string> } {
  const stale = new Map<string, string>()
  // 1. The report names an activity a loaded list does not hold.
  for (const item of input.items) {
    const list = input.conversationsByWorkspace[item.workspaceId]
    // Not read yet: its first read is newer than this report.
    if (!list) continue
    const row = list.find((conversation) => conversation.id === item.conversationId)
    // The list already holds this activity (read or not): nothing is missing.
    if (row && row.lastActivityId === item.lastActivityId) continue
    stale.set(activityKey("named", item.workspaceId, item.conversationId, item.lastActivityId), item.workspaceId)
  }
  // 2. A loaded list shows an unread REPLY the report no longer names: read elsewhere.
  const reported = new Set(input.items.map((item) => `${item.workspaceId}\u0000${item.conversationId}`))
  for (const [workspaceId, list] of Object.entries(input.conversationsByWorkspace)) {
    for (const row of list ?? []) {
      if (!hiddenByFolder(row) || !isWorkspaceConversationUnread(row) || !isWorkspaceConversationReplyActivity(row)) continue
      if (reported.has(`${workspaceId}\u0000${row.id}`)) continue
      stale.set(activityKey("dropped", workspaceId, row.id, row.lastActivityId), workspaceId)
    }
  }
  const workspaceIds = new Set<string>()
  for (const [key, workspaceId] of stale) if (!input.requested.has(key)) workspaceIds.add(workspaceId)
  // Remember only what still disagrees, so the memory is bounded by the
  // disagreements themselves; a settled one cannot come back for the same activity.
  return { workspaceIds: [...workspaceIds], requested: new Set(stale.keys()) }
}
