"use client"

import { formatCodevalancheGeneratedImageFileName } from "@/lib/desktop/codevalancheDesktopHarnessSemanticEvent"
import { useCodevalancheAgentRunStepsSettled } from "./codevalancheAgentRunStepsStore"
import { buildGeneratedChatAttachmentPreviewUrl } from "./codevalancheStudioChatPanelModel"
import type { CodevalancheStudioChatMessageAttachment } from "./CodevalancheStudioChatMessageBody"
import { useCodevalancheLiveGeneratedImages, type CodevalancheLiveGeneratedImage } from "./codevalancheGeneratedImagesStore"
import { CodevalancheStudioTurnImages, type CodevalancheStudioTurnImage } from "./CodevalancheStudioTurnImages"

/**
 * #200 (13 Oct 2026): the pictures of the turn that is still running, under
 * its words, as soon as Codex starts making one -- "generating", then the
 * picture, or why there is none. Once the run has ended its turn is written
 * with the same pictures as attachments, and this slot gives way to it.
 */
export function CodevalancheStudioLiveTurnImages(input: {
  runId: string | null
  workspaceId: string | null
  onPreviewAttachment?: (attachment: CodevalancheStudioChatMessageAttachment) => void
}) {
  const settled = useCodevalancheAgentRunStepsSettled(input.runId)
  const images = useCodevalancheLiveGeneratedImages(settled ? null : input.runId)
  if (images.length === 0) return null
  return (
    <CodevalancheStudioTurnImages
      images={images.map((image) => presentLiveGeneratedImage(image, input.workspaceId ?? ""))}
      onPreviewAttachment={input.onPreviewAttachment}
      testId="studio-live-turn-images"
      className="mb-3"
    />
  )
}

export function presentLiveGeneratedImage(image: CodevalancheLiveGeneratedImage, workspaceId: string): CodevalancheStudioTurnImage {
  const previewUrl = image.image ? buildGeneratedChatAttachmentPreviewUrl(workspaceId, image.image.id) : null
  if (image.status === "completed" && image.image && previewUrl) {
    return {
      key: image.itemId,
      state: "ready",
      attachment: {
        id: `generated:${image.image.id}`,
        fileName: formatCodevalancheGeneratedImageFileName(image.image),
        mimeType: image.image.mimeType,
        sizeBytes: image.image.sizeBytes,
        kind: "image",
        previewUrl,
        generatedImageId: image.image.id,
      },
    }
  }
  return {
    key: image.itemId,
    state: image.status === "in_progress" ? "generating" : image.status === "failed" ? "failed" : "unavailable",
    attachment: null,
  }
}
