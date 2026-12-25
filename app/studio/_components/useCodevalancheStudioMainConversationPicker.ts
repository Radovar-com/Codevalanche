import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { useCodevalancheStudioPanePickerRows } from "./CodevalancheStudioPaneConversationPicker"

/**
 * A project's conversation open in the Coordinator's place has the task pane's picker as its title, so the
 * way back to the Coordinator is always on screen (SPEC-DECISIONS §4, decided 14 Nov 2026). A row opens here.
 * The summary can be missing or older than the conversation list just after a reopen: the list names the Coordinator too.
 */
export function useCodevalancheStudioMainConversationPicker(input: {
  workspaceId: string
  coordinatorMode: boolean
  coordinatorSummary: { coordinatorConversationId?: string | null } | null | undefined
  conversations: CodevalancheWorkspaceConversationSummary[]
  /** A conversation that is not a draft is on screen. */
  taskOpen: boolean
}) {
  const projectCoordinatorId = input.coordinatorMode ? null : input.coordinatorSummary?.coordinatorConversationId
    ?? input.conversations.find(row => row.coordinatorIntent && !row.archived && !row.deletedAt)?.id ?? null
  const mainPickerCoordinatorId = input.taskOpen ? projectCoordinatorId : null
  const mainPicker = useCodevalancheStudioPanePickerRows({ workspaceId: input.workspaceId, coordinatorId: mainPickerCoordinatorId,
    conversations: input.conversations, enabled: !!mainPickerCoordinatorId })
  return { projectCoordinatorId, mainPickerCoordinatorId, mainPicker }
}
