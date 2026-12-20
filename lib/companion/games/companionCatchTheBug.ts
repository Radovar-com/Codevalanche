/**
 * Companion mini game — catch the bug.
 *
 * A REACTION GAME WHOSE CLOCK IS AN ARGUMENT. Everything that could be read
 * from `Date.now()` is passed in instead: the spawn schedule, the hit test and
 * the round end all take `nowMs`. That is what makes a timing game testable at
 * all — the test plays a whole round in a loop with no timers, and the
 * component is the only thing that ever asks the clock what time it is.
 *
 * The bug walks a 4x4 grid, hops on a timer that shortens as the score climbs,
 * and a miss costs a life. Three lives, then the round is over.
 */

export const COMPANION_BUG_GRID = 4
export const COMPANION_BUG_LIVES = 3
const COMPANION_BUG_START_INTERVAL_MS = 1_000
export const COMPANION_BUG_MIN_INTERVAL_MS = 380
/** How much faster each catch makes the next hop. */
const COMPANION_BUG_SPEEDUP_MS = 45

export type CompanionBugState = {
  readonly cell: number
  readonly score: number
  readonly lives: number
  readonly hopAtMs: number
  readonly intervalMs: number
  readonly over: boolean
  /** Set for one tick after a catch, so the UI can flash the cell. */
  readonly lastHitCell: number | null
}

export function companionBugIntervalFor(score: number): number {
  return Math.max(
    COMPANION_BUG_MIN_INTERVAL_MS,
    COMPANION_BUG_START_INTERVAL_MS - score * COMPANION_BUG_SPEEDUP_MS,
  )
}

function pickCell(random: () => number, avoid: number | null): number {
  const total = COMPANION_BUG_GRID * COMPANION_BUG_GRID
  const raw = Math.floor(random() * total)
  const cell = Math.min(total - 1, Math.max(0, raw))
  // Never hop onto the cell it is already on: a bug that "moves" without moving
  // reads as a frozen game.
  return cell === avoid ? (cell + 1) % total : cell
}

export function createCompanionBugState(input: {
  readonly nowMs: number
  readonly random?: () => number
}): CompanionBugState {
  const random = input.random ?? Math.random
  return {
    cell: pickCell(random, null),
    score: 0,
    lives: COMPANION_BUG_LIVES,
    hopAtMs: input.nowMs + COMPANION_BUG_START_INTERVAL_MS,
    intervalMs: COMPANION_BUG_START_INTERVAL_MS,
    over: false,
    lastHitCell: null,
  }
}

/**
 * Advance the clock. A hop that happens because the player did not act costs a
 * life; running out of lives ends the round.
 */
export function tickCompanionBug(input: {
  readonly state: CompanionBugState
  readonly nowMs: number
  readonly random?: () => number
}): CompanionBugState {
  const state = input.state
  if (state.over || input.nowMs < state.hopAtMs) return state
  const random = input.random ?? Math.random
  const lives = state.lives - 1
  if (lives <= 0) return { ...state, lives: 0, over: true, lastHitCell: null }
  return {
    ...state,
    cell: pickCell(random, state.cell),
    lives,
    hopAtMs: input.nowMs + state.intervalMs,
    lastHitCell: null,
  }
}

/**
 * The player tapped a cell. A hit scores and speeds the bug up; a miss costs a
 * life, exactly like letting it get away, because otherwise mashing every cell
 * would be a winning strategy.
 */
export function tapCompanionBugCell(input: {
  readonly state: CompanionBugState
  readonly cell: number
  readonly nowMs: number
  readonly random?: () => number
}): CompanionBugState {
  const state = input.state
  if (state.over) return state
  const random = input.random ?? Math.random
  if (input.cell !== state.cell) {
    const lives = state.lives - 1
    if (lives <= 0) return { ...state, lives: 0, over: true, lastHitCell: null }
    return { ...state, lives, lastHitCell: null }
  }
  const score = state.score + 1
  const intervalMs = companionBugIntervalFor(score)
  return {
    ...state,
    cell: pickCell(random, state.cell),
    score,
    intervalMs,
    hopAtMs: input.nowMs + intervalMs,
    lastHitCell: input.cell,
  }
}
