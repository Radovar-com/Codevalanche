/**
 * Deciding what auto-archive may touch, and proving what it refused.
 *
 * ACTIVITY IS SOMETHING THAT WAS PERSISTED. A conversation's inactivity clock is
 * read from `lastActivityOrder`, which the workspace ledger writes only when a
 * message or a run is persisted (`workspaceConversationActivity.ts` builds it as
 * `${iso}|${phase}|${activityId}`). It is deliberately NOT read from
 * `updatedAt`, and that is the single most important line in this file:
 * `updateWorkspaceConversation` stamps `updatedAt = now` on every edit (a
 * rename, a pin), none of which is activity. Until 2026-10-07 it also stamped
 * it on the `readAt` write that happens when somebody merely OPENS a
 * conversation; opening now moves `readAt` alone. Reading `updatedAt` would let
 * edits that are not activity -- and, before that date, every glance at an old
 * thread -- silently reset the archive clock: the user would tidy their history
 * once and quietly postpone the sweep by another week, with nothing on screen to
 * explain it. `tests/codevalanche-desktop-archive-automation.test.mts` pins
 * exactly that: a conversation read, or edited, a second ago stays eligible.
 *
 * EVERY REFUSAL IS A VALUE. A candidate that is not swept comes back with the
 * reason it was not, rather than simply being absent. The sweep summary can then
 * say "12 archived, 3 skipped because a run is still going" instead of leaving
 * the user to work out why a conversation they expected to move did not.
 *
 * THE ENGINE IS PURE. It reads candidates and returns a plan. It performs no
 * archive of its own: applying the plan goes through the existing conversation
 * mutation authority, one row at a time, each carrying the `expectedUpdatedAt`
 * fence so a plan built a minute ago cannot overwrite a message written since.
 */

import type { CodevalancheAutomationThreadOwnership } from "./codevalancheDesktopAutomationVisibility.ts"
import type { CodevalancheDesktopArchiveSettings } from "../settings/index.ts"

export type CodevalancheArchiveCandidate = {
  readonly workspaceId: string
  readonly workspaceName: string
  readonly workspaceRootDir: string
  readonly conversationId: string
  readonly title: string
  readonly pinned: boolean
  readonly archived: boolean
  readonly deletedAt: string | null
  /** `${iso}|${phase}|${activityId}`, or null when nothing was ever persisted. */
  readonly lastActivityOrder: string | null
  readonly lastActivityId: string | null
  readonly readAt: string | null
  readonly createdAt: string
  /** Optimistic-concurrency fence carried into the mutation authority. */
  readonly updatedAt: string
  /** True while an agent run is in flight in this thread. */
  readonly hasActiveRun: boolean
  /** True while a question or a diff approval is waiting on the user. */
  readonly hasPendingDecision: boolean
  /** True while the thread's prompt queue holds a row: waiting, paused, or claimed by a run. */
  readonly hasQueuedPrompts: boolean
  /** Whether an automation, or a person, owns this thread. */
  readonly ownership: CodevalancheAutomationThreadOwnership
  /** True when the thread lives in an app-managed projectless-task workspace. */
  readonly projectless: boolean
}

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

const CODEVALANCHE_ARCHIVE_DAY_MS = 24 * 60 * 60 * 1_000

/**
 * The instant this conversation last did something that was WRITTEN DOWN.
 *
 * `lastActivityOrder` first, because that field exists for exactly this purpose
 * and moves only for a persisted message or run. `createdAt` is the fallback for
 * a thread that has never carried one — a conversation somebody opened and never
 * wrote in is inactive from the moment it was made, which is the honest reading.
 * `updatedAt` is never consulted; see the module comment.
 */
function resolveCodevalancheConversationActivityAt(
  candidate: Pick<CodevalancheArchiveCandidate, "lastActivityOrder" | "createdAt">,
): string | null {
  const order = candidate.lastActivityOrder?.trim()
  if (order) {
    const iso = order.split("|")[0] ?? ""
    const parsed = Date.parse(iso)
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
  }
  const created = Date.parse(candidate.createdAt)
  return Number.isFinite(created) ? new Date(created).toISOString() : null
}

/**
 * Unread means "activity arrived and nobody has looked at it yet".
 *
 * Shared with `isWorkspaceConversationUnread`, restated here against the
 * candidate shape so the engine has no dependency on the ledger module.
 */
function isCandidateUnread(candidate: CodevalancheArchiveCandidate): boolean {
  return Boolean(candidate.lastActivityId) && candidate.readAt === null
}

function describeCodevalancheArchiveSkip(
  candidate: CodevalancheArchiveCandidate,
  input: { readonly nowMs: number; readonly thresholdDays: number },
): CodevalancheArchiveSkipReason | null {
  if (candidate.archived) return "already_archived"
  if (candidate.deletedAt) return "deleted"
  if (candidate.hasActiveRun) return "active_run"
  if (candidate.hasPendingDecision) return "pending_decision"
  // A queued prompt is a decision too: archiving hid it from the queue wakeup
  // until an unarchive started it unasked (candidate j, 10 Oct 2026).
  if (candidate.hasQueuedPrompts) return "queued_prompts"
  if (isCandidateUnread(candidate)) return "unread"
  if (candidate.pinned) return "pinned"
  // Automation and heartbeat-owned threads are the automation's record of what
  // it did. Sweeping them would edit that record on a schedule the user set for
  // their own conversations, and the run history would develop holes nobody
  // asked for. A `dedicated` thread is excluded for the opposite reason: the
  // user works in it themselves.
  if (candidate.ownership.kind !== "none") return "automation_owned"
  const lastActivityAt = resolveCodevalancheConversationActivityAt(candidate)
  if (lastActivityAt === null) return "not_inactive_long_enough"
  const idleMs = input.nowMs - Date.parse(lastActivityAt)
  if (!(idleMs >= input.thresholdDays * CODEVALANCHE_ARCHIVE_DAY_MS)) return "not_inactive_long_enough"
  return null
}

export function buildCodevalancheArchiveSweepPlan(input: {
  readonly candidates: readonly CodevalancheArchiveCandidate[]
  readonly settings: CodevalancheDesktopArchiveSettings
  readonly nowMs: number
}): CodevalancheArchiveSweepPlan {
  const evaluatedAt = new Date(input.nowMs).toISOString()
  const thresholdDays = input.settings.archiveAfterDays
  // The toggle is checked HERE and not by the caller: a plan built while
  // auto-archive is off must be empty, so that a UI which forgot to check
  // cannot present a count for a sweep the user never enabled.
  if (!input.settings.autoArchiveInactiveConversations) {
    return { evaluatedAt, thresholdDays, eligible: [], skipped: [], eligibleCount: 0 }
  }

  const eligible: CodevalancheArchiveSweepEntry[] = []
  const skipped: CodevalancheArchiveSkip[] = []
  for (const candidate of input.candidates) {
    const reason = describeCodevalancheArchiveSkip(candidate, { nowMs: input.nowMs, thresholdDays })
    if (reason !== null) {
      skipped.push({
        workspaceId: candidate.workspaceId,
        conversationId: candidate.conversationId,
        title: candidate.title,
        reason,
      })
      continue
    }
    const lastActivityAt = resolveCodevalancheConversationActivityAt(candidate)!
    eligible.push({
      workspaceId: candidate.workspaceId,
      workspaceName: candidate.workspaceName,
      workspaceRootDir: candidate.workspaceRootDir,
      conversationId: candidate.conversationId,
      title: candidate.title,
      projectless: candidate.projectless,
      lastActivityAt,
      inactiveDays: Math.floor((input.nowMs - Date.parse(lastActivityAt)) / CODEVALANCHE_ARCHIVE_DAY_MS),
      expectedUpdatedAt: candidate.updatedAt,
    })
  }
  return { evaluatedAt, thresholdDays, eligible, skipped, eligibleCount: eligible.length }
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
 * code, and the wording in `lib/localization/bundles/`.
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
