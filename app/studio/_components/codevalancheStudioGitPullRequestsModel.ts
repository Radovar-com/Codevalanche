import { gitPrListLimit } from "../../../lib/generated/contracts/workspace-routes/git-reads.ts"
import { translateCodevalancheStudio as studioT, type CodevalancheStudioLocaleKey } from "../../../lib/localization/codevalancheStudioLocalization.ts"
// Pure presentation model for the Studio pull request view. It owns no state,
// runs no process and reaches no network: the route is the only authority for
// what a pull request is. This module decides what the panel may say — and, as
// importantly, what it must refuse to say.

import type {
  CodevalanchePullRequestCheck,
  CodevalanchePullRequestCheckBucket,
  CodevalanchePullRequestCheckResults,
  CodevalanchePullRequestDetail,
  CodevalanchePullRequestSummary,
} from "@/lib/codevalanche/workspace/git/prReadModel"
import {
  codevalanchePullRequestCheckBucket,
  normalizeCodevalanchePullRequestOid,
  summarizeCodevalanchePullRequestChecks,
} from "../../../lib/codevalanche/workspace/git/prReadModel.ts"
import type { CodevalanchePullRequestFileStat } from "../../../lib/codevalanche/workspace/git/prReadModel.ts"
import { adaptCodevalanchePullRequestDiffStatEntries } from "../../../lib/codevalanche/workspace/diff-stats/diffStatAdapters.ts"
import { buildCodevalancheDiffStatsSnapshot } from "../../../lib/codevalanche/workspace/diff-stats/buildDiffStats.ts"
import type { CodevalancheDiffStatCounts, CodevalancheDiffStatsReason, CodevalancheDiffStatsSnapshot } from "../../../lib/codevalanche/workspace/diff-stats/diffStatTypes.ts"

/** The most the route lists in one read; without `limit` it stops at 30 and says nothing. */
export const CODEVALANCHE_STUDIO_PULL_REQUEST_LIST_LIMIT = gitPrListLimit

export type CodevalancheStudioPullRequestRow = {
  readonly number: number
  readonly rowKey: string
  readonly title: string
  readonly detail: string
  readonly url: string
  readonly draft: boolean
  readonly state: "open" | "closed" | "merged"
}

/**
 * The three answers this view can hold. `unavailable` exists precisely so that
 * "we could not ask" cannot be stored in the same shape as "there are none" —
 * a single nullable array would make the silent-empty-list bug expressible.
 */
export type CodevalancheStudioPullRequestsView =
  | { readonly kind: "loading"; readonly summary: string }
  | {
      readonly kind: "ready"
      readonly rows: readonly CodevalancheStudioPullRequestRow[]
      readonly summary: string
      readonly empty: boolean
      /** Said when the read came back full: there may be older ones it does not hold. */
      readonly limitNote?: string
    }
  | {
      readonly kind: "unavailable"
      readonly code: string
      readonly summary: string
      readonly action: string | null
      readonly detail: string | null
    }

export type CodevalancheStudioPullRequestsResponse =
  | { readonly ok: true; readonly pullRequests: readonly CodevalanchePullRequestSummary[]; readonly count?: number }
  | { readonly ok: false; readonly code?: string; readonly error?: string; readonly detail?: string | null }

/**
 * Codes that describe something the user can fix, and the sentence that tells
 * them how. A code absent from here still renders — as a refusal with no
 * suggested action — because an unknown failure must not fall through to the
 * ready state. Keys, not sentences (#194): the tip is the reader's language.
 */
const PULL_REQUEST_USER_ACTION: Readonly<Record<string, CodevalancheStudioLocaleKey>> = {
  provider_unauthenticated: "studio.git.pr.action.signInGh",
  provider_unavailable: "studio.git.pr.action.installGh",
  repository_not_on_forge: "studio.git.pr.action.addGithubRemote",
}

/**
 * The plain sentence for a refusal the user can fix, in their language. The
 * server's own English line ("... Run `gh auth login`, then reload pull
 * requests.") used to be drawn above the tip that said the same thing, so the
 * Changes pane gave the same instruction twice, once in English.
 */
const PULL_REQUEST_USER_SUMMARY: Readonly<Record<string, CodevalancheStudioLocaleKey>> = {
  provider_unauthenticated: "studio.git.pr.summary.signedOut",
  provider_unavailable: "studio.git.pr.summary.noGh",
  repository_not_on_forge: "studio.git.pr.summary.noRemote",
}

export function buildCodevalancheStudioPullRequestsView(input: {
  readonly response: CodevalancheStudioPullRequestsResponse | null
  readonly loading: boolean
}): CodevalancheStudioPullRequestsView {
  if (input.response === null) {
    return { kind: "loading", summary: input.loading ? studioT("studio.git.pr.reading") : studioT("studio.git.pr.notLoaded") }
  }
  if (!input.response.ok) {
    const code = input.response.code ?? "pull_request_unavailable"
    return {
      kind: "unavailable",
      code,
      summary: Object.hasOwn(PULL_REQUEST_USER_SUMMARY, code)
        ? studioT(PULL_REQUEST_USER_SUMMARY[code]!)
        : input.response.error ?? studioT("studio.git.pr.listFailed"),
      action: Object.hasOwn(PULL_REQUEST_USER_ACTION, code) ? studioT(PULL_REQUEST_USER_ACTION[code]!) : null,
      detail: input.response.detail ?? null,
    }
  }
  const rows = input.response.pullRequests.map(toPullRequestRow)
  return {
    kind: "ready",
    rows,
    empty: rows.length === 0,
    // "No open pull requests" is only ever printed on the ok path, so it can
    // only ever mean what it says.
    summary: rows.length === 0
      ? studioT("studio.git.pr.noneOpen")
      : studioT("studio.count.pullRequests", { count: rows.length }),
    ...(rows.length >= CODEVALANCHE_STUDIO_PULL_REQUEST_LIST_LIMIT ? { limitNote: studioT("studio.git.listLimit", { count: rows.length }) } : {}),
  }
}

function toPullRequestRow(summary: CodevalanchePullRequestSummary): CodevalancheStudioPullRequestRow {
  const author = summary.authorLogin ?? "unknown author"
  return {
    number: summary.number,
    rowKey: `pr:${summary.number}`,
    title: summary.title,
    url: summary.url,
    draft: summary.draft,
    state: summary.state,
    detail: `#${summary.number} · ${author} · ${summary.headRefName} → ${summary.baseRefName}`,
  }
}

export type CodevalancheStudioPullRequestChecksPill = {
  readonly label: string
  readonly tone: "passing" | "failing" | "pending" | "neutral"
}

/**
 * Preserve failing and pending verdicts. For completed checks, distinguish real
 * successes from neutral conclusions that older summaries counted as passes.
 */
export function describeCodevalancheStudioPullRequestChecks(
  detail: CodevalanchePullRequestDetail,
): CodevalancheStudioPullRequestChecksPill {
  const checks = detail.checks
  const rows: CodevalanchePullRequestCheckResults = summarizeCodevalanchePullRequestChecks(checks.checks)
  const total = Math.max(checks.total, rows.total)
  if (checks.rollup === "failing" || rows.rollup === "failing") {
    const failing = Math.max(checks.failing, rows.failing)
    return { label: studioT("studio.git.pr.checksFailing", { failing, total }), tone: "failing" }
  }
  if (checks.rollup === "pending" || rows.rollup === "pending" || checks.total !== rows.total) {
    const pending = Math.max(checks.pending, rows.pending, Math.abs(checks.total - rows.total))
    return { label: studioT("studio.git.pr.checksPending", { pending, total }), tone: "pending" }
  }
  if (checks.rollup === "passing" && rows.rollup === "passing" && checks.passing > 0) {
    return { label: studioT("studio.git.pr.checksPassing", { passing: rows.passing, total }), tone: "passing" }
  }
  const stale = rows.checks.filter((check) => check.state === "stale").length
  const skipped = rows.skipped - stale
  const label = [
    skipped && `${studioT("studio.git.check.skipped")} ${skipped}`,
    stale && `${studioT("studio.git.check.stale")} ${stale}`,
    rows.neutral && `${studioT("studio.git.check.neutral")} ${rows.neutral}`,
  ].filter(Boolean).join(" · ")
  return { label: label || studioT("studio.git.pr.noChecks"), tone: "neutral" }
}

/**
 * Mergeability in words. `unknown` is its own answer: GitHub computes
 * mergeability asynchronously, and showing "mergeable" while it is still
 * `UNKNOWN` is a guess presented as a fact.
 */
export function describeCodevalancheStudioPullRequestMergeability(
  detail: CodevalanchePullRequestDetail,
): string {
  switch (detail.mergeability) {
    case "mergeable": return studioT("studio.git.pr.noConflicts")
    case "conflicting": return studioT("studio.git.pr.conflicts")
    default: return studioT("studio.git.watchReason.mergeability_unknown")
  }
}

/**
 * f30 (pas 2, lot 3): what the PR panel's "Ask agent to resolve" hands the agent,
 * the same as Activity's: conflicts, failing checks and the reviewer's comments.
 */
export function readCodevalancheStudioPullRequestFixInput(detail: CodevalanchePullRequestDetail) {
  const reviewComments = (detail.reviewComments ?? [])
    .filter((comment) => typeof comment?.body === "string" && comment.body.trim())
    // The conversation and the comments on lines come as two lists; the fix prompt keeps the newest of both.
    .sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""))
    .map((comment) => ({ path: comment.path ?? null, line: comment.line ?? null, body: comment.body }))
  return {
    number: detail.number,
    title: detail.title,
    headBranch: detail.headRefName,
    baseBranch: detail.baseRefName,
    conflictState: detail.mergeability,
    failedChecks: detail.checks.checks.filter((check: CodevalanchePullRequestCheck) => {
      const bucket: CodevalanchePullRequestCheckBucket = codevalanchePullRequestCheckBucket(check.state)
      return bucket === "failing"
    })
      .map((check) => ({ name: check.name, detailsUrl: check.detailsUrl, workflowName: check.workflowName })),
    reviewComments,
    reviewCommentsIncomplete: detail.reviewCommentsIncomplete === true,
  }
}

/** Like Activity: a conflict, a failing check or a reviewer's comment is something to resolve. */
export function canAskAgentToResolveCodevalancheStudioPullRequest(detail: CodevalanchePullRequestDetail): boolean {
  const input = readCodevalancheStudioPullRequestFixInput(detail)
  return input.conflictState === "conflicting" || detail.checks.rollup === "failing" || input.failedChecks.length > 0 || input.reviewComments.length > 0
}

export function describeCodevalancheStudioPullRequestReview(detail: CodevalanchePullRequestDetail): string {
  switch (detail.reviewDecision) {
    case "approved": return studioT("studio.git.pr.approved")
    case "changes_requested": return studioT("studio.git.pr.changesRequested")
    case "review_required": return studioT("studio.git.pr.reviewRequired")
    default: return studioT("studio.git.pr.noReviewDecision")
  }
}

/** `+12 −3 across 4 files`, from the forge's own counts. */
export function describeCodevalancheStudioPullRequestDiff(detail: CodevalanchePullRequestDetail): string {
  const files = studioT("studio.count.files", { count: detail.changedFiles })
  return `+${detail.additions} −${detail.deletions} · ${files}`
}

/** Shared recovery classification for GitHub tasks and pull request reads. */
export function resolveCodevalancheStudioGithubRecovery(code: string): "install" | "login" | "noRepo" | "unavailable" {
  if (code === "provider_unavailable") return "install"
  if (code === "provider_unauthenticated") return "login"
  if (code === "repository_not_on_forge") return "noRepo"
  return "unavailable"
}

/** The displayed PR header is an independent fence around a later file read. */
export interface CodevalancheStudioPullRequestDiffStatsIdentity {
  readonly workspaceId: string
  readonly repository: string
  readonly number: number
  readonly baseSha: string
  readonly headSha: string
  readonly sourceTotals: CodevalancheDiffStatCounts
  readonly expectedFileCount: number
}

function diffStatsRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function diffStatsCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function diffStatsRepository(value: unknown): string | null {
  if (typeof value !== "string"
    || /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9._-]{1,100}$/.exec(value)?.[0] !== value) return null
  const repository = value.slice(value.indexOf("/") + 1)
  return repository === "." || repository === ".." ? null : value.toLowerCase()
}

function normalizeDiffStatsIdentity(value: unknown): CodevalancheStudioPullRequestDiffStatsIdentity | null {
  if (!diffStatsRecord(value) || typeof value.workspaceId !== "string" || !value.workspaceId.trim() || value.workspaceId.includes("\0")
    || !diffStatsCount(value.number) || value.number < 1 || value.number > 9_999_999_999
    || !diffStatsCount(value.expectedFileCount) || !diffStatsRecord(value.sourceTotals)
    || !diffStatsCount(value.sourceTotals.added) || !diffStatsCount(value.sourceTotals.deleted)) return null
  const repository = diffStatsRepository(value.repository)
  // Keep the full object-ID shape explicit before normalizing its case.
  const baseSha = typeof value.baseSha === "string" && (value.baseSha.length === 40 || value.baseSha.length === 64) ? normalizeCodevalanchePullRequestOid(value.baseSha) : null
  const headSha = typeof value.headSha === "string" && (value.headSha.length === 40 || value.headSha.length === 64) ? normalizeCodevalanchePullRequestOid(value.headSha) : null
  if (!repository || !baseSha || !headSha) return null
  return { workspaceId: value.workspaceId, repository, number: value.number, baseSha, headSha,
    sourceTotals: { added: value.sourceTotals.added, deleted: value.sourceTotals.deleted }, expectedFileCount: value.expectedFileCount }
}

function normalizedDiffStatsIdentityKey(identity: CodevalancheStudioPullRequestDiffStatsIdentity): string {
  return JSON.stringify([identity.workspaceId, identity.repository, identity.number, identity.baseSha, identity.headSha,
    identity.sourceTotals.added, identity.sourceTotals.deleted, identity.expectedFileCount, 1])
}

export function codevalancheStudioPullRequestDiffStatsIdentityKey(identity: CodevalancheStudioPullRequestDiffStatsIdentity): string | null {
  const normalized = normalizeDiffStatsIdentity(identity)
  return normalized ? normalizedDiffStatsIdentityKey(normalized) : null
}

/** Revisions may move during an explicit reload; a PR's owner never may. */
export function codevalancheStudioPullRequestDiffStatsOwnerKey(identity: CodevalancheStudioPullRequestDiffStatsIdentity): string | null {
  const normalized = normalizeDiffStatsIdentity(identity)
  return normalized ? JSON.stringify([normalized.workspaceId, normalized.repository, normalized.number]) : null
}

function unavailableDiffStats(identity: CodevalancheStudioPullRequestDiffStatsIdentity | null, reason: "invalid_input" | "snapshot_changed"): CodevalancheDiffStatsSnapshot {
  return {
    schemaVersion: 1, rulesVersion: 1, state: "unavailable", reason,
    identity: identity ? normalizedDiffStatsIdentityKey(identity) : null,
    scope: identity ? { kind: "pull_request", repository: identity.repository, number: identity.number, baseSha: identity.baseSha, headSha: identity.headSha } : null,
    sourceTotals: identity ? { ...identity.sourceTotals } : null,
    knownTotals: { added: 0, deleted: 0 }, hasKnownLineCounts: false, categories: [],
    coverage: { observedFileCount: 0, expectedFileCount: identity?.expectedFileCount ?? null, partialFileCount: 0,
      unknownFileCount: 0, binaryFileCount: 0, untrackedFileCount: 0 },
  }
}

const PR_DIFF_STATS_PARTIAL_REASONS = new Set<CodevalancheDiffStatsReason>([
  "incomplete_files", "incomplete_counts", "totals_mismatch", "provider_limit", "pagination_failed", "budget_exceeded",
])

/** Pure API-payload projection. No file is accepted before the header fence. */
export function buildCodevalancheStudioPullRequestDiffStats(input: {
  identity: CodevalancheStudioPullRequestDiffStatsIdentity
  statistics: unknown
}): CodevalancheDiffStatsSnapshot {
  const identity = normalizeDiffStatsIdentity(input.identity)
  if (!identity || !diffStatsRecord(input.statistics)) return unavailableDiffStats(identity, "invalid_input")
  const statistics = input.statistics
  const returnedIdentity = normalizeDiffStatsIdentity({
    workspaceId: identity.workspaceId, number: identity.number,
    repository: statistics.repository, baseSha: statistics.baseSha, headSha: statistics.headSha,
    sourceTotals: statistics.sourceTotals, expectedFileCount: statistics.expectedFiles,
  })
  if (!returnedIdentity) return unavailableDiffStats(identity, "invalid_input")
  if (normalizedDiffStatsIdentityKey(returnedIdentity) !== normalizedDiffStatsIdentityKey(identity)) {
    return unavailableDiffStats(identity, "snapshot_changed")
  }
  const partial = statistics.completeness === "partial"
  const reason = statistics.partialReason
  if ((statistics.completeness !== "complete" && !partial) || !Array.isArray(statistics.files)
    || (reason !== null && !PR_DIFF_STATS_PARTIAL_REASONS.has(reason as CodevalancheDiffStatsReason))
    || (!partial && reason !== null)) return unavailableDiffStats(identity, "invalid_input")
  const files: CodevalanchePullRequestFileStat[] = []
  for (const file of statistics.files) {
    if (!diffStatsRecord(file) || typeof file.path !== "string" || (file.originPath !== null && typeof file.originPath !== "string")
      || !diffStatsCount(file.added) || !diffStatsCount(file.deleted)) return unavailableDiffStats(identity, "invalid_input")
    files.push({ path: file.path, originPath: file.originPath, added: file.added, deleted: file.deleted })
  }
  const snapshot = buildCodevalancheDiffStatsSnapshot({
    identity: normalizedDiffStatsIdentityKey(identity),
    scope: { kind: "pull_request", repository: identity.repository, number: identity.number, baseSha: identity.baseSha, headSha: identity.headSha },
    sourceStatus: "available", entries: adaptCodevalanchePullRequestDiffStatEntries(files),
    sourceTotals: identity.sourceTotals, expectedFileCount: identity.expectedFileCount, untrackedFileCount: 0,
  })
  if (snapshot.state === "unavailable" || !partial) return snapshot
  return { ...snapshot, state: "partial", reason: reason as CodevalancheDiffStatsReason ?? snapshot.reason ?? "incomplete_files" }
}
