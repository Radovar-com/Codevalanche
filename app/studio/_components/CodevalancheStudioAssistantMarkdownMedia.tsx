"use client"

import { useMemo, useState, type KeyboardEvent, type MouseEvent } from "react"

import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import {
  normalizeCodevalancheStudioAssistantImageAlt,
  resolveCodevalancheStudioAssistantImageSource,
} from "./codevalancheStudioAssistantMarkdownImage"

/**
 * An image named in an answer, drawn the way Claude's app draws one: bounded
 * in the text column, its alt text as a caption, larger on click. Which
 * sources are drawn at all is `resolveCodevalancheStudioAssistantImageSource`'s
 * decision; this component only presents one.
 *
 * Honest states, never a broken-image glyph: the box says "Loading image…"
 * until the bytes have decoded, and "Image unavailable" when they never do.
 * The `<img>` stays invisible until it has loaded, so the browser's own
 * broken-image icon can never be what the reader sees.
 *
 * Markdown puts an image inside a paragraph (and sometimes inside a link), so
 * everything here is phrasing content: spans, no figure, no button element.
 */
export function CodevalancheStudioAssistantMarkdownImage(input: {
  src: unknown
  alt: unknown
  workspaceId: string | null
}) {
  const source = useMemo(
    () => resolveCodevalancheStudioAssistantImageSource(input.src, { workspaceId: input.workspaceId }),
    [input.src, input.workspaceId],
  )
  const caption = normalizeCodevalancheStudioAssistantImageAlt(input.alt)
  if (source.kind === "blocked") {
    const label = caption
      ? studioT("studio.message.imageOmittedNamed", { alt: caption })
      : studioT("studio.message.imageOmitted")
    return (
      <span
        aria-label={label}
        data-testid="studio-assistant-markdown-image-omitted"
        data-block-reason={source.reason}
        role="note"
        className="inline-flex max-w-full rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] px-2 py-1 text-platform-caption text-[var(--cv-fg-muted)]"
      >
        {`[${label}]`}
      </span>
    )
  }
  return <AssistantMarkdownImageView key={source.url} url={source.url} kind={source.kind} caption={caption} />
}

type AssistantImageState = "loading" | "loaded" | "linked" | "failed"

function AssistantMarkdownImageView(input: { url: string; kind: "workspace" | "external" | "data"; caption: string }) {
  const [state, setState] = useState<AssistantImageState>("loading")
  const [open, setOpen] = useState(false)
  if (state === "failed") {
    const label = input.caption
      ? studioT("studio.message.imageUnavailableNamed", { alt: input.caption })
      : studioT("studio.message.imageUnavailable")
    return (
      <span
        role="note"
        data-testid="studio-assistant-markdown-image-unavailable"
        className="my-1 inline-flex max-w-full rounded-[var(--cv-radius-control)] border border-dashed border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] px-2 py-1 text-platform-caption text-[var(--cv-fg-muted)]"
      >
        {label}
      </span>
    )
  }
  const loaded = state === "loaded" || state === "linked"
  const canZoom = state === "loaded"
  // A linked image keeps the link: the click belongs to the anchor, not to
  // the lightbox, so it navigates the way every link in an answer does.
  function openLarger(event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>) {
    if (!canZoom || event.currentTarget.closest("a[href]")) return
    event.preventDefault()
    setOpen(true)
  }
  return (
    <span
      className="my-2 inline-flex max-w-full flex-col gap-1 align-top"
      data-testid="studio-assistant-markdown-image"
      data-image-source={input.kind}
      data-state={loaded ? "loaded" : state}
    >
      <span
        role={canZoom ? "button" : undefined}
        tabIndex={canZoom ? 0 : undefined}
        aria-label={canZoom ? studioT("studio.message.imageOpen") : undefined}
        onClick={openLarger}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") openLarger(event)
        }}
        className={`relative inline-flex max-w-full overflow-hidden rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] ${
          canZoom ? "cursor-zoom-in focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--codevalanche-teal)]/30" : ""
        }`}
      >
        {loaded ? null : (
          <span
            aria-live="polite"
            className="absolute inset-0 flex items-center justify-center px-3 text-center text-platform-caption text-[var(--cv-fg-muted)]"
          >
            {studioT("studio.message.imageLoading")}
          </span>
        )}
        <img
          src={input.url}
          alt={input.caption}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          draggable={false}
          onLoad={event => setState(event.currentTarget.closest("a[href]") ? "linked" : "loaded")}
          onError={() => setState("failed")}
          className={loaded ? "block h-auto max-h-80 w-auto max-w-full object-contain" : "block h-40 w-64 max-w-full opacity-0"}
        />
      </span>
      {input.caption ? (
        <span dir="auto" className="text-platform-caption text-[var(--cv-fg-muted)] [overflow-wrap:anywhere]">
          {input.caption}
        </span>
      ) : null}
      {open ? (
        <Dialog open onOpenChange={setOpen}>
          <DialogContent
            closeLabel={studioT("studio.core.close")}
            className="grid-cols-1 max-h-[var(--cv-size-assistant-markdown-media-max-h)] w-max max-w-[var(--cv-size-assistant-markdown-media-max-w)] gap-2 overflow-y-auto px-1.5 pb-3 pt-12 sm:max-w-[var(--cv-size-assistant-markdown-media-max-w)] sm:px-3"
            data-testid="studio-assistant-markdown-image-lightbox"
          >
            <DialogTitle className="sr-only">{input.caption || studioT("studio.message.imageDialogTitle")}</DialogTitle>
            <img
              src={input.url}
              alt={input.caption}
              referrerPolicy="no-referrer"
              className="mx-auto block max-h-[var(--cv-size-assistant-markdown-media-max-h-compact)] max-w-full object-contain"
            />
            {input.caption ? (
              <p dir="auto" className="px-1 text-platform-caption text-[var(--cv-fg-muted)] [overflow-wrap:anywhere]">{input.caption}</p>
            ) : null}
          </DialogContent>
        </Dialog>
      ) : null}
    </span>
  )
}
