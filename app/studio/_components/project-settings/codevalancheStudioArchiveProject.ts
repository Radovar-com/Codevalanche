import { archiveCodevalancheStudioProjectChats, settleCodevalancheStudioProjectChatMutations } from "../codevalancheStudioProjectChatsArchive.ts"
import { fetchWorkspaceConversationList, mutateConversation } from "../codevalancheStudioConversationData"
import { requestCodevalancheStudioProjectsAction } from "../codevalancheStudioProjectsSettingsModel.ts"
import { announceCodevalancheStudioWorkspaceArchived } from "../codevalancheStudioProjectTabsStore.ts"
import { writeCodevalancheStudioProjectArchived } from "./codevalancheStudioArchivedProjects.ts"
import { readCodevalancheStudioArchivedProjectChats, writeCodevalancheStudioArchivedProjectChats } from "./codevalancheStudioArchivedProjectChats.ts"

/**
 * Archive a project (LISTA G; the same from Project settings › General and
 * from the project's ⋯ menu): its coordinator stops, the project moves to
 * Archived, and its conversations are archived. Nothing is deleted. False
 * when the coordinator could not be stopped or the project not marked; a
 * conversation that could not be archived stays where it was.
 * MENIURI-24n (T1): its tabs close, and the chats this archived (not the ones
 * already archived) are remembered for "Bring back".
 */
export async function archiveCodevalancheStudioProject(input: { workspaceId: string; coordinatorOn: boolean }): Promise<boolean> {
  if (input.coordinatorOn) {
    try { await requestCodevalancheStudioProjectsAction(input.workspaceId, { action: "archive" }) } catch { return false }
  }
  if (!writeCodevalancheStudioProjectArchived(input.workspaceId, true)) return false
  announceCodevalancheStudioWorkspaceArchived(input.workspaceId)
  const archivedHere: string[] = []
  await archiveCodevalancheStudioProjectChats({ workspaceId: input.workspaceId,
    listConversations: async workspaceId => (await fetchWorkspaceConversationList({ workspaceId, signal: new AbortController().signal }))
      .filter(conversation => !conversation.archived && !conversation.deletedAt),
    archiveConversation: async conversationId => {
      await mutateConversation({ workspaceId: input.workspaceId, conversationId, body: { archived: true } })
      archivedHere.push(conversationId)
    },
  }).catch(() => null)
  writeCodevalancheStudioArchivedProjectChats(input.workspaceId, [...(readCodevalancheStudioArchivedProjectChats()[input.workspaceId] ?? []), ...archivedHere])
  return true
}

/**
 * "Bring back" (MENIURI-24n, T1): the project leaves Archived and the chats its
 * archive archived come back with it. False when the project could not be
 * unmarked; a chat that could not come back stays remembered for the next try.
 */
export async function unarchiveCodevalancheStudioProject(workspaceId: string): Promise<boolean> {
  if (!writeCodevalancheStudioProjectArchived(workspaceId, false)) return false
  const ids = readCodevalancheStudioArchivedProjectChats()[workspaceId] ?? []
  if (ids.length === 0) return true
  const results = await settleCodevalancheStudioProjectChatMutations(ids,
    conversationId => mutateConversation({ workspaceId, conversationId, body: { archived: false } }))
  writeCodevalancheStudioArchivedProjectChats(workspaceId, ids.filter((_, index) => results[index]?.status === "rejected"))
  return true
}
