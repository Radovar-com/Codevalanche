/**
 * WHETHER A SETTINGS OBSERVATION MAY KEEP RUNNING (plan 4D.1 / 4D.3, hardened
 * by P2).
 *
 * The whole content of the rule is a PRECEDENCE, so it is one pure function
 * rather than a condition copied into each section's effect:
 *
 *   work in flight  >  the section is visible  >  stop
 *
 * A download or an install outranks visibility for the same reason the voice
 * engine's residency policy puts work above its clock: the user is watching a
 * progress bar, and the job belongs to the job SERVICE, not to a tab. Hiding the
 * tab took away the observer, not the work.
 *
 * With neither, there is no consumer — and an observation with no consumer is
 * the defect P2 measured: `CodevalancheDesktopUpdateDownloadCard` armed a
 * self-rescheduling 5 s poll on mount, with `[]` dependencies and no visibility
 * read at all, so one visit to the Updates tab left it polling for the life of
 * the dialog no matter which tab the user moved to.
 *
 * It returns a REASON rather than a bare boolean because "still polling" and
 * "still polling because something is downloading" are different facts about
 * the process, and a test that could not tell them apart would pass on a gate
 * that never closes.
 *
 * THIS FILE IS `.ts`, NOT `.tsx`, ON PURPOSE: the node test runner strips types
 * from `.ts` and refuses `.tsx`, so a rule that belongs in a test has to live
 * where a test can import it. The React context it pairs with stays in
 * `codevalancheDesktopSettingsSectionActivity.tsx`.
 */

export type CodevalancheDesktopSettingsObservationDecision = {
  readonly observe: boolean
  readonly reason: "work_in_flight" | "section_visible" | "no_consumer"
}

export function decideCodevalancheDesktopSettingsObservation(input: {
  readonly sectionActive: boolean
  readonly workInFlight: boolean
}): CodevalancheDesktopSettingsObservationDecision {
  if (input.workInFlight) return { observe: true, reason: "work_in_flight" }
  if (input.sectionActive) return { observe: true, reason: "section_visible" }
  return { observe: false, reason: "no_consumer" }
}
