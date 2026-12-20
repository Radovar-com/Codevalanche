"use client"
import { useMemo } from "react"
import { useCodevalancheStudioAgentWindowCoordinator } from "./CodevalancheStudioAgentWindowCoordinator.tsx"
import { describeCodevalancheCoordinatorStepsPlan, type CodevalancheCoordinatorStepsPlan } from "./codevalancheCoordinatorStepsPlan.ts"

/**
 * Plan in chat 5.1: the Coordinator's steps for the agent whose window this
 * conversation is, as the plan the chat shows; null for any other chat (the
 * Coordinator's own, an agent it gave no steps, a chat outside a project).
 */
export function useCodevalancheCoordinatorStepsPlan(conversationId: string | null | undefined): CodevalancheCoordinatorStepsPlan | null {
  const coordinator = useCodevalancheStudioAgentWindowCoordinator()
  const task = conversationId && coordinator && coordinator.conversationId !== conversationId
    ? coordinator.overview?.tasks?.find((item) => item.conversationId === conversationId) ?? null
    : null
  const working = task?.state === "working" || task?.state === "reopened" || task?.state === "rechecking"
  return useMemo(() => describeCodevalancheCoordinatorStepsPlan({ steps: task?.steps, working }), [task?.steps, working])
}
