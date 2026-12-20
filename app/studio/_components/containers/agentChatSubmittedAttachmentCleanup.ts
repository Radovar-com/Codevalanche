import type { StudioChatPendingAttachment } from "../../_state/studioReducer"

export type AgentChatSubmittedAttachmentCleanup = {
  submittedLocalIds: string[]
  previewUrls: string[]
  nextBatchId: string
}

export function buildAgentChatSubmittedAttachmentCleanup(input: {
  attachments: Pick<StudioChatPendingAttachment, "localId" | "previewUrl">[]
  nextBatchId: string
}): AgentChatSubmittedAttachmentCleanup | null {
  if (input.attachments.length === 0) return null
  return {
    submittedLocalIds: input.attachments.map((attachment) => attachment.localId),
    previewUrls: input.attachments
      .map((attachment) => attachment.previewUrl)
      .filter((previewUrl): previewUrl is string => Boolean(previewUrl)),
    nextBatchId: input.nextBatchId,
  }
}
