"use client"

/**
 * Codevalanche Companion — picking the pet up and putting it down.
 *
 * WHAT THIS HOOK OWNS. The live pixel position while a pointer is down, the
 * committed anchor that goes to Settings, the resize listener that keeps a
 * corner pet in its corner, and the arrow-key steps. What it deliberately does
 * NOT own is a click: a press that never travels `COMPANION_PET_DRAG_THRESHOLD_PX`
 * is not a drag, `dragging` never becomes true, and the button's own `onClick`
 * fires and pokes the pet exactly as it did before this hook existed.
 *
 * THE THRESHOLD IS MEASURED FROM THE POINTER, NOT FROM THE PET. Measuring the
 * pet's own travel cannot work on the first drag out of `composer-edge`, where
 * the pet has no coordinates yet and so has not "moved" by definition. The
 * pointer's own displacement since `pointerdown` is available in every mode and
 * is what the user actually did.
 *
 * POINTER CAPTURE, NOT WINDOW LISTENERS. `setPointerCapture` on the pet element
 * is what makes the drag survive a fast flick over the transcript, over an
 * iframe, or off the edge of the window: every subsequent `pointermove` is
 * delivered to the pet no matter what is underneath the cursor, and the browser
 * releases the capture for us if the pointer is cancelled. It also means the
 * same handlers serve MOUSE, PEN AND TOUCH with no branching, and
 * `touch-action: none` on the element is what stops a touch drag from scrolling
 * the transcript instead of carrying the pet.
 *
 * THE COMMIT IS ON DROP, NOT ON MOVE. A `pointermove` fires up to 120 times a
 * second; writing the settings file at that rate would be an atomic PUT per
 * frame. The live position is component state, and the settings write happens
 * once, when the user lets go — or once per arrow press, which is already a
 * human-paced event.
 *
 * NOTHING IS PERSISTED IN COMPOSER-EDGE MODE. Dragging is what creates a stored
 * position. Until then the pet has no coordinates at all, so an install that
 * never touches it keeps the exact placement it shipped with.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from "react"

import {
  COMPANION_PET_OBSTACLE_GAP_PX,
  avoidCompanionPetObstacle,
  clampCompanionPetPoint,
  createDefaultCompanionPetPosition,
  exceedsCompanionPetDragThreshold,
  normalizeCompanionPetAnchor,
  resolveCompanionPetKeyboardStep,
  resolveCompanionPetPoint,
  type CompanionPetBox,
  type CompanionPetPoint,
  type CompanionPetPosition,
  type CompanionPetRect,
  type CompanionPetViewport,
} from "@/lib/companion/companionPetPosition"

/**
 * A modal dialog — the one surface a decoration must never be in front of.
 *
 * Exported because the PET uses it for something stronger than the placement
 * nudge below: while one of these is on screen the pet drops UNDER the modal
 * layer and goes `inert`. The nudge alone cannot answer a dialog, because a
 * dialog arrives after the drop and its scrim is `inset-0` — there is no corner
 * of the window left to nudge the pet to.
 */
export const COMPANION_PET_MODAL_SELECTOR = '[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]'

/**
 * The rectangles the pet must never sit on top of, most important first.
 *
 * The composer's text field is identified by the keyboard-surface attribute the
 * keymap already puts on it, so this lane adds no marker of its own to a 2400
 * line file another lane owns. A MODAL dialog is the second, for the one case
 * stacking cannot cover: a window resized while a dialog is open re-places the
 * pet, and it should not come to rest behind the panel. The pet's OWN play
 * popover is `aria-modal="false"` and so is not an obstacle — it belongs to the
 * pet and moves with it.
 */
const COMPANION_PET_OBSTACLE_SELECTORS: readonly string[] = [
  '[data-codevalanche-keyboard-surface="composer"]',
  COMPANION_PET_MODAL_SELECTOR,
]

/**
 * How long after a drop a `click` still belongs to that drop.
 *
 * The click a browser synthesises from a `pointerup` is dispatched in the same
 * breath, so this window only has to outlast one event dispatch. It must NOT be
 * open-ended: a drop that produces no click at all has to stop suppressing
 * before the user pokes the pet again.
 */
const COMPANION_PET_CLICK_AFTER_DROP_MS = 500

export type CodevalancheStudioCompanionDragState = {
  /** Null while the pet is glued to the composer edge. */
  readonly point: CompanionPetPoint | null
  readonly dragging: boolean
  /** True for `settleMs` after a drop or a keyboard move. */
  readonly settling: boolean
  /**
   * The ONLY pointer handler the element needs: the move and the drop are heard
   * on the window, so that a re-parent cannot swallow them. See onPointerDown.
   */
  readonly onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void
  /** Returns true when the key was consumed, so the caller can preventDefault. */
  readonly onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => boolean
  /**
   * True if a drag ended in the last few hundred milliseconds.
   *
   * A browser fires `click` after `pointerup` on the same element whether or not
   * the pointer travelled, so without this the end of every drag would also poke
   * the pet. Reading a REF rather than the `dragging` state is deliberate: the
   * click handler's closure comes from the render that was current when the
   * pointer went down, and there is no guarantee React has flushed
   * `setDragging(false)` into a new one before the click is dispatched.
   *
   * A TIMESTAMP AND NOT A FLAG. Measured in Chromium while writing the modal
   * test: after the FIRST drag out of composer-edge there is no click at all to
   * swallow — React destroyed the node the `pointerdown` landed on, so the
   * browser has no common ancestor left to fire one on. A boolean set at the
   * drop therefore stayed set, and the user's NEXT click on the pet, minutes
   * later, was eaten instead: the pet stopped answering pokes after being
   * moved. A timestamp expires on its own.
   */
  readonly consumeDragGesture: () => boolean
  readonly reset: () => void
}

function readViewport(): CompanionPetViewport {
  if (typeof window === "undefined") return { width: 1_024, height: 768 }
  return { width: window.innerWidth || 1_024, height: window.innerHeight || 768 }
}

function readMovementFrame(area: HTMLElement | null) {
  return area?.getBoundingClientRect() ?? { x: 0, y: 0, ...readViewport() }
}

/**
 * The first obstacle rectangle actually on screen, in viewport coordinates.
 *
 * Read at commit time rather than kept in state: the composer grows as the user
 * types and a dialog appears without warning, so a cached rectangle would be
 * wrong precisely when it mattered. Two `getBoundingClientRect` calls a handful
 * of times per session is not a cost worth caching.
 */
function readObstacleRect(selectors: readonly string[]): CompanionPetRect | null {
  if (typeof document === "undefined") return null
  for (const selector of selectors) {
    const node = document.querySelector(selector)
    if (!node) continue
    const rect = node.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) continue
    return { x: rect.left, y: rect.top, width: rect.width, height: rect.height }
  }
  return null
}

type PointerGrab = {
  readonly id: number
  /** Where inside the pet the pointer grabbed it. */
  readonly offsetX: number
  readonly offsetY: number
  /** Pointer coordinates at `pointerdown`, for the movement threshold. */
  readonly originX: number
  readonly originY: number
  moved: boolean
}

export function useCodevalancheStudioCompanionDrag(input: {
  readonly position: CompanionPetPosition
  readonly box: CompanionPetBox
  readonly onCommit?: (position: CompanionPetPosition) => void
  readonly settleMs: number
  readonly obstacleSelectors?: readonly string[]
  readonly movementArea?: HTMLElement | null
}): CodevalancheStudioCompanionDragState {
  const movementArea = input.movementArea ?? null
  const [point, setPoint] = useState<CompanionPetPoint | null>(null)
  const [dragging, setDragging] = useState(false)
  const [settling, setSettling] = useState(false)

  const grab = useRef<PointerGrab | null>(null)
  /** When the last drag ended, 0 if none has. See consumeDragGesture. */
  const draggedAtMs = useRef(0)
  const pointRef = useRef<CompanionPetPoint | null>(null)
  pointRef.current = point

  // Refs, not effect dependencies. A parent that rebuilds its props object every
  // render must not be able to re-run the resize effect mid-drag and snap the
  // pet back to its last committed anchor.
  const boxRef = useRef(input.box)
  boxRef.current = input.box
  const selectorsRef = useRef(input.obstacleSelectors ?? COMPANION_PET_OBSTACLE_SELECTORS)
  selectorsRef.current = input.obstacleSelectors ?? COMPANION_PET_OBSTACLE_SELECTORS
  const commitRef = useRef(input.onCommit)
  commitRef.current = input.onCommit

  const mode = input.position.mode
  const xFraction = input.position.mode === "free" ? input.position.xFraction : -1
  const yFraction = input.position.mode === "free" ? input.position.yFraction : -1

  /**
   * The stored anchor becomes pixels here, and AGAIN on every resize.
   *
   * This is the whole of "kept in place across window resizes": the listener
   * re-resolves the same fraction against the new viewport and re-applies the
   * obstacle nudge. Nothing about the STORED position changes — a resize is not
   * the user moving the pet, so it must never write to the settings file.
   *
   * Its dependencies are the PRIMITIVES of the anchor and of the box rather
   * than the objects that hold them, so a parent that rebuilds its props every
   * render cannot re-run it, and a genuinely new number always does.
   *
   * THE BOX IS A DEPENDENCY BECAUSE IT ARRIVES LATE. The pet's column measures
   * itself after its first paint, so the first placement of a restored pet uses
   * the fallback 56 x 56 and the real 56 x 72 lands one frame later. Measured
   * before this dependency existed: a pet parked just above the text box came
   * back 10 px lower after every restart, because the fraction was resolved
   * against a travel space 16 px too tall and never resolved again.
   */
  useEffect(() => {
    if (mode !== "free") {
      setPoint(null)
      return
    }
    const place = () => {
      // A resize that arrives mid-drag belongs to the hand holding the pet.
      if (grab.current?.moved) return
      const box = boxRef.current
      const viewport = readMovementFrame(movementArea)
      const resolved = resolveCompanionPetPoint({
        position: { mode: "free", xFraction, yFraction, edge: xFraction >= 0.5 ? "right" : "left" },
        box,
        viewport,
      })
      if (!resolved) return
      setPoint(avoidCompanionPetObstacle({
        point: resolved,
        box,
        viewport,
        obstacle: movementArea ? null : readObstacleRect(selectorsRef.current),
        gap: COMPANION_PET_OBSTACLE_GAP_PX,
      }))
    }
    place()
    if (typeof window === "undefined") return
    window.addEventListener("resize", place)
    const observer = movementArea && typeof ResizeObserver !== "undefined" ? new ResizeObserver(place) : null
    if (movementArea) observer?.observe(movementArea)
    return () => {
      window.removeEventListener("resize", place)
      observer?.disconnect()
    }
  }, [mode, xFraction, yFraction, input.box.width, input.box.height, movementArea])

  useEffect(() => {
    if (!settling) return
    const timer = setTimeout(() => setSettling(false), input.settleMs)
    return () => clearTimeout(timer)
  }, [settling, input.settleMs])

  /**
   * Turns a live pixel point into the stored fraction and hands it to the caller.
   *
   * The obstacle nudge is applied BEFORE normalizing, so what is persisted is
   * where the pet actually ended up. Persisting the raw drop instead would put
   * the pet back on top of the text box at the next restart and nudge it again,
   * and the pet would appear to creep upward a little every time the app opened.
   */
  const commit = useCallback((raw: CompanionPetPoint) => {
    const box = boxRef.current
    const viewport = readMovementFrame(movementArea)
    const placed = avoidCompanionPetObstacle({
      point: raw,
      box,
      viewport,
      obstacle: movementArea ? null : readObstacleRect(selectorsRef.current),
      gap: COMPANION_PET_OBSTACLE_GAP_PX,
    })
    setPoint(placed)
    commitRef.current?.(normalizeCompanionPetAnchor({ point: placed, box, viewport }))
  }, [movementArea])

  /**
   * THE MOVE AND THE DROP ARE HEARD ON THE WINDOW, NOT ON THE PET.
   *
   * Measured in Chromium: the very first drag out of `composer-edge` moves the
   * pet into a PORTAL, and React destroys the old button and builds a new one.
   * The pointer capture dies with the old node, and — worse — so does the
   * `pointerup` the drag was waiting for: the pet stuck to the cursor, mood
   * `carried`, and never landed. The same remount is why a keyboard user's
   * second arrow press went nowhere; the pet component restores the focus.
   *
   * A listener on the WINDOW cannot be destroyed by a re-parent, so that is
   * where the drag listens. `setPointerCapture` is still requested on the way
   * down, because it is what routes events over an iframe or off the edge of
   * the window while the node DOES survive (every drag after the first), and
   * the window listener is filtered by pointer id so the two never fight.
   */
  const capturedNode = useRef<HTMLElement | null>(null)
  const listening = useRef<(() => void) | null>(null)

  const stopListening = useCallback(() => {
    listening.current?.()
    listening.current = null
  }, [])

  const trackPointer = useCallback((event: PointerEvent) => {
    const active = grab.current
    if (!active || active.id !== event.pointerId) return
    if (!active.moved) {
      if (!exceedsCompanionPetDragThreshold(
        event.clientX - active.originX,
        event.clientY - active.originY,
      )) return
      active.moved = true
      setDragging(true)
      setSettling(false)
    }
    // No obstacle nudge while the pointer is down: fighting the user's own hand
    // mid-drag is the least respectful thing a draggable object can do. The
    // nudge lands on drop.
    const viewport = readMovementFrame(movementArea)
    setPoint(clampCompanionPetPoint({
      point: { x: event.clientX - active.offsetX - viewport.x, y: event.clientY - active.offsetY - viewport.y },
      box: boxRef.current,
      viewport,
    }))
  }, [movementArea])

  /**
   * `pointercancel` ends the drag the same way `pointerup` does, on purpose:
   * the OS taking a touch away (it became a scroll, a phone call arrived) is
   * not the user asking for the pet back where it was, and a decoration that
   * teleported home mid-gesture would be the more surprising of the two. The
   * pet stays where the hand left it, and that is what is written.
   */
  const endDrag = useCallback((event: PointerEvent) => {
    const active = grab.current
    if (!active || active.id !== event.pointerId) return
    grab.current = null
    stopListening()
    try {
      capturedNode.current?.releasePointerCapture(event.pointerId)
    } catch {
      // Already released by the browser, or the node is gone.
    }
    capturedNode.current = null
    if (!active.moved) return
    draggedAtMs.current = Date.now()
    setDragging(false)
    setSettling(true)
    const viewport = readMovementFrame(movementArea)
    commit({ x: event.clientX - active.offsetX - viewport.x, y: event.clientY - active.offsetY - viewport.y })
  }, [commit, movementArea, stopListening])

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    // Secondary mouse buttons open context menus; they are not a grab.
    if (event.pointerType === "mouse" && event.button !== 0) return
    const rect = event.currentTarget.getBoundingClientRect()
    grab.current = {
      id: event.pointerId,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
      originX: event.clientX,
      originY: event.clientY,
      moved: false,
    }
    capturedNode.current = event.currentTarget
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // Capture can throw for a pointer the browser already released. The drag
      // still works without it; the window listeners below are what carry it.
    }
    if (typeof window === "undefined") return
    stopListening()
    const move = (native: PointerEvent) => trackPointer(native)
    const up = (native: PointerEvent) => endDrag(native)
    window.addEventListener("pointermove", move)
    window.addEventListener("pointerup", up)
    window.addEventListener("pointercancel", up)
    listening.current = () => {
      window.removeEventListener("pointermove", move)
      window.removeEventListener("pointerup", up)
      window.removeEventListener("pointercancel", up)
    }
  }, [endDrag, stopListening, trackPointer])

  // A pet unmounted mid-drag (the companion switched off from Settings while a
  // hand is on it) must not leave three listeners on the window.
  useEffect(() => stopListening, [stopListening])

  /**
   * Arrow keys, for a pet that cannot be dragged with a mouse at all.
   *
   * A pet still on the composer edge has no coordinates, so the first arrow
   * press reads its CURRENT rendered rectangle and steps from there — which is
   * why the very first press moves the pet by exactly one step from where it is
   * standing, rather than teleporting it to a corner. Home puts it back. Every
   * step commits: a keyboard user pressing an arrow has finished their gesture.
   */
  const onKeyDown = useCallback((event: ReactKeyboardEvent<HTMLElement>): boolean => {
    if (event.key === "Home") {
      setPoint(null)
      setSettling(true)
      commitRef.current?.(createDefaultCompanionPetPosition())
      return true
    }
    const step = resolveCompanionPetKeyboardStep({ key: event.key, shiftKey: event.shiftKey })
    if (!step) return false
    const rect = event.currentTarget.getBoundingClientRect()
    const viewport = readMovementFrame(movementArea)
    const from = pointRef.current ?? { x: rect.left - viewport.x, y: rect.top - viewport.y }
    setSettling(true)
    commit({ x: from.x + step.x, y: from.y + step.y })
    return true
  }, [commit, movementArea])

  const consumeDragGesture = useCallback(() => {
    const at = draggedAtMs.current
    draggedAtMs.current = 0
    return at > 0 && Date.now() - at <= COMPANION_PET_CLICK_AFTER_DROP_MS
  }, [])

  const reset = useCallback(() => {
    grab.current = null
    stopListening()
    draggedAtMs.current = 0
    setPoint(null)
    setDragging(false)
    setSettling(false)
    commitRef.current?.(createDefaultCompanionPetPosition())
  }, [])

  return {
    point,
    dragging,
    settling,
    onPointerDown,
    onKeyDown,
    consumeDragGesture,
    reset,
  }
}
