"use client"

import { useState } from "react"
import { ErrorNotice, Image as ImageIcon, LoaderCircle as Loader2 } from "@/components/ui/icons"

import { Button } from "@/components/ui/button"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheStudioChatMessageAttachment } from "./CodevalancheStudioChatMessageBody"

/**
 * #200 (13 Oct 2026): THE PICTURES OF AN ASSISTANT TURN, DRAWN IN THE TURN.
 *
 * An image Codex generated was journaled and never shown; a chart the agent
 * wrote into the project was a 192x128 crop in the chip strip. Here each one
 * is the picture itself, whole and bounded, and opens the preview dialog
 * (zoom, download). A picture that is not there says why -- still being made,
 * failed, or not one the app could keep -- instead of leaving a blank.
 *
 * Presentational only: the bytes come from the routes the attachment names
 * (`chat-attachments/generated?id=` or `chat-attachments/produced?path=`).
 */
export type CodevalancheStudioTurnImage = {
  key: string
  state: "ready" | "generating" | "failed" | "unavailable"
  attachment: CodevalancheStudioChatMessageAttachment | null
}

/** What a browser draws as a plain picture. An SVG stays a document preview (sandboxed). */
const TURN_IMAGE_RASTER_MIME_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"])

const TURN_IMAGE_STATE_LABEL_KEYS = {
  generating: "studio.turnImage.generating",
  failed: "studio.turnImage.failed",
  unavailable: "studio.turnImage.unavailable",
} as const

/**
 * The turn's pictures from its attachments: the images the model generated
 * (`generated`), or the raster files it wrote in the project (`produced`).
 */
export function selectCodevalancheStudioTurnImages(
  attachments: readonly CodevalancheStudioChatMessageAttachment[],
  source: "generated" | "produced",
): CodevalancheStudioTurnImage[] {
  return attachments
    .filter((attachment) => attachment.kind === "image" && Boolean(attachment.previewUrl)
      && (source === "generated"
        ? Boolean(attachment.generatedImageId)
        : !attachment.generatedImageId && TURN_IMAGE_RASTER_MIME_TYPES.has(attachment.mimeType)))
    .map((attachment, index) => ({
      key: attachment.id || attachment.localId || `${attachment.fileName}-${index}`,
      state: "ready" as const,
      attachment,
    }))
}

export function CodevalancheStudioTurnImages(input: {
  images: readonly CodevalancheStudioTurnImage[]
  onPreviewAttachment?: (attachment: CodevalancheStudioChatMessageAttachment) => void
  testId?: string
  className?: string
}) {
  if (input.images.length === 0) return null
  return (
    <div data-testid={input.testId ?? "studio-turn-images"} className={`flex flex-wrap items-start gap-2 ${input.className ?? ""}`}>
      {input.images.map((image) => (
        <TurnImage key={image.key} image={image} onPreviewAttachment={input.onPreviewAttachment} />
      ))}
    </div>
  )
}

function TurnImage(input: {
  image: CodevalancheStudioTurnImage
  onPreviewAttachment?: (attachment: CodevalancheStudioChatMessageAttachment) => void
}) {
  const [loadFailed, setLoadFailed] = useState(false)
  const attachment = input.image.attachment
  if (input.image.state === "ready" && attachment?.previewUrl && !loadFailed) {
    const picture = (
      <img
        src={attachment.previewUrl}
        alt={attachment.fileName}
        loading="lazy"
        decoding="async"
        onError={() => setLoadFailed(true)}
        className="block max-h-80 w-auto max-w-full object-contain"
      />
    )
    const frameClass = "inline-flex max-w-full overflow-hidden rounded-[var(--cv-chat-radius)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] p-0 leading-none shadow-sm sm:max-w-md"
    if (!input.onPreviewAttachment) {
      return <span data-testid="studio-turn-image" className={frameClass}>{picture}</span>
    }
    return (
      <Button
        variant="unstyled"
        size="unstyled"
        type="button"
        data-testid="studio-turn-image"
        onClick={() => input.onPreviewAttachment?.(attachment)}
        className={`${frameClass} transition hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--codevalanche-teal)]/30`}
        title={attachment.fileName}
        aria-label={studioT("studio.message.attachmentPreview", { name: attachment.fileName })}
      >
        {picture}
      </Button>
    )
  }
  // A picture that would not load is said as one the app could not show.
  const state = input.image.state === "ready" ? "unavailable" : input.image.state
  const Icon = state === "generating" ? Loader2 : state === "failed" ? ErrorNotice : ImageIcon
  return (
    <div
      role="status"
      data-testid="studio-turn-image-state"
      data-state={state}
      className="flex h-32 w-48 max-w-full flex-col items-center justify-center gap-2 rounded-[var(--cv-chat-radius)] border border-dashed border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-3 text-center text-platform-caption text-[var(--cv-fg-muted)]"
    >
      <Icon className={`size-[var(--cv-icon-lg)] ${state === "generating" ? "animate-spin motion-reduce:animate-none" : ""}`} aria-hidden="true" />
      <span>{studioT(TURN_IMAGE_STATE_LABEL_KEYS[state])}</span>
    </div>
  )
}
