"use client"

import { lazy, Suspense, useState } from "react"
import { nativeAnnotationSessionNumber } from "@/lib/codevalanche/workspace/workspacePreviewInspectorProtocol.ts"
import { Check, Image as ImageIcon, MousePointer2, X } from "@/components/ui/icons"

import { AnchoredPopover, PropertyList } from "@/components/ui/anchored-popover"
import { Button } from "@/components/ui/button"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import {
  COMPOSER_PREVIEW_CHIP_CLASS,
  COMPOSER_PREVIEW_CHIP_OPENABLE_CLASS,
  COMPOSER_PREVIEW_CHIP_REMOVE_CLASS,
  INLINE_CHIP_ICON_GAP_CLASS,
  INLINE_CHIP_STRIP_CLASS,
} from "@/lib/ui/inline-chip-styles"
import { describeCodevalancheStudioAnnotationChip } from "./codevalancheStudioAnnotationChipDetails.ts"
import type { StudioAnnotationChip } from "./containers/useStudioAnnotationChips.ts"
import { InlineChip } from "./InlineChip"

const VideoMomentChip = lazy(() => import("./VideoAnnotation").then(module => ({ default: module.VideoMomentChip })))

/**
 * The elements the person marked in the Browser panel, waiting in the chat
 * composer next to what they are typing. One chip per element: a cursor, the
 * element's tag as markup and its text, on the theme's neutral surface. The x
 * (on hover or focus) removes it, and its number leaves the page with it.
 * Send takes every chip and the message as one turn.
 *
 * 1.1.36, bug 12 (Maintainer, 8 Nov 2026): hovering or clicking a chip opens a
 * small popover above it -- never a full-screen viewer, nothing under the tab
 * bar -- with what travels with the message: the element's picture, Element,
 * Component, Text, Page and Size, and "Show N more details" for its
 * attributes, selector and computed styles.
 *
 * Under Settings > Browser > Annotation screenshots: "ask", the strip carries
 * the question itself - an "Include pictures" switch, off until switched on -
 * instead of a native confirm dialog at Send.
 */
export function CodevalancheStudioComposerAnnotationChips(input: {
  chips: readonly StudioAnnotationChip[]
  disabled?: boolean
  onRemove: (chipId: string) => void
  includePictures?: boolean
  onIncludePicturesChange?: (include: boolean) => void
}) {
  if (input.chips.length === 0) return null
  const asksAboutPictures = input.chips.some((chip) => chip.image?.askBeforeSending)
  const numbered = input.chips.length > 1
  const showSessions = input.chips.some(chip => nativeAnnotationSessionNumber(chip.previewKey) === 2)
  return (
    <div
      role="group"
      aria-label={studioT("studio.previewAnnotation.chip.group")}
      data-testid="codevalanche-composer-annotation-chips"
      className={`pb-2 ${INLINE_CHIP_STRIP_CLASS}`}
    >
      {input.chips.map((chip, index) => {
        if (chip.previewKey?.startsWith("video-frame:")) return (
          <Suspense key={chip.id} fallback={chip.label}>
            <VideoMomentChip chip={chip} disabled={input.disabled} onRemove={input.onRemove} />
          </Suspense>
        )
        const number = index + 1
        const session = showSessions ? nativeAnnotationSessionNumber(chip.previewKey) : null
        const origin = session ? studioT("studio.browser.sessionNumber", { number: session }) : null
        const label = origin ? `${origin} · ${chip.label}` : chip.label
        const details = describeCodevalancheStudioAnnotationChip(chip)
        return (
          <AnchoredPopover
            key={chip.id}
            label={studioT("studio.previewAnnotation.popover.title")}
            testId="codevalanche-composer-annotation-popover"
            content={<CodevalancheStudioAnnotationChipPopover chip={chip} />}
          >
            <InlineChip
              fill="soft"
              standalone
              tone="neutral"
              role="button"
              tabIndex={0}
              aria-label={studioT("studio.previewAnnotation.chip.openDetails", { label })}
              onClick={(event) => {
                // The x removes; it never opens the popover.
                if (event.target instanceof Element && event.target.closest("button")) event.preventDefault()
              }}
              data-testid="codevalanche-composer-annotation-chip"
              data-chip-number={number}
              className={`${COMPOSER_PREVIEW_CHIP_CLASS} ${COMPOSER_PREVIEW_CHIP_OPENABLE_CLASS}`}
              icon={(
                <span aria-hidden="true" className={`${INLINE_CHIP_ICON_GAP_CLASS} inline-flex shrink-0 items-center gap-1 align-middle`}>
                  {/* With several chips, the number the page draws on each element, quietly. */}
                  {numbered ? <span className="text-platform-caption font-semibold tabular-nums text-[var(--cv-fg-muted)]">{number}</span> : null}
                  <MousePointer2 className="size-[var(--cv-icon)] text-[var(--cv-fg-muted)]" />
                  {origin && <span className="text-platform-caption font-semibold">{origin}</span>}
                </span>
              )}
              label={(
                <span className="inline-flex min-w-0 items-baseline gap-2">
                  <span data-testid="codevalanche-composer-annotation-chip-tag" className="shrink-0 font-mono text-platform-caption text-[var(--codevalanche-teal)]">{details.element}</span>
                  {/* Annotation wave 1: the note written beside the element says more than the element's own text. */}
                  {chip.note?.trim()
                    ? <span data-testid="codevalanche-composer-annotation-chip-note" className="min-w-0 truncate text-[var(--cv-fg)]">{chip.note.trim()}</span>
                    : chip.tweaks?.length
                      ? <span data-testid="codevalanche-composer-annotation-chip-note" className="min-w-0 truncate text-[var(--cv-fg)]">{chip.tweaks.map((tweak) => `${studioT(`studio.previewAnnotation.tweak.property.${tweak.property}`)} ${tweak.property === "text" ? `“${tweak.to}”` : tweak.to}`).join(", ")}</span>
                      : details.text ? <span data-testid="codevalanche-composer-annotation-chip-text" className="min-w-0 truncate">{details.text}</span> : null}
                </span>
              )}
            >
              {input.disabled ? null : (
                <Button
                  variant="unstyled"
                  size="unstyled"
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation()
                    input.onRemove(chip.id)
                  }}
                  data-testid="codevalanche-composer-annotation-chip-remove"
                  className={COMPOSER_PREVIEW_CHIP_REMOVE_CLASS}
                  aria-label={studioT("studio.previewAnnotation.chip.remove", { label })}
                  title={studioT("studio.previewAnnotation.chip.remove", { label })}
                >
                  <X className="size-[var(--cv-icon)]" />
                </Button>
              )}
            </InlineChip>
          </AnchoredPopover>
        )
      })}
      {asksAboutPictures && input.onIncludePicturesChange && !input.disabled ? (
        <Button
          variant="unstyled"
          size="unstyled"
          type="button"
          aria-pressed={input.includePictures === true}
          onClick={() => input.onIncludePicturesChange?.(input.includePictures !== true)}
          data-testid="codevalanche-composer-annotation-include-pictures"
          title={studioT("studio.previewAnnotation.chip.includePicturesHint")}
          className={[
            "m-1 inline-flex h-[var(--cv-control-sm)] items-center gap-2 rounded-full border px-2 align-middle text-platform-caption font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--codevalanche-teal)]/30",
            input.includePictures === true
              ? "border-[var(--codevalanche-teal)]/60 bg-[var(--cv-surface-raised)] text-[var(--cv-fg)]"
              : "border-[var(--cv-border-subtle)] bg-transparent text-[var(--cv-fg-secondary)] ui-hover-surface",
          ].join(" ")}
        >
          {input.includePictures === true
            ? <Check aria-hidden="true" className="size-[var(--cv-icon)]" />
            : <ImageIcon aria-hidden="true" className="size-[var(--cv-icon)]" />}
          {studioT("studio.previewAnnotation.chip.includePictures")}
        </Button>
      ) : null}
    </div>
  )
}

/** What travels with the message, as the browser's inspector names it. */
function CodevalancheStudioAnnotationChipPopover(input: { chip: StudioAnnotationChip }) {
  const [more, setMore] = useState(false)
  const details = describeCodevalancheStudioAnnotationChip(input.chip)
  const rows = [
    { id: "element", name: studioT("studio.previewAnnotation.popover.element"), value: details.element, mono: true },
    ...(details.component ? [{ id: "component", name: studioT("studio.previewAnnotation.popover.component"), value: details.component }] : []),
    ...(details.text ? [{ id: "text", name: studioT("studio.previewAnnotation.popover.text"), value: details.text }] : []),
    ...(details.page ? [{ id: "page", name: studioT("studio.previewAnnotation.popover.page"), value: details.page }] : []),
    { id: "size", name: studioT("studio.previewAnnotation.popover.size"), value: details.size },
  ]
  const moreRows = [
    ...(details.attributes.length > 0 ? [{
      id: "attributes",
      name: studioT("studio.previewAnnotation.popover.attributes"),
      value: details.attributes.map((attribute) => `${attribute.name}="${attribute.value}"`).join("\n"),
      mono: true,
    }] : []),
    ...(details.selector ? [{ id: "selector", name: studioT("studio.previewAnnotation.popover.selector"), value: details.selector, mono: true }] : []),
  ]
  return (
    <div data-testid="codevalanche-composer-annotation-details" className="grid gap-3 p-3">
      <p className="text-platform-label font-semibold text-[var(--cv-fg)]">{studioT("studio.previewAnnotation.popover.title")}</p>
      {input.chip.image ? (
        <div className="overflow-hidden rounded-lg border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)]">
          <img
            src={input.chip.image.previewUrl}
            alt={studioT("studio.previewAnnotation.popover.picture", { label: input.chip.label })}
            data-testid="codevalanche-composer-annotation-chip-image"
            className="mx-auto block max-h-40 w-auto max-w-full object-contain"
          />
        </div>
      ) : null}
      <PropertyList testId="codevalanche-composer-annotation-rows" rows={rows} />
      {details.moreCount > 0 ? (
        more ? (
          <div className="grid gap-3" data-testid="codevalanche-composer-annotation-more">
            {moreRows.length > 0 ? <PropertyList rows={moreRows} /> : null}
            {details.styles.length > 0 ? (
              <div className="grid gap-2">
                <p className="text-platform-caption text-[var(--cv-fg-muted)]">{studioT("studio.previewAnnotation.popover.styles")}</p>
                <PropertyList
                  testId="codevalanche-composer-annotation-styles"
                  className="rounded-lg bg-[var(--cv-surface-raised)] px-2 py-2"
                  rows={details.styles.map((style) => ({ id: style.name, name: <span className="font-mono">{style.name}</span>, value: style.value, mono: true }))}
                />
              </div>
            ) : null}
            <Button variant="ghost" size="sm" className="justify-self-start" data-testid="codevalanche-composer-annotation-less" onClick={() => setMore(false)}>
              {studioT("studio.previewAnnotation.popover.showLess")}
            </Button>
          </div>
        ) : (
          <Button variant="ghost" size="sm" className="justify-self-start" data-testid="codevalanche-composer-annotation-show-more" onClick={() => setMore(true)}>
            {studioT("studio.previewAnnotation.popover.showMore", { count: details.moreCount })}
          </Button>
        )
      ) : null}
    </div>
  )
}
