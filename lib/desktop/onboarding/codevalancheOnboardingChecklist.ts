/**
 * The two surfaces onboarding leaves behind: a compact checklist in the Studio
 * and the permanent Setup Guide in Settings.
 *
 * THEY SHOW DIFFERENT THINGS ON PURPOSE.
 *
 * The CHECKLIST is a nag, so it shows only what is unfinished and vanishes
 * completely when nothing is. A checklist that keeps a row of green ticks in
 * the corner of the Studio forever is decoration that costs screen space; one
 * that disappears the moment it is satisfied is a promise that its presence
 * means something.
 *
 * The SETUP GUIDE is a reference, so it shows every step including the
 * satisfied ones, and never hides. Someone who opens Settings looking for
 * "where did I set the permission level" needs the row to be there, and a guide
 * that hid its finished rows would be answering a question nobody asked.
 *
 * ORDERING IN THE CHECKLIST IS BY URGENCY, NOT BY STEP NUMBER. A failed read is
 * a broken thing and comes first; something waiting on the user comes next; a
 * deliberate skip is last, because it is a decision rather than a problem. Step
 * order is the tiebreak, so the list is still stable between renders.
 *
 * NEITHER SURFACE STORES ANYTHING. Both are projections of the same live checks
 * the walk uses, so a provider that signs out turns its row amber in the guide
 * without anyone re-running onboarding, and a step "completed" three weeks ago
 * whose thing has since broken does not stay green.
 */

import { translateCodevalancheSettings as settingsT } from "../../localization/codevalancheSettingsLocalization.ts"
import {
  buildCodevalancheOnboardingChecks,
  summarizeCodevalancheOnboardingChecks,
  type CodevalancheOnboardingCheck,
  type CodevalancheOnboardingCheckState,
  type CodevalancheOnboardingChecksSummary,
} from "./codevalancheOnboardingChecks.ts"
import type { CodevalancheOnboardingEvidence } from "./codevalancheOnboardingEvidence.ts"
import type { CodevalancheOnboardingProgress } from "./codevalancheOnboardingProgress.ts"
import {
  getCodevalancheOnboardingStep,
  type CodevalancheOnboardingStepId,
} from "./codevalancheOnboardingSteps.ts"

export type CodevalancheOnboardingChecklistInput = {
  readonly evidence: CodevalancheOnboardingEvidence
  readonly progress: CodevalancheOnboardingProgress
  /** The phone companion preview flag; `false` drops the phone row (see buildCodevalancheOnboardingChecks). */
  readonly phoneCompanionEnabled?: boolean
}

type CodevalancheOnboardingChecklistItem = {
  readonly stepId: CodevalancheOnboardingStepId
  readonly state: CodevalancheOnboardingCheckState
  readonly title: string
  readonly detail: string
  readonly evidenceLine: string | null
}

export type CodevalancheOnboardingChecklist = {
  /** True when there is nothing to say. The surface renders nothing at all. */
  readonly hidden: boolean
  readonly items: readonly CodevalancheOnboardingChecklistItem[]
  readonly summary: CodevalancheOnboardingChecksSummary
}

/**
 * Urgency order. `unavailable` and `satisfied` never reach the checklist —
 * there is no action behind either — so they are absent from this table rather
 * than sorted to the end.
 */
const CHECKLIST_URGENCY: Readonly<Record<string, number>> = {
  error: 0,
  attention: 1,
  checking: 2,
  skipped: 3,
}

export function buildCodevalancheOnboardingChecklist(
  input: CodevalancheOnboardingChecklistInput,
): CodevalancheOnboardingChecklist {
  const checks = buildCodevalancheOnboardingChecks(input)
  const items = checks
    .map((check, index) => ({ check, index }))
    .filter(({ check }) => check.state in CHECKLIST_URGENCY)
    .sort((left, right) => {
      const byUrgency = CHECKLIST_URGENCY[left.check.state] - CHECKLIST_URGENCY[right.check.state]
      return byUrgency !== 0 ? byUrgency : left.index - right.index
    })
    .map(({ check }) => toChecklistItem(check))

  return {
    hidden: items.length === 0,
    items,
    summary: summarizeCodevalancheOnboardingChecks(checks),
  }
}

type CodevalancheOnboardingSetupGuideRow = CodevalancheOnboardingChecklistItem & {
  /** What this step configures, so the guide reads as a reference. */
  readonly purpose: string
  readonly observedAt: string | null
  readonly retryable: boolean
  readonly diagnosticsRelevant: boolean
}

export type CodevalancheOnboardingSetupGuide = {
  readonly rows: readonly CodevalancheOnboardingSetupGuideRow[]
  readonly summary: CodevalancheOnboardingChecksSummary
  /** Reopen the walk from where it stopped. Always available. */
  readonly canRerun: boolean
  /** Throw the record away and walk it fresh. Always available. */
  readonly canReset: boolean
}

export function buildCodevalancheOnboardingSetupGuide(
  input: CodevalancheOnboardingChecklistInput,
): CodevalancheOnboardingSetupGuide {
  const checks = buildCodevalancheOnboardingChecks(input)
  return {
    // Step order, not urgency: this is a reference, and a reference whose rows
    // move around between visits is one nobody can navigate by memory.
    rows: checks.map((check) => ({
      ...toChecklistItem(check),
      purpose: getCodevalancheOnboardingStep(check.stepId).purpose,
      observedAt: check.observedAt,
      retryable: check.retryable,
      diagnosticsRelevant: check.diagnosticsRelevant,
    })),
    summary: summarizeCodevalancheOnboardingChecks(checks),
    // Both are unconditional. A guide that withheld Rerun because the walk was
    // "already complete" would be refusing the exact request someone opening
    // the Setup Guide is most likely to be making.
    canRerun: true,
    canReset: true,
  }
}

/**
 * The one-line status, counted from observations.
 *
 * Deliberately does not say "complete" or "all set": those words describe the
 * walk, and the walk is not the thing. `n of m configured` describes the
 * machine, which is what the sentence is for. When something is genuinely
 * unavailable it is named separately rather than folded into the denominator,
 * because a capability this build does not have is not a task left undone.
 */
export function describeCodevalancheOnboardingCompletion(
  summary: CodevalancheOnboardingChecksSummary,
): string {
  const parts = [`${settingsT("settings.setup.state.satisfied")}: ${summary.satisfied}/${summary.total}`]
  const counted = [
    [summary.attention, "settings.setup.state.attention"],
    [summary.skipped, "settings.setup.state.skipped"],
    [summary.unavailable, "settings.setup.state.unavailable"],
    [summary.errored, "settings.setup.state.error"],
    [summary.checking, "settings.setup.state.checking"],
  ] as const
  for (const [count, label] of counted) if (count > 0) parts.push(`${settingsT(label)}: ${count}`)
  return parts.join(" · ")
}

function toChecklistItem(check: CodevalancheOnboardingCheck): CodevalancheOnboardingChecklistItem {
  return {
    stepId: check.stepId,
    state: check.state,
    title: getCodevalancheOnboardingStep(check.stepId).title,
    detail: check.state === "satisfied" ? check.headline : check.detail,
    evidenceLine: check.evidenceLine,
  }
}
