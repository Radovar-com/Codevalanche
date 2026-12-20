/**
 * The persisted onboarding record: where the user stopped, what they finished,
 * what they chose to skip — and nothing about whether any of it still holds.
 *
 * THE ONE RULE THIS FILE EXISTS TO ENFORCE. A completed step here means "the
 * user walked past this slide", NOT "this is configured". Those are different
 * claims and conflating them is exactly how a setup flow ends up showing a
 * green tick beside a provider that was signed out three weeks ago. Live
 * configuration state is re-observed every time it is displayed, by
 * `codevalancheOnboardingChecks.ts`. This record is navigation history only, which
 * is why nothing in it is ever read to decide whether a check passes.
 *
 * WHY IT IS VERSIONED, AND WHAT THE VERSION BUYS. The step vocabulary will
 * change: steps get split, merged, reordered. A stored `currentStepId` from a
 * future build is not a resume point this build can honour, and a stored
 * `completedStepIds` from that build describes steps this build cannot name. So
 * a foreign version is stripped down to the one fact that survives any schema:
 * SOMEBODY ALREADY WALKED THIS. That single bit is what stops an upgrade from
 * greeting a two-year user with a welcome slide, and it is deliberately the
 * only thing carried across a version boundary.
 *
 * No clock is read here. Every mutation takes the instant from its caller, so
 * the record is a pure function of its inputs and a test never has to freeze
 * time to assert on it.
 */

import {
  CODEVALANCHE_ONBOARDING_SLIDE_IDS,
  isCodevalancheOnboardingSlideId,
  type CodevalancheOnboardingSlideId,
} from "./codevalancheOnboardingSteps.ts"

/**
 * Version 3. The slide vocabulary changed from nine steps to three (v2) and
 * then to the six decisions (v3: welcome, models, verify, project, grants,
 * task), so a v1 or v2 record names slides this build does not have. The bump
 * is the mechanism that makes that harmless: a foreign version keeps the one
 * fact that survives any schema - SOMEBODY ALREADY WALKED THIS - and discards
 * the step state, so nobody is re-onboarded and nobody resumes into a slide
 * that no longer exists.
 */
export const CODEVALANCHE_ONBOARDING_PROGRESS_VERSION = 3

export type CodevalancheOnboardingStatus =
  /** Written, never opened. The only state that still earns a first run. */
  | "not_started"
  /** Opened and left. Resume returns to `currentStepId`. */
  | "in_progress"
  /** Walked to the end and finished deliberately. */
  | "completed"
  /** Closed before the end. Not a failure, and never re-offered unprompted. */
  | "dismissed"

const CODEVALANCHE_ONBOARDING_STATUSES: readonly CodevalancheOnboardingStatus[] = [
  "not_started",
  "in_progress",
  "completed",
  "dismissed",
]

export type CodevalancheOnboardingProgress = {
  readonly version: number
  readonly status: CodevalancheOnboardingStatus
  /** Where Resume later returns to. Always a step id this build knows. */
  readonly currentStepId: CodevalancheOnboardingSlideId
  /** Steps the user has opened, in first-visit order. Drives "seen" affordances. */
  readonly visitedStepIds: readonly CodevalancheOnboardingSlideId[]
  /** Steps the user pressed Continue on. Never evidence that anything works. */
  readonly completedStepIds: readonly CodevalancheOnboardingSlideId[]
  /** Steps the user pressed Skip on. Surfaced verbatim in the summary. */
  readonly skippedStepIds: readonly CodevalancheOnboardingSlideId[]
  /** When the walk began. Null until the first step is opened. */
  readonly startedAt: string | null
  readonly updatedAt: string | null
  /** Set only by an explicit finish. A dismissal leaves it null on purpose. */
  readonly completedAt: string | null
  /**
   * The schema version of the record this one was read from, when that version
   * was not this build's. Non-null means the step state was discarded and only
   * "already walked" survived.
   */
  readonly migratedFromVersion: number | null
}

export function createCodevalancheOnboardingProgress(now: string | null = null): CodevalancheOnboardingProgress {
  return {
    version: CODEVALANCHE_ONBOARDING_PROGRESS_VERSION,
    status: "not_started",
    currentStepId: CODEVALANCHE_ONBOARDING_SLIDE_IDS[0],
    visitedStepIds: [],
    completedStepIds: [],
    skippedStepIds: [],
    startedAt: null,
    updatedAt: normalizeInstant(now),
    completedAt: null,
    migratedFromVersion: null,
  }
}

/**
 * Total: any input at all produces a record this build can navigate.
 *
 * The three ways a stored record can be wrong, and what each costs:
 *
 *  - **Not an object.** A settings file hand-edited into nonsense. Cost of
 *    guessing: a crash on first render. Answer: a fresh record.
 *  - **Known version, unknown members.** A step this build removed. Cost of
 *    keeping it: a `currentStepId` that resolves to no slide. Answer: drop the
 *    unknown ids, keep everything that still resolves.
 *  - **Unknown version.** A record from a build with a different step
 *    vocabulary. Cost of trusting it: navigating into a step map that no longer
 *    matches. Answer: keep only the fact that a walk happened.
 */
export function normalizeCodevalancheOnboardingProgress(value: unknown): CodevalancheOnboardingProgress {
  if (!isRecord(value)) return createCodevalancheOnboardingProgress()

  const rawVersion = typeof value.version === "number" && Number.isFinite(value.version)
    ? value.version
    : null
  const status = normalizeStatus(value.status)

  if (rawVersion !== CODEVALANCHE_ONBOARDING_PROGRESS_VERSION) {
    // A foreign record. Everything that describes STEPS is discarded, because
    // this build cannot know what those step ids meant. A foreign in-progress
    // walk is set aside: it proves prior use but cannot safely auto-resume.
    return {
      ...createCodevalancheOnboardingProgress(),
      status: status === "in_progress" || (status === "not_started" && rawVersion !== null) ? "dismissed" : status,
      migratedFromVersion: rawVersion,
      updatedAt: normalizeInstant(value.updatedAt),
    }
  }

  const completedStepIds = normalizeStepIds(value.completedStepIds)
  // A step recorded as both is a record written by two paths racing. Skip is
  // the weaker claim, so completion wins the tie and the duplicate disappears
  // rather than being rendered twice with opposite marks.
  const skippedStepIds = normalizeStepIds(value.skippedStepIds)
    .filter((id) => !completedStepIds.includes(id))

  return {
    version: CODEVALANCHE_ONBOARDING_PROGRESS_VERSION,
    status,
    currentStepId: isCodevalancheOnboardingSlideId(value.currentStepId)
      ? value.currentStepId
      : CODEVALANCHE_ONBOARDING_SLIDE_IDS[0],
    visitedStepIds: normalizeStepIds(value.visitedStepIds),
    completedStepIds,
    skippedStepIds,
    startedAt: normalizeInstant(value.startedAt),
    updatedAt: normalizeInstant(value.updatedAt),
    completedAt: normalizeInstant(value.completedAt),
    // A record this build migrated keeps saying so on every later read;
    // dropping the mark made the second save differ from the first.
    migratedFromVersion: typeof value.migratedFromVersion === "number" && Number.isFinite(value.migratedFromVersion)
      ? value.migratedFromVersion
      : null,
  }
}

/**
 * Whether this record's step state may drive navigation.
 *
 * False for a record carried across a version boundary: it still proves the
 * user was onboarded, but its `currentStepId` is a word from another
 * vocabulary and resuming into it would be a guess.
 */
export function isCodevalancheOnboardingProgressNavigable(progress: CodevalancheOnboardingProgress): boolean {
  return progress.migratedFromVersion === null
    && progress.version === CODEVALANCHE_ONBOARDING_PROGRESS_VERSION
}

/**
 * Has anyone ever opened this flow on this install?
 *
 * The single question that survives every schema change, and the one the
 * first-run decision is built on. Deliberately true for a dismissal: closing
 * the setup IS an answer, and re-asking would make the close button a lie.
 */
export function hasCodevalancheOnboardingBeenWalked(progress: CodevalancheOnboardingProgress): boolean {
  return progress.status !== "not_started"
}

export function recordCodevalancheOnboardingStepVisited(
  progress: CodevalancheOnboardingProgress,
  stepId: CodevalancheOnboardingSlideId,
  now: string,
): CodevalancheOnboardingProgress {
  return {
    ...progress,
    status: progress.status === "not_started" ? "in_progress" : progress.status,
    currentStepId: stepId,
    visitedStepIds: progress.visitedStepIds.includes(stepId)
      ? progress.visitedStepIds
      : [...progress.visitedStepIds, stepId],
    // Set once. `startedAt` is when the walk began; re-stamping it on every
    // slide would turn "started 20 minutes ago" into "started just now" and
    // make the field useless for the only thing it is for.
    startedAt: progress.startedAt ?? normalizeInstant(now),
    updatedAt: normalizeInstant(now),
  }
}

export function recordCodevalancheOnboardingStepCompleted(
  progress: CodevalancheOnboardingProgress,
  stepId: CodevalancheOnboardingSlideId,
  now: string,
): CodevalancheOnboardingProgress {
  return {
    ...progress,
    status: progress.status === "not_started" ? "in_progress" : progress.status,
    completedStepIds: progress.completedStepIds.includes(stepId)
      ? progress.completedStepIds
      : [...progress.completedStepIds, stepId],
    skippedStepIds: progress.skippedStepIds.filter((id) => id !== stepId),
    startedAt: progress.startedAt ?? normalizeInstant(now),
    updatedAt: normalizeInstant(now),
  }
}

export function recordCodevalancheOnboardingStepSkipped(
  progress: CodevalancheOnboardingProgress,
  stepId: CodevalancheOnboardingSlideId,
  now: string,
): CodevalancheOnboardingProgress {
  return {
    ...progress,
    status: progress.status === "not_started" ? "in_progress" : progress.status,
    skippedStepIds: progress.skippedStepIds.includes(stepId)
      ? progress.skippedStepIds
      : [...progress.skippedStepIds, stepId],
    completedStepIds: progress.completedStepIds.filter((id) => id !== stepId),
    startedAt: progress.startedAt ?? normalizeInstant(now),
    updatedAt: normalizeInstant(now),
  }
}

export function recordCodevalancheOnboardingFinished(
  progress: CodevalancheOnboardingProgress,
  now: string,
): CodevalancheOnboardingProgress {
  return {
    ...progress,
    status: "completed",
    completedAt: normalizeInstant(now),
    updatedAt: normalizeInstant(now),
  }
}

/**
 * Closed before the end. `completedAt` stays null and `currentStepId` stays
 * put, so Resume later means what it says instead of quietly restarting.
 */
export function recordCodevalancheOnboardingDismissed(
  progress: CodevalancheOnboardingProgress,
  now: string,
): CodevalancheOnboardingProgress {
  return {
    ...progress,
    status: "dismissed",
    updatedAt: normalizeInstant(now),
  }
}

/**
 * Rerun from Settings. A reset is a genuinely fresh walk — it must not leave
 * ticks from the previous one lying around, because those ticks would render
 * next to steps the user has not looked at in this pass.
 */
export function resetCodevalancheOnboardingProgress(
  _progress: CodevalancheOnboardingProgress,
  now: string,
): CodevalancheOnboardingProgress {
  return createCodevalancheOnboardingProgress(now)
}

function normalizeStatus(value: unknown): CodevalancheOnboardingStatus {
  return typeof value === "string" && (CODEVALANCHE_ONBOARDING_STATUSES as readonly string[]).includes(value)
    ? value as CodevalancheOnboardingStatus
    : "not_started"
}

/** Known ids only, de-duplicated, first-occurrence order preserved. */
function normalizeStepIds(value: unknown): readonly CodevalancheOnboardingSlideId[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<CodevalancheOnboardingSlideId>()
  for (const entry of value) {
    if (isCodevalancheOnboardingSlideId(entry)) seen.add(entry)
  }
  return [...seen]
}

/**
 * An instant or nothing. A stored "yesterday" or a unix number is not an
 * instant this record can render or compare, and storing it anyway means every
 * later reader has to re-decide what it meant.
 */
function normalizeInstant(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  if (!trimmed) return null
  const parsed = Date.parse(trimmed)
  if (!Number.isFinite(parsed)) return null
  return new Date(parsed).toISOString() === trimmed ? trimmed : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
