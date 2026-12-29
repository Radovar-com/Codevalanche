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

import { planCodevalancheDesktopPoll as planPoll } from "./codevalancheDesktopBackgroundActivityPolicy.cjs"

type CodevalancheDesktopActivityState = "active" | "idle" | "locked" | "low_power"

type CodevalancheDesktopPollPlan = {
  readonly intervalMs: number
  readonly state: CodevalancheDesktopActivityState
  readonly adapted: boolean
  readonly reason: "critical_contract" | "adapted_to_state"
}

export function planCodevalancheDesktopPoll(input: {
  readonly baseIntervalMs: number
  readonly critical: boolean
  readonly state: CodevalancheDesktopActivityState
}): CodevalancheDesktopPollPlan {
  return planPoll(input) as CodevalancheDesktopPollPlan
}
