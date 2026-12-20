/**
 * Codevalanche Companion — where the pet stands, and how it survives a resize.
 *
 * THE OWNER'S SENTENCE. "Let the user move it on the screen, not a fixed point,
 * he does not like a fixed point." Everything in this file exists to make that
 * true without inventing a second bug: a pet that can be dragged off-screen, or
 * that jumps to a different corner when the window is resized, is worse than a
 * pet that never moved at all.
 *
 * WHY A FRACTION AND NOT PIXELS. Storing `left: 1180px` and restoring it in a
 * 900 px window puts the pet outside the world. Storing "94% of the way across
 * the travel space" restores a pet that was in the top-right corner to the
 * top-right corner in ANY window, which is what the user actually meant when
 * they put it there. The fraction is measured against the TRAVEL SPACE — the
 * viewport minus the pet's own box minus the margin — not against the raw
 * viewport, so fraction 1 means "flush against the right margin" at every size
 * rather than "one pet-width off the right edge on small windows".
 *
 * WHY AN EDGE PREFERENCE IS STORED SEPARATELY. It is derived from the fraction
 * on the way in, but the pet's speech bubble has to open toward the middle of
 * the window or it opens off the screen. Deriving it at render time from a
 * fraction that is being dragged makes the bubble flip mid-drag; deriving it
 * once at drop time does not.
 *
 * COMPOSER-EDGE IS THE DEFAULT AND IS NOT A POSITION. It is the ABSENCE of one:
 * the pet stays glued to the composer's top-right corner exactly as it did
 * before this file existed. That is what an untouched settings file, an
 * upgraded install, and "Reset position" all resolve to.
 *
 * NOTHING HERE TOUCHES A DOM. Every function is a number in, a number out, so
 * the clamp, the resize survival and the keyboard steps are provable without a
 * browser — and the browser test is left to prove only the things a browser can
 * prove.
 */

/** Which side of the pet the speech bubble and popover open toward. */
export type CompanionPetEdge = "left" | "right"

export type CompanionPetFreePosition = {
  readonly mode: "free"
  /** 0 = flush left margin, 1 = flush right margin, of the travel space. */
  readonly xFraction: number
  /** 0 = flush top margin, 1 = flush bottom margin, of the travel space. */
  readonly yFraction: number
  /** The half of the window the pet lives in. Drives which way things open. */
  readonly edge: CompanionPetEdge
}

export type CompanionPetPosition =
  | { readonly mode: "composer-edge" }
  | CompanionPetFreePosition

export type CompanionPetBox = {
  readonly width: number
  readonly height: number
}

export type CompanionPetViewport = {
  readonly width: number
  readonly height: number
}

export type CompanionPetPoint = {
  readonly x: number
  readonly y: number
}

export type CompanionPetRect = CompanionPetPoint & CompanionPetBox

/**
 * How far a pointer must travel before a press becomes a drag.
 *
 * FOUR PIXELS, NOT ZERO. A poke is a click, and a click on a trackpad moves the
 * cursor one or two pixels between down and up almost every time. Without a
 * threshold, poking the pet would silently move it a hair and swallow the poke;
 * with a large one, a deliberate small nudge would feel broken. Four is the
 * distance Windows itself uses for a drag start.
 */
export const COMPANION_PET_DRAG_THRESHOLD_PX = 4

/** One arrow press. */
export const COMPANION_PET_KEYBOARD_STEP_PX = 8
/** One arrow press with Shift held. */
export const COMPANION_PET_KEYBOARD_STEP_LARGE_PX = 32

/**
 * The gutter the pet is never allowed inside.
 *
 * It is the reason a dragged pet can never be lost: the clamp below is applied
 * on every drop, on every restore and after every resize, so the pet's whole
 * box is always inside the window with this much air around it.
 */
export const COMPANION_PET_VIEWPORT_MARGIN_PX = 8

/** The air the pet keeps between itself and something it must not cover. */
export const COMPANION_PET_OBSTACLE_GAP_PX = 8

export function createDefaultCompanionPetPosition(): CompanionPetPosition {
  return { mode: "composer-edge" }
}

function clampFraction(value: number): number {
  if (!Number.isFinite(value)) return 0
  if (value < 0) return 0
  if (value > 1) return 1
  return value
}

/**
 * Reads a stored position fail-soft.
 *
 * Every malformed shape resolves to `composer-edge`, which is the placement the
 * product had before positions existed. A settings file is never worth refusing
 * over a decoration's coordinates; the worst case is a pet back on the composer.
 */
export function normalizeCompanionPetPosition(value: unknown): CompanionPetPosition {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return createDefaultCompanionPetPosition()
  }
  const raw = value as Record<string, unknown>
  if (raw.mode !== "free") return createDefaultCompanionPetPosition()
  if (typeof raw.xFraction !== "number" || typeof raw.yFraction !== "number") {
    return createDefaultCompanionPetPosition()
  }
  if (!Number.isFinite(raw.xFraction) || !Number.isFinite(raw.yFraction)) {
    return createDefaultCompanionPetPosition()
  }
  const xFraction = clampFraction(raw.xFraction)
  const yFraction = clampFraction(raw.yFraction)
  const edge: CompanionPetEdge = raw.edge === "left" || raw.edge === "right"
    ? raw.edge
    : resolveCompanionPetEdge(xFraction)
  return { mode: "free", xFraction, yFraction, edge }
}

/** The half of the window a fraction lives in. */
export function resolveCompanionPetEdge(xFraction: number): CompanionPetEdge {
  return xFraction >= 0.5 ? "right" : "left"
}

/**
 * The distance the pet's top-left corner may travel on each axis.
 *
 * Never negative and never zero: a window narrower than the pet plus its
 * margins would otherwise divide by zero on the way in and produce Infinity on
 * the way out. In that degenerate case the travel is 1 px, the fraction is
 * meaningless, and the clamp below still puts the pet somewhere visible.
 */
function travelSpace(box: CompanionPetBox, viewport: CompanionPetViewport, margin: number): CompanionPetBox {
  return {
    width: Math.max(1, viewport.width - box.width - margin * 2),
    height: Math.max(1, viewport.height - box.height - margin * 2),
  }
}

/**
 * Puts a point back inside the window.
 *
 * THE ONE GUARANTEE THAT MATTERS. Whatever a pointer, a restore or a resize
 * proposes, the pet's whole box ends up inside the viewport with `margin` of
 * air. This is called on every path that can produce a coordinate, which is why
 * "the pet can never be lost off-screen" is a property of the code and not of
 * the caller's discipline.
 */
export function clampCompanionPetPoint(input: {
  readonly point: CompanionPetPoint
  readonly box: CompanionPetBox
  readonly viewport: CompanionPetViewport
  readonly margin?: number
}): CompanionPetPoint {
  const margin = input.margin ?? COMPANION_PET_VIEWPORT_MARGIN_PX
  const maxX = Math.max(margin, input.viewport.width - input.box.width - margin)
  const maxY = Math.max(margin, input.viewport.height - input.box.height - margin)
  const x = Number.isFinite(input.point.x) ? input.point.x : margin
  const y = Number.isFinite(input.point.y) ? input.point.y : margin
  return {
    x: Math.min(maxX, Math.max(margin, x)),
    y: Math.min(maxY, Math.max(margin, y)),
  }
}

/** Pixels to a stored anchor. The point is clamped first, so the anchor is sane. */
export function normalizeCompanionPetAnchor(input: {
  readonly point: CompanionPetPoint
  readonly box: CompanionPetBox
  readonly viewport: CompanionPetViewport
  readonly margin?: number
}): CompanionPetFreePosition {
  const margin = input.margin ?? COMPANION_PET_VIEWPORT_MARGIN_PX
  const clamped = clampCompanionPetPoint(input)
  const travel = travelSpace(input.box, input.viewport, margin)
  const xFraction = clampFraction((clamped.x - margin) / travel.width)
  const yFraction = clampFraction((clamped.y - margin) / travel.height)
  return { mode: "free", xFraction, yFraction, edge: resolveCompanionPetEdge(xFraction) }
}

/**
 * A stored anchor back to pixels, for THIS window size.
 *
 * Returns null for `composer-edge`, which has no coordinates at all: the caller
 * renders the pet in its original place inside the composer instead.
 */
export function resolveCompanionPetPoint(input: {
  readonly position: CompanionPetPosition
  readonly box: CompanionPetBox
  readonly viewport: CompanionPetViewport
  readonly margin?: number
}): CompanionPetPoint | null {
  if (input.position.mode !== "free") return null
  const margin = input.margin ?? COMPANION_PET_VIEWPORT_MARGIN_PX
  const travel = travelSpace(input.box, input.viewport, margin)
  return clampCompanionPetPoint({
    point: {
      x: margin + input.position.xFraction * travel.width,
      y: margin + input.position.yFraction * travel.height,
    },
    box: input.box,
    viewport: input.viewport,
    margin,
  })
}

/** True once a press has travelled far enough to be a drag rather than a poke. */
export function exceedsCompanionPetDragThreshold(dx: number, dy: number, threshold?: number): boolean {
  const limit = threshold ?? COMPANION_PET_DRAG_THRESHOLD_PX
  return Math.abs(dx) >= limit || Math.abs(dy) >= limit
}

/**
 * An arrow key to a delta, or null for a key the pet does not steer with.
 *
 * Returning null rather than a zero delta is the point: the caller must not
 * call `preventDefault` on a key it did not handle, or the pet would eat Tab.
 */
export function resolveCompanionPetKeyboardStep(input: {
  readonly key: string
  readonly shiftKey?: boolean
}): CompanionPetPoint | null {
  const step = input.shiftKey ? COMPANION_PET_KEYBOARD_STEP_LARGE_PX : COMPANION_PET_KEYBOARD_STEP_PX
  switch (input.key) {
    case "ArrowLeft":
      return { x: -step, y: 0 }
    case "ArrowRight":
      return { x: step, y: 0 }
    case "ArrowUp":
      return { x: 0, y: -step }
    case "ArrowDown":
      return { x: 0, y: step }
    default:
      return null
  }
}

function overlaps(a: CompanionPetRect, b: CompanionPetRect): boolean {
  return a.x < b.x + b.width
    && a.x + a.width > b.x
    && a.y < b.y + b.height
    && a.y + a.height > b.y
}

/**
 * Keeps the pet off the one thing it must never sit on.
 *
 * D48, MEASURED ON THE INSTALLED 0.2.6626: with a short window the pet stood on
 * the composer's top edge and covered the last line of the transcript. A pet the
 * user can now park anywhere makes the same collision possible with the TEXT
 * BOX, which is worse — a decoration over the caret is a decoration in the way
 * of the product.
 *
 * The nudge is UP and never sideways, because the obstacles here (the composer
 * field, an open dialog) span the width of the column: sliding left or right
 * would land the pet on the same rectangle one pixel over. If there is no room
 * above, the pet goes to the top margin — visible and out of the way — rather
 * than staying on top of the field.
 */
export function avoidCompanionPetObstacle(input: {
  readonly point: CompanionPetPoint
  readonly box: CompanionPetBox
  readonly viewport: CompanionPetViewport
  readonly obstacle?: CompanionPetRect | null
  readonly gap?: number
  readonly margin?: number
}): CompanionPetPoint {
  const margin = input.margin ?? COMPANION_PET_VIEWPORT_MARGIN_PX
  const clamped = clampCompanionPetPoint({
    point: input.point,
    box: input.box,
    viewport: input.viewport,
    margin,
  })
  const obstacle = input.obstacle
  if (!obstacle || obstacle.width <= 0 || obstacle.height <= 0) return clamped
  const rect: CompanionPetRect = { ...clamped, ...input.box }
  if (!overlaps(rect, obstacle)) return clamped
  const gap = input.gap ?? COMPANION_PET_OBSTACLE_GAP_PX
  return clampCompanionPetPoint({
    point: { x: clamped.x, y: obstacle.y - input.box.height - gap },
    box: input.box,
    viewport: input.viewport,
    margin,
  })
}
