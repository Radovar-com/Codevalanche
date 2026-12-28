import { z } from "zod"
import { GitActivityPush, GitActivityReply, GitActivityResult, GitRepositoryOverview, GitTransferStep } from "../../../generated/contracts/workspace-routes/git-reads.ts"

// The native view and the broader Studio snapshot share the state fields.
// Keep the copy marker and optional metadata on older replies.
const repository = GitRepositoryOverview.extend({
  agentCopyReadOnly: z.boolean().optional(),
  canInitialize: z.boolean().optional(),
  containingRepositoryRoot: z.string().nullable().optional(),
  gitMissing: z.literal(true).optional(),
  worktreePath: z.string().nullable().optional(),
  metadataAvailability: z.object({ branches: z.boolean(), worktrees: z.boolean() }).optional(),
}).refine(state => {
  const dirty = state.staged + state.unstaged + state.untracked + state.conflicted > 0
  if (state.dirty !== dirty || (state.detached && state.currentBranch !== null)) return false
  if (!state.initialized && (dirty || state.currentBranch || state.headSha || state.branches.length)) return false
  if (new Set(state.remotes).size !== state.remotes.length || state.remotes.some(name => !name)) return false
  const refs = new Set<string>()
  for (const branch of state.branches) {
    const ref = branch.kind + ":" + branch.name
    if (!branch.name || refs.has(ref)) return false
    if (branch.current && (branch.kind !== "local" || branch.name !== state.currentBranch)) return false
    refs.add(ref)
  }
  return true
})

export type ActivityGitRepository = z.infer<typeof repository>
const activitySuccess = z.object({ ok: z.literal(true), error: z.never().optional() })
const activityPage = activitySuccess.extend({ state: repository })
export function readGitActivity(value: unknown, httpOk: boolean) {
  const parsed = activityPage.safeParse(value)
  return httpOk && parsed.success ? parsed.data.state : null
}

// Older activity replies can omit ok and unrelated counters. The branch pair
// must still be explicit, including a detached or unborn head.
const reviewState = GitRepositoryOverview.pick({ currentBranch: true, defaultBranch: true }).extend({
  initialized: GitRepositoryOverview.shape.initialized.optional(),
  detached: GitRepositoryOverview.shape.detached.optional(),
})
const conversationState = reviewState.extend({
  initialized: GitRepositoryOverview.shape.initialized,
  ...GitRepositoryOverview.pick({ upstream: true, ahead: true, staged: true, unstaged: true, untracked: true, remotes: true }).partial().shape,
  worktreePath: z.string().nullable().optional(),
})
const reviewSuccess = activitySuccess.partial({ ok: true })
const branchPage = reviewSuccess.extend({ state: reviewState })
const conversationPage = reviewSuccess.extend({ state: conversationState })
function consistent(state: z.infer<typeof reviewState>) {
  // eslint-disable-next-line no-control-regex -- a branch name never holds a control character
  return [state.currentBranch, state.defaultBranch].every(name => name === null || (name.length > 0 && !/[\u0000-\u0020\u007f]/u.test(name)))
    && !(state.currentBranch && (state.detached || state.initialized === false))
}
export function readGitReviewBranches(value: unknown, httpOk: boolean) {
  const page = branchPage.safeParse(value)
  if (!httpOk || !page.success || !consistent(page.data.state) || page.data.state.initialized === false) return null
  const { currentBranch, defaultBranch } = page.data.state
  return { currentBranch, defaultBranch }
}
export function readGitConversation(value: unknown, httpOk: boolean) {
  const page = conversationPage.safeParse(value)
  return httpOk && page.success && consistent(page.data.state) ? page.data.state : null
}
export type ConversationGitActivity = z.infer<typeof conversationState>

// A step this version does not know is still a step, so only its name must be there.
const step = GitTransferStep.pick({ phase: true }).extend({ phase: z.string() })
const progress = z.array(step)
const partialProgress = z.array(step.nullable().catch(null)).transform(rows => rows.filter(row => row !== null))
const message = z.string().optional()
// Pick the engine's own names, so that a field it renames stops the type check instead of vanishing here.
const answer = GitActivityResult.pick({ ok: true, code: true, message: true, state: true, progress: true })
const receipt = GitActivityReply.pick({ ok: true, result: true }).extend({
  ...activitySuccess.shape,
  result: answer.extend(GitActivityResult.pick({ push: true }).shape).extend({
    ok: z.literal(true), code: z.literal("complete"), message, state: repository,
    progress: progress.optional(),
    push: GitActivityPush.nullish(),
  }),
})
const activityFailure = GitActivityReply.pick({ ok: true, result: true }).extend({
  ok: z.literal(false), code: message, error: message,
  result: answer.extend(GitActivityResult.pick({ detail: true }).shape).extend({
    ok: z.literal(false), code: message, message,
    detail: z.string().nullish().catch(undefined),
    files: z.array(z.string()).optional().catch(undefined),
    // A real commit can precede a failed push. Keep evidence of that step
    // even if the repository cannot be refreshed.
    progress: partialProgress.optional().catch(undefined),
    state: repository.optional().catch(undefined),
  }).optional().catch(undefined),
})

export function readGitActivityResult(value: unknown, httpOk: boolean) {
  if (httpOk) {
    const accepted = receipt.safeParse(value)
    if (accepted.success) return accepted.data
  }
  const rejected = activityFailure.safeParse(value)
  const fallback: z.infer<typeof activityFailure> = { ok: false }
  return rejected.success ? rejected.data : fallback
}
