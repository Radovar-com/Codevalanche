import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes.ts"
import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { latestCodevalancheStudioBoardActivity, type CodevalancheStudioOpenBoardItem } from "./codevalancheStudioHomeBoardsModel.ts"

export type CodevalancheStudioOpenBoardEntry = CodevalancheStudioOpenBoardItem & { workspaceId: string; onOpen: () => void }

type Rows = (workspaceId: string) => readonly CodevalancheWorkspaceConversationSummary[] | null | undefined
const liveRows = (rows: Rows, workspaceId: string) => (rows(workspaceId) ?? []).filter((row) => !row.archived && !row.deletedAt)

/** The page behind "+": every project, what is in it, and the tasks of no project. */
export function buildCodevalancheStudioOpenBoardEntries(input: {
  projects: readonly CodevalancheWorkspaceSummary[]
  tasks: readonly { workspace: CodevalancheWorkspaceSummary; conversation: CodevalancheWorkspaceConversationSummary }[]
  rowsFor: Rows
  openProject: (workspaceId: string) => void
  openCard: (workspace: CodevalancheWorkspaceSummary, conversationId: string) => () => void
}): CodevalancheStudioOpenBoardEntry[] {
  const items: CodevalancheStudioOpenBoardEntry[] = []
  for (const workspace of input.projects) {
    const rows = liveRows(input.rowsFor, workspace.id)
    const coordinatorId = workspace.coordinatorSummary?.coordinatorConversationId
    items.push({ key: workspace.id, kind: "project", title: workspace.name, projectName: null, workspaceId: workspace.id, onOpen: () => input.openProject(workspace.id),
      at: latestCodevalancheStudioBoardActivity([...rows.map((row) => row.updatedAt), workspace.coordinatorSummary?.lastActivityAt, workspace.updatedAt]) })
    for (const row of rows) {
      items.push({ key: `${workspace.id}:${row.id}`, kind: row.id === coordinatorId ? "mission" : "task", title: row.title, projectName: workspace.name, workspaceId: workspace.id,
        at: row.updatedAt, onOpen: input.openCard(workspace, row.id) })
    }
  }
  for (const entry of input.tasks) {
    items.push({ key: `${entry.workspace.id}:${entry.conversation.id}`, kind: "task", title: entry.conversation.title, projectName: null, workspaceId: entry.workspace.id,
      at: entry.conversation.updatedAt, onOpen: input.openCard(entry.workspace, entry.conversation.id) })
  }
  return items
}

