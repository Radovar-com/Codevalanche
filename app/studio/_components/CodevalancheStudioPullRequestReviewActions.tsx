"use client"
import { readPrAcknowledgement } from "../../../lib/generated/contracts/workspace-routes/git-reads.ts"

import { PR_BODY_UTF16 } from "../../../lib/generated/contracts/wire-constants/wire-constants.ts"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { showToast } from "@/components/ui/toast"
import { CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import { useCodevalancheStudioKeptGitText } from "./useCodevalancheStudioKeptGitText.ts"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import {
  buildCodevalancheStudioPullRequestReviewRequest,
  codevalancheStudioPullRequestReviewEvents,
  CODEVALANCHE_STUDIO_PULL_REQUEST_REVIEW_LABEL_KEYS,
  type CodevalancheStudioPullRequestReviewEvent,
} from "./codevalancheStudioPullRequestReviewModel.ts"

/** f30: the review decision of an open pull request, sent to GitHub as the person. */
export function CodevalancheStudioPullRequestReviewActions(props: {
  readonly workspaceId: string
  readonly number: number
  readonly onReviewed: () => void
}) {
  const { text = "", keep, forget, sending, track } = useCodevalancheStudioKeptGitText<string>(props.workspaceId, `review:${props.number}`)
  async function send(event: CodevalancheStudioPullRequestReviewEvent) {
    try {
      const request = buildCodevalancheStudioPullRequestReviewRequest(props.workspaceId, props.number, event, text)
      await track((async () => {
        const response = await requestCodevalancheRoute(request.url, request.init)
        if (!await readPrAcknowledgement(response)) throw new CodevalancheStudioError("review_failed")
        forget(text || undefined)
      })())
      showToast({ kind: "success", message: studioT("studio.git.review.sent") })
      props.onReviewed()
    } catch {
      showToast({ kind: "error", message: studioT("studio.git.review.failed") })
    }
  }
  return (
    <div className="space-y-2" data-testid="git-pull-request-review-actions">
      <Textarea
        value={text}
        onChange={event => keep(() => event.target.value)}
        placeholder={studioT("studio.git.review.placeholder")}
        aria-label={studioT("studio.git.review.placeholder")}
        rows={2}
        maxLength={PR_BODY_UTF16}
        data-testid="git-pull-request-review-text"
      />
      <div className="flex flex-wrap gap-2">
        {sending ? <span className="text-xs text-muted-foreground" role="status">{studioT("studio.git.review.sending")}</span> : codevalancheStudioPullRequestReviewEvents(text).map(event => (
          <Button key={event} variant={event === "approve" ? "default" : "outline"} size="sm" type="button"
            data-testid={`git-pull-request-review-${event}`} onClick={() => void send(event)}>
            {studioT(CODEVALANCHE_STUDIO_PULL_REQUEST_REVIEW_LABEL_KEYS[event])}
          </Button>
        ))}
      </div>
    </div>
  )
}
