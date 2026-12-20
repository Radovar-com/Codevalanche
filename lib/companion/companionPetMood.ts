/**
 * Codevalanche Companion — what the pet is feeling, and why.
 *
 * THE ONE RULE. The pet reads the run, the run never reads the pet. Every mood
 * here is derived from state the composer already has (`isRunningAgent` and the
 * desktop agent projection's status) plus wall-clock time; nothing in this file
 * can start, stop, approve or cancel anything. That is what makes a decorative
 * creature safe to put on top of the most important control in the product.
 *
 * WHY A REDUCER AND NOT A `useEffect` PILE. "Celebrate for six seconds after a
 * run finishes, then go back to idle" needs to know WHEN the status last
 * changed, and "fall asleep after two minutes of nothing" needs to know when
 * the user last did anything. Both are memory, and memory scattered across
 * effects is how a pet ends up celebrating a run that finished an hour ago.
 * One pure reducer, one state object, fully testable without a DOM.
 */

import { readCodevalancheAgentRunStatusCapabilities } from "../agent/codevalancheAgentRunStatusTable.ts"

export const COMPANION_MOODS = [
  "idle",
  "working",
  "waiting",
  "celebrate",
  "worried",
  "asleep",
] as const

export type CompanionMood = (typeof COMPANION_MOODS)[number]

/**
 * The statuses the composer's desktop agent projection can carry, plus the two
 * "nothing is happening" spellings it uses when there is no run at all.
 */
export type CompanionRunStatus =
  | "running"
  | "running_external_agent"
  | "waiting_approval"
  | "finished"
  | "failed"
  | "cancelled"
  | "idle"
  | null

/**
 * Translates the Studio projection's status vocabulary into the pet's.
 *
 * WHY A MAPPER AND NOT A DIRECT READ. `CodevalancheAgentStudioProjectionStatus`
 * has twelve members and will grow; the pet has six moods and must not. Every
 * status this function has not been taught about resolves to "idle", so a new
 * projection state can never make the companion animate something it does not
 * understand — the worst it can do is stand still.
 *
 * A pending approval is read from the projection's approval FIELDS as well as
 * its status, because a run can be sitting on an approval while its status
 * still says `running`; that is precisely the case the "waiting" mood exists to
 * make visible.
 *
 * The status itself is read through the one status table
 * (`lib/agent/codevalancheAgentRunStatusTable.ts`): a gate only a person opens
 * is "waiting", a run that holds the turn is busy, and an ended turn sets the
 * mood by its outcome. A native turn that changed files ends `external_diff_*`
 * and never `finished` (Lot fidelity F-C): it is a finished turn, not a run
 * that is still working (`external_diff_decided` kept the pet "working" for
 * ever) nor one asking the person for something (`external_diff_ready` made it
 * "waiting"; nobody is asked, the review is the changed-files card).
 */
export function mapCompanionRunStatus(input: {
  readonly status?: string | null
  readonly hasPendingApproval?: boolean
}): CompanionRunStatus {
  if (input.hasPendingApproval) return "waiting_approval"
  const row = readCodevalancheAgentRunStatusCapabilities(input.status)
  if (!row) return "idle"
  if (row.awaitsPersonGate) return "waiting_approval"
  if (row.occupiesTurn) return input.status === "running_external_agent" ? "running_external_agent" : "running"
  if (row.outcome === "succeeded") return "finished"
  if (row.outcome === "failed" || row.outcome === "interrupted") return "failed"
  if (row.outcome === "stopped") return "cancelled"
  return "idle"
}

/** How long a finished run is worth cheering about. */
export const COMPANION_CELEBRATE_MS = 6_000
/** How long a failed run keeps the pet worried. */
export const COMPANION_WORRIED_MS = 8_000
/** Nothing at all for this long and the pet dozes off. */
export const COMPANION_ASLEEP_AFTER_MS = 120_000

export type CompanionMoodState = {
  readonly mood: CompanionMood
  /** When the CURRENT mood began. Drives the celebrate/worry timeouts. */
  readonly moodSinceMs: number
  /** Last poke, keystroke, or run event. Drives falling asleep. */
  readonly lastActivityMs: number
  /** The status the previous tick saw, so a transition is detectable. */
  readonly lastStatus: CompanionRunStatus
}

export type CompanionMoodTick = {
  readonly nowMs: number
  readonly isRunningAgent: boolean
  readonly status: CompanionRunStatus
  /** The user poked the pet, typed, or opened the play popover. */
  readonly interacted?: boolean
}

export function createCompanionMoodState(nowMs: number): CompanionMoodState {
  return { mood: "idle", moodSinceMs: nowMs, lastActivityMs: nowMs, lastStatus: null }
}

function isBusyStatus(status: CompanionRunStatus): boolean {
  return status === "running" || status === "running_external_agent"
}

/**
 * The whole state machine.
 *
 * PRECEDENCE, HIGHEST FIRST. A pending approval beats everything, because it is
 * the only mood that is asking the user for something. A live run beats a stale
 * celebration, because the pet must never look idle while work is happening.
 * Celebration and worry are windows measured from the transition INTO
 * finished/failed, not from "the status is currently finished" — otherwise a
 * conversation reopened tomorrow would greet the user with confetti.
 */
export function advanceCompanionMoodState(
  state: CompanionMoodState,
  tick: CompanionMoodTick,
): CompanionMoodState {
  const statusChanged = tick.status !== state.lastStatus
  const activityMs = tick.interacted || statusChanged || tick.isRunningAgent || isBusyStatus(tick.status)
    ? tick.nowMs
    : state.lastActivityMs

  const next = resolveNextMood(state, tick, statusChanged, activityMs)
  if (next === state.mood) {
    return { mood: state.mood, moodSinceMs: state.moodSinceMs, lastActivityMs: activityMs, lastStatus: tick.status }
  }
  return { mood: next, moodSinceMs: tick.nowMs, lastActivityMs: activityMs, lastStatus: tick.status }
}

function resolveNextMood(
  state: CompanionMoodState,
  tick: CompanionMoodTick,
  statusChanged: boolean,
  activityMs: number,
): CompanionMood {
  if (tick.status === "waiting_approval") return "waiting"
  if (tick.isRunningAgent || isBusyStatus(tick.status)) return "working"

  if (tick.status === "finished") {
    if (statusChanged) return "celebrate"
    if (state.mood === "celebrate" && tick.nowMs - state.moodSinceMs < COMPANION_CELEBRATE_MS) return "celebrate"
  }
  if (tick.status === "failed") {
    if (statusChanged) return "worried"
    if (state.mood === "worried" && tick.nowMs - state.moodSinceMs < COMPANION_WORRIED_MS) return "worried"
  }
  // A mood that outlived its own window while the status stayed put.
  if (state.mood === "celebrate" && tick.nowMs - state.moodSinceMs < COMPANION_CELEBRATE_MS) return "celebrate"
  if (state.mood === "worried" && tick.nowMs - state.moodSinceMs < COMPANION_WORRIED_MS) return "worried"

  if (tick.nowMs - activityMs >= COMPANION_ASLEEP_AFTER_MS) return "asleep"
  return "idle"
}

/**
 * The single mood a caller who only has the composer's two facts can ask for,
 * without keeping any state. Used by the settings gallery previews, which have
 * no run to read at all.
 */
export function resolveCompanionMoodOnce(input: {
  readonly isRunningAgent: boolean
  readonly status: CompanionRunStatus
}): CompanionMood {
  if (input.status === "waiting_approval") return "waiting"
  if (input.isRunningAgent || isBusyStatus(input.status)) return "working"
  if (input.status === "finished") return "celebrate"
  if (input.status === "failed") return "worried"
  return "idle"
}

/**
 * True when a run just became answerable — the moment a game in the popover
 * must pause so the user looks at the answer instead of the board.
 */
export function isCompanionAttentionMood(mood: CompanionMood): boolean {
  return mood === "celebrate" || mood === "worried" || mood === "waiting"
}
