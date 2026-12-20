import { scopeCodevalancheAgentCopyUrl } from "./codevalancheStudioAgentCopyScope.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"
/**
 * f30: approve, request changes or comment on a pull request from the PR panel
 * (done in the app). Approve may carry a note; "Request changes" and
 * "Comment" need words, so they show only once there are words (no disabled
 * buttons). The native route runs `gh pr review` as the person.
 */
export type CodevalancheStudioPullRequestReviewEvent = "approve" | "request_changes" | "comment"

/** The decisions to offer for the text typed so far, in the order shown. */
export function codevalancheStudioPullRequestReviewEvents(text: string): CodevalancheStudioPullRequestReviewEvent[] {
  return text.trim() ? ["approve", "request_changes", "comment"] : ["approve"]
}

export function buildCodevalancheStudioPullRequestReviewRequest(
  workspaceId: string,
  number: number,
  event: CodevalancheStudioPullRequestReviewEvent,
  text: string,
): { url: string; init: RequestInit } {
  const body = text.trim()
  return {
    url: scopeCodevalancheAgentCopyUrl(codevalancheRoutePath("/api/codevalanche/workspaces/:param/pull-requests/:param", workspaceId, String(number))),
    init: {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body ? { action: "review", event, body } : { action: "review", event }),
    },
  }
}

export const CODEVALANCHE_STUDIO_PULL_REQUEST_REVIEW_LABEL_KEYS = {
  approve: "studio.git.review.approve",
  request_changes: "studio.git.review.requestChanges",
  comment: "studio.git.review.comment",
} as const satisfies Readonly<Record<CodevalancheStudioPullRequestReviewEvent, string>>
