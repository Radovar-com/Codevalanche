/**
 * Codevalanche Companion — the frames, and how fast they run.
 *
 * WHY FRAMES ARE GENERATED AND NOT DRAWN. Six moods times nine pets is 54
 * animations; drawn by hand that is 300-odd grids, and 300 grids is 300 chances
 * for one pet's "working" bounce to be two pixels while everybody else's is
 * three. Every mood here is the SAME body moved by whole logical pixels, with
 * the eyes and a world-space decoration changing per frame. Integer offsets,
 * so nothing ever lands on a half pixel and blurs.
 *
 * REDUCED MOTION IS NOT "SLOWER". `prefers-reduced-motion` collapses every
 * animation to its first frame and stops the clock; the pet is still there,
 * still shows its mood through eyes and decoration, and never moves. A user who
 * asked the operating system for stillness gets stillness, not a gentler bounce.
 */

import {
  COMPANION_DECORATION_COLORS,
  createCompanionSpriteFrame,
  type CompanionDecorationPixel,
  type CompanionSpriteFrame,
} from "./companionPetSprites.ts"
import type { CompanionMood } from "./companionPetMood.ts"

export type CompanionAnimation = {
  readonly frames: readonly CompanionSpriteFrame[]
  /** Milliseconds each frame is held. */
  readonly frameDurationMs: number
}

const ALERT = COMPANION_DECORATION_COLORS.alert
const SPARK = COMPANION_DECORATION_COLORS.spark
const SLEEP = COMPANION_DECORATION_COLORS.sleep

/** A bold "!" in the top-right corner: an approval is waiting on the user. */
const ALERT_MARK: readonly CompanionDecorationPixel[] = [
  { x: 13, y: 1, color: ALERT },
  { x: 13, y: 2, color: ALERT },
  { x: 13, y: 3, color: ALERT },
  { x: 13, y: 5, color: ALERT },
]

/** Four sparks that take turns, so a celebration twinkles instead of blinking. */
const SPARKS: readonly [
  readonly CompanionDecorationPixel[], readonly CompanionDecorationPixel[],
  readonly CompanionDecorationPixel[], readonly CompanionDecorationPixel[],
] = [
  [{ x: 1, y: 3, color: SPARK }, { x: 14, y: 5, color: SPARK }],
  [{ x: 2, y: 1, color: SPARK }, { x: 13, y: 2, color: SPARK }],
  [{ x: 0, y: 6, color: SPARK }, { x: 15, y: 1, color: SPARK }],
  [{ x: 3, y: 0, color: SPARK }, { x: 12, y: 6, color: SPARK }],
]

/** A small "z" that drifts up and to the right, then starts over. */
function sleepZ(dx: number, dy: number): readonly CompanionDecorationPixel[] {
  const z: readonly (readonly [number, number])[] = [
    [0, 0], [1, 0], [2, 0],
    [1, 1],
    [0, 2], [1, 2], [2, 2],
  ]
  return z.map(([x, y]) => ({ x: 12 + x + dx, y: 3 + y + dy, color: SLEEP }))
}

const IDLE: CompanionAnimation = {
  // Six frames: five open-eyed, one blink, with a glance to each side. Long
  // frames, because an idle pet that flickers is a distraction, not a companion.
  frameDurationMs: 420,
  frames: [
    createCompanionSpriteFrame({}),
    createCompanionSpriteFrame({ pupilDx: -1 }),
    createCompanionSpriteFrame({ pupilDx: -1 }),
    createCompanionSpriteFrame({ eyes: "closed" }),
    createCompanionSpriteFrame({ pupilDx: 1 }),
    createCompanionSpriteFrame({}),
  ],
}

const WORKING: CompanionAnimation = {
  // A six-frame bounce. The pet is busy while the agent is busy; that is the
  // entire point of the mood, so it is the fastest animation in the set.
  frameDurationMs: 110,
  frames: [
    createCompanionSpriteFrame({ dy: 0 }),
    createCompanionSpriteFrame({ dy: -1 }),
    createCompanionSpriteFrame({ dy: -2, pupilDy: -0 }),
    createCompanionSpriteFrame({ dy: -2 }),
    createCompanionSpriteFrame({ dy: -1 }),
    createCompanionSpriteFrame({ dy: 0 }),
  ],
}

const WAITING: CompanionAnimation = {
  // Alert: eyes wide, a single hop, and a "!" that never moves with the body so
  // it stays readable at 48 pixels.
  frameDurationMs: 200,
  frames: [
    createCompanionSpriteFrame({ dy: 0, decoration: ALERT_MARK }),
    createCompanionSpriteFrame({ dy: -1, decoration: ALERT_MARK }),
    createCompanionSpriteFrame({ dy: -2, decoration: ALERT_MARK }),
    createCompanionSpriteFrame({ dy: -1, decoration: ALERT_MARK }),
    createCompanionSpriteFrame({ dy: 0, decoration: [] }),
    createCompanionSpriteFrame({ dy: 0, decoration: ALERT_MARK }),
  ],
}

const CELEBRATE: CompanionAnimation = {
  frameDurationMs: 130,
  frames: [
    createCompanionSpriteFrame({ dy: 0, decoration: SPARKS[0] }),
    createCompanionSpriteFrame({ dy: -2, decoration: SPARKS[1] }),
    createCompanionSpriteFrame({ dy: -4, decoration: SPARKS[2] }),
    createCompanionSpriteFrame({ dy: -4, decoration: SPARKS[3] }),
    createCompanionSpriteFrame({ dy: -2, decoration: SPARKS[0] }),
    createCompanionSpriteFrame({ dy: 0, decoration: SPARKS[1] }),
  ],
}

const WORRIED: CompanionAnimation = {
  // A shiver, not a bounce: one pixel left and right, eyes half shut on the
  // outer frames. Worry reads as horizontal; excitement reads as vertical.
  frameDurationMs: 160,
  frames: [
    createCompanionSpriteFrame({ dx: -1, eyes: "closed" }),
    createCompanionSpriteFrame({ dx: 0, pupilDy: 1 }),
    createCompanionSpriteFrame({ dx: 1, eyes: "closed" }),
    createCompanionSpriteFrame({ dx: 0, pupilDy: 1 }),
  ],
}

const ASLEEP: CompanionAnimation = {
  frameDurationMs: 620,
  frames: [
    createCompanionSpriteFrame({ eyes: "closed", dy: 0, decoration: sleepZ(0, 0) }),
    createCompanionSpriteFrame({ eyes: "closed", dy: 1, decoration: sleepZ(0, -1) }),
    createCompanionSpriteFrame({ eyes: "closed", dy: 1, decoration: sleepZ(1, -2) }),
    createCompanionSpriteFrame({ eyes: "closed", dy: 0, decoration: [] }),
  ],
}

/** The poke reaction: a squash, a hop, and a wide-eyed look back at you. */
export const COMPANION_POKE_ANIMATION: CompanionAnimation = {
  frameDurationMs: 90,
  frames: [
    createCompanionSpriteFrame({ dy: 1, eyes: "closed" }),
    createCompanionSpriteFrame({ dy: -3 }),
    createCompanionSpriteFrame({ dy: -4, pupilDx: -1 }),
    createCompanionSpriteFrame({ dy: -2, pupilDx: 1 }),
    createCompanionSpriteFrame({ dy: 0 }),
    createCompanionSpriteFrame({ dy: 0 }),
  ],
}

/**
 * CARRIED: the pet while the user is dragging it across the window.
 *
 * WHY IT IS AN OVERRIDE AND NOT A SEVENTH MOOD. `CompanionMood` is the vocabulary
 * of the RUN — six moods, and six rows an imported sprite sheet must supply.
 * Being picked up is not something the run did, and adding a row would silently
 * invalidate every sheet a user has already imported. So carrying overrides the
 * animation the way a poke does, and the mood underneath is untouched: drop the
 * pet during a run and it goes straight back to bouncing.
 *
 * WHAT IT READS AS. Lifted off its feet (`dy: -2`), swinging one pixel each way
 * like something held by the scruff, eyes looking DOWN at the ground it is being
 * carried over. Same body, same integer offsets as every other animation.
 */
export const COMPANION_CARRIED_ANIMATION: CompanionAnimation = {
  frameDurationMs: 150,
  frames: [
    createCompanionSpriteFrame({ dy: -2, dx: -1, pupilDy: 1 }),
    createCompanionSpriteFrame({ dy: -3, dx: 0, pupilDy: 1 }),
    createCompanionSpriteFrame({ dy: -2, dx: 1, pupilDy: 1, pupilDx: 1 }),
    createCompanionSpriteFrame({ dy: -3, dx: 0, pupilDy: 1, pupilDx: -1 }),
  ],
}

/**
 * SETTLE: the half-second after the user lets go.
 *
 * A squash on landing, one small rebound, then still. It is played ONCE — the
 * component stops overriding when the timer expires — so it reads as an event
 * and not as a new resting state. Under `prefers-reduced-motion` the ticker pins
 * every animation to frame 0, which here is the pet standing normally: a user
 * who asked for stillness sees the pet arrive, not bounce.
 */
export const COMPANION_SETTLE_ANIMATION: CompanionAnimation = {
  frameDurationMs: 80,
  frames: [
    createCompanionSpriteFrame({ dy: 0 }),
    createCompanionSpriteFrame({ dy: 1, eyes: "closed" }),
    createCompanionSpriteFrame({ dy: 2, eyes: "closed" }),
    createCompanionSpriteFrame({ dy: 0 }),
    createCompanionSpriteFrame({ dy: -1 }),
    createCompanionSpriteFrame({ dy: 0 }),
  ],
}

/** How long the settle plays before the mood's own animation resumes. */
export const COMPANION_SETTLE_MS =
  COMPANION_SETTLE_ANIMATION.frameDurationMs * COMPANION_SETTLE_ANIMATION.frames.length

const BY_MOOD: Readonly<Record<CompanionMood, CompanionAnimation>> = {
  idle: IDLE,
  working: WORKING,
  waiting: WAITING,
  celebrate: CELEBRATE,
  worried: WORRIED,
  asleep: ASLEEP,
}

export function getCompanionAnimation(mood: CompanionMood): CompanionAnimation {
  return BY_MOOD[mood]
}

/**
 * The frame to show, from a monotonic clock.
 *
 * Time-derived rather than counter-derived on purpose: a tab that was hidden for
 * a minute resumes on the frame the clock says, so nothing has to "catch up" by
 * running sixty frames at once when the window comes back.
 */
export function selectCompanionFrame(input: {
  readonly animation: CompanionAnimation
  readonly elapsedMs: number
  readonly reducedMotion?: boolean
}): CompanionSpriteFrame {
  const frames = input.animation.frames
  const first = frames[0]
  if (!first) return createCompanionSpriteFrame({})
  if (input.reducedMotion || !Number.isFinite(input.elapsedMs)
    || !Number.isFinite(input.animation.frameDurationMs) || input.animation.frameDurationMs <= 0) return first
  const span = input.animation.frameDurationMs * frames.length
  const offset = ((input.elapsedMs % span) + span) % span
  const index = Math.min(frames.length - 1, Math.floor(offset / input.animation.frameDurationMs))
  return frames[index] ?? first
}

/** Every animation, for the sprite invariants test. */
export const COMPANION_ANIMATIONS: readonly CompanionAnimation[] = [
  ...Object.values(BY_MOOD),
  COMPANION_POKE_ANIMATION,
  COMPANION_CARRIED_ANIMATION,
  COMPANION_SETTLE_ANIMATION,
]
