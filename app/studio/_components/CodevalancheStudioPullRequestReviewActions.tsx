"use client"

import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { showToast } from "@/components/ui/toast"
import { CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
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
  const [text, setText] = useState("")
  const [sending, setSending] = useState<CodevalancheStudioPullRequestReviewEvent | null>(null)
  async function send(event: CodevalancheStudioPullRequestReviewEvent) {
    setSending(event)
    try {
      const request = buildCodevalancheStudioPullRequestReviewRequest(props.workspaceId, props.number, event, text)
      const response = await requestCodevalancheRoute(request.url, request.init)
      const payload = await response.json().catch(() => null) as { ok?: unknown } | null
      if (!response.ok || payload?.ok !== true) throw new CodevalancheStudioError("review_failed")
      setText("")
      showToast({ kind: "success", message: studioT("studio.git.review.sent") })
      props.onReviewed()
    } catch {
      showToast({ kind: "error", message: studioT("studio.git.review.failed") })
    } finally {
      setSending(null)
    }
  }
  return (
    <div className="space-y-2" data-testid="git-pull-request-review-actions">
      <Textarea
        value={text}
        onChange={event => setText(event.target.value)}
        placeholder={studioT("studio.git.review.placeholder")}
        aria-label={studioT("studio.git.review.placeholder")}
        rows={2}
        maxLength={20000}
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
