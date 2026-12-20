/**
 * Navigation across the six slides: what Back, Continue, Skip, Resume later and
 * Finish each do, and what they refuse to do.
 *
 * WHY REFUSALS ARE VALUES, NOT NO-OPS. `advance` returns `{ progress, refused }`
 * rather than silently returning the input. A jump to a slide this build does
 * not have and a jump that did nothing because of a bug are the same picture
 * from the outside; naming the refusal means the view can say why instead of
 * leaving the user pressing a button that appears broken.
 *
 * WHY THE VIEW MODEL IS BUILT HERE. `buildCodevalancheOnboardingView` returns
 * everything a slide needs — the slide, its position, which controls are live,
 * the label KEYS for the buttons, the percentage, and the live checks for THIS
 * slide. The React component makes no decisions, which is what lets the whole
 * flow be tested without a DOM.
 *
 * SKIP IS ALWAYS LIVE. Every slide can be skipped, and a skip on the last slide
 * finishes the walk with that slide recorded as skipped: the alternative — a
 * skip that clamps at the end and leaves the walk `in_progress` — reopens the
 * overlay on the next launch, which is exactly the ambush the launch decision
 * exists to prevent.
 *
 * THE PERCENTAGE IS "SLIDES BEHIND YOU", not "checks satisfied". A user who
 * skipped a slide has still walked past it, and a bar that went backwards when
 * they skipped would be measuring the wrong thing. It reaches 100 only on an
 * explicit finish.
 */

import type { CodevalancheStudioLocaleKey } from "../../localization/codevalancheStudioLocaleKeys.ts"
import {
  resolveCodevalancheOnboardingCheck,
  type CodevalancheOnboardingCheck,
} from "./codevalancheOnboardingChecks.ts"
import type { CodevalancheOnboardingEvidence } from "./codevalancheOnboardingEvidence.ts"
import {
  isCodevalancheOnboardingProgressNavigable,
  recordCodevalancheOnboardingDismissed,
  recordCodevalancheOnboardingFinished,
  recordCodevalancheOnboardingStepCompleted,
  recordCodevalancheOnboardingStepSkipped,
  recordCodevalancheOnboardingStepVisited,
  resetCodevalancheOnboardingProgress,
  type CodevalancheOnboardingProgress,
} from "./codevalancheOnboardingProgress.ts"
import {
  CODEVALANCHE_ONBOARDING_SLIDES,
  CODEVALANCHE_ONBOARDING_SLIDE_IDS,
  canSkipCodevalancheOnboardingSlide,
  getCodevalancheOnboardingSlide,
  type CodevalancheOnboardingSlide,
  type CodevalancheOnboardingSlideId,
} from "./codevalancheOnboardingSteps.ts"

type CodevalancheOnboardingAction =
  | "continue"
  | "back"
  | "skip"
  | "resume_later"
  | "finish"
  | "jump"

type CodevalancheOnboardingRefusal =
  | "step_not_skippable"
  | "not_on_last_step"
  | "no_target"
  | "unknown_target"

export type CodevalancheOnboardingAdvanceInput = {
  readonly progress: CodevalancheOnboardingProgress
  readonly action: CodevalancheOnboardingAction
  readonly now: string
  /** Required by `jump`, ignored by everything else. */
  readonly targetSlideId?: CodevalancheOnboardingSlideId
}

export type CodevalancheOnboardingAdvanceResult = {
  readonly progress: CodevalancheOnboardingProgress
  /** Null when the action was taken. Named when it was not, and why. */
  readonly refused: CodevalancheOnboardingRefusal | null
}

export type CodevalancheOnboardingRailEntry = {
  readonly slideId: CodevalancheOnboardingSlideId
  /** Developer-facing name; the rail shows the translation of `railKey`. */
  readonly title: string
  readonly railKey: CodevalancheOnboardingSlide["railKey"]
  readonly position: number
  readonly isCurrent: boolean
  readonly isVisited: boolean
  readonly isCompleted: boolean
  readonly isSkipped: boolean
}

export type CodevalancheOnboardingView = {
  readonly slide: CodevalancheOnboardingSlide
  /** 1-based place in the walk. */
  readonly position: number
  readonly total: number
  readonly percentComplete: number
  readonly canGoBack: boolean
  readonly canSkip: boolean
  readonly isFirst: boolean
  readonly isLast: boolean
  /** Localization key of the primary button. */
  readonly primaryLabelKey: CodevalancheOnboardingPrimaryLabelKey
  /** Localization key of the skip control. */
  readonly skipLabelKey: CodevalancheStudioLocaleKey
  /** The live checks this slide carries, in slide order. */
  readonly checks: readonly CodevalancheOnboardingCheck[]
  readonly rail: readonly CodevalancheOnboardingRailEntry[]
}

/**
 * Every label the primary button can ever carry, as localization keys, in no
 * particular order — the footer measures them, it does not rank them.
 *
 * It is a LIST rather than two keys at the call site because the footer
 * reserves the width of the widest of them on every step. The primary button
 * is right-aligned, so a label that is 25px wider moves its left edge and
 * therefore its centre — measured at 1920x1080, Continue sat at x=1056.52 on
 * the first two slides and "Start building" at x=1031.69 on the third, which
 * is a pointer resting on the button on step 2 and missing it on step 3.
 *
 * Reserving from this list rather than from a tuned `min-width` is what keeps
 * that true when a translation is longer than both: the button is always as
 * wide as the widest label the walk can produce, in whatever locale it is
 * produced in.
 */
export const CODEVALANCHE_ONBOARDING_PRIMARY_LABEL_KEYS = [
  "studio.onboarding.continue",
  "studio.onboarding.finish",
] as const satisfies readonly CodevalancheStudioLocaleKey[]

type CodevalancheOnboardingPrimaryLabelKey = (typeof CODEVALANCHE_ONBOARDING_PRIMARY_LABEL_KEYS)[number]

const CODEVALANCHE_ONBOARDING_SKIP_LABEL_KEY = "studio.onboarding.skip" as const satisfies CodevalancheStudioLocaleKey

export function canSkipCodevalancheOnboardingStep(slideId: CodevalancheOnboardingSlideId): boolean {
  return canSkipCodevalancheOnboardingSlide(slideId)
}

/**
 * Where Resume later returns to.
 *
 * A record from a foreign schema version names a slide this build may not have,
 * so resuming into it would be a guess dressed as a memory. The honest answer
 * is the start of the walk.
 */
export function resolveCodevalancheOnboardingResumeStepId(
  progress: CodevalancheOnboardingProgress,
): CodevalancheOnboardingSlideId {
  if (!isCodevalancheOnboardingProgressNavigable(progress)) return CODEVALANCHE_ONBOARDING_SLIDE_IDS[0]
  return progress.currentStepId
}

/**
 * The record the walk starts from when it opens, and whether to write it now.
 *
 * WHY OPENING WRITES (R3 F1, 25 Sep 2026). The record used to stay
 * `not_started` until a button was pressed. Anyone who closed the app — or
 * whose app crashed — on the first slide came back to an install that looked
 * used (it had a Tasks space and, by then, a settings file) and a record that
 * said nobody had walked, so the walk never appeared again. A walk that has
 * been SHOWN is in progress, and `in_progress` is the one status the launch
 * decision resumes. Only a genuinely first opening writes: reopening a walk
 * the user finished or set aside changes nothing on disk until they move.
 *
 * `requestedSlideId` is where an explicit door asked to land (the composer's
 * "Connect an AI", the sidebar's "Finish setup"): the Models slide rather than
 * wherever the walk last stopped.
 */
export function beginCodevalancheOnboardingWalk(input: {
  readonly progress: CodevalancheOnboardingProgress
  readonly now: string
  readonly requestedSlideId?: CodevalancheOnboardingSlideId | null
}): { readonly progress: CodevalancheOnboardingProgress; readonly persist: boolean } {
  const firstOpening = input.progress.status === "not_started"
  // A COMPLETED walk reopened starts over from the first slide (measured on
  // 0.2.7006: every move of a completed record closed the walk at once).
  const base = input.progress.status === "completed"
    ? resetCodevalancheOnboardingProgress(input.progress, input.now)
    : input.progress
  const requested = input.requestedSlideId && CODEVALANCHE_ONBOARDING_SLIDE_IDS.includes(input.requestedSlideId)
    ? input.requestedSlideId
    : null
  if (requested) {
    return {
      progress: recordCodevalancheOnboardingStepVisited(base, requested, input.now),
      persist: firstOpening,
    }
  }
  if (firstOpening) {
    return {
      progress: recordCodevalancheOnboardingStepVisited(base, resolveCodevalancheOnboardingResumeStepId(base), input.now),
      persist: true,
    }
  }
  return { progress: base, persist: false }
}

export function advanceCodevalancheOnboarding(
  input: CodevalancheOnboardingAdvanceInput,
): CodevalancheOnboardingAdvanceResult {
  const currentIndex = indexOfSlide(input.progress.currentStepId)
  const currentSlideId = CODEVALANCHE_ONBOARDING_SLIDE_IDS[currentIndex]
  const lastIndex = CODEVALANCHE_ONBOARDING_SLIDE_IDS.length - 1

  switch (input.action) {
    case "continue": {
      const completed = recordCodevalancheOnboardingStepCompleted(input.progress, currentSlideId, input.now)
      // On the last slide the primary button IS the finish. Clamping instead
      // would leave the walk permanently in_progress and re-open it on the
      // next launch, which is exactly the ambush the launch decision exists
      // to prevent.
      if (currentIndex === lastIndex) {
        return { progress: recordCodevalancheOnboardingFinished(completed, input.now), refused: null }
      }
      return {
        progress: recordCodevalancheOnboardingStepVisited(
          completed,
          CODEVALANCHE_ONBOARDING_SLIDE_IDS[currentIndex + 1],
          input.now,
        ),
        refused: null,
      }
    }
    case "back": {
      return {
        progress: recordCodevalancheOnboardingStepVisited(
          input.progress,
          CODEVALANCHE_ONBOARDING_SLIDE_IDS[Math.max(currentIndex - 1, 0)],
          input.now,
        ),
        refused: null,
      }
    }
    case "skip": {
      if (!canSkipCodevalancheOnboardingSlide(currentSlideId)) {
        return { progress: input.progress, refused: "step_not_skippable" }
      }
      const skipped = recordCodevalancheOnboardingStepSkipped(input.progress, currentSlideId, input.now)
      // A skip on the last slide leaves the walk. The slide stays recorded as
      // skipped — the checklist still owes the user its row — but the walk is
      // finished, not parked.
      if (currentIndex === lastIndex) {
        return { progress: recordCodevalancheOnboardingFinished(skipped, input.now), refused: null }
      }
      return {
        progress: recordCodevalancheOnboardingStepVisited(
          skipped,
          CODEVALANCHE_ONBOARDING_SLIDE_IDS[currentIndex + 1],
          input.now,
        ),
        refused: null,
      }
    }
    case "resume_later":
      // Deliberately does NOT record the current slide as completed or skipped.
      // Leaving is neither, and the summary must not later claim the user
      // answered something they walked out of.
      return { progress: recordCodevalancheOnboardingDismissed(input.progress, input.now), refused: null }
    case "finish": {
      if (currentIndex !== lastIndex) {
        return { progress: input.progress, refused: "not_on_last_step" }
      }
      return {
        progress: recordCodevalancheOnboardingFinished(
          recordCodevalancheOnboardingStepCompleted(input.progress, currentSlideId, input.now),
          input.now,
        ),
        refused: null,
      }
    }
    case "jump": {
      if (!input.targetSlideId) return { progress: input.progress, refused: "no_target" }
      if (CODEVALANCHE_ONBOARDING_SLIDE_IDS.indexOf(input.targetSlideId) < 0) {
        return { progress: input.progress, refused: "unknown_target" }
      }
      return {
        progress: recordCodevalancheOnboardingStepVisited(input.progress, input.targetSlideId, input.now),
        refused: null,
      }
    }
    default:
      return { progress: input.progress, refused: "no_target" }
  }
}

export function buildCodevalancheOnboardingView(input: {
  readonly progress: CodevalancheOnboardingProgress
  readonly evidence: CodevalancheOnboardingEvidence
}): CodevalancheOnboardingView {
  const slideId = resolveCodevalancheOnboardingResumeStepId(input.progress)
  const index = indexOfSlide(slideId)
  const slide = getCodevalancheOnboardingSlide(slideId)
  const total = CODEVALANCHE_ONBOARDING_SLIDE_IDS.length
  const isLast = index === total - 1

  return {
    slide,
    position: index + 1,
    total,
    percentComplete: input.progress.status === "completed"
      ? 100
      : Math.round((index / total) * 100),
    canGoBack: index > 0,
    canSkip: slide.skippable,
    isFirst: index === 0,
    isLast,
    primaryLabelKey: isLast
      ? CODEVALANCHE_ONBOARDING_PRIMARY_LABEL_KEYS[1]
      : CODEVALANCHE_ONBOARDING_PRIMARY_LABEL_KEYS[0],
    skipLabelKey: CODEVALANCHE_ONBOARDING_SKIP_LABEL_KEY,
    checks: slide.checkIds.map((checkId) =>
      resolveCodevalancheOnboardingCheck(checkId, input.evidence, input.progress)),
    rail: CODEVALANCHE_ONBOARDING_SLIDES.map((entry, entryIndex) => ({
      slideId: entry.id,
      title: entry.title,
      railKey: entry.railKey,
      position: entryIndex + 1,
      isCurrent: entry.id === slideId,
      isVisited: input.progress.visitedStepIds.includes(entry.id),
      isCompleted: input.progress.completedStepIds.includes(entry.id),
      isSkipped: input.progress.skippedStepIds.includes(entry.id),
    })),
  }
}

function indexOfSlide(slideId: CodevalancheOnboardingSlideId): number {
  const index = CODEVALANCHE_ONBOARDING_SLIDE_IDS.indexOf(slideId)
  return index < 0 ? 0 : index
}
