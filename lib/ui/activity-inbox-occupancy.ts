/**
 * The contextual rule, as one function.
 *
 * THE RULE. A module may occupy space in the Activity overlay only when it is
 * ENABLED and it has real content or a real capability. Being switched on is
 * permission to appear, not a reason to.
 *
 * WHY IT IS ONE FUNCTION. Repository already followed the rule, because someone
 * wrote `settings.showEnvironmentRepository && environment?.repository` at the
 * one call site. Pull request, Editor, Recap, Pinned messages, Text markers,
 * Project instructions and Notepad did not, because nobody wrote the second half
 * of that expression there. A rule enforced by remembering to write an `&&` is
 * not a rule. This function is the only place the decision is made, every module
 * goes through it, and the evidence each one supplies is named rather than
 * implied.
 *
 * WHAT `reason` IS FOR. A module that does not appear must be explainable —
 * "you turned it off" and "it has nothing to show" are different answers and the
 * user is owed the right one. The reason is returned rather than logged so tests
 * can assert WHICH arm refused, not merely that something did.
 */

import {
  type CodevalancheActivityInboxModuleId,
} from "./activity-inbox-preferences.ts"

export type CodevalancheActivityInboxModuleEvidence = {
  /** The user's switch for this module. */
  readonly enabled: boolean
  /**
   * Whether the thing this module operates on EXISTS yet: a loaded workspace
   * environment, a readable activity context, a reachable pull-request read.
   * False while a fetch is still in flight — a module must not reserve space for
   * an answer nobody has.
   */
  readonly capable: boolean
  /** Whether it has something real to show right now. */
  readonly hasContent: boolean
}

export type CodevalancheActivityInboxModuleOccupancy = {
  readonly occupies: boolean
  readonly reason:
    | "disabled"
    | "not_capable"
    | "no_content"
    | "has_content"
    | "capability"
    | "empty_state_is_the_action"
}

export function resolveCodevalancheActivityInboxModuleOccupancy(
  moduleId: CodevalancheActivityInboxModuleId,
  evidence: CodevalancheActivityInboxModuleEvidence,
): CodevalancheActivityInboxModuleOccupancy {
  if (!evidence.enabled) return { occupies: false, reason: "disabled" }
  if (!evidence.capable) return { occupies: false, reason: "not_capable" }
  if (evidence.hasContent) return { occupies: true, reason: "has_content" }

  return { occupies: false, reason: "no_content" }
}

/** The boolean the JSX actually needs, without unpacking the reason. */
export function codevalancheActivityInboxModuleOccupies(
  moduleId: CodevalancheActivityInboxModuleId,
  evidence: CodevalancheActivityInboxModuleEvidence,
): boolean {
  return resolveCodevalancheActivityInboxModuleOccupancy(moduleId, evidence).occupies
}
