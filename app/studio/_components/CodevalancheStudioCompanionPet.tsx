"use client"
import { ARCADE_NAME } from "@/lib/localization/arcade/names.ts"
import { RotateCcw, X } from "@/components/ui/icons"
import { MenuSurface } from "@/components/ui/dropdown-menu"

import { DialogSurface } from "@/components/ui/dialog"

/**
 * Codevalanche Companion — the creature standing on the composer's top edge.
 *
 * WHERE IT LIVES AND WHY IT CANNOT BE IN THE WAY. It is absolutely positioned
 * inside the composer form, pulled fully above the form's top border, on the
 * RIGHT so it never collides with the project shelf tucked behind the left of
 * that same edge. The wrapper is `pointer-events-none`; only the two buttons
 * take clicks. Nothing about the composer's layout changes: the pet occupies no
 * flow space at all, so turning it off cannot move the text box a pixel.
 *
 * WHAT IT KNOWS. Two facts the composer already had — whether an agent is
 * running, and the desktop agent projection's status — and nothing else. It has
 * no way to start, stop, approve or cancel anything.
 *
 * ACCESSIBILITY. The drawing and the speech bubble are `aria-hidden`; they are
 * decoration. The poke button and the play button carry real labels, and the
 * play panel is a labelled non-modal dialog that takes focus on open, closes on
 * Escape, and hands focus back to the button that opened it.
 */

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { Button } from "@/components/ui/button"
import { useCodevalancheAppearance } from "@/lib/ui/codevalancheAppearanceRuntime"
import { usePrefersReducedMotion } from "@/hooks/use-prefers-reduced-motion"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys"
import {
  COMPANION_CUSTOM_PET_ID,
  COMPANION_DEFAULT_PET_ID,
  findCompanionPet,
  resolveCompanionPetId,
} from "@/lib/companion/companionPetCatalog"
import {
  COMPANION_CARRIED_ANIMATION,
  COMPANION_POKE_ANIMATION,
  COMPANION_SETTLE_ANIMATION,
  COMPANION_SETTLE_MS,
  getCompanionAnimation,
} from "@/lib/companion/companionPetAnimation"
import {
  createDefaultCompanionPetPosition,
  type CompanionPetPosition,
} from "@/lib/companion/companionPetPosition"
import {
  advanceCompanionMoodState,
  COMPANION_ASLEEP_AFTER_MS,
  COMPANION_CELEBRATE_MS,
  COMPANION_WORRIED_MS,
  createCompanionMoodState,
  isCompanionAttentionMood,
  type CompanionMood,
  type CompanionRunStatus,
} from "@/lib/companion/companionPetMood"
import {
  COMPANION_SPEECH_MS,
  pickCompanionMoodLineKey,
  pickCompanionPokeLineKey,
} from "@/lib/companion/companionSpeech"
import {
  recordCompanionRound,
  readCompanionScore,
  COMPANION_GAME_IDS,
  type CompanionGameId,
} from "@/lib/companion/companionScores"
import type { CompanionCustomSheetGeometry } from "@/lib/companion/companionCustomSprite"
import {
  companionComposerBandRows,
  measureCompanionComposerBandLift,
} from "@/lib/companion/companionPetComposerLift"
import type { CodevalancheDesktopCompanionSettings } from "@/lib/desktop/settings/codevalancheDesktopCompanionSettings"

import { CodevalancheStudioCompanionSprite } from "./CodevalancheStudioCompanionSprite"
import {
  COMPANION_GAME_COMPONENTS,
  COMPANION_GAME_LABEL_KEYS,
  type CompanionGameFinish,
} from "./CodevalancheStudioCompanionGames"
import {
  COMPANION_PET_MODAL_SELECTOR,
  useCodevalancheStudioCompanionDrag,
} from "./useCodevalancheStudioCompanionDrag"
import { useCodevalancheStudioCompanionTicker } from "./useCodevalancheStudioCompanionTicker"
import { playCodevalancheCompanionChirp } from "./codevalancheStudioCompanionSound"

const t = (key: string, values?: Record<string, string | number>) =>
  studioT(key as CodevalancheStudioLocaleKey, values)

export const COMPANION_PET_RENDER_SIZE = 56

export type CodevalancheStudioCompanionPetProps = {
  readonly onOpenArcade?: (() => void) | null
  readonly companion: CodevalancheDesktopCompanionSettings
  readonly isRunningAgent: boolean
  readonly status: CompanionRunStatus
  readonly customGeometry?: CompanionCustomSheetGeometry | null
  readonly onPersistScores?: (scores: readonly CompanionGameScore[]) => void
  /**
   * Called once per drop, per arrow press and per reset — never per pointer
   * move. An interactive specimen can keep this anchor in its own state.
   */
  readonly onPositionChange?: (position: CompanionPetPosition) => void
  /** A positioned host that bounds local movement in the component catalog. */
  readonly movementArea?: HTMLElement
  readonly onHide?: () => void
  /** Injected in tests; production reads the wall clock. */
  readonly nowMs?: () => number
}

type CompanionGameScore = ReturnType<typeof recordCompanionRound>[number]

export function CodevalancheStudioCompanionPet(props: CodevalancheStudioCompanionPetProps) {
  const { state: { textScalePercent } } = useCodevalancheAppearance()
  const now = props.nowMs ?? Date.now
  const petId = resolveCompanionPetId({
    petId: props.companion.petId,
    hasCustomSprite: Boolean(props.companion.customSprite),
  })
  const entry = findCompanionPet(petId) ?? findCompanionPet(COMPANION_DEFAULT_PET_ID)
  const petName = petId === COMPANION_CUSTOM_PET_ID ? (entry?.name ?? "") : (entry?.name ?? "")

  const [moodState, setMoodState] = useState(() => createCompanionMoodState(now()))
  const [poking, setPoking] = useState(false)
  const [speech, setSpeech] = useState<{ key: string; untilMs: number } | null>(null)
  const [playOpen, setPlayOpen] = useState(false)
  const [contextOpen, setContextOpen] = useState(false)
  const contextMenu = useRef<HTMLDivElement | null>(null)
  const hideButton = useRef<HTMLButtonElement | null>(null)
  const reduced = usePrefersReducedMotion()
  const pokeCount = useRef(0)
  const pokeButton = useRef<HTMLButtonElement | null>(null)
  const moveHintId = useId()

  /**
   * THE PET KEEPS ITS FOCUS ACROSS THE MOVE INTO THE PORTAL.
   *
   * Measured in Chromium: pressing an arrow on a pet that is still on the
   * composer's edge moves it into the portal, React destroys the button the
   * user was standing on and builds a new one, and the focus goes to the body —
   * so the SECOND arrow press did nothing at all and a keyboard user could move
   * the pet exactly one step. This runs after every render and does nothing at
   * all unless a key the pet handled asked for the focus back.
   */
  const restoreFocus = useRef(false)
  useEffect(() => {
    if (!restoreFocus.current) return
    restoreFocus.current = false
    if (typeof document !== "undefined" && document.activeElement === pokeButton.current) return
    pokeButton.current?.focus()
  })

  /**
   * THE BOX THE MODEL CLAMPS AND NUDGES IS THE BOX THE USER SEES.
   *
   * The sprite is COMPANION_PET_RENDER_SIZE square, but what stands on the
   * screen is the sprite AND the little chevron under it — measured in Chromium,
   * 56 x 72. Handing the model 56 x 56 made both of its guarantees off by the
   * chevron: a pet dropped flush against the bottom margin put its chevron 16 px
   * below it, and a pet nudged off the composer's text field still covered the
   * top 16 px of that field. So the column measures ITSELF once it is on the
   * page and the model is told the truth; the constant is only the first-paint
   * fallback, one frame before the measurement lands.
   */
  const petColumn = useRef<HTMLDivElement | null>(null)
  const [box, setBox] = useState({
    width: COMPANION_PET_RENDER_SIZE,
    height: COMPANION_PET_RENDER_SIZE,
  })
  useEffect(() => {
    const node = petColumn.current
    if (!node) return
    const rect = node.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    const measured = { width: Math.round(rect.width), height: Math.round(rect.height) }
    setBox((current) =>
      current.width === measured.width && current.height === measured.height ? current : measured,
    )
  }, [props.companion.enabled, petId, textScalePercent])

  const position = props.companion.position ?? createDefaultCompanionPetPosition()
  const drag = useCodevalancheStudioCompanionDrag({
    position,
    box,
    onCommit: props.onPositionChange,
    settleMs: COMPANION_SETTLE_MS,
    movementArea: props.movementArea,
  })

  /**
   * A pet the user has moved leaves the composer's DOM entirely.
   *
   * WHY A PORTAL AND NOT `position: fixed` IN PLACE. `fixed` is resolved against
   * the nearest ancestor with a `transform`, `filter` or `perspective`, and the
   * composer sits inside a column that this product animates. A pet that jumped
   * to the wrong coordinates whenever a parent grew a transform would be an
   * unfixable bug report. Rendered into `document.body`, "the window" means the
   * window. The composer-edge default does NOT portal: it is the same absolutely
   * positioned element it has always been, in the same place in the tree.
   */
  const [windowPortalHost, setWindowPortalHost] = useState<HTMLElement | null>(null)
  useEffect(() => {
    if (!props.movementArea) setWindowPortalHost(typeof document === "undefined" ? null : document.body)
  }, [props.movementArea])
  const portalHost = props.movementArea ?? windowPortalHost

  /**
   * A PARKED PET YIELDS TO A MODAL DIALOG.
   *
   * Measured in Chromium after the first pass of this lane: a pet the user had
   * moved rendered into `document.body` at z-[60], and the app's dialogs — the
   * full-screen scrim AND the panel — are z-50 (components/ui/dialog.tsx:41,63
   * and components/ui/alert-dialog.tsx:39,57), portalled into the same body. 60
   * beat 50 unconditionally, so a bright 56 x 72 creature stood on top of the
   * dark scrim of every confirmation; and because the column below re-enables
   * `pointer-events`, the patch of pet over the dialog swallowed the click that
   * was meant for the dialog's own button.
   *
   * The placement nudge cannot answer this. It runs when the user DROPS the pet
   * and on resize, never when a dialog opens UNDER a pet that is already parked
   * — and even if it did, the scrim is `inset-0`: there is nowhere in the window
   * to nudge the pet TO. So the pet leaves the stacking order instead. Below the
   * modal layer while a modal is open, `inert` so that nothing in its subtree
   * can take a click or the focus, and back on top the moment the dialog closes.
   *
   * `childList` ON BODY, WITHOUT `subtree`. Radix portals a dialog as a DIRECT
   * child of `document.body`, so that one mutation type sees every open and
   * every close — while a streaming transcript, which mutates thousands of nodes
   * deep inside the app, never wakes this observer at all.
   */
  const [modalOpen, setModalOpen] = useState(false)
  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return
    const read = () => setModalOpen(document.querySelector(COMPANION_PET_MODAL_SELECTOR) !== null)
    read()
    const observer = new MutationObserver(read)
    observer.observe(document.body, { childList: true })
    return () => observer.disconnect()
  }, [])

  /**
   * THE PET STANDS ON THE BAND, NEVER ON ITS BUTTONS.
   *
   * On the composer edge the pet used to stand on the form's own top border —
   * which, on an agent window, is exactly where the band's actions sit (Reopen,
   * Restart, Accept as is). Its column takes clicks, so half of Reopen could not
   * be clicked at all (rehearsal 1.1.78.6, t10). It now climbs to the topmost of
   * the composer's rows (see companionPetComposerLift), measured on the page and
   * re-measured whenever a row appears, disappears or changes height. A pet the
   * user has carried somewhere else is not on the edge and is left alone.
   */
  const petRoot = useRef<HTMLDivElement | null>(null)
  const [bandLift, setBandLift] = useState(0)
  const onComposerEdge = !(drag.point !== null && portalHost !== null)
  useLayoutEffect(() => {
    if (!onComposerEdge) return
    const form = petRoot.current?.closest("form")
    const host = form?.parentElement
    if (!form || !host) return
    const update = () => {
      const lift = measureCompanionComposerBandLift(form)
      setBandLift((current) => (current === lift ? current : lift))
    }
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update)
    const watch = () => {
      if (resize) {
        resize.disconnect()
        for (const row of companionComposerBandRows(form)) resize.observe(row)
      }
      update()
    }
    // childList on the column only: a band mounting or unmounting is a direct
    // child; what streams inside the transcript never wakes this observer.
    const rows = typeof MutationObserver === "undefined" ? null : new MutationObserver(watch)
    rows?.observe(host, { childList: true })
    watch()
    return () => {
      resize?.disconnect()
      rows?.disconnect()
    }
  }, [onComposerEdge, props.companion.enabled])

  // Run facts change the mood immediately. Leaving a working run also starts
  // a fresh inactivity window, even when only isRunningAgent changed.
  useEffect(() => {
    setMoodState((current) =>
      advanceCompanionMoodState(current, {
        nowMs: now(),
        isRunningAgent: props.isRunningAgent,
        status: props.status,
        interacted: current.mood === "working",
      }),
    )
  }, [props.isRunningAgent, props.status, now])

  // Only moods with a future transition need a clock. Pokes replace the sleep
  // deadline; working, waiting and sleeping pets need no recurring mood tick.
  useEffect(() => {
    const deadline = moodState.mood === "celebrate"
      ? moodState.moodSinceMs + COMPANION_CELEBRATE_MS
      : moodState.mood === "worried"
        ? moodState.moodSinceMs + COMPANION_WORRIED_MS
        : moodState.mood === "idle"
          ? moodState.lastActivityMs + COMPANION_ASLEEP_AFTER_MS
          : null
    if (deadline === null) return
    const timer = setTimeout(() => {
      setMoodState((current) =>
        advanceCompanionMoodState(current, {
          nowMs: now(),
          isRunningAgent: props.isRunningAgent,
          status: props.status,
        }),
      )
    }, Math.max(0, deadline - now()))
    return () => clearTimeout(timer)
  }, [moodState, props.isRunningAgent, props.status, now])

  const mood: CompanionMood = moodState.mood
  /**
   * PRECEDENCE. Being carried beats everything, because it is the only state the
   * user is causing with their hand right now. The settle plays out next, then
   * the poke, then whatever the run is doing. None of these change the MOOD —
   * drop a pet mid-run and it is bouncing again on the next frame.
   */
  const animation = drag.dragging
    ? COMPANION_CARRIED_ANIMATION
    : drag.settling
      ? COMPANION_SETTLE_ANIMATION
      : poking
        ? COMPANION_POKE_ANIMATION
        : getCompanionAnimation(mood)
  const tick = useCodevalancheStudioCompanionTicker({ animation, reducedMotion: reduced, enabled: props.companion.enabled })

  // The bubble expires on its own; no timer is left running when it is empty.
  useEffect(() => {
    if (!speech) return
    const remaining = Math.max(0, speech.untilMs - now())
    const timer = setTimeout(() => setSpeech(null), remaining)
    return () => clearTimeout(timer)
  }, [speech])

  useEffect(() => {
    if (!poking) return
    const timer = setTimeout(
      () => setPoking(false),
      COMPANION_POKE_ANIMATION.frameDurationMs * COMPANION_POKE_ANIMATION.frames.length,
    )
    return () => clearTimeout(timer)
  }, [poking])

  const poke = useCallback(() => {
    pokeCount.current += 1
    setPoking(true)
    setSpeech({ key: pickCompanionPokeLineKey(pokeCount.current), untilMs: now() + COMPANION_SPEECH_MS })
    setMoodState((current) =>
      advanceCompanionMoodState(current, {
        nowMs: now(),
        isRunningAgent: props.isRunningAgent,
        status: props.status,
        interacted: true,
      }),
    )
    if (props.companion.sounds && !reduced) playCodevalancheCompanionChirp()
  }, [props.isRunningAgent, props.status, props.companion.sounds, reduced])

  // A mood the user must notice speaks for itself, once, when it arrives.
  const announcedMood = useRef<CompanionMood | null>(null)
  useEffect(() => {
    if (announcedMood.current === mood) return
    announcedMood.current = mood
    if (mood === "idle" || mood === "asleep") return
    setSpeech({ key: pickCompanionMoodLineKey(mood, 0), untilMs: now() + COMPANION_SPEECH_MS })
  }, [mood])

  const attention = isCompanionAttentionMood(mood)

  if (!props.companion.enabled || !entry) return null

  const carried = drag.point !== null && portalHost !== null
  const edge = position.mode === "free" ? position.edge : "right"
  // The popover opens toward the middle of the window. A pet parked in the top
  // half opens DOWNWARD, because `bottom-full` on a pet 20 px from the top of
  // the screen puts a 260 px panel where nobody can reach it.
  const openUp = position.mode === "free" ? position.yFraction > 0.5 : true

  const tree = (
    <div
      ref={petRoot}
      data-testid="codevalanche-companion-pet"
      // The mood the pet SHOWS, which is `carried` while a hand is on it. The
      // run's own mood is on `data-companion-run-mood` and never disappears, so
      // nothing that reads the run's state loses it during a drag.
      data-companion-mood={drag.dragging ? "carried" : mood}
      data-companion-run-mood={mood}
      // Which ANIMATION is on top of the mood, in the precedence below. It is
      // how a test can see the settle play out after a drop — the mood does not
      // change for a settle, and a decoration that only "looks settled" is not
      // something a screenshot can be trusted to prove.
      data-companion-state={drag.dragging
        ? "carried"
        : drag.settling
          ? "settling"
          : poking
            ? "poking"
            : "still"}
      data-companion-pet={petId}
      data-companion-placement={carried ? "free" : "composer-edge"}
      // WHILE A MODAL IS OPEN THE PET IS UNDER IT AND OUT OF REACH. `inert`
      // takes the whole subtree — column, poke button, play popover — out of
      // hit-testing and out of the tab order, and z-40 is below the app's z-50
      // modal layer, so a dialog owns every pixel and every click it covers.
      // See the observer above for how the pet learns a dialog is there.
      inert={modalOpen ? true : undefined}
      className={carried
        ? props.movementArea
          ? "pointer-events-none absolute z-20 flex items-end"
          : modalOpen
            ? "pointer-events-none fixed z-40 flex items-end"
            : "pointer-events-none fixed z-[60] flex items-end"
        : "pointer-events-none absolute right-6 top-0 z-20 flex -translate-y-full items-end gap-1 max-md:right-3"}
      style={carried && drag.point
        ? {
            left: `calc(${drag.point.x}px / var(--ui-text-scale, 1))`,
            top: `calc(${drag.point.y}px / var(--ui-text-scale, 1))`,
            width: COMPANION_PET_RENDER_SIZE,
          }
        : bandLift > 0
          // Client rects are zoomed by the text scale; CSS pixels here are not.
          ? { top: `calc(-${bandLift}px / var(--ui-text-scale, 1))` }
          : undefined}
    >
      {/*
        THE BUBBLE HIDES WHILE THE PET IS BEING CARRIED. A speech balloon that
        follows the cursor is a smear across the transcript, and the pet is not
        saying anything about the run at that moment anyway.
      */}
      {speech && !drag.dragging ? (
        <div
          aria-hidden="true"
          data-testid="codevalanche-companion-speech"
          className={carried
            ? `pointer-events-none absolute bottom-full mb-2 w-max max-w-[16rem] rounded-md border border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)] px-2 py-1 text-platform-caption text-[var(--ui-text-secondary)] shadow-sm ${edge === "right" ? "right-0" : "left-0"}`
            : "pointer-events-none mb-3 max-w-[16rem] rounded-md border border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)] px-2 py-1 text-platform-caption text-[var(--ui-text-secondary)] shadow-sm"}
        >
          {t(speech.key)}
        </div>
      ) : null}
      <div ref={petColumn} data-testid="codevalanche-companion-column" className="pointer-events-auto flex flex-col items-center">
        <button
          type="button"
          data-testid="codevalanche-companion-poke"
          aria-keyshortcuts={props.onOpenArcade ? "Enter" : undefined}
          data-companion-dragging={drag.dragging ? "true" : "false"}
          aria-label={t("studio.companion.aria.pet", { name: petName })}
          // The label stays "click to poke" — that is what a click does. How to
          // MOVE it is a description, not a name, so it goes on describedby
          // where it is announced after the label instead of replacing it.
          aria-describedby={moveHintId}
          aria-haspopup={props.onHide ? "menu" : undefined}
          aria-expanded={props.onHide ? contextOpen : undefined}
          className="cursor-grab touch-none rounded-md outline-none focus-visible:ring-2 focus-visible:ring-[var(--ui-ring-focus)] active:cursor-grabbing"
          ref={pokeButton}
          onPointerDown={drag.onPointerDown}
          onContextMenu={(event) => {
            if (!props.onHide) return
            event.preventDefault()
            event.stopPropagation()
            setPlayOpen(false)
            setContextOpen(true)
          }}
          onClick={() => {
            // The browser fires click after pointerup whether or not the pointer
            // travelled. Letting go of a dragged pet must not also poke it.
            if (drag.consumeDragGesture()) return
            poke()
          }}
          onKeyDown={(event) => {
            if (props.onOpenArcade && event.key === "Enter" && !event.nativeEvent.isComposing
              && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
              event.preventDefault()
              event.stopPropagation()
              if (!event.repeat) props.onOpenArcade()
              return
            }
            if (props.onHide && (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))) {
              event.preventDefault()
              event.stopPropagation()
              setPlayOpen(false)
              setContextOpen(true)
              return
            }
            if (!drag.onKeyDown(event)) return
            // The first arrow press moves the pet into the portal, and React
            // builds a NEW button — which is not the one the user was standing
            // on, so the focus (and every further arrow press) was lost. Ask for
            // it back; the effect above returns it after the re-parent.
            restoreFocus.current = true
            // Only for keys the pet actually steered with: swallowing the rest
            // would eat Tab and trap the keyboard on a decoration.
            event.preventDefault()
            event.stopPropagation()
          }}
          // Until Arcade is ready the pet keeps its own five games.
          onDoubleClick={() => props.onOpenArcade ? props.onOpenArcade() : setPlayOpen(true)}
        >
          <CodevalancheStudioCompanionSprite
            petId={petId}
            mood={mood}
            frame={tick.frame}
            frameIndex={tick.frameIndex}
            size={COMPANION_PET_RENDER_SIZE}
            customSprite={props.companion.customSprite}
            customGeometry={props.customGeometry}
          />
        </button>
        <span id={moveHintId} className="sr-only">
          {t("studio.companion.aria.move")}
        </span>
      </div>
      {contextOpen && props.onHide && !modalOpen && !drag.dragging ? (
        <MenuSurface onClose={()=>setContextOpen(false)} onCloseAutoFocus={event => {
          const active = document.activeElement
          if (active === document.body || contextMenu.current?.contains(active)) {
            event.preventDefault()
            pokeButton.current?.focus()
          }
        }}><div
          ref={contextMenu}
          role="menu"
          aria-label={petName}
          data-testid="codevalanche-companion-context-menu"
          className={`pointer-events-auto absolute z-10 w-max max-w-[calc(100vw-2rem)] rounded-lg border border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)] p-1 shadow-lg ${openUp ? "bottom-full mb-2" : "top-full mt-2"} ${edge === "right" ? "right-0" : "left-0"}`}
          onContextMenu={(event) => event.preventDefault()}
        >
          {props.onOpenArcade && <Button variant="native" size="unstyled" type="button" role="menuitem"
            data-testid="companion-open-arcade"
            className="flex h-[var(--cv-control-md)] w-full items-center rounded-md px-3 text-platform-caption hover:bg-[var(--ui-bg-surface-hover)]"
            onClick={() => {
              setContextOpen(false)
              props.onOpenArcade?.()
            }}>{t("studio.companion.aria.play", { name: petName })} · {ARCADE_NAME}</Button>}
          {props.onOpenArcade !== undefined && position.mode === "free" && <Button variant="native" size="unstyled" type="button"
            role="menuitem" className="flex h-[var(--cv-control-md)] w-full items-center rounded-cv-control px-3 text-platform-caption hover:bg-[var(--ui-bg-surface-hover)]"
            onClick={() => { setContextOpen(false); drag.reset() }}>{t("studio.companion.resetPosition")}</Button>}
          <Button variant="native" size="unstyled"
            ref={hideButton}
            type="button"
            role="menuitem"
            className="flex h-[var(--cv-control-md)] w-full items-center rounded-cv-control px-3 text-platform-caption text-[var(--ui-text-primary)] outline-none hover:bg-[var(--ui-bg-surface-hover)] focus-visible:bg-[var(--ui-bg-surface-hover)]"
            onClick={() => {
              setContextOpen(false)
              setPlayOpen(false)
              props.onHide?.()
            }}
          >
            {t("studio.companion.hide")}
          </Button>
        </div></MenuSurface>
      ) : null}
      {playOpen && !drag.dragging ? (
        <CompanionPlayPanel
          petId={petId}
          petName={petName}
          attention={attention}
          scores={props.companion.scores}
          moved={position.mode === "free"}
          edge={edge}
          openUp={openUp}
          onResetPosition={drag.reset}
          onPersistScores={props.onPersistScores}
          onClose={() => {
            setPlayOpen(false)
            pokeButton.current?.focus()
          }}
        />
      ) : null}
    </div>
  )

  return carried && portalHost ? createPortal(tree, portalHost) : tree
}

/**
 * The play surface: a NON-modal labelled dialog.
 *
 * Non-modal on purpose. The whole reason the popover exists is to fill the wait
 * for an agent, so hiding the conversation behind it — which is exactly what a
 * modal does — would defeat it. Focus moves in on open and back to the opener on
 * close, Escape closes, and a run that needs attention shows a banner and pauses
 * the timed games rather than being covered by them.
 */
function CompanionPlayPanel(props: {
  readonly petId: string
  readonly petName: string
  readonly attention: boolean
  readonly scores: readonly CompanionGameScore[]
  /** True once the pet has been carried somewhere; gates the reset action. */
  readonly moved: boolean
  readonly edge: "left" | "right"
  readonly openUp: boolean
  readonly onResetPosition: () => void
  readonly onPersistScores?: (scores: readonly CompanionGameScore[]) => void
  readonly onClose: () => void
}) {
  const [gameId, setGameId] = useState<CompanionGameId>("tictactoe")
  const panel = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    panel.current?.focus()
  }, [])

  const Game = COMPANION_GAME_COMPONENTS[gameId]
  const record = useMemo(
    () => readCompanionScore(props.scores, props.petId, gameId),
    [props.scores, props.petId, gameId],
  )

  const finish = useCallback(
    (result: CompanionGameFinish) => {
      props.onPersistScores?.(
        recordCompanionRound({
          scores: props.scores,
          petId: props.petId,
          gameId,
          outcome: result.outcome,
          score: result.score,
        }),
      )
    },
    [props, gameId],
  )

  return (
    <DialogSurface onClose={props.onClose} modal={false}><div
      ref={panel}
      tabIndex={-1}
      aria-label={t("studio.companion.aria.play", { name: props.petName })}
      data-testid="codevalanche-companion-play-panel"
      // The panel opens toward the middle of the window rather than always
      // upward and always leftward: a pet parked in the top-left corner would
      // otherwise open its games off two edges of the screen at once.
      className={[
        "pointer-events-auto absolute w-64 rounded-lg border border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)] p-3 shadow-lg outline-none",
        props.openUp ? "bottom-full mb-2" : "top-full mt-2",
        props.edge === "right" ? "right-0" : "left-0",
      ].join(" ")}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation()
          props.onClose()
        }
      }}
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <Select
          value={gameId}
          onValueChange={(value) => setGameId(value as CompanionGameId)}
        >
          <SelectTrigger size="sm" aria-label={t("studio.companion.aria.play", { name: props.petName })} className="min-w-0 text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent className="z-[61]" onEscapeKeyDown={(event) => event.stopPropagation()}>
            {COMPANION_GAME_IDS.map((id) => (
              <SelectItem key={id} value={id}>{t(COMPANION_GAME_LABEL_KEYS[id])}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <div className="flex shrink-0 items-center gap-1">
          {/*
            RESET IS ONLY HERE ONCE THERE IS SOMETHING TO RESET. A pet still on
            the composer edge has no position to undo, and a permanently
            disabled control in a 256 px popover is just noise. The same action
            with its full label lives in Settings > Companion.
          */}
          {props.moved ? (
            <Button variant="native" size="unstyled"
              type="button"
              data-testid="codevalanche-companion-reset-position"
              aria-label={t("studio.companion.resetPosition")}
              title={t("studio.companion.resetPosition")}
              className="h-[var(--cv-control-sm)] rounded-md border border-[var(--ui-border-subtle)] px-2 text-xs text-[var(--ui-text-secondary)] hover:bg-[var(--ui-bg-surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--ui-ring-focus)]"
              onClick={() => {
                props.onResetPosition()
                props.onClose()
              }}
            >
              <RotateCcw />
            </Button>
          ) : null}
          <Button variant="native" size="unstyled"
            type="button"
            data-testid="codevalanche-companion-play-close"
            aria-label={t("studio.companion.aria.close")}
            className="h-[var(--cv-control-sm)] rounded-md px-2 text-xs text-[var(--ui-text-secondary)] hover:bg-[var(--ui-bg-surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--ui-ring-focus)]"
            onClick={props.onClose}
          >
            <X />
          </Button>
        </div>
      </div>
      {props.attention ? (
        <p
          role="status"
          data-testid="codevalanche-companion-run-ready"
          className="mb-2 rounded-md bg-[var(--codevalanche-accent-soft)] px-2 py-1 text-platform-caption text-[var(--ui-text-primary)]"
        >
          {t("studio.companion.runReady")}
        </p>
      ) : null}
      <Game onFinish={finish} paused={props.attention} />
      <p className="mt-2 text-center text-platform-caption text-[var(--ui-text-secondary)]">
        {`${t("studio.companion.best", { value: record.best })} · ${t("studio.companion.streak", { value: record.bestStreak })}`}
      </p>
    </div></DialogSurface>
  )
}
