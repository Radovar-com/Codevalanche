/**
 * The typed view of the background-activity policy. THERE IS NO SECOND
 * IMPLEMENTATION HERE.
 *
 * The state reading and the interval planning live in
 * `codevalancheDesktopBackgroundActivityPolicy.cjs`, because the STATE can only
 * be observed in Electron main (OS idle time, the lock screen, the power
 * source). The renderer receives that state over the power-status bridge and
 * plans its own noncritical intervals with the very same function.
 */

import {
  CODEVALANCHE_DESKTOP_ACTIVITY_STATES as ACTIVITY_STATES,
  CODEVALANCHE_DESKTOP_IDLE_SECONDS as IDLE_SECONDS,
  CODEVALANCHE_DESKTOP_LOW_BATTERY_PERCENT as LOW_BATTERY_PERCENT,
  planCodevalancheDesktopPoll as planPoll,
  readCodevalancheDesktopActivityState as readState,
} from "./codevalancheDesktopBackgroundActivityPolicy.cjs"

export type CodevalancheDesktopActivityState = "active" | "idle" | "locked" | "low_power"

type CodevalancheDesktopActivityObservation = {
  /** A Codevalanche window has OS focus. */
  readonly windowFocused: boolean
  /** Seconds since the last user input, from the OS idle clock. */
  readonly systemIdleSeconds: number
  /** The workstation is locked or the screen is off. */
  readonly sessionLocked: boolean
  /** Running on battery, as reported by the OS. */
  readonly onBattery: boolean
  /** Battery percentage, or null when it could not be read. Never guessed. */
  readonly batteryPercent: number | null
}

type CodevalancheDesktopPollPlan = {
  readonly intervalMs: number
  readonly state: CodevalancheDesktopActivityState
  readonly adapted: boolean
  readonly reason: "critical_contract" | "adapted_to_state"
}

export const CODEVALANCHE_DESKTOP_ACTIVITY_STATES =
  ACTIVITY_STATES as readonly CodevalancheDesktopActivityState[]
export const CODEVALANCHE_DESKTOP_IDLE_SECONDS = IDLE_SECONDS as number
export const CODEVALANCHE_DESKTOP_LOW_BATTERY_PERCENT = LOW_BATTERY_PERCENT as number

export function readCodevalancheDesktopActivityState(
  observation: CodevalancheDesktopActivityObservation,
): CodevalancheDesktopActivityState {
  return readState(observation) as CodevalancheDesktopActivityState
}

export function planCodevalancheDesktopPoll(input: {
  readonly baseIntervalMs: number
  readonly critical: boolean
  readonly state: CodevalancheDesktopActivityState
}): CodevalancheDesktopPollPlan {
  return planPoll(input) as CodevalancheDesktopPollPlan
}
