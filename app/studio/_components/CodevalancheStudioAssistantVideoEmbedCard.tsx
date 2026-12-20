"use client"

import { useEffect, useRef, useState } from "react"
import { ExternalLink, Film, Maximize2, Play, YouTubeBrand } from "@/components/ui/icons"

import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheStudioVideoEmbed, CodevalancheStudioVideoEmbedLayout } from "./codevalancheStudioAssistantVideoSources"
import { handleCodevalancheStudioExternalLinkClick } from "./codevalancheStudioExternalLinkOpen"

/**
 * A platform video named in an answer (owner, 14 Oct 2026), drawn the way
 * Claude's app draws one and made to play where it stands.
 *
 * Which links are videos, and the address each one plays from, is decided in
 * `codevalancheStudioAssistantVideoSources.ts`; this component only presents a
 * result, the same way for every platform:
 *
 *  - FIRST a still (YouTube's, through the image proxy) or a neutral
 *    placeholder, as a button. Until it is pressed the browser has asked the
 *    platform for nothing -- no frame, no script, no cookie.
 *  - THEN the platform's own player in a frame, started by the same press.
 *  - "Larger" plays it in a dialog (the inline one stops: one voice at a
 *    time; closing the dialog stops the large one), and "Open on <platform>"
 *    hands the video's page to the system browser. That action is always
 *    there: it is the way out when a platform refuses to play in the frame.
 *
 * Markdown puts a link inside a paragraph, so everything here is phrasing
 * content (spans, buttons, a frame); the dialog is a portal.
 */

type ThumbnailState = "loading" | "loaded" | "failed"

/** The card's width. A tall embed is held to a column about 400px wide. */
const CARD_WIDTH_CLASS: Record<CodevalancheStudioVideoEmbedLayout, string> = {
  landscape: "w-[var(--cv-size-assistant-video-embed-card-w)]",
  portrait: "w-[var(--cv-size-assistant-video-embed-card-w-compact)]",
  post: "w-[var(--cv-size-assistant-video-embed-card-w-compact)]",
}

/** The player's box: 16:9, 9:16 up to a height cap, or a fixed height for a post that sizes itself. */
const STAGE_CLASS: Record<CodevalancheStudioVideoEmbedLayout, string> = {
  landscape: "aspect-video w-full",
  portrait: "aspect-[9/16] max-h-[var(--cv-size-assistant-video-embed-card-max-h)] w-full",
  post: "h-[var(--cv-size-assistant-video-embed-card-h)] max-h-[var(--cv-size-assistant-video-embed-card-max-h-compact)] w-full",
}

const DIALOG_WIDTH_CLASS: Record<CodevalancheStudioVideoEmbedLayout, string> = {
  landscape: "w-[var(--cv-size-assistant-video-embed-card-w-expanded)] max-w-[var(--cv-size-assistant-markdown-media-max-w)] sm:max-w-[var(--cv-size-assistant-markdown-media-max-w)]",
  portrait: "w-[var(--cv-size-assistant-video-embed-card-w-bounded)] max-w-[var(--cv-size-assistant-video-embed-card-max-w)] sm:max-w-[var(--cv-size-assistant-video-embed-card-max-w)]",
  post: "w-[var(--cv-size-assistant-video-embed-card-w-bounded)] max-w-[var(--cv-size-assistant-video-embed-card-max-w)] sm:max-w-[var(--cv-size-assistant-video-embed-card-max-w)]",
}

const DIALOG_STAGE_CLASS: Record<CodevalancheStudioVideoEmbedLayout, string> = {
  landscape: "mx-auto aspect-video",
  portrait: "h-[var(--cv-size-assistant-video-embed-card-h-compact)] w-full",
  post: "h-[var(--cv-size-assistant-video-embed-card-h-compact)] w-full",
}

/** A wide player never grows taller than the window: its width yields to the height left for it. */
const DIALOG_LANDSCAPE_WIDTH = "min(100%, calc((86vh - 4rem) * 16 / 9))"

const FRAME_ALLOW = "autoplay; encrypted-media; picture-in-picture; fullscreen"

export const CODEVALANCHE_STUDIO_VIDEO_ACTION_CLASS =
  "inline-flex h-[var(--cv-control-sm)] items-center gap-2 rounded-[var(--cv-radius-control)] px-2 text-platform-caption font-medium text-[var(--cv-fg-secondary)] no-underline ui-hover-surface"

export function CodevalancheStudioAssistantVideoEmbedCard(input: { embed: CodevalancheStudioVideoEmbed; title: string }) {
  const { embed } = input
  const testId = (part: string) => `studio-assistant-${embed.provider}-${part}`
  // The state belongs to one thumbnail address; a card re-used for another
  // video starts over at "loading" instead of inheriting the old outcome.
  const [settled, setSettled] = useState<{ url: string; state: ThumbnailState } | null>(null)
  const thumbnail: ThumbnailState = !embed.thumbnailUrl
    ? "failed"
    : settled?.url === embed.thumbnailUrl ? settled.state : "loading"
  const setThumbnail = (state: ThumbnailState) => {
    if (embed.thumbnailUrl) setSettled({ url: embed.thumbnailUrl, state })
  }
  // What is playing is remembered by address, so a card re-used for another video is idle again.
  const [playingUrl, setPlayingUrl] = useState<string | null>(null)
  const [largerUrl, setLargerUrl] = useState<string | null>(null)
  const playing = playingUrl === embed.embedUrl
  const larger = largerUrl === embed.embedUrl
  const frameRef = useRef<HTMLIFrameElement | null>(null)
  // The press that started the player removed the button holding the focus.
  useEffect(() => {
    if (playing) frameRef.current?.focus({ preventScroll: true })
  }, [playing])
  const playerTitle = studioT("studio.message.videoPlayerTitle", { source: embed.providerName, title: input.title })
  const SourceIcon = embed.provider === "youtube" ? YouTubeBrand : Film
  const openLabel = studioT("studio.message.videoOpen", { source: embed.providerName })
  return (
    <span
      data-testid={testId("card")}
      data-video-provider={embed.provider}
      data-video-id={embed.key}
      data-thumbnail-state={thumbnail}
      data-player-state={playing ? "playing" : "idle"}
      className={`my-2 flex max-w-full flex-col overflow-hidden rounded-[var(--cv-chat-radius)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] text-start shadow-sm ${CARD_WIDTH_CLASS[embed.layout]}`}
    >
      <span className={`relative block overflow-hidden bg-[var(--cv-surface-raised)] ${STAGE_CLASS[embed.layout]}`}>
        {playing ? (
          <iframe
            ref={frameRef}
            data-testid={testId("player")}
            src={embed.embedUrl}
            title={playerTitle}
            allow={FRAME_ALLOW}
            allowFullScreen
            referrerPolicy="strict-origin-when-cross-origin"
            loading="lazy"
            className="absolute inset-0 h-full w-full border-0"
          />
        ) : (
          <Button
            variant="unstyled"
            size="unstyled"
            type="button"
            data-testid={testId("play")}
            aria-label={studioT("studio.message.videoPlay")}
            title={studioT("studio.message.videoPlay")}
            onClick={() => setPlayingUrl(embed.embedUrl)}
            className="group absolute inset-0 block h-full w-full cursor-pointer rounded-none"
          >
            {embed.thumbnailUrl && thumbnail !== "failed" ? (
              <img
                src={embed.thumbnailUrl}
                alt=""
                loading="lazy"
                decoding="async"
                referrerPolicy="no-referrer"
                draggable={false}
                onLoad={() => setThumbnail("loaded")}
                onError={() => setThumbnail("failed")}
                className={`block h-full w-full object-cover ${thumbnail === "loaded" ? "" : "opacity-0"}`}
              />
            ) : null}
            <span className="absolute inset-0 flex flex-col items-center justify-center gap-2" aria-hidden="true">
              <span className="inline-flex h-12 w-12 items-center justify-center rounded-full bg-black/60 text-white transition group-hover:bg-black/75">
                <Play className="ms-1 size-[var(--cv-icon-lg)]" />
              </span>
              {!embed.thumbnailUrl || thumbnail === "failed" ? (
                <span className="text-platform-caption font-medium text-[var(--cv-fg-muted)]">{embed.providerName}</span>
              ) : null}
            </span>
          </Button>
        )}
      </span>
      <span className="flex min-w-0 items-start gap-2 px-3 py-2">
        <SourceIcon className="mt-1 size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" aria-hidden="true" />
        <span className="flex min-w-0 flex-col">
          <span dir="auto" className="line-clamp-2 text-platform-caption font-medium text-[var(--cv-fg)] [overflow-wrap:anywhere]">
            {input.title}
          </span>
          <span className="text-platform-caption text-[var(--cv-fg-muted)]">
            {studioT("studio.message.videoOnSource", { source: embed.providerName })}
          </span>
        </span>
      </span>
      <span className="flex flex-wrap items-center gap-1 border-t border-[var(--cv-border-subtle)] px-2 py-2">
        <Button
          variant="unstyled"
          size="unstyled"
          type="button"
          data-testid={testId("larger")}
          onClick={() => {
            // One voice at a time: the large player replaces the inline one.
            setPlayingUrl(null)
            setLargerUrl(embed.embedUrl)
          }}
          className={CODEVALANCHE_STUDIO_VIDEO_ACTION_CLASS}
        >
          <Maximize2 className="size-[var(--cv-icon)]" aria-hidden="true" />
          {studioT("studio.message.videoLarger")}
        </Button>
        <Button asChild variant="unstyled" size="unstyled" className={CODEVALANCHE_STUDIO_VIDEO_ACTION_CLASS}>
          <a
            data-testid={testId("open")}
            href={embed.openUrl}
            target="_blank"
            rel="noopener noreferrer"
            title={openLabel}
            onClick={(event) => handleCodevalancheStudioExternalLinkClick(event, embed.openUrl)}
            onAuxClick={(event) => handleCodevalancheStudioExternalLinkClick(event, embed.openUrl)}
          >
            <ExternalLink className="size-[var(--cv-icon)]" aria-hidden="true" />
            {openLabel}
          </a>
        </Button>
      </span>
      {larger ? (
        <Dialog open onOpenChange={(open) => { if (!open) setLargerUrl(null) }}>
          <DialogContent
            closeLabel={studioT("studio.core.close")}
            aria-describedby={undefined}
            // The first thing to take focus would be the player's frame, and a key
            // pressed in a frame never reaches this dialog: Escape would do nothing.
            onOpenAutoFocus={(event) => {
              event.preventDefault()
              if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus()
            }}
            className={`max-h-[var(--cv-size-video-dialog-height)] gap-2 p-3 ${DIALOG_WIDTH_CLASS[embed.layout]}`}
            data-testid={testId("dialog")}
          >
            <DialogTitle className="sr-only">{input.title}</DialogTitle>
            <div
              className={`relative overflow-hidden rounded-[var(--cv-radius-control)] bg-black ${DIALOG_STAGE_CLASS[embed.layout]}`}
              style={embed.layout === "landscape" ? { width: DIALOG_LANDSCAPE_WIDTH } : undefined}
            >
              <iframe
                src={embed.embedUrl}
                title={playerTitle}
                allow={FRAME_ALLOW}
                allowFullScreen
                referrerPolicy="strict-origin-when-cross-origin"
                loading="lazy"
                className="absolute inset-0 h-full w-full border-0"
              />
            </div>
          </DialogContent>
        </Dialog>
      ) : null}
    </span>
  )
}
