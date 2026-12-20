import type {
  CodevalancheHarnessBackgroundWork,
  CodevalancheHarnessBackgroundWorkState,
} from "../../../lib/agent/codevalancheAgentHarnessTelemetry.ts"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"

/**
 * W2-A04: what the row OFFERS when a command is holding a turn.
 *
 * The state alone was already an improvement — "Running desktop agent" for
 * 4 h 38 min was the original sin (run_14_354ce1a2, lot D19). The row names
 * the command, and offers the one thing a person wants at that moment that
 * nothing else on screen offers: to run the app in the preview instead.
 *
 * NOTHING HERE HAPPENS BY ITSELF. This module decides what to SHOW; every
 * action needs a click. The product never kills a command on its own — not on
 * a timer, not on a heuristic, not as a side effect of the bounded hold
 * expiring.
 *
 * Owner, 9 Oct 2026 ("exactly like Claude"): the row is ONE quiet line, not a
 * warning card with three pills. "Stop the command" is gone: Codevalanche has
 * no handle on one native background task inside Claude Code, so it was the
 * run's Stop under another name — the composer's Stop does exactly that, and
 * is the one place a run is stopped. "Keep waiting" is gone with the card it
 * dismissed: a line that says what holds the turn needs no dismissing. Their
 * localization keys stay in the bundles, unused, until a cleanup pass.
 */
export type CodevalancheStudioBackgroundWorkActionKind = "move_to_preview"

type CodevalancheStudioBackgroundWorkAction = {
  readonly kind: CodevalancheStudioBackgroundWorkActionKind
  readonly label: string
  /**
   * The question asked before the action runs, or null when a click is the
   * whole decision. Never null for an action that ends something (none of the
   * row's actions does, since 9 Oct 2026).
   */
  readonly confirmation: string | null
}

export type CodevalancheStudioBackgroundWorkRow = {
  readonly state: CodevalancheHarnessBackgroundWorkState
  readonly label: string
  readonly actions: readonly CodevalancheStudioBackgroundWorkAction[]
  /** n10 M0-8: work that was stopped under a finished run is a warning, never a grey "done" line. */
  readonly tone?: "warning"
  /** n10 M0-8 (B-1 round 2): the stop could not be confirmed, so the work may still be running. */
  readonly closure?: string
  /** n10 M0-8: what the owner can do about it. */
  readonly hint?: string
}

/**
 * n10 M0-8 (contract A-1): why kept background work was stopped, in the reader's words, and what the
 * owner can do. The run stays `finished` in its journal; this line is where the stop is said.
 * No reason (an older server) reads as the process ending (the app restarted); any other reason this
 * version does not know says the work stopped without claiming why (RV1 U1).
 */
const DROPPED_WORK_WORDS = {
  process_ended: ["studio.core.agentBackgroundWorkStoppedByRestart", "studio.core.agentBackgroundWorkStoppedHintRetry"],
  account_changed: ["studio.core.agentBackgroundWorkStoppedAccountChanged", "studio.core.agentBackgroundWorkStoppedHintAccount"],
  credentials_missing: ["studio.core.agentBackgroundWorkStoppedSignedOut", "studio.core.agentBackgroundWorkStoppedHintSignIn"],
  account_unreadable: ["studio.core.agentBackgroundWorkStoppedAccountUnreadable", "studio.core.agentBackgroundWorkStoppedHintRetry"],
  access_revoked: ["studio.core.agentBackgroundWorkStoppedAccessRevoked", "studio.core.agentBackgroundWorkStoppedHintSignIn"],
  setup_changed: ["studio.core.agentBackgroundWorkStoppedSetupChanged", "studio.core.agentBackgroundWorkStoppedHintSetup"],
  stopped_on_error: ["studio.core.agentBackgroundWorkStoppedOnError", "studio.core.agentBackgroundWorkStoppedHintRetry"],
  other: ["studio.core.agentBackgroundWorkStoppedOther", "studio.core.agentBackgroundWorkStoppedHintRetry"],
} as const

function describeState(work: CodevalancheHarnessBackgroundWork): string {
  if (work.state === "foreground_command") {
    const target = work.tasks[0]?.description
    return target
      ? studioT("studio.core.agentForegroundCommandHolding", { target })
      : studioT("studio.core.agentBackgroundWorkHeld", { count: String(work.taskCount) })
  }
  return studioT(
    work.state === "released"
      ? "studio.core.agentBackgroundWorkReleased"
      : work.state === "stopped"
        ? "studio.core.agentBackgroundWorkStopped"
        : "studio.core.agentBackgroundWorkHeld",
    { count: String(work.taskCount) },
  )
}

/**
 * The row for this run, or null when there is nothing to say.
 *
 * `released` carries no actions on purpose: the turn is over, the run is
 * terminal, and the only thing left to act on is the preview panel's own
 * controls. `stopped` (F3) is a note of what already ended: nothing to act on,
 * and still true once the run is over.
 *
 * #171: background work the app's last restart ended (the kept Claude process
 * went away with the app) is the newest thing true of a finished run, so it is
 * said in place of whatever its telemetry last said (`released` included).
 */
export function buildCodevalancheStudioBackgroundWorkRow(input: {
  readonly backgroundWork: CodevalancheHarnessBackgroundWork | null | undefined
  /** False once the run is terminal: a finished run has nothing to hold, so only `released` still shows. */
  readonly runActive: boolean
  /** False when there is no project to preview — an action that cannot run is not offered. */
  readonly previewAvailable: boolean
  /** #171: background work of this run that ended with the app's last process (claudeCliParkedWorkLedger.ts), or null. */
  readonly droppedWork?: { readonly taskCount: number; readonly reason?: string; readonly closureConfirmed?: boolean; readonly closureAssumed?: boolean; readonly resumed?: boolean } | null
}): CodevalancheStudioBackgroundWorkRow | null {
  const dropped = input.droppedWork
  if (dropped && dropped.taskCount > 0 && !input.runActive) {
    const [label, hint] = DROPPED_WORK_WORDS[(!dropped.reason ? "process_ended" : Object.hasOwn(DROPPED_WORK_WORDS, dropped.reason) ? dropped.reason : "other") as keyof typeof DROPPED_WORK_WORDS]
    return {
      state: "stopped", tone: "warning", label: studioT(label, { count: String(dropped.taskCount) }),
      // S37-05: an assumed close (the earlier app's process went away) was never asked for, so it is
      // not said to be; it most likely stopped with the app and may still run.
      ...(dropped.closureAssumed === true ? { closure: studioT("studio.core.agentBackgroundWorkEndedWithAppAssumed") }
        : dropped.closureConfirmed === false ? { closure: studioT("studio.core.agentBackgroundWorkStoppedUnconfirmed") } : {}),
      // "Reia singură" (Maintainer, 16 Nov 2026): after a restart the app told the agent and it goes on by itself.
      hint: studioT(dropped.resumed === true && label === "studio.core.agentBackgroundWorkStoppedByRestart" ? "studio.core.agentBackgroundWorkStoppedHintResumed" : hint), actions: [],
    }
  }
  const work = input.backgroundWork
  if (!work || work.state === "foreground_command_ended") return null
  // BUGURI-LIVE-20261009 #2: "a command holds the turn" / "waiting on
  // background work" are claims about a LIVE run. Once the run has ended they
  // are stale, and the row read as if the turn were still held.
  const note = work.state === "released" || work.state === "stopped"
  if (!note && !input.runActive) return null
  const label = describeState(work)
  if (note) {
    return { state: work.state, label, actions: [] }
  }
  const actions: CodevalancheStudioBackgroundWorkAction[] = []
  if (input.previewAvailable) {
    actions.push({
      kind: "move_to_preview",
      label: studioT("studio.core.agentBackgroundWorkMoveToPreview"),
      // Starting the product's preview goes through the preview start approval
      // it has always gone through; a second question here would be theatre.
      confirmation: null,
    })
  }
  return { state: work.state, label, actions }
}
