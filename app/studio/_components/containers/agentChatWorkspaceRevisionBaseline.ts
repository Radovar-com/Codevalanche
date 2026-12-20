import { normalizeWorkspaceRevisionToken } from "./studioComposerDraftStorage.ts"

export type AgentChatWorkspaceRevisionBaselineWork = {
  agentPrompt: string
  pendingAttachmentCount: number
  pendingPrompt: { workspaceRevision?: string | null } | null
  queuedPrompts: Array<{ workspaceRevision?: string | null }>
}

export function resolveAgentChatWorkspaceRevisionSensitiveBaseline(input: {
  work: AgentChatWorkspaceRevisionBaselineWork
  activeDraftRevision: string
}): string {
  const pendingRevision = normalizeWorkspaceRevisionToken(input.work.pendingPrompt?.workspaceRevision)
  if (pendingRevision) return pendingRevision
  const activeDraftRevision =
    normalizeWorkspaceRevisionToken(input.activeDraftRevision) ?? input.activeDraftRevision
  if (input.work.agentPrompt.trim() || input.work.pendingAttachmentCount > 0) {
    return activeDraftRevision
  }
  const queuedRevision = input.work.queuedPrompts
    .map((prompt) => normalizeWorkspaceRevisionToken(prompt.workspaceRevision))
    .find((revision): revision is string => Boolean(revision))
  return queuedRevision || activeDraftRevision
}
