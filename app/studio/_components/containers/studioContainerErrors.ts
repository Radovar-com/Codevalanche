/**
 * Typed domain error for Studio container flows (chat, review decisions,
 * preview sessions, attachments, queue authority, and draft serialization).
 */
export const STUDIO_CONTAINER_ERROR_CODE = {
  previewStatusReadFailed: "preview_status_read_failed",
  previewActionFailed: "preview_action_failed",
  previewReadSessionFailed: "preview_read_session_failed",
  previewStartFailed: "preview_start_failed",
  previewUnreachable: "preview_unreachable",
  reviewInvalidHunkProposal: "review_invalid_hunk_proposal",
  reviewInvalidComment: "review_invalid_comment",
  reviewInvalidCommentRevision: "review_invalid_comment_revision",
  reviewInvalidDecisionsResponse: "review_invalid_decisions_response",
  reviewInvalidCommentResponse: "review_invalid_comment_response",
  reviewInvalidDecision: "review_invalid_decision",
  reviewInvalidHunkApplyRequest: "review_invalid_hunk_apply_request",
  devForcedStudioRenderCrash: "dev_forced_studio_render_crash",
  attachmentUploadFailed: "attachment_upload_failed",
  conversationHistoryReadFailed: "conversation_history_read_failed",
} as const

export class StudioContainerError extends Error {
  readonly code: string

  constructor(code: string, message: string = code) {
    super(message)
    this.name = "StudioContainerError"
    this.code = code
  }
}

export function isStudioContainerError(
  error: unknown,
  code?: string,
): error is StudioContainerError {
  // By name and code, not instanceof: a second copy of this module in another bundle chunk makes instanceof false.
  return error instanceof Error && error.name === "StudioContainerError" && typeof (error as { code?: unknown }).code === "string"
    && (code === undefined || (error as { code?: unknown }).code === code)
}
