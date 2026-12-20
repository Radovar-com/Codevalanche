import { Button } from "@/components/ui/button"
import { FileText, Image as ImageIcon } from "@/components/ui/icons"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { INLINE_CHIP_ICON_CLASS, inlineChipClassName } from "@/lib/ui/inline-chip-styles"
import { InlineChip, InlineChipContent } from "./InlineChip"

export function CodevalancheStudioChatAttachmentChip({
  fileName,
  title,
  imageChip,
  previewUrl,
  onPreview,
}: {
  fileName: string
  title: string
  imageChip: boolean
  previewUrl?: string | null
  onPreview?: () => void
}) {
  // The same entity the composer already draws as a chip. It used to be drawn
  // here a third time, at a third width (180px), a third radius (`rounded-[var(--cv-chat-radius)]`)
  // and a third padding (`px-3 py-2`) — so a document a user attached changed
  // shape the moment they pressed send. The shell is the primitive now; only
  // the openable variant's hover/focus affordance is surface-specific, and that
  // rides on `className` rather than on a second copy of the pill.
  const ChipIcon = imageChip ? ImageIcon : FileText
  const documentChipIcon = <ChipIcon className={INLINE_CHIP_ICON_CLASS} aria-hidden="true" />

  if (previewUrl) {
    const chipClassName = inlineChipClassName({
      fill: "soft",
      tone: "neutral",
      standalone: true,
      className:
        "transition ui-hover-card ui-hover-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--codevalanche-teal)]/30",
    })
    const chipContent = <InlineChipContent icon={documentChipIcon} label={fileName} />
    if (onPreview) {
      return (
        <Button
          variant="unstyled"
          size="unstyled"
          type="button"
          onClick={onPreview}
          className={chipClassName}
          title={title}
          aria-label={studioT("studio.message.attachmentPreview", { name: fileName })}
        >
          {chipContent}
        </Button>
      )
    }
    return (
      <a
        href={previewUrl}
        target="_blank"
        rel="noreferrer"
        className={chipClassName}
        title={title}
        aria-label={studioT("studio.message.attachmentOpen", { name: fileName })}
      >
        {chipContent}
      </a>
    )
  }

  return (
    <InlineChip
      fill="soft"
      tone="neutral"
      standalone
      title={title}
      icon={documentChipIcon}
      label={fileName}
    />
  )
}
