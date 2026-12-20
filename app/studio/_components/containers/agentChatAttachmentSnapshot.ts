import type { StudioChatPendingAttachment } from "../../_state/studioReducer.ts"

/** Capture at the submit boundary, before permission, queue or network awaits. */
export function captureAgentChatAttachmentSnapshot(
  attachments: readonly StudioChatPendingAttachment[],
): StudioChatPendingAttachment[] {
  return attachments.map((attachment) => Object.freeze({
    ...attachment,
    ...(attachment.largePaste ? { largePaste: Object.freeze({ ...attachment.largePaste }) } : {}),
  }))
}
