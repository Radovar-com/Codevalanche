import type { CodevalancheWorkspaceConversationSummary } from "../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"

type UnusedTaskFacts = Pick<CodevalancheWorkspaceConversationSummary,
  "id" | "title" | "titleSource" | "lastRunId" | "lastActivityId" | "archived" | "deletedAt" | "forkedFromConversationId" | "sideChat">

/** Made by "+" and never written in: no run, no activity, its default title, not a fork. */
export function isCodevalancheStudioUnusedTask(conversation: UnusedTaskFacts): boolean {
  return !conversation.lastRunId && !conversation.lastActivityId && conversation.titleSource === "default"
    && !conversation.archived && !conversation.deletedAt && !conversation.forkedFromConversationId && !conversation.sideChat
}

/**
 * A task "+" already made and nobody has written in yet. Owner, 3 Nov 2026
 * (1.1.12): every "+" made another empty task; like Codex, "+" opens the one
 * waiting instead, so the list never fills with empty conversations.
 */
export function findCodevalancheStudioUnusedProjectlessTask<T extends { readonly workspace: { readonly id: string }; readonly conversation: UnusedTaskFacts }>(
  entries: readonly T[],
): T | null {
  return entries.find(({ conversation }) => isCodevalancheStudioUnusedTask(conversation)) ?? null
}
