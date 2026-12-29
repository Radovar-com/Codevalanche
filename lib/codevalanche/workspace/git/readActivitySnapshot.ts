import { z } from "zod"
import { CODEVALANCHE_DIFF_STAT_CATEGORIES } from "../diff-stats/diffStatTypes.ts"
import { ForgeAnswer, ForgeRequest, GitActivitySummary } from "../../../generated/contracts/workspace-routes/git-reads.ts"
import { keepExtras } from "../../../core/keepExtras.ts"
import type { CodevalancheWorkspaceActivitySnapshotRead } from "../workspaceActivitySnapshotTypes.ts"
import { readGitActivity } from "./readGitActivity.ts"

const count = z.number().int().nonnegative()
const text = z.string()
const nullable = text.nullable()
const totals = z.object({ added: count, deleted: count })
const scope = z.union([
  z.object({ kind: z.enum(["local_repository", "staged", "unstaged"]), repositoryRoot: text }),
  z.object({ kind: z.literal("run"), workspaceId: text, conversationId: nullable, runId: text, cardId: text }),
  z.object({ kind: z.literal("pull_request"), repository: text, number: count, baseSha: text, headSha: text }),
])
const stats = keepExtras(z.object({
  schemaVersion: z.literal(1), rulesVersion: z.literal(1),
  reason: z.enum(["source_unavailable", "incomplete_files", "incomplete_counts", "totals_mismatch", "invalid_input",
    "provider_limit", "pagination_failed", "snapshot_changed", "budget_exceeded"]).nullable(),
  sourceTotals: totals.nullable(), knownTotals: totals, hasKnownLineCounts: z.boolean(),
  categories: z.array(z.object({
    category: z.enum(CODEVALANCHE_DIFF_STAT_CATEGORIES), knownTotals: totals, hasKnownLineCounts: z.boolean(),
    fileCount: count, incompleteFileCount: count, binaryFileCount: count,
  })),
  coverage: z.object({
    observedFileCount: count, expectedFileCount: count.nullable(), partialFileCount: count,
    unknownFileCount: count, binaryFileCount: count, untrackedFileCount: count,
  }),
}))
// The names are the engine's own. Older desktops wrote fewer of them.
const summary = GitActivitySummary.shape
const environment = keepExtras(GitActivitySummary.extend({
  generatedAt: summary.generatedAt.min(1), repositoryRoot: summary.repositoryRoot.default(null),
  branch: summary.branch.default(null), detached: summary.detached.default(false), upstream: summary.upstream.default(null),
  ahead: summary.ahead.default(null), behind: summary.behind.default(null),
  additions: summary.additions.default(null), deletions: summary.deletions.default(null),
  changedFileCount: summary.changedFileCount.optional(), repository: summary.repository.default(null),
  diffStats: z.union([
    keepExtras(stats.extend({ state: z.enum(["complete", "partial"]), identity: text, scope })),
    keepExtras(stats.extend({ state: z.literal("unavailable"), identity: nullable, scope: scope.nullable() })),
  ]).nullish(),
}))
const review = keepExtras(ForgeAnswer.extend({ pullRequest: keepExtras(ForgeRequest).nullable() }))
  .refine(row => row.available ? row.repository !== null && row.reason === null : row.pullRequest === null)
const snapshot = z.discriminatedUnion("status", [
  z.object({ status: z.literal("unavailable"), workspaceId: text, reason: z.enum(["slow", "git_unavailable", "output_limit"]) }),
  keepExtras(z.object({
    status: z.literal("ready"), workspaceId: text, generatedAt: text.min(1), activity: environment,
    git: z.unknown(), pullRequest: review,
    pullRequestRead: z.object({ freshness: z.enum(["fresh", "stale", "unavailable"]), generatedAt: nullable, reason: nullable }).optional(),
    counts: z.object({ changedFileCount: count, completeness: z.enum(["exact", "lower_bound"]) }),
  })),
])
const snapshotReply = keepExtras(z.object({
  ok: z.literal(true), error: z.never().optional(), workspaceId: text.optional(),
  pullRequest: z.unknown().optional(), state: z.unknown().optional(), activity: z.unknown().optional(), snapshot: z.unknown().optional(),
}))
const legacyGit = keepExtras(z.object({
  headSha: z.never().optional(), remotes: z.array(z.object({ name: text.min(1) })).min(1),
}))

export function readActivityPullRequest(value: unknown, workspaceId: string, httpOk: boolean) {
  const page = httpOk && snapshotReply.safeParse(value).data
  if (!page || (page.workspaceId !== undefined && page.workspaceId !== workspaceId)) return null
  return review.safeParse(page.pullRequest).data ?? null
}

export function readSnapshotGit(value: unknown, workspaceId: string, httpOk: boolean) {
  const page = httpOk && snapshotReply.safeParse(value).data
  if (!page || (page.workspaceId !== undefined && page.workspaceId !== workspaceId)) return null
  const legacy = legacyGit.safeParse(page.state).data
  const state = legacy ? { ...legacy, headSha: null, remotes: legacy.remotes.map(remote => remote.name) } : page.state
  return readGitActivity({ ok: true, state }, true)
}

export type CheckoutActivity = z.infer<typeof environment>
export function sameActivityCheckout(activity: CheckoutActivity,
  git: { initialized: boolean; repositoryRoot: string | null; currentBranch: string | null }) {
  // A legacy summary may omit the checkout. Two explicit names must agree.
  return activity.isGitRepo === git.initialized &&
    (!activity.repositoryRoot || !git.repositoryRoot || activity.repositoryRoot === git.repositoryRoot) &&
    (!activity.branch || !git.currentBranch || activity.branch === git.currentBranch)
}

export function readActivitySnapshot(value: unknown, workspaceId: string, httpOk: boolean):
  CodevalancheWorkspaceActivitySnapshotRead | { status: "native"; activity: CheckoutActivity } | null {
  const page = httpOk && snapshotReply.safeParse(value).data
  if (!page || (page.workspaceId !== undefined && page.workspaceId !== workspaceId)) return null
  if (page.snapshot == null) {
    const activity = environment.safeParse(page.activity).data
    return activity ? { status: "native", activity } : null
  }
  const combined = snapshot.safeParse(page.snapshot).data
  if (!combined || combined.workspaceId !== workspaceId) return null
  if (combined.status === "unavailable") return combined
  if (combined.activity.changedFileCount !== undefined && combined.counts.completeness === "exact" &&
    combined.activity.changedFileCount !== combined.counts.changedFileCount) return null
  const git = readSnapshotGit({ ok: true, state: combined.git }, workspaceId, true)
  if (!git || !sameActivityCheckout(combined.activity, git)) return null
  const changedFileCount = combined.activity.changedFileCount ?? combined.counts.changedFileCount
  return { ...combined, git, activity: { ...combined.activity, changedFileCount } }
}
