"use client"

import { X } from "@/components/ui/icons"

import { Button } from "@/components/ui/button"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { formatCodevalancheFigmaContextLabel } from "@/lib/codevalanche/browser/codevalancheFigmaContextPrompt.ts"
import {
  COMPOSER_PREVIEW_CHIP_CLASS,
  COMPOSER_PREVIEW_CHIP_REMOVE_CLASS,
  INLINE_CHIP_ICON_GAP_CLASS,
  INLINE_CHIP_STRIP_CLASS,
} from "@/lib/ui/inline-chip-styles"
import { CodevalancheFigmaLogo } from "./CodevalancheFigmaLogo"
import { dismissCodevalancheStudioFigmaContext, useCodevalancheStudioFigmaComposerContext } from "./codevalancheStudioFigmaContextStore"
import { InlineChip } from "./InlineChip"

/**
 * "Context: <frame or file>" (22 Oct 2026): the Figma file open in the
 * Browser panel, sent with the next message. The × keeps it out of that
 * message; it comes back with the next selection. The label is the file's
 * name and "the selected screen"; never a file key or node id.
 */
export function CodevalancheStudioComposerFigmaChip(input: {
  /** The conversation whose composer this is; the chip shows the Figma file open in its Browser panel. */
  conversationId: string | null
}) {
  const context = useCodevalancheStudioFigmaComposerContext(input.conversationId)
  if (!context) return null
  const label = studioT("studio.figma.chip.context", {
    label: formatCodevalancheFigmaContextLabel(context.context, studioT("studio.figma.chip.selectedScreen")),
  })
  return (
    <div data-testid="codevalanche-composer-figma-chip-strip" className={`pb-2 ${INLINE_CHIP_STRIP_CLASS}`}>
      <InlineChip
        fill="soft"
        standalone
        tone="neutral"
        data-testid="codevalanche-composer-figma-chip"
        title={label}
        className={COMPOSER_PREVIEW_CHIP_CLASS}
        icon={(
          <span aria-hidden="true" className={`${INLINE_CHIP_ICON_GAP_CLASS} inline-flex size-[var(--cv-icon-lg)] shrink-0 items-center justify-center rounded-full border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)]`}>
            <CodevalancheFigmaLogo className="size-[var(--cv-icon)]" />
          </span>
        )}
        label={label}
      >
        <Button
          variant="unstyled"
          size="unstyled"
          type="button"
          onClick={dismissCodevalancheStudioFigmaContext}
          data-testid="codevalanche-composer-figma-chip-remove"
          className={COMPOSER_PREVIEW_CHIP_REMOVE_CLASS}
          aria-label={studioT("studio.figma.chip.remove")}
          title={studioT("studio.figma.chip.remove")}
        >
          <X className="size-[var(--cv-icon)]" />
        </Button>
      </InlineChip>
    </div>
  )
}
