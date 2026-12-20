"use client"

import { MousePointer2 } from "@/components/ui/icons"

import { Button } from "@/components/ui/button"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { readCodevalanchePreviewAnnotationChipImageNumber } from "@/lib/codevalanche/workspace/workspacePreviewAnnotationChips.ts"
import type { CodevalanchePreviewAnnotationTurnDisplay } from "@/lib/codevalanche/workspace/workspacePreviewAnnotationChips.ts"
import { INLINE_CHIP_ICON_GAP_CLASS, INLINE_CHIP_STRIP_CLASS, INLINE_CHIP_STRIP_FLUSH_CLASS } from "@/lib/ui/inline-chip-styles"
import type { CodevalancheStudioChatMessageAttachment } from "./CodevalancheStudioChatMessageBody"
import { InlineChip } from "./InlineChip"

/**
 * Which of a turn's attachments are its chips' pictures (`annotation-<n>.png`
 * for chip n), so the transcript shows each picture on its chip and not a
 * second time in the attachment strip.
 */
export function pairCodevalancheAnnotatedTurnImages(
  turn: CodevalanchePreviewAnnotationTurnDisplay,
  attachments: readonly CodevalancheStudioChatMessageAttachment[],
) {
  const byNumber = new Map<number, CodevalancheStudioChatMessageAttachment>()
  for (const attachment of attachments) {
    const number = readCodevalanchePreviewAnnotationChipImageNumber(attachment.fileName)
    if (number === null || byNumber.has(number)) continue
    if (!turn.chips.some((chip) => chip.number === number)) continue
    byNumber.set(number, attachment)
  }
  const paired = new Set(byNumber.values())
  return {
    byNumber,
    rest: attachments.filter((attachment) => !paired.has(attachment)),
  }
}

const THUMBNAIL_CLASS = "inline-flex size-[var(--cv-icon-lg)] shrink-0 items-center justify-center overflow-hidden rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] align-middle"

/**
 * The chips of a sent turn, compact: number, picture, label. What the agent
 * received about each element (selector, page, box, styles, source file) is
 * the agent's; the person's transcript shows what they clicked.
 */
export function CodevalancheStudioAnnotatedUserTurnChips(input: {
  turn: CodevalanchePreviewAnnotationTurnDisplay
  images: ReadonlyMap<number, CodevalancheStudioChatMessageAttachment>
  onPreviewAttachment?: (attachment: CodevalancheStudioChatMessageAttachment) => void
}) {
  return (
    <div
      role="group"
      aria-label={studioT("studio.previewAnnotation.chip.group")}
      data-testid="studio-chat-message-annotation-chips"
      className={`mb-2 justify-end text-right ${INLINE_CHIP_STRIP_CLASS} ${INLINE_CHIP_STRIP_FLUSH_CLASS}`}
    >
      {input.turn.chips.map((chip) => {
        const image = input.images.get(chip.number)
        const picture = image?.previewUrl
          ? <img src={image.previewUrl} alt="" className="h-full w-full object-cover" />
          : <MousePointer2 className="size-[var(--cv-icon)] text-[var(--cv-fg-muted)]" />
        const preview = input.onPreviewAttachment
        return (
          <InlineChip
            key={chip.number}
            fill="soft"
            standalone
            tone="neutral"
            className="py-0 text-left"
            data-testid="studio-chat-message-annotation-chip"
            data-chip-number={chip.number}
            title={chip.label}
            icon={(
              <span className={`${INLINE_CHIP_ICON_GAP_CLASS} inline-flex shrink-0 items-center gap-1 align-middle`}>
                {/* The same accent disc and ink the page drew on the element. */}
                <span
                  aria-hidden="true"
                  className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-[var(--cv-color-annotation-highlight)] px-1 text-platform-caption font-semibold text-[var(--cv-color-annotation-ink)] shadow-[var(--cv-shadow-annotated-user-turn-shadow)]"
                >
                  {chip.number}
                </span>
                {image?.previewUrl && preview ? (
                  <Button
                    variant="unstyled"
                    size="unstyled"
                    type="button"
                    onClick={() => preview(image)}
                    data-testid="studio-chat-message-annotation-chip-image"
                    className={THUMBNAIL_CLASS}
                    aria-label={studioT("studio.previewAnnotation.chip.openPicture", { label: chip.label })}
                    title={studioT("studio.previewAnnotation.chip.openPicture", { label: chip.label })}
                  >
                    {picture}
                  </Button>
                ) : (
                  <span aria-hidden="true" className={THUMBNAIL_CLASS}>{picture}</span>
                )}
              </span>
            )}
            label={chip.label}
          />
        )
      })}
    </div>
  )
}
