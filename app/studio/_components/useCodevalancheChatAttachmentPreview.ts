"use client"
import { useEffect, useState } from "react"
import type { CodevalancheStudioChatMessageAttachment } from "./CodevalancheStudioChatTimeline"
import type { CodevalancheStudioChatPanelProps } from "./codevalancheStudioChatPanelProps"
import {
  ATTACHMENT_PREVIEW_MAX_ZOOM, ATTACHMENT_PREVIEW_MIN_ZOOM, ATTACHMENT_PREVIEW_ZOOM_STEP,
} from "./codevalancheStudioChatPanelModel"

type CodevalancheStudioChatPreviewAttachment = CodevalancheStudioChatMessageAttachment

/** Owns preview selection and zoom without changing the panel's lifecycle order. */
export function useCodevalancheChatAttachmentPreviewState() {
  const [previewAttachment, setPreviewAttachment] = useState<CodevalancheStudioChatPreviewAttachment | null>(null)
  const [attachmentPreviewZoom, setAttachmentPreviewZoom] = useState(1)

  function openAttachmentPreview(attachment: CodevalancheStudioChatPreviewAttachment) {
    if (!attachment.previewUrl) {
      return
    }
    setPreviewAttachment(attachment)
    setAttachmentPreviewZoom(1)
  }

  function closeAttachmentPreview() {
    setPreviewAttachment(null)
    setAttachmentPreviewZoom(1)
  }

  function adjustAttachmentPreviewZoom(delta: number) {
    setAttachmentPreviewZoom((current) =>
      Math.min(ATTACHMENT_PREVIEW_MAX_ZOOM, Math.max(ATTACHMENT_PREVIEW_MIN_ZOOM, current + delta)),
    )
  }

  return { previewAttachment, attachmentPreviewZoom, openAttachmentPreview, closeAttachmentPreview, adjustAttachmentPreviewZoom }
}

export function useCodevalancheChatAttachmentPreviewLifecycle(
  input: Pick<CodevalancheStudioChatPanelProps, "pendingAttachments" | "pendingPromptAttachments">,
  previewAttachment: CodevalancheStudioChatPreviewAttachment | null,
  closeAttachmentPreview: () => void,
  adjustAttachmentPreviewZoom: (delta: number) => void,
) {
  useEffect(() => {
    if (!previewAttachment?.localId) {
      return
    }
    const previewAttachmentLocalId = previewAttachment.localId
    const stillPreviewable = [...input.pendingAttachments, ...input.pendingPromptAttachments].some((attachment) =>
      attachment.localId === previewAttachmentLocalId &&
      Boolean(attachment.previewUrl),
    )
    if (!stillPreviewable) {
      closeAttachmentPreview()
    }
  }, [input.pendingAttachments, input.pendingPromptAttachments, previewAttachment?.localId])

  useEffect(() => {
    if (!previewAttachment) {
      return
    }
    /**
     * Two guards, and each closes a defect this listener shipped with.
     *
     * MODIFIERS. `-` and `=` are also the application's zoom accelerators
     * (`Ctrl+-`, `Ctrl+Shift+=` in the Electron menu). Without this check one
     * keypress ran BOTH: the window zoomed and the preview zoomed with it. A
     * modified chord belongs to whoever claimed the modifier, never to a bare-key
     * listener.
     *
     * FOCUS. This is a `window` listener, so it fired while the user was typing.
     * With a preview open, a `-` or `+` typed into the composer -- or any input,
     * anywhere on the page -- silently zoomed the preview instead of appearing in
     * the field. A bare-key shortcut must not outrank an editable element that
     * has focus.
     *
     * Escape stays unguarded on purpose: dismissing an overlay is expected to
     * work from inside a field, and it is not a character anyone types.
     */
    function isEditableTarget(target: EventTarget | null): boolean {
      if (!(target instanceof HTMLElement)) return false
      if (target.isContentEditable) return true
      const tag = target.tagName
      return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT"
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented) return
      // shortcut: attachment-preview-close
      if (event.key === "Escape") {
        closeAttachmentPreview()
        return
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return
      if (isEditableTarget(event.target)) return
      if (previewAttachment?.kind !== "image") return
      if (event.key === "-" || event.key === "_") {
        adjustAttachmentPreviewZoom(-ATTACHMENT_PREVIEW_ZOOM_STEP)
      }
      if (event.key === "+" || event.key === "=") {
        adjustAttachmentPreviewZoom(ATTACHMENT_PREVIEW_ZOOM_STEP)
      }
    }

    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [previewAttachment])

}
