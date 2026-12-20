'use strict';

/**
 * Adaptive background polling — with no "Background activity" setting.
 *
 * WHY NO SETTING. A profile picker ("Balanced / Battery saver / Performance")
 * asks the user to predict, in the abstract, how much they will mind a poll they
 * cannot see. Nobody can answer that. The machine already knows the answer at
 * every moment — is the window focused, has the user gone idle, is the session
 * locked, is the battery low — and the honest product reads the state instead of
 * asking.
 *
 * WHAT ADAPTS AND WHAT NEVER DOES. Only NONCRITICAL polling adapts: update
 * checks, provider health refreshes, usage and inventory. Anything holding a
 * contract with the user — an automation due at 09:00, a run's own event stream,
 * an approval waiting for an answer — is CRITICAL and keeps its exact cadence.
 * `critical` is a required, explicit field rather than a default precisely so
 * that making a poll critical is a decision somebody wrote down.
 *
 * CommonJS because the STATE can only be read in Electron main (OS idle time,
 * the lock screen, the power source); `codevalancheDesktopBackgroundActivityPolicy.ts`
 * is the typed view the renderer plans its intervals with.
 */

const CODEVALANCHE_DESKTOP_ACTIVITY_STATES = Object.freeze([
  'active',
  'idle',
  'locked',
  'low_power',
]);

/** Below this, on battery, "low power" wins over everything except lock. */
const CODEVALANCHE_DESKTOP_LOW_BATTERY_PERCENT = 20;

/** No input for this long, with no focused window, is idle. */
const CODEVALANCHE_DESKTOP_IDLE_SECONDS = 300;

/**
 * Multipliers applied to a noncritical poll's base interval. `locked` is capped
 * rather than infinite: a poll that stops entirely comes back with a thundering
 * herd of stale state at unlock, which the user experiences as the app being
 * broken for ten seconds after every lunch break.
 */
const NONCRITICAL_INTERVAL_MULTIPLIER = Object.freeze({
  active: 1,
  idle: 4,
  low_power: 8,
  locked: 12,
});

/**
 * Reads the machine's state. Locked outranks low power outranks idle, because
 * the constraint each one expresses is progressively weaker: a locked session
 * cannot show a result at all, a dying battery should not be spent on one, and
 * an idle user merely is not waiting for one.
 */
function readCodevalancheDesktopActivityState(observation = {}) {
  if (observation.sessionLocked === true) return 'locked';
  if (
    observation.onBattery === true
    && typeof observation.batteryPercent === 'number'
    && observation.batteryPercent <= CODEVALANCHE_DESKTOP_LOW_BATTERY_PERCENT
  ) {
    return 'low_power';
  }
  if (observation.windowFocused === true) return 'active';
  const idleSeconds = Number.isFinite(observation.systemIdleSeconds)
    ? observation.systemIdleSeconds
    : 0;
  return idleSeconds >= CODEVALANCHE_DESKTOP_IDLE_SECONDS ? 'idle' : 'active';
}

/**
 * The interval a poller should actually use.
 *
 * A critical poll returns its base interval unchanged and SAYS SO, which is what
 * makes "critical automation contracts stay explicit" checkable in a test rather
 * than asserted in a comment.
 */
function planCodevalancheDesktopPoll(input = {}) {
  const baseIntervalMs = Number.isFinite(input.baseIntervalMs) && input.baseIntervalMs > 0
    ? Math.floor(input.baseIntervalMs)
    : 1_000;
  if (input.critical === true) {
    return {
      intervalMs: baseIntervalMs,
      state: input.state,
      adapted: false,
      reason: 'critical_contract',
    };
  }
  const multiplier = NONCRITICAL_INTERVAL_MULTIPLIER[input.state] || 1;
  return {
    intervalMs: baseIntervalMs * multiplier,
    state: input.state,
    adapted: multiplier !== 1,
    reason: 'adapted_to_state',
  };
}

module.exports = {
  CODEVALANCHE_DESKTOP_ACTIVITY_STATES,
  CODEVALANCHE_DESKTOP_IDLE_SECONDS,
  CODEVALANCHE_DESKTOP_LOW_BATTERY_PERCENT,
  planCodevalancheDesktopPoll,
  readCodevalancheDesktopActivityState,
};
