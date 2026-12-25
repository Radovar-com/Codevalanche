"use client"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { useEffect, useMemo, useRef, useState } from "react"
import type { KeyboardEvent, RefObject } from "react"
import { usePrefersReducedMotion } from "@/hooks/use-prefers-reduced-motion"

import {
  PROMPT_TIMELINE_MIN_PROMPTS,
  type CodevalancheStudioPromptTimelineItem,
} from "@/app/studio/_components/codevalancheStudioPromptTimelineModel"
import {
  DEFAULT_TRANSCRIPT_SURFACE_ID,
  findTranscriptMessageElement,
  readRenderedTranscriptSurfaceId,
} from "@/app/studio/_components/transcript/markerResolution.ts"
import { publishCodevalancheTranscriptRevealRequest } from "@/app/studio/_components/transcript/revealRequest.ts"
import { deriveTranscriptRows } from "@/app/studio/_components/transcript/timelineRowModel.ts"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

const PROMPT_TIMELINE_BUBBLE_EDGE_MARGIN_PX = 64

/**
 * How close the transcript column may come to the rail before the rail hides.
 * Below this the ticks would be drawn over the words themselves.
 */
const PROMPT_TIMELINE_MIN_TEXT_GAP_PX = 12

/**
 * How far a message's top must be inside the viewport bottom before it counts
 * as seen. Keeps a message that is one pixel from appearing from stealing the
 * active tick.
 */
const PROMPT_TIMELINE_SEEN_MARGIN_PX = 24

/** Frames to wait for a folded message to mount, then frames to land on it again while the rows above settle. */
const PROMPT_TIMELINE_MOUNT_FRAMES = 60
const PROMPT_TIMELINE_SETTLE_FRAMES = 3

/**
 * Ids the conversation projection SYNTHESIZES for a legacy server entry that
 * carried none. They name a position in the projection, not a message: the
 * transcript renders those messages with the entry's own (empty) id, so no
 * anchor exists to point at. They are the only prompts allowed to fall back to
 * a positional lookup.
 */
const LEGACY_PROMPT_ID_PREFIX = "legacy-server-turn:"

/**
 * Codex-style prompt rail: a dotted vertical line over the left edge of the
 * chat viewport, one tick per user prompt. Hovering a tick raises a preview
 * bubble; clicking smooth-scrolls the transcript to that prompt. Renders
 * nothing for short conversations.
 */
export function CodevalancheStudioPromptTimeline(input: {
  prompts: CodevalancheStudioPromptTimelineItem[]
  scrollContainerRef: RefObject<HTMLDivElement | null>
  /**
   * The transcript INSTANCE this rail navigates. It must be the same id the
   * transcript in `scrollContainerRef` renders its messages under: the rail
   * addresses a message by that surface's anchor, so a rail pointed at one pane
   * and a transcript rendering another find nothing rather than scrolling the
   * wrong pane. Unset falls back to the same named default the transcript uses.
   */
  surfaceId?: string | null
  /** The conversation the transcript window is keyed by: a tick for a folded message asks it to open that far. */
  conversationKey?: string | null
}) {
  // Empty means "this host named no surface", which is what lets the lookup
  // fall through to the surface the container is actually rendering.
  const reducedMotion = usePrefersReducedMotion()
  const flash = useRef<Animation | null>(null)
  const pendingJump = useRef(0)
  useEffect(() => () => window.cancelAnimationFrame(pendingJump.current), [input.conversationKey])
  useEffect(() => {
    if (reducedMotion) flash.current?.cancel()
    return () => flash.current?.cancel()
  }, [reducedMotion])
  const namedSurfaceId = (input.surfaceId ?? "").trim()
  const surfaceId = namedSurfaceId || DEFAULT_TRANSCRIPT_SURFACE_ID
  const railRef = useRef<HTMLDivElement | null>(null)
  const [activeId, setActiveId] = useState<string | null>(null)
  const [crowded, setCrowded] = useState(false)
  const [hovered, setHovered] = useState<{ id: string; railOffset: number } | null>(null)
  /** The tick that holds the keyboard; null once the focus leaves the rail. */
  const [focusedKey, setFocusedKey] = useState<string | null>(null)
  const promptsKey = useMemo(() => input.prompts.map((prompt) => prompt.id).join("|"), [input.prompts])
  // The container rebuilds the prompts array every render (streaming renders
  // included). The scroll listener and ResizeObserver must survive those
  // renders, so the effect below keys on the stable id list and reads the
  // freshest array through this ref instead of closing over one identity.
  const promptsRef = useRef(input.prompts)

  // Tick identity comes from the shared transcript row model, not from
  // `${id}:${ordinal}`: the ordinal is a POSITION, so one prompt arriving above
  // another re-keys every tick below it and React rebuilds the whole rail. The
  // model keys by the prompt's own id and hands a repeated id an append-safe
  // ordinal suffix instead, which is the one case a bare id cannot key.
  //
  // Prompts with a blank id are filtered out FIRST so the derived rows line up
  // one-to-one with `addressable` -- the model drops unidentifiable events, and
  // a filtered list is how the pairing stays index-free of that decision.
  const ticks = useMemo(() => {
    const addressable = input.prompts.filter((prompt) => prompt.id.trim().length > 0)
    const rows = deriveTranscriptRows(
      addressable.map((prompt) => ({ id: prompt.id, kind: "message" as const, label: prompt.title })),
      { surfaceId },
    )
    return rows.map((row, index) => ({ key: row.key, prompt: addressable[index]! }))
  }, [input.prompts, surfaceId])

  useEffect(() => {
    promptsRef.current = input.prompts
  })

  useEffect(() => {
    setHovered(null)
  }, [promptsKey])

  useEffect(() => {
    const container = input.scrollContainerRef.current
    if (!container || promptsRef.current.length < PROMPT_TIMELINE_MIN_PROMPTS) return
    let frame = 0
    const measure = () => {
      frame = 0
      const prompts = promptsRef.current
      const containerRect = container.getBoundingClientRect()
      // The active tick is the BOTTOM-MOST message you can see, not the
      // top-most. The rail used to anchor 140px below the viewport top, so a
      // conversation shorter than the viewport lit its FIRST tick while the
      // reader was looking at the last message — the rail claimed you were at
      // the start of a conversation you were at the end of. A message counts as
      // seen once its top has entered the viewport, and the last such message
      // wins; scrolled to the bottom, that is the newest message, which is
      // where the transcript itself parks.
      const seenBefore = containerRect.bottom - PROMPT_TIMELINE_SEEN_MARGIN_PX
      let nextActiveId = prompts[0]?.id ?? null
      for (const prompt of prompts) {
        const element = resolvePromptMessageElement(container, namedSurfaceId, prompt)
        if (!element) continue
        if (element.getBoundingClientRect().top <= seenBefore) nextActiveId = prompt.id
      }
      setActiveId(nextActiveId)

      // A rail drawn over the text is worse than no rail. When the transcript
      // column grows close enough that the ticks would sit on the words, the
      // rail steps out of the way instead of overlapping them. Opacity, not
      // display: the element keeps its box, so measuring it next frame cannot
      // oscillate between hidden and shown.
      const column = container.firstElementChild as HTMLElement | null
      const columnLeft = (column ?? container).getBoundingClientRect().left
      const railRight = railRef.current?.getBoundingClientRect().right ?? containerRect.left
      setCrowded(columnLeft - railRight < PROMPT_TIMELINE_MIN_TEXT_GAP_PX)
    }
    const scheduleMeasure = () => {
      if (!frame) frame = window.requestAnimationFrame(measure)
    }
    measure()
    container.addEventListener("scroll", scheduleMeasure, { passive: true })
    const resizeObserver = new ResizeObserver(scheduleMeasure)
    resizeObserver.observe(container)
    return () => {
      container.removeEventListener("scroll", scheduleMeasure)
      resizeObserver.disconnect()
      if (frame) window.cancelAnimationFrame(frame)
    }
  }, [promptsKey, input.scrollContainerRef])

  if (input.prompts.length < PROMPT_TIMELINE_MIN_PROMPTS) return null

  const hoveredPrompt = hovered
    ? input.prompts.find((prompt) => prompt.id === hovered.id) ?? null
    : null
  const railHeight = railRef.current?.clientHeight ?? 0
  const bubbleTop = hovered
    ? Math.min(
        Math.max(hovered.railOffset, PROMPT_TIMELINE_BUBBLE_EDGE_MARGIN_PX),
        Math.max(railHeight - PROMPT_TIMELINE_BUBBLE_EDGE_MARGIN_PX, PROMPT_TIMELINE_BUBBLE_EDGE_MARGIN_PX),
      )
    : 0
  // Owner, 11 Oct 2026: a smaller, quieter rail -- shorter, thinner, fainter
  // ticks, set closer together.
  // One scale (16 Nov 2026): the rail is a ruler, a drawing. Each tick owns exactly its band of the rail (12 px, or
  // 8 px on a long conversation), so the bands touch and never overlap: a click always lands on the nearest tick.
  const tickBandClass = input.prompts.length > 20 ? "h-2" : "h-3"

  // The whole rail is one Tab stop: the focused tick, else the message on screen; the arrows move between ticks.
  const tabStopKey = (ticks.find(({ key }) => key === focusedKey) ?? ticks.find(({ prompt }) => prompt.id === activeId) ?? ticks[0])?.key

  function moveBetweenTicks(event: KeyboardEvent<HTMLDivElement>) {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button")]
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement)
    const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : current + (event.key === "ArrowDown" ? 1 : -1)
    event.preventDefault()
    buttons[Math.max(0, Math.min(buttons.length - 1, next))]?.focus()
  }

  function updateHover(prompt: CodevalancheStudioPromptTimelineItem, tick: HTMLElement) {
    const rail = railRef.current
    if (!rail) return
    const railRect = rail.getBoundingClientRect()
    const tickRect = tick.getBoundingClientRect()
    setHovered({ id: prompt.id, railOffset: tickRect.top + tickRect.height / 2 - railRect.top })
  }

  function scrollToPrompt(prompt: CodevalancheStudioPromptTimelineItem) {
    const container = input.scrollContainerRef.current
    if (!container) return
    window.cancelAnimationFrame(pendingJump.current)
    const element = resolvePromptMessageElement(container, namedSurfaceId, prompt)
    if (element) landOnPrompt(container, element, prompt, reducedMotion ? "auto" : "smooth")
    else if (input.conversationKey) {
      publishCodevalancheTranscriptRevealRequest({ conversationKey: input.conversationKey, messageId: prompt.id })
      let waited = 0
      let landed = 0
      const step = () => {
        const mounted = resolvePromptMessageElement(container, namedSurfaceId, prompt)
        if (mounted) landOnPrompt(container, mounted, prompt, "auto")
        if (mounted ? ++landed < PROMPT_TIMELINE_SETTLE_FRAMES : ++waited < PROMPT_TIMELINE_MOUNT_FRAMES) {
          pendingJump.current = window.requestAnimationFrame(step)
        }
      }
      pendingJump.current = window.requestAnimationFrame(step)
    }
  }

  function landOnPrompt(container: HTMLElement, element: HTMLElement, prompt: CodevalancheStudioPromptTimelineItem, behavior: ScrollBehavior) {
    const containerRect = container.getBoundingClientRect()
    const targetTop = element.getBoundingClientRect().top - containerRect.top + container.scrollTop - 20
    container.scrollTo({ top: Math.max(0, targetTop), behavior })
    setActiveId(prompt.id)
    if (reducedMotion) return
    try {
      flash.current?.cancel()
      flash.current = element.animate(
        [{ backgroundColor: "rgba(128,128,128,0.16)" }, { backgroundColor: "rgba(128,128,128,0)" }],
        { duration: 900, easing: "ease-out" },
      )
    } catch {
      flash.current = null // The flash is decorative; the scroll already happened.
    }
  }

  return (
    <div
      className={cn(
        "pointer-events-none absolute inset-y-0 left-0 z-30 hidden transition-opacity duration-150 sm:block",
        crowded ? "opacity-0" : "opacity-100",
      )}
      data-testid="prompt-timeline"
      data-crowded={crowded ? "true" : "false"}
      // Hidden means gone, including for the keyboard and the pointer: a rail
      // faded out because it would cover the text must not still be clickable
      // through the words it is standing on.
      {...(crowded ? { inert: true } : {})}
    >
      <div className="relative flex h-full">
        <div
          ref={railRef}
          role="navigation"
          aria-label={studioT("studio.promptTimeline.label")}
          className="pointer-events-auto flex h-full flex-col items-start justify-center overflow-hidden py-6 pl-2 pr-1"
          onMouseLeave={() => setHovered(null)}
        >
          <div className="flex min-h-0 flex-col items-start" onKeyDown={moveBetweenTicks}>
            {ticks.map(({ key, prompt }) => {
              const isActive = prompt.id === activeId
              const isHovered = prompt.id === hovered?.id
              return (
                <Button
                  variant="native"
                  size="unstyled"
                  key={key}
                  type="button"
                  tabIndex={key === tabStopKey ? 0 : -1}
                  aria-label={studioT("studio.promptTimeline.jumpTo", { preview: prompt.preview })}
                  aria-current={isActive ? "true" : undefined}
                  data-testid="prompt-timeline-tick"
                  onMouseEnter={(event) => updateHover(prompt, event.currentTarget)}
                  onFocus={(event) => { setFocusedKey(key); updateHover(prompt, event.currentTarget) }}
                  onBlur={() => { setFocusedKey(null); setHovered((current) => (current?.id === prompt.id ? null : current)) }}
                  onClick={() => scrollToPrompt(prompt)}
                  className={cn("group/tick flex w-6 items-center outline-none", tickBandClass)}
                >
                  <span
                    className={cn(
                      "h-[var(--cv-size-progress-track)] rounded-full transition-all duration-200 ease-out",
                      isHovered
                        ? "w-5 bg-[var(--ui-text-primary)] opacity-90"
                        : isActive
                          ? "w-3.5 bg-[var(--ui-text-primary)] opacity-75"
                          : "w-2 bg-[var(--ui-text-muted)] opacity-30 group-hover/tick:opacity-90",
                      "group-focus-visible/tick:w-5 group-focus-visible/tick:bg-[var(--ui-text-primary)] group-focus-visible/tick:opacity-100",
                    )}
                  />
                </Button>
              )
            })}
          </div>
        </div>
        <div
          aria-hidden={!hoveredPrompt}
          data-testid="prompt-timeline-bubble"
          className={cn(
            "pointer-events-none absolute left-9 z-40 w-72 -translate-y-1/2 rounded-xl border border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)] px-4 py-3 shadow-xl transition-[top,opacity] duration-150 ease-out",
            hoveredPrompt ? "opacity-100" : "opacity-0",
          )}
          style={{ top: bubbleTop }}
        >
          {hoveredPrompt ? (
            <>
              <p dir="auto" className="truncate text-platform-caption font-semibold text-[var(--ui-text-primary)]">
                {hoveredPrompt.title}
              </p>
              <p dir="auto" className="mt-1 line-clamp-3 text-platform-caption leading-[1.5] text-[var(--ui-text-muted)]">
                {hoveredPrompt.preview}
              </p>
            </>
          ) : null}
        </div>
      </div>
    </div>
  )
}

/**
 * The transcript element a tick points at.
 *
 * ONE address: the surface-scoped anchor the transcript renders. The positional
 * lookup below is not a second address for the same message -- it applies only
 * to a prompt whose id is a synthesized legacy id, i.e. a prompt that has NO
 * address at all. A prompt with a real id that the surface is not rendering
 * resolves to nothing, which is deliberate: falling through to "the Nth user
 * message" is how a rail scrolls confidently to the wrong prompt.
 */
function resolvePromptMessageElement(
  container: HTMLElement,
  namedSurfaceId: string,
  prompt: CodevalancheStudioPromptTimelineItem,
) {
  if (prompt.id && !prompt.id.startsWith(LEGACY_PROMPT_ID_PREFIX)) {
    // A host that names a surface is believed. A host that names none does not
    // fall back to a guess: the rail navigates exactly one container, so the
    // surface that container is rendering IS the rail's surface, and reading it
    // is what keeps the rail working without every host having to hand the same
    // id to three components and never forget one.
    const surfaceId = namedSurfaceId
      || readRenderedTranscriptSurfaceId(container)
      || DEFAULT_TRANSCRIPT_SURFACE_ID
    return findTranscriptMessageElement(container, surfaceId, prompt.id)
  }
  const roleMessages = container.querySelectorAll<HTMLElement>(
    `[data-testid="studio-chat-message-${prompt.role}"]`,
  )
  return roleMessages[prompt.roleOrdinal] ?? null
}
