"use client"
import { useCodevalancheStudioAgentWindowCoordinator } from "./CodevalancheStudioAgentWindowCoordinator.tsx"

/**
 * Maintainer, 8 Dec 2026 ("an experience like in Claude"): whose conversation this is in a project with a Coordinator.
 * The Coordinator's own chat and the agents it started are run by the project (their model, their level); a
 * conversation the owner opened there himself is an ordinary chat (`null`), 1:1 with its CLI.
 * `"pending"` while the project's task list is still on its way: an agent's window opened straight from its address
 * drew the level chip for ~3 s on 1.1.81.5 (8 Dec 2026) before the list said it was an agent, so until then the
 * conversation is treated as nobody's ordinary chat yet.
 */
export function useCodevalancheStudioCoordinatorConversationRole(input: {
  conversationId: string | null | undefined; workspaceId?: string | null
}): "coordinator" | "agent" | "pending" | null {
  const projectWindow = useCodevalancheStudioAgentWindowCoordinator()
  if (!projectWindow || !input.conversationId || (!!input.workspaceId && projectWindow.workspaceId !== input.workspaceId)) return null
  if (projectWindow.conversationId === input.conversationId) return "coordinator"
  if (projectWindow.overview?.tasks?.some(task => task.conversationId === input.conversationId)) return "agent"
  return projectWindow.tasksPending ? "pending" : null
}
