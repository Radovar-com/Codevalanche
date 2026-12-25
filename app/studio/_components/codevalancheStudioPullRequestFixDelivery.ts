/**
 * codevalancheStudioPullRequestFixDelivery.ts
 *
 * Non-blocking delivery of "Fix CI" and "Ask agent to resolve" prompts to a
 * pull request's conversation:
 *   1. Works even when the user has an unsent draft in the composer
 *      (`preserveDraft: true` submits the fix and restores the draft).
 *   2. Works even when the PR's conversation is not currently open on screen
 *      (queues the fix in memory and navigates to that conversation, where
 *      `useAgentChatPullRequestFixEvents` consumes and submits it on mount).
 */

import type { CodevalancheStudioWatcherFixPullRequestDetail } from "./codevalancheStudioActivityGitModel.ts"
import { readAgentChatPersonStops } from "./containers/agentChatReturnedFollowUp.ts"

const WATCHER_FIX_PULL_REQUEST_EVENT = "codevalanche:studio-watcher-fix-pull-request"

export type PendingPullRequestFix = {
  readonly workspaceId: string
  readonly conversationId: string
  readonly pullRequestNumber: number
  readonly prompt: string
  readonly preserveDraft: boolean
}

const pendingFixes = new Map<string, { fix: PendingPullRequestFix; stops: number }>()

function pendingKey(workspaceId: string, conversationId: string): string {
  return `${workspaceId}:${conversationId}`
}

export function readPullRequestFixStops(workspaceId: string, conversationId: string): number {
  return readAgentChatPersonStops(pendingKey(workspaceId, conversationId))
}

export function enqueuePendingPullRequestFix(fix: PendingPullRequestFix): void {
  const prompt = fix.prompt.trim()
  if (!fix.workspaceId || !fix.conversationId || !prompt) return
  pendingFixes.set(pendingKey(fix.workspaceId, fix.conversationId), {
    fix: { ...fix, prompt, preserveDraft: fix.preserveDraft !== false },
    stops: readPullRequestFixStops(fix.workspaceId, fix.conversationId),
  })
}

export function peekPendingPullRequestFix(
  workspaceId: string,
  conversationId: string,
): PendingPullRequestFix | null {
  if (!workspaceId || !conversationId) return null
  const pending = pendingFixes.get(pendingKey(workspaceId, conversationId))
  return pending && pending.stops === readPullRequestFixStops(workspaceId, conversationId) ? pending.fix : null
}

export function consumePendingPullRequestFix(
  workspaceId: string,
  conversationId: string,
): PendingPullRequestFix | null {
  if (!workspaceId || !conversationId) return null
  const found = peekPendingPullRequestFix(workspaceId, conversationId)
  pendingFixes.delete(pendingKey(workspaceId, conversationId))
  return found
}

export function clearPendingPullRequestFixes(): void {
  pendingFixes.clear()
}

export type DeliverPullRequestFixResult =
  | { readonly delivered: true; readonly mode: "immediate" }
  | { readonly delivered: true; readonly mode: "queued_for_navigation" }
  | { readonly delivered: false; readonly reason: "invalid_input" }

export function deliverPullRequestFixToConversation(input: {
  readonly workspaceId: string
  readonly conversationId: string
  readonly pullRequestNumber: number
  readonly prompt: string
  readonly dispatchEvent?: (event: CustomEvent<CodevalancheStudioWatcherFixPullRequestDetail>) => void
  readonly navigate?: (workspaceId: string, conversationId: string) => void
}): DeliverPullRequestFixResult {
  const prompt = input.prompt.trim()
  if (!input.workspaceId || !input.conversationId || !prompt) {
    return { delivered: false, reason: "invalid_input" }
  }
  const detail: CodevalancheStudioWatcherFixPullRequestDetail = {
    workspaceId: input.workspaceId,
    pullRequestNumber: input.pullRequestNumber,
    conversationId: input.conversationId,
    prompt,
    preserveDraft: true,
  }
  const dispatch = input.dispatchEvent ?? ((event: CustomEvent<CodevalancheStudioWatcherFixPullRequestDetail>) => {
    if (typeof window !== "undefined") window.dispatchEvent(event)
  })
  dispatch(new CustomEvent(WATCHER_FIX_PULL_REQUEST_EVENT, { detail }))
  if (detail.outcome === "accepted") {
    return { delivered: true, mode: "immediate" }
  }
  enqueuePendingPullRequestFix({
    workspaceId: input.workspaceId,
    conversationId: input.conversationId,
    pullRequestNumber: input.pullRequestNumber,
    prompt,
    preserveDraft: true,
  })
  input.navigate?.(input.workspaceId, input.conversationId)
  return { delivered: true, mode: "queued_for_navigation" }
}
