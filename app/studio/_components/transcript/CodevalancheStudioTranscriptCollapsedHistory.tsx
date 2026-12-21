"use client"
import { LoadingState } from "@/components/ui/screen-states"

import { memo, useEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"

/**
 * The part of a long transcript that is NOT rendered as messages (Lot 3, step 7).
 *
 * A visible window is only honest if the history outside it is still reachable,
 * and the plan's acceptance is specific about what that means: copy, find-in-page,
 * selection and accessibility must include history that is not in the DOM. This
 * component is the answer, and it answers in two ways at once:
 *
 * 1. EVERY collapsed turn is emitted, in order, as plain text in a
 *    visually-hidden-but-rendered region. Visually hidden is not `display:none`
 *    and not `visibility:hidden` — both of those are skipped by find-in-page, by
 *    selection and by the accessibility tree, which is exactly what must not
 *    happen. Clipped text is still text: Ctrl+F finds it, Ctrl+A selects it, a
 *    copy carries it, and a screen reader reads it. What it costs is text nodes,
 *    which is cheap; what it does NOT cost is a Markdown parse, a syntax
 *    highlighter pass, a diff surface or a per-message React subtree, which is
 *    where the measured 2.2 s of a 2 000-entry transcript actually went.
 * 2. Two explicit controls open the window: one step back, or the whole thread.
 *    A sentinel above the rendered window opens one step when the reader scrolls
 *    to it, so scrolling up through history simply works.
 *
 * The region is NOT `aria-hidden`, and that is the point. It is labelled so a
 * screen-reader user is told what it is instead of walking into a wall of text.
 */

export type CodevalancheStudioCollapsedTranscriptTurn = {
  id: string
  role: "user" | "assistant"
  title: string
  body: string
}

/**
 * Clipped, not hidden. `sr-only` in this codebase is the same construction; it is
 * written out here because the two properties that matter — the element keeps a
 * layout box, and its text stays in the accessibility tree and in find-in-page —
 * are load-bearing rather than cosmetic, and a future "simplification" to
 * `hidden` or `display:none` would silently remove the history it exists to keep.
 */
const CLIPPED_TEXT_CLASS = "absolute h-px w-px overflow-hidden whitespace-pre-wrap [clip:rect(0,0,0,0)]"

type CollapsedTurns = readonly CodevalancheStudioCollapsedTranscriptTurn[]

function sameTurns(previous: CollapsedTurns, next: CollapsedTurns) {
  return previous === next || (previous.length === next.length && previous.every((turn, index) => {
    const other = next[index]!
    return turn.id === other.id && turn.role === other.role && turn.title === other.title && turn.body === other.body
  }))
}

// No extra DOM nodes. A new turn at the window boundary only changes the last
// block. Pass slices so a memoized block never retains a whole older transcript.
const BLOCK_SIZE = 32
const CollapsedTextBlock = memo(function CollapsedTextBlock({ turns }: { turns: CollapsedTurns }) {
  return turns.map((turn) => (
    <div key={turn.id} data-collapsed-turn-id={turn.id} data-collapsed-turn-role={turn.role}>
      {`${turn.title}\n${turn.body}\n`}
    </div>
  ))
}, (previous, next) => sameTurns(previous.turns, next.turns))

// Keep the full bailout for streaming updates that don't change the collapsed text.
const CodevalancheStudioCollapsedTranscriptText = memo(function CodevalancheStudioCollapsedTranscriptText({ turns, label }: {
  turns: CollapsedTurns
  label: string
}) {
  // Align blocks to the first message at mount. Older pages grow towards
  // negative offsets without moving the existing text into new React parents.
  const [anchorId, setAnchorId] = useState(turns[0]?.id)
  const anchor = turns.findIndex(turn => turn.id === anchorId)
  if (anchor < 0 && turns.length) {
    // The surface survived a conversation replacement. Rebase before commit
    // so the next older page preserves this conversation's nodes too.
    setAnchorId(turns[0]!.id)
    return null
  }
  const blocks = []
  for (let offset = -Math.ceil(anchor / BLOCK_SIZE) * BLOCK_SIZE; anchor + offset < turns.length; offset += BLOCK_SIZE) {
    const start = anchor + offset
    blocks.push(<CollapsedTextBlock key={offset} turns={turns.slice(Math.max(0, start), start + BLOCK_SIZE)} />)
  }
  return (
    <div data-testid="studio-transcript-collapsed-text" role="region" aria-label={label} className={CLIPPED_TEXT_CLASS}
      // A 1px clipped box at the top of the transcript can still be in the
      // browser's prepaint area. Place it above that area: auto skips layout
      // while keeping the text in find, selection and the accessibility tree.
      style={{ contentVisibility: "auto", top: "-300vh", whiteSpace: "pre" }}>
      {blocks}
    </div>
  )
}, (previous, next) => previous.label === next.label && sameTurns(previous.turns, next.turns))

/**
 * HISTORY THAT IS NOT LOADED IS NOT THE SAME AS HISTORY THAT IS NOT RENDERED
 * (review finding 3).
 *
 * Everything above is about entries the client HAS and has chosen not to render;
 * `historyIncomplete` is about entries the client does not have, because the page
 * that would have brought them failed. The two used to be indistinguishable from
 * the reader's seat: the transcript simply looked short, and the empty failure
 * handler behind it meant nothing said otherwise. So when older entries are known
 * to exist and could not be read, this says how many and offers the retry — the
 * manual half of the loader's bounded automatic backoff.
 *
 * ON DEMAND (9 Oct 2026). Older entries are read only when the reader climbs to
 * the start of the transcript, and while that one page is out a single quiet
 * grey line says so. Its height is held for as long as older history exists, so
 * the line appearing and the page landing never push the transcript down under
 * the reader: the words come and go inside a box that was already there.
 */
export function CodevalancheStudioTranscriptCollapsedHistory(input: {
  turns: readonly CodevalancheStudioCollapsedTranscriptTurn[]
  onShowEarlier: () => void
  onShowAll: () => void
  /** Older entries exist and the last attempt to read them failed. */
  historyIncomplete?: boolean
  /** The page the reader's climb asked for is in flight. */
  historyLoading?: boolean
  /** How many entries older than the transcript are known to be missing. */
  historyOlderRemaining?: number
  onRetryHistory?: () => void
}) {
  const sentinelRef = useRef<HTMLDivElement | null>(null)
  const onShowEarlierRef = useRef(input.onShowEarlier)
  onShowEarlierRef.current = input.onShowEarlier
  const collapsedCount = input.turns.length

  useEffect(() => {
    const sentinel = sentinelRef.current
    if (!sentinel) return
    if (typeof IntersectionObserver === "undefined") return
    // One step per intersection, not a loop: opening the whole thread because
    // the reader nudged the scrollbar is the failure this replaces.
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) onShowEarlierRef.current()
      }
    }, { root: null, rootMargin: "200px 0px", threshold: 0 })
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [collapsedCount])

  const historyUnread = (input.historyOlderRemaining ?? 0) > 0
  const historyIncomplete = Boolean(input.historyIncomplete) && historyUnread
  const historyPending = historyUnread && !historyIncomplete
  if (collapsedCount === 0 && !historyIncomplete && !historyPending) return null

  return (
    <div
      data-testid="studio-transcript-collapsed-history"
      data-collapsed-turns={collapsedCount}
      data-history-incomplete={historyIncomplete ? "true" : undefined}
      className="relative flex flex-col gap-2"
    >
      {historyPending ? (
        <div
          data-testid="studio-transcript-history-loading"
          data-loading={input.historyLoading ? "true" : undefined}
          className="flex h-6 items-center justify-center text-platform-caption text-[var(--cv-fg-muted)]"
        >
          <LoadingState active={input.historyLoading} label={studioT("studio.core.loadingEarlierMessages")} rows={1} className="h-6 w-full overflow-hidden" />
        </div>
      ) : null}
      {historyIncomplete ? (
        <div
          data-testid="studio-transcript-history-incomplete"
          role="status"
          aria-live="polite"
          className="flex flex-wrap items-center justify-center gap-2 text-platform-caption text-[var(--cv-fg-muted)]"
        >
          <span>
            {studioT("studio.core.olderMessagesNotLoaded", { count: input.historyOlderRemaining ?? 0 })}
          </span>
          {input.onRetryHistory ? (
            <Button
              variant="outline"
              size="xs"
              type="button"
              data-testid="studio-transcript-history-retry"
              onClick={input.onRetryHistory}
            >
              {studioT("studio.core.retry")}
            </Button>
          ) : null}
        </div>
      ) : null}
      {/* 16 Nov 2026: the library's small buttons, centred above the turns they bring back; they were two one-off 11 px styles. */}
      <div className="flex flex-wrap items-center justify-center gap-2" hidden={collapsedCount === 0}>
        <Button
          variant="outline"
          size="xs"
          type="button"
          data-testid="studio-transcript-show-earlier"
          onClick={input.onShowEarlier}
        >
          {studioT("studio.core.showEarlierMessages", { count: collapsedCount })}
        </Button>
        <Button
          variant="ghost"
          size="xs"
          type="button"
          data-testid="studio-transcript-show-all"
          onClick={input.onShowAll}
        >
          {studioT("studio.core.showWholeConversation")}
        </Button>
      </div>
      {collapsedCount > 0 ? (
        <>
          <CodevalancheStudioCollapsedTranscriptText
            // A named region rather than an unlabelled slab of text, so a screen
            // reader announces what it is before reading two thousand turns.
            turns={input.turns}
            label={studioT("studio.core.earlierMessagesRegion", { count: collapsedCount })}
          />
          <div ref={sentinelRef} aria-hidden data-testid="studio-transcript-window-sentinel" className="h-px w-full" />
        </>
      ) : null}
    </div>
  )
}
