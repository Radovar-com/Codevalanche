"use client"

import { FullscreenLayer } from "@/components/ui/dialog"

import { DialogSurface } from "@/components/ui/dialog"
import { CodevalancheStudioPdfPreview } from "./CodevalancheStudioPdfPreview"

import { Download, Minus, Plus, X } from "@/components/ui/icons"
import type { ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { translateCodevalancheStudio as studioT, formatCodevalancheStudioNumber } from "@/lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheStudioChatMessageAttachment } from "@/app/studio/_components/CodevalancheStudioChatTimeline"
import { isInlineTextStudioChatDocumentMimeType } from "./containers/studioChatAttachmentModel"
import {
  ATTACHMENT_PREVIEW_MAX_ZOOM,
  ATTACHMENT_PREVIEW_MIN_ZOOM,
  ATTACHMENT_PREVIEW_ZOOM_STEP,
} from "./codevalancheStudioChatPanelModel"

const PREVIEW_ACTION_CLASS = "inline-flex h-[var(--cv-control-lg)] w-11 items-center justify-center rounded-full bg-[var(--cv-surface)] text-[var(--codevalanche-neutral-900)] shadow-lg transition ui-hover-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--codevalanche-teal)]/30"

export function CodevalancheStudioChatAttachmentPreviewDialog(input: {
  attachment: CodevalancheStudioChatMessageAttachment & { previewText?: string | null; largePaste?: { charCount: number } | null }
  zoom: number
  zoomPercent: number
  onClose: () => void
  onAdjustZoom: (delta: number) => void
  /** What the picture shows, under it (a marked element's label, selector and page; report 18). */
  caption?: ReactNode
}) {
  const inlineText = input.attachment.kind === "document" &&
    isInlineTextStudioChatDocumentMimeType(input.attachment.mimeType)
    ? input.attachment.previewText ?? null
    : null
  const sourceLength = input.attachment.largePaste?.charCount
  const svgImage = ["image/svg+xml", "application/svg+xml"].includes(input.attachment.mimeType)
  const pdfPreview = input.attachment.kind === "document" && input.attachment.mimeType === "application/pdf"

  return (
    <DialogSurface onClose={input.onClose}>
    <FullscreenLayer className="z-[var(--cv-layer-attachment-backdrop)] bg-black/85 text-white backdrop-blur-sm"
      aria-label={studioT("studio.message.attachmentPreview", { name: input.attachment.fileName })}
      onClick={input.onClose}
    >
      <div className="absolute end-4 top-4 z-[var(--cv-layer-attachment-content)] flex items-center gap-2">
        {input.attachment.previewUrl ? <Button asChild variant="unstyled" size="unstyled" className={PREVIEW_ACTION_CLASS}>
        <a
          href={input.attachment.previewUrl || undefined}
          download={input.attachment.fileName}
          onClick={(event) => event.stopPropagation()}
          aria-label={studioT("studio.attachment.downloadNamed", { name: input.attachment.fileName })}
          title={studioT("studio.attachment.download")}
        >
          <Download aria-hidden="true" className="size-[var(--cv-icon-lg)]" />
        </a>
        </Button> : null}
        <Button
          variant="unstyled"
          size="unstyled"
          type="button"
          onClick={(event) => {
            event.stopPropagation()
            input.onClose()
          }}
          className={PREVIEW_ACTION_CLASS}
          aria-label={studioT("studio.attachment.closePreviewLabel")}
          title={studioT("studio.attachment.closePreview")}
        >
          <X aria-hidden="true" className="size-[var(--cv-icon-lg)]" />
        </Button>
      </div>

      <div
        className={"flex h-full w-full flex-col gap-4 overflow-auto p-6 sm:p-8 " + (input.attachment.kind === "image"
          ? "[align-items:safe_center] [justify-content:safe_center]" : "items-center justify-center")}
      >
        {input.attachment.kind === "image" || svgImage ? (
          <img
            src={input.attachment.previewUrl || undefined}
            alt={input.attachment.fileName}
            className={(input.attachment.kind === "image" ? "shrink-0 " : "") + "cv-attachment-preview-image max-h-[var(--cv-size-chat-attachment-preview-dialog-max-h)] max-w-[var(--cv-size-chat-attachment-preview-dialog-max-w)] rounded-[var(--cv-radius-panel)] object-contain shadow-2xl"}
            style={input.attachment.kind === "image" ? { zoom: input.zoom } : undefined}
            onClick={(event) => event.stopPropagation()}
          />
        ) : pdfPreview && input.attachment.previewUrl ? (
          <CodevalancheStudioPdfPreview url={input.attachment.previewUrl} name={input.attachment.fileName} />
        ) : inlineText !== null ? (
          <pre
            tabIndex={0}
            className="max-h-[var(--cv-size-chat-attachment-preview-dialog-max-h-compact)] w-[var(--cv-size-chat-attachment-preview-dialog-w)] overflow-auto whitespace-pre-wrap break-words rounded-[var(--cv-radius-panel)] bg-[var(--cv-surface)] p-6 text-[var(--cv-fg)] shadow-2xl"
            onClick={(event) => event.stopPropagation()}
          >
            {inlineText}
          </pre>
        ) : null}

        {inlineText !== null && sourceLength !== undefined && sourceLength > inlineText.length ? (
          <span className="shrink-0 text-platform-caption tabular-nums" onClick={(event) => event.stopPropagation()}>
            {studioT("studio.message.visualPreview")} · <bdi dir="ltr">{formatCodevalancheStudioNumber(inlineText.length)} / {formatCodevalancheStudioNumber(sourceLength)}</bdi>
          </span>
        ) : null}
        {input.caption ? (
          <div className="max-w-[var(--cv-size-chat-attachment-preview-dialog-max-w-compact)] rounded-[var(--cv-radius-panel)] bg-[var(--cv-surface)] px-4 py-3 text-[var(--cv-fg)] shadow-xl" onClick={(event) => event.stopPropagation()}>
            {input.caption}
          </div>
        ) : null}
      </div>

      {input.attachment.kind === "image" && <div
        className="absolute bottom-5 left-1/2 z-[var(--cv-layer-attachment-content)] flex -translate-x-1/2 items-center gap-2 rounded-full bg-[var(--cv-surface)] p-1 text-[var(--codevalanche-neutral-900)] shadow-xl"
        onClick={(event) => event.stopPropagation()}
      >
        <Button
          variant="unstyled"
          size="unstyled"
          type="button"
          aria-disabled={input.zoom <= ATTACHMENT_PREVIEW_MIN_ZOOM}
          onClick={() => {
            if (input.zoom > ATTACHMENT_PREVIEW_MIN_ZOOM) input.onAdjustZoom(-ATTACHMENT_PREVIEW_ZOOM_STEP)
          }}
          className="inline-flex h-[var(--cv-control-md)] w-9 items-center justify-center rounded-full bg-[var(--cv-surface-raised)] text-[var(--codevalanche-neutral-700)] transition ui-hover-surface aria-disabled:cursor-default aria-disabled:opacity-40"
          aria-label={studioT("studio.attachment.zoomOut")}
          title={studioT("studio.attachment.zoomOut")}
        >
          <Minus aria-hidden="true" className="size-[var(--cv-icon)]" />
        </Button>
        <output aria-live="polite" aria-atomic="true" className="min-w-14 px-2 text-center text-platform-caption font-medium">
          <span key={input.zoomPercent} className="cv-value cv-value-proportional">{input.zoomPercent}%</span>
        </output>
        <Button
          variant="unstyled"
          size="unstyled"
          type="button"
          aria-disabled={input.zoom >= ATTACHMENT_PREVIEW_MAX_ZOOM}
          onClick={() => {
            if (input.zoom < ATTACHMENT_PREVIEW_MAX_ZOOM) input.onAdjustZoom(ATTACHMENT_PREVIEW_ZOOM_STEP)
          }}
          className="inline-flex h-[var(--cv-control-md)] w-9 items-center justify-center rounded-full bg-[var(--cv-surface-raised)] text-[var(--codevalanche-neutral-700)] transition ui-hover-surface aria-disabled:cursor-default aria-disabled:opacity-40"
          aria-label={studioT("studio.attachment.zoomIn")}
          title={studioT("studio.attachment.zoomIn")}
        >
          <Plus aria-hidden="true" className="size-[var(--cv-icon)]" />
        </Button>
      </div>}
    </FullscreenLayer></DialogSurface>
  )
}
