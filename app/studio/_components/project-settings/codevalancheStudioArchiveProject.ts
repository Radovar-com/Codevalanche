import { archiveCodevalancheStudioProjectChats, settleCodevalancheStudioProjectChatMutations } from "../codevalancheStudioProjectChatsArchive.ts"
import { fetchWorkspaceConversationList, mutateConversation } from "../codevalancheStudioConversationData"
import { requestCodevalancheStudioProjectsAction } from "../codevalancheStudioProjectsSettingsModel.ts"
import { announceCodevalancheStudioWorkspaceArchived } from "../codevalancheStudioProjectTabsStore.ts"
import { readCodevalancheStudioArchivedProjects, writeCodevalancheStudioProjectArchived } from "./codevalancheStudioArchivedProjects.ts"
import { codevalancheStudioChatsArchivedWithProject, readCodevalancheStudioArchivedProjectChats, writeCodevalancheStudioArchivedProjectChats } from "./codevalancheStudioArchivedProjectChats.ts"

/**
 * Archive a project (LISTA G; the same from Project settings › General and
 * from the project's ⋯ menu): its coordinator stops, the project moves to
 * Archived, and its conversations are archived. Nothing is deleted. False
 * when the coordinator could not be stopped or the project not marked; a
 * conversation that could not be archived stays where it was.
 * MENIURI-24n (T1): its tabs close, and the chats this archived (not the ones
 * already archived) come back with "Bring back". Each of those chats says so
 * itself, in the write that archives it, so closing the app half way, a full
 * browser storage or a very large project cannot part the two.
 */
export async function archiveCodevalancheStudioProject(input: { workspaceId: string; coordinatorOn: boolean }): Promise<boolean> {
  if (input.coordinatorOn) {
    try { await requestCodevalancheStudioProjectsAction(input.workspaceId, { action: "archive" }) } catch { return false }
  }
  const already = readCodevalancheStudioArchivedProjects()[input.workspaceId] !== undefined
  if (!writeCodevalancheStudioProjectArchived(input.workspaceId, true)) return false
  // Ids an older version still remembers stay; an empty list says the chats carry their own mark.
  if (!already) writeCodevalancheStudioArchivedProjectChats(input.workspaceId, readCodevalancheStudioArchivedProjectChats()[input.workspaceId] ?? [])
  announceCodevalancheStudioWorkspaceArchived(input.workspaceId)
  await archiveCodevalancheStudioProjectChats({ workspaceId: input.workspaceId,
    listConversations: async workspaceId => (await fetchWorkspaceConversationList({ workspaceId, signal: new AbortController().signal }))
      .filter(conversation => !conversation.archived && !conversation.deletedAt),
    archiveConversation: conversationId =>
      mutateConversation({ workspaceId: input.workspaceId, conversationId, body: { archived: true, archivedWithProject: true } }),
  }).catch(() => null)
  return true
}

const restoring = new Map<string, Promise<boolean>>()

/**
 * "Bring back" (MENIURI-24n, T1): the chats the project's archive archived come
 * back, then the project leaves Archived. False when a chat or the project
 * could not come back: the project then stays in Archived, so the same button
 * tries again and takes only what is left. A second press joins the first.
 */
export function unarchiveCodevalancheStudioProject(workspaceId: string): Promise<boolean> {
  const running = restoring.get(workspaceId)
  if (running) return running
  const operation = bringBack(workspaceId).finally(() => restoring.delete(workspaceId))
  restoring.set(workspaceId, operation)
  return operation
}

async function bringBack(workspaceId: string): Promise<boolean> {
  try { return await bringBackChatsThenProject(workspaceId) } catch { return false }
}

async function bringBackChatsThenProject(workspaceId: string): Promise<boolean> {
  const conversations = await fetchWorkspaceConversationList({ workspaceId, signal: new AbortController().signal, includeArchived: true })
  const chats = codevalancheStudioChatsArchivedWithProject(conversations, {
    remembered: readCodevalancheStudioArchivedProjectChats()[workspaceId],
    projectArchivedAt: readCodevalancheStudioArchivedProjects()[workspaceId],
  })
  const results = await settleCodevalancheStudioProjectChatMutations(chats,
    chat => mutateConversation({ workspaceId, conversationId: chat.id, body: { archived: false } }))
  if (results.some(result => result.status === "rejected")) return false
  if (!writeCodevalancheStudioProjectArchived(workspaceId, false)) return false
  writeCodevalancheStudioArchivedProjectChats(workspaceId, null)
  return true
}
