"use client"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { useStudioThreadTitle } from "./CodevalancheStudioArtifactsContext.tsx"
import { useCodevalancheStudioAgentWindowCoordinator } from "./CodevalancheStudioAgentWindowCoordinator.tsx"

/**
 * F01: whom a box writes to in a project with a Coordinator, where two boxes can stand side by side: the Coordinator,
 * or the agent whose thread this is. Null for a conversation that is nobody's part of the team: its box is as it was.
 */
export function useCodevalancheStudioComposerRecipient(workspaceId: string | null, conversationId: string | null): string | null {
  const project = useCodevalancheStudioAgentWindowCoordinator()
  const titleOf = useStudioThreadTitle()
  if (!project || !conversationId || project.workspaceId !== workspaceId) return null
  if (project.conversationId === conversationId) return studioT("studio.coordinator.coordinatorPlaceholder")
  const task = project.overview?.tasks?.find(task => task.conversationId === conversationId)
  const title = task && (titleOf(conversationId)?.trim() || task.title?.trim())
  return title ? studioT("studio.coordinator.team.replyIn", { title }) : null
}
