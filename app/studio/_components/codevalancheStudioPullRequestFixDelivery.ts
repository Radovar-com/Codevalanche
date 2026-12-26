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

const pendingFixes = new Map<string, { fix: PendingPullRequestFix; stops: number; waiting?: WeakRef<object>[] }>()
// Only the latest busy notice in each panel belongs to a given envelope.
// A pending navigation must not retain an unmounted panel.
const notices = new WeakMap<object, { fix: PendingPullRequestFix; clear: () => void }>()

function releasePending(key: string) {
  const entry = pendingFixes.get(key)
  if (!entry) return
  pendingFixes.delete(key)
  for (const ref of entry.waiting ?? []) {
    const owner = ref.deref()
    if (!owner) continue
    const notice = notices.get(owner)
    if (notice?.fix !== entry.fix) continue
    notices.delete(owner)
    notice.clear()
  }
}

function pendingKey(workspaceId: string, conversationId: string): string {
  return `${workspaceId}:${conversationId}`
}

export function readPullRequestFixStops(workspaceId: string, conversationId: string): number {
  return readAgentChatPersonStops(pendingKey(workspaceId, conversationId))
}

export function enqueuePendingPullRequestFix(fix: PendingPullRequestFix): boolean {
  const prompt = fix.prompt.trim()
  if (!fix.workspaceId || !fix.conversationId || !prompt) return false
  if (peekPendingPullRequestFix(fix.workspaceId, fix.conversationId)) return false
  pendingFixes.set(pendingKey(fix.workspaceId, fix.conversationId), {
    fix: { ...fix, prompt, preserveDraft: fix.preserveDraft !== false },
    stops: readPullRequestFixStops(fix.workspaceId, fix.conversationId),
  })
  return true
}

export function peekPendingPullRequestFix(
  workspaceId: string,
  conversationId: string,
): PendingPullRequestFix | null {
  return activePending(workspaceId, conversationId)?.fix ?? null
}

function activePending(workspaceId: string, conversationId: string) {
  if (!workspaceId || !conversationId) return null
  const key = pendingKey(workspaceId, conversationId)
  const pending = pendingFixes.get(key)
  if (!pending) return null
  if (pending.stops === readPullRequestFixStops(workspaceId, conversationId)) return pending
  releasePending(key)
  return null
}

export function consumePendingPullRequestFix(
  workspaceId: string,
  conversationId: string,
): PendingPullRequestFix | null {
  if (!workspaceId || !conversationId) return null
  const found = peekPendingPullRequestFix(workspaceId, conversationId)
  if (found) releasePending(pendingKey(workspaceId, conversationId))
  return found
}

export function clearPendingPullRequestFixes(): void {
  for (const key of pendingFixes.keys()) releasePending(key)
}

export type DeliverPullRequestFixResult =
  | { readonly delivered: true; readonly mode: "immediate" }
  | { readonly delivered: true; readonly mode: "queued_for_navigation" }
  | { readonly delivered: false; readonly reason: "invalid_input" | "pending" }

export function deliverPullRequestFixToConversation(input: {
  readonly workspaceId: string
  readonly conversationId: string
  readonly pullRequestNumber: number
  readonly prompt: string
  readonly dispatchEvent?: (event: CustomEvent<CodevalancheStudioWatcherFixPullRequestDetail>) => void
  readonly navigate?: (workspaceId: string, conversationId: string) => void
  readonly pendingNotice?: { owner: object; clear: () => void }
  readonly onSubmission?: (state: Awaited<NonNullable<CodevalancheStudioWatcherFixPullRequestDetail["submission"]>>) => void
}): DeliverPullRequestFixResult {
  const prompt = input.prompt.trim()
  if (!input.workspaceId || !input.conversationId || !prompt) {
    return { delivered: false, reason: "invalid_input" }
  }
  const pending = activePending(input.workspaceId, input.conversationId)
  if (pending) {
    const notice = input.pendingNotice
    if (notice) {
      if (notices.get(notice.owner)?.fix !== pending.fix) (pending.waiting ??= []).push(new WeakRef(notice.owner))
      notices.set(notice.owner, { fix: pending.fix, clear: notice.clear })
    }
    return { delivered: false, reason: "pending" }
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
    const report = input.onSubmission
    if (report) void Promise.resolve(detail.submission).then(state => report(state ?? "failed"), () => report("failed"))
    return { delivered: true, mode: "immediate" }
  }
  const queued = enqueuePendingPullRequestFix({
    workspaceId: input.workspaceId,
    conversationId: input.conversationId,
    pullRequestNumber: input.pullRequestNumber,
    prompt,
    preserveDraft: true,
  })
  if (!queued) return { delivered: false, reason: "pending" }
  input.navigate?.(input.workspaceId, input.conversationId)
  return { delivered: true, mode: "queued_for_navigation" }
}
