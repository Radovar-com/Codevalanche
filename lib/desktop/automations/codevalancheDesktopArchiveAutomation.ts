/**
 * The archive plan as the engine sends it, and what the Studio does with it.
 *
 * The engine alone decides what a sweep may touch and names the reason for every
 * conversation it refused (`archive/sweep.rs`): activity is what was persisted,
 * never `updatedAt`. Here a plan is only shown, confirmed and summed up.
 */

/**
 * Ordered most-specific first, and the ORDER IS THE CONTRACT: a pinned
 * conversation with an active run reports `active_run`, because that is the
 * reason that would still hold after the user unpinned it.
 */
type CodevalancheArchiveSkipReason =
  | "already_archived"
  | "deleted"
  | "active_run"
  | "pending_decision"
  | "queued_prompts"
  | "unread"
  | "pinned"
  | "automation_owned"
  | "not_inactive_long_enough"

type CodevalancheArchiveSkip = {
  readonly workspaceId: string
  readonly conversationId: string
  readonly title: string
  readonly reason: CodevalancheArchiveSkipReason
}

export type CodevalancheArchiveSweepEntry = {
  readonly workspaceId: string
  readonly workspaceName: string
  readonly workspaceRootDir: string
  readonly conversationId: string
  readonly title: string
  readonly projectless: boolean
  /** The instant the inactivity clock was read from. */
  readonly lastActivityAt: string
  readonly inactiveDays: number
  /** Fence: apply refuses if the row moved since the plan was built. */
  readonly expectedUpdatedAt: string
}

export type CodevalancheArchiveSweepPlan = {
  readonly evaluatedAt: string
  readonly thresholdDays: number
  readonly eligible: readonly CodevalancheArchiveSweepEntry[]
  readonly skipped: readonly CodevalancheArchiveSkip[]
  /** The exact number a first-enable confirmation must show. */
  readonly eligibleCount: number
}

// ---------------------------------------------------------------------------
// First enable: the count, and the confirmation
// ---------------------------------------------------------------------------

/**
 * What the user must approve before the FIRST sweep ever runs.
 *
 * `requiresConfirmation` is true whenever there is anything to archive, and the
 * count is the exact number of rows in the plan — not an estimate, not "about",
 * and not a number computed from a different query than the one that will run.
 * The caller passes the very plan it will apply, so the number cannot drift
 * between the sentence and the action.
 *
 * A first enable with nothing eligible still returns a value rather than null:
 * "0 conversations are older than 7 days, so nothing will be archived now" is
 * information, and silently skipping the dialog would leave the user unsure the
 * setting took effect at all.
 */
export type CodevalancheArchiveFirstEnableConfirmation = {
  readonly requiresConfirmation: boolean
  readonly eligibleCount: number
  readonly thresholdDays: number
  readonly projectCount: number
  readonly plan: CodevalancheArchiveSweepPlan
}

export function buildCodevalancheArchiveFirstEnableConfirmation(
  plan: CodevalancheArchiveSweepPlan,
): CodevalancheArchiveFirstEnableConfirmation {
  return {
    requiresConfirmation: plan.eligibleCount > 0,
    eligibleCount: plan.eligibleCount,
    thresholdDays: plan.thresholdDays,
    projectCount: new Set(plan.eligible.map((entry) => entry.workspaceId)).size,
    plan,
  }
}

/** A first-run count is only actionable when every workspace was evaluated. */
export function canConfirmCodevalancheArchiveFirstEnable(input: {
  readonly plan: CodevalancheArchiveSweepPlan
  readonly unevaluatedWorkspaceIds: readonly string[]
}): boolean {
  return input.unevaluatedWorkspaceIds.length === 0
}

// ---------------------------------------------------------------------------
// Applying, and the reversible summary a later sweep shows
// ---------------------------------------------------------------------------

export type CodevalancheArchiveSweepOutcome = {
  readonly entry: CodevalancheArchiveSweepEntry
  readonly ok: boolean
  /** Present only when `ok` is false. Never a stack trace. */
  readonly error?: string
}

/**
 * Everything needed to put a sweep back, exactly.
 *
 * `undo` names the rows that were archived, by workspace and conversation id, so
 * unarchiving is the same flag flip in reverse against the same rows. There is
 * no "restore to" in it, because nothing moved.
 */
export type CodevalancheArchiveSweepSummary = {
  readonly archivedCount: number
  readonly failedCount: number
  readonly thresholdDays: number
  readonly projectCount: number
  readonly reversible: boolean
  readonly undo: readonly { readonly workspaceId: string; readonly conversationId: string }[]
  readonly failures: readonly { readonly conversationId: string; readonly title: string; readonly error: string }[]
}

export function summarizeCodevalancheArchiveSweep(input: {
  readonly plan: CodevalancheArchiveSweepPlan
  readonly outcomes: readonly CodevalancheArchiveSweepOutcome[]
}): CodevalancheArchiveSweepSummary {
  const archived = input.outcomes.filter((outcome) => outcome.ok)
  const failed = input.outcomes.filter((outcome) => !outcome.ok)
  return {
    archivedCount: archived.length,
    failedCount: failed.length,
    thresholdDays: input.plan.thresholdDays,
    projectCount: new Set(archived.map((outcome) => outcome.entry.workspaceId)).size,
    // Reversible whenever anything moved: unarchive is a flag flip on rows whose
    // bytes were never touched, so there is no partial-failure case in which the
    // archived rows cannot be put back.
    reversible: archived.length > 0,
    undo: archived.map((outcome) => ({
      workspaceId: outcome.entry.workspaceId,
      conversationId: outcome.entry.conversationId,
    })),
    failures: failed.map((outcome) => ({
      conversationId: outcome.entry.conversationId,
      title: outcome.entry.title,
      error: outcome.error ?? "unknown",
    })),
  }
}

// ---------------------------------------------------------------------------
// The sentence on the row
// ---------------------------------------------------------------------------

/**
 * A locale key plus its values — never an assembled English sentence.
 *
 * The archive reason is rendered next to a timestamp on a screen a user reads
 * when they are trying to work out where something went, so it goes through the
 * bundle like every other string. Returning `{ key, values }` keeps the decision
 * ("this row was archived automatically after N inactive days") here, in tested
 * code, and the wording in `lib/localization/texts/`.
 */
export type CodevalancheArchiveReasonMessage = {
  readonly key: string
  readonly values: Readonly<Record<string, string | number>>
}

export function describeCodevalancheArchiveReasonMessage(record: {
  readonly reason: "manual" | "auto_inactive"
  readonly inactiveDays: number | null
} | null): CodevalancheArchiveReasonMessage {
  if (!record) return { key: "archive.reason.unrecorded", values: {} }
  if (record.reason === "auto_inactive" && record.inactiveDays !== null) {
    return { key: "archive.reason.autoInactive", values: { count: record.inactiveDays } }
  }
  // An auto row that lost its threshold is still an auto row; saying "you
  // archived this" would be a lie in the one direction the user would act on.
  if (record.reason === "auto_inactive") return { key: "archive.reason.autoInactiveUnknownDays", values: {} }
  return { key: "archive.reason.manual", values: {} }
}
