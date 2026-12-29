import { projectOwnerAction, type ProjectOwnerAction } from "../../../lib/generated/contracts/workspace-routes/project-commands.ts"
import { requestCodevalancheStudioProjectsAction } from "./codevalancheStudioProjectsSettingsModel.ts"

/**
 * The owner's actions on an agent from the project's left bar reach the
 * coordinator (SPEC-SINCRONIZARE "your actions elsewhere become lines"):
 * closed, reopened, renamed, deleted. The engine writes a line in the
 * coordinator's chat and tells it at its next wake, never waking it by itself.
 * Best effort: the owner's own action already happened; a failed note never
 * undoes it or shows an error.
 */
export type CodevalancheStudioOwnerAgentAction = ProjectOwnerAction

/** What the left bar knows about an agent's task: enough to name it to the engine. */
export type CodevalancheStudioTellableAgent = { assignmentId: string; revision: number }

export async function tellCoordinatorOwnerAction(input: {
  workspaceId: string
  agent: CodevalancheStudioTellableAgent | null | undefined
  what: CodevalancheStudioOwnerAgentAction
  /** The new title, for renamed. */
  note?: string
}): Promise<boolean> {
  if (!input.agent) return false
  try {
    await requestCodevalancheStudioProjectsAction(input.workspaceId, {
      action: "task", taskAction: projectOwnerAction(input.what), assignmentId: input.agent.assignmentId,
      expectedTaskRevision: input.agent.revision, ...(input.note ? { note: input.note } : {}), requestId: crypto.randomUUID(),
    })
    return true
  } catch {
    return false
  }
}
