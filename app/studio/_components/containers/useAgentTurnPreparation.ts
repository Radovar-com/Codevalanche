import { useEffect, type RefObject } from "react"
import { requestAgentTurnPreparation } from "../agentTurnJournalClient.ts"
import { createAgentTurnPreparation, watchAgentTurnPreparation } from "./agentTurnPreparation.ts"

const prepare = createAgentTurnPreparation(requestAgentTurnPreparation)

export function prepareAgentTurnUndo(workspaceId: string, prompt: string) {
  if (prompt.trim()) prepare(workspaceId, "words")
}

export function useAgentTurnPreparation(workspaceId: string, conversationId: string, box: RefObject<HTMLTextAreaElement | null>) {
  useEffect(() => watchAgentTurnPreparation(() => box.current, () => prepare(workspaceId, "opened")), [workspaceId, conversationId, box])
}
