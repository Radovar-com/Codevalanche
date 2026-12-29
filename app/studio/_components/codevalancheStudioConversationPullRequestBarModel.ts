/**
 * codevalancheStudioConversationPullRequestBarModel.ts
 *
 * Pure state machine and resumable one-click "Commit & PR" pipeline for the
 * conversation-level Git/PR bar (a single-click thread
 * Git/PR workflow).
 *
 * Guarantees:
 *   - Never force-pushes.
 *   - Never pushes directly to the repository's default branch.
 *   - Never deletes local branches or worktrees without explicit user consent.
 *   - If any step fails, reports the exact failing step in plain words and
 *     allows resuming cleanly from that step without repeating completed steps.
 */

import { isRecord } from "../../../lib/isRecord.ts"
import {
  buildShortPullRequestFormDefaults,
  buildFallbackCommitMessage,
  buildFallbackPullRequestBody,
} from "./codevalancheStudioPullRequestFormDefaults.ts"

export type CommitAndPrStep =
  | "stage"
  | "branch"
  | "commit_message"
  | "commit"
  | "pr_description"
  | "create_pr"
  /** The branch of an open pull request takes the new commit (no second PR). */
  | "push"

const COMMIT_AND_PR_STEP_ORDER: readonly CommitAndPrStep[] = [
  "stage",
  "branch",
  "commit_message",
  "commit",
  "pr_description",
  "create_pr",
  "push",
]

export const COMMIT_AND_PR_STEP_LOCALE_KEYS = {
  stage: "studio.git.convPr.step.stage",
  branch: "studio.git.convPr.step.branch",
  commit_message: "studio.git.convPr.step.commit_message",
  commit: "studio.git.convPr.step.commit",
  pr_description: "studio.git.convPr.step.pr_description",
  create_pr: "studio.git.convPr.step.create_pr",
  push: "studio.git.convPr.step.push",
} as const satisfies Readonly<Record<CommitAndPrStep, string>>

export const COMMIT_AND_PR_REFUSAL_LOCALE_KEYS = {
  files_changed_since_confirm: "studio.git.convPr.refusal.filesChanged",
  protected_branch: "studio.git.convPr.refusal.protectedBranch",
} as const satisfies Readonly<Record<CommitAndPrRefusalCode, string>>

type ConversationPrCheckSummary = {
  readonly state: "none" | "pending" | "passing" | "failing"
  readonly total: number
  readonly failedNames: readonly string[]
}

export type ConversationPrSnapshot = {
  readonly number: number
  readonly title: string
  readonly url: string
  readonly state: "open" | "merged" | "closed"
  readonly draft: boolean
  readonly headBranch: string
  /** The commit this row was read at, the one a merge is for. */
  readonly headSha: string
  readonly baseBranch: string
  readonly mergeable: boolean
  readonly reviewDecision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null
  readonly reviewCommentCount: number
  readonly reviewComments: readonly { readonly author?: string; readonly path?: string | null; readonly line?: number | null; readonly body: string }[]
  readonly checks: ConversationPrCheckSummary
}

export type ConversationGitSnapshot = {
  readonly initialized: boolean
  readonly currentBranch: string | null
  readonly defaultBranch: string | null
  readonly upstream: string | null
  readonly ahead: number
  readonly stagedCount: number
  readonly unstagedCount: number
  readonly untrackedCount: number
  readonly hasRemote: boolean
  readonly isWorktree: boolean
}

export type ConversationPullRequestBarView =
  | { readonly kind: "hidden" }
  | {
      readonly kind: "commit_and_pr"
      readonly changedCount: number
      readonly aheadCount: number
      readonly branch: string | null
    }
  | {
      readonly kind: "open_pr"
      readonly pr: ConversationPrSnapshot
      /**
       * DRUM-ZI 28 Nov 2026: work on the PR's own branch that the PR does not
       * have yet (changed files, unpushed commits). The row offers Commit and
       * push to the open PR before Merge, which would merge without it.
       */
      readonly publish: { readonly changedCount: number; readonly aheadCount: number; readonly branch: string } | null
      readonly showFixCi: boolean
      readonly showResolveReview: boolean
      readonly showMerge: boolean
    }
  | {
      readonly kind: "merged_pr"
      readonly prNumber: number
      readonly prUrl: string
      readonly syncedDefaultBranch: string | null
      readonly worktreeCompleted: boolean
    }

/**
 * The "Preparing branch" step of Commit & PR. Branch creation lives on the
 * Activity Git surface (the same one the Activity Branch row uses), which reads
 * `name`; the pipeline already applied the branch prefix, so the route must not
 * add it again. Before 24 Nov 2026 this posted `{ action, branch }` with no
 * surface and every Commit & PR from `main` stopped at "Preparing branch".
 */
export function buildConversationPrCreateBranchBody(branchName: string) {
  return { surface: "activity_git", action: "create_branch", name: branchName, checkout: true, applyPrefix: false } as const
}

/** The Activity Git surface answers `{ ok, result: { ok, message } }`; older routes answered `{ ok, error }`. */
export function conversationPrCreateBranchFailure(body: unknown): string | null {
  const answer = isRecord(body) ? body : {}
  const result = isRecord(answer.result) ? answer.result : {}
  if (answer.ok === true && result.ok !== false) return null
  return [result.message, answer.error].find((text): text is string => typeof text === "string" && text !== "") ?? ""
}

export function projectConversationPullRequestBar(input: {
  readonly git: ConversationGitSnapshot | null
  readonly pr: ConversationPrSnapshot | null
  readonly mergedInfo: { readonly number: number; readonly url: string; readonly headBranch?: string; readonly syncedDefaultBranch: string | null } | null
}): ConversationPullRequestBarView {
  const merged = input.mergedInfo
  if (merged) {
    // The merge stays said until there is something after it to publish or merge.
    const next = projectConversationPullRequestBar({ ...input, mergedInfo: null })
    if (next.kind === "open_pr" && next.pr.number !== merged.number) return next
    if (next.kind === "commit_and_pr" && (next.changedCount > 0 || next.branch !== merged.headBranch)) return next
    return {
      kind: "merged_pr",
      prNumber: merged.number,
      prUrl: merged.url,
      syncedDefaultBranch: merged.syncedDefaultBranch,
      worktreeCompleted: input.git?.isWorktree === true,
    }
  }
  if (input.pr && input.pr.state === "merged") {
    return {
      kind: "merged_pr",
      prNumber: input.pr.number,
      prUrl: input.pr.url,
      syncedDefaultBranch: null,
      worktreeCompleted: input.git?.isWorktree === true,
    }
  }
  if (input.pr && input.pr.state === "open") {
    const git = input.git
    const changedCount = git ? git.stagedCount + git.unstagedCount + git.untrackedCount : 0
    const onPrBranch = Boolean(git?.initialized && git.hasRemote && git.currentBranch && git.currentBranch === input.pr.headBranch)
    return {
      kind: "open_pr",
      pr: input.pr,
      publish: onPrBranch && git && (changedCount > 0 || git.ahead > 0)
        ? { changedCount, aheadCount: git.ahead, branch: git.currentBranch! }
        : null,
      showFixCi: input.pr.checks.state === "failing",
      showResolveReview:
        input.pr.reviewDecision === "CHANGES_REQUESTED" || input.pr.reviewCommentCount > 0,
      showMerge: input.pr.mergeable && !input.pr.draft,
    }
  }
  if (!input.git || !input.git.initialized || !input.git.hasRemote) {
    return { kind: "hidden" }
  }
  const changedCount = input.git.stagedCount + input.git.unstagedCount + input.git.untrackedCount
  const isOnDefault = !input.git.currentBranch || input.git.currentBranch === (input.git.defaultBranch || "main")
  const hasCommitsToPublish = !isOnDefault && input.git.ahead > 0
  if (changedCount === 0 && !hasCommitsToPublish) {
    return { kind: "hidden" }
  }
  return {
    kind: "commit_and_pr",
    changedCount,
    aheadCount: input.git.ahead,
    branch: input.git.currentBranch,
  }
}

export type CommitAndPrResumeState = {
  branchName?: string
  commitMessage?: string
  commitSha?: string
  prTitle?: string
  prBody?: string
  changedPaths?: readonly string[]
  statusToken?: string
}

export type CommitAndPrPipelinePorts = {
  readonly conversationTitle?: string | null
  readonly branchPrefix?: string | null
  readonly createDraft?: boolean
  readonly readGitChanges: () => Promise<{
    readonly currentBranch: string | null
    readonly defaultBranch: string | null
    readonly statusToken: string
    readonly stagedPaths: readonly string[]
    readonly unstagedPaths: readonly string[]
    readonly untrackedPaths: readonly string[]
  }>
  readonly stagePaths: (paths: readonly string[], statusToken: string) => Promise<{ readonly statusToken: string }>
  readonly createAndSwitchBranch: (branchName: string) => Promise<void>
  readonly suggestCommitMessage: () => Promise<string | null>
  readonly commitStaged: (message: string, statusToken: string) => Promise<{ readonly sha: string }>
  readonly readPrTemplate?: () => Promise<string | null>
  readonly generatePrDetails?: (headBranch: string, baseBranch: string) => Promise<{ readonly title: string; readonly body: string } | null>
  readonly reviewPullRequest?: (input: { title: string; body: string; head: string; base: string; draft: boolean; commitSha?: string }) =>
    Promise<{ title: string; body: string; cancelled?: boolean } | null>
  readonly createPullRequest: (input: { readonly title: string; readonly body: string; readonly base?: string; readonly draft?: boolean }) => Promise<{ readonly url: string }>
  /** Pushes the current branch to its remote (the open pull request's branch). */
  readonly pushBranch?: () => Promise<void>
  readonly onStepStart?: (step: CommitAndPrStep) => void
}

export type CommitAndPrPipelineResult =
  | {
      readonly ok: true
      readonly pullRequestUrl: string
      readonly branchName: string
      readonly commitSha: string | null
    }
  | {
      readonly ok: false
      readonly cancelled?: boolean
      readonly failedStep: CommitAndPrStep
      readonly reason: string
      /** Set when the pipeline refused on purpose; the bar words it in the person's language. */
      readonly reasonCode?: CommitAndPrRefusalCode
      readonly resumeState: CommitAndPrResumeState
    }

/**
 * `files_changed_since_confirm`: the working tree no longer holds exactly the files the
 * person confirmed, so nothing is staged or committed (the commit is always that list).
 * `protected_branch`: the pipeline would have published straight to the default branch.
 */
export type CommitAndPrRefusalCode = "files_changed_since_confirm" | "protected_branch"
class CommitAndPrRefusal extends Error {
  readonly code: CommitAndPrRefusalCode
  constructor(code: CommitAndPrRefusalCode) {
    super(code)
    this.code = code
  }
}

export async function runCommitAndPrPipeline(
  ports: CommitAndPrPipelinePorts,
  options?: {
    readonly resumeFrom?: CommitAndPrStep
    readonly resumeState?: CommitAndPrResumeState
    /** The exact files the person confirmed; the commit holds these and nothing else. */
    readonly confirmedPaths?: readonly string[]
    /** The pull request already open for the current branch: commit and push to it. */
    readonly openPullRequest?: { readonly url: string }
  },
): Promise<CommitAndPrPipelineResult> {
  const startIndex = options?.resumeFrom ? Math.max(0, COMMIT_AND_PR_STEP_ORDER.indexOf(options.resumeFrom)) : 0
  const state: CommitAndPrResumeState = { ...(options?.resumeState ?? {}) }

  const fail = (step: CommitAndPrStep, error: unknown): CommitAndPrPipelineResult => ({
    ok: false,
    failedStep: step,
    reason: error instanceof Error ? error.message : String(error ?? ""),
    ...(error instanceof CommitAndPrRefusal ? { reasonCode: error.code } : {}),
    resumeState: { ...state },
  })

  let changes: Awaited<ReturnType<CommitAndPrPipelinePorts["readGitChanges"]>>
  try {
    changes = await ports.readGitChanges()
  } catch (error) {
    return fail("stage", error)
  }

  const defaultBranch = changes.defaultBranch?.trim() || "main"
  let currentBranch = changes.currentBranch?.trim() || ""
  let statusToken = changes.statusToken
  const allUnstaged = [...changes.unstagedPaths, ...changes.untrackedPaths]
  let stagedPaths = [...changes.stagedPaths]
  const allChangedPaths = [...new Set([...stagedPaths, ...allUnstaged])]
  state.changedPaths = allChangedPaths.length > 0 ? allChangedPaths : (state.changedPaths ?? [])

  const needsCommit = allChangedPaths.length > 0

  if (state.prTitle !== undefined && options?.openPullRequest) {
    return fail("stage", new CommitAndPrRefusal("files_changed_since_confirm"))
  }
  // Check before staging or creating a local commit. A retry of a later
  // step must never repeat an earlier commit if this read now fails.
  let template: string | null = null
  if (!options?.openPullRequest && ports.readPrTemplate) {
    try {
      template = await ports.readPrTemplate()
    } catch (error) {
      return fail(options?.resumeFrom ?? "stage", error)
    }
  }

  // Step 1: Stage exactly the confirmed files. Any file added, removed or changed in the
  // list since the person confirmed stops here, before anything is staged.
  if (startIndex <= 0 && options?.confirmedPaths) {
    const confirmed = new Set(options.confirmedPaths)
    if (confirmed.size !== allChangedPaths.length || allChangedPaths.some((path) => !confirmed.has(path))) {
      return fail("stage", new CommitAndPrRefusal("files_changed_since_confirm"))
    }
  }
  // A file staged in part still has its unstaged rest here: staging it again takes all of it.
  const toStage = [...new Set(allUnstaged)]
  if (startIndex <= 0 && needsCommit && toStage.length > 0) {
    ports.onStepStart?.("stage")
    try {
      const staged = await ports.stagePaths(toStage, statusToken)
      statusToken = staged.statusToken
      stagedPaths = [...new Set([...stagedPaths, ...toStage])]
      state.statusToken = statusToken
    } catch (error) {
      return fail("stage", error)
    }
  }

  // Step 2: Prepare feature branch (never push or open PR from default branch)
  if (startIndex <= 1) {
    ports.onStepStart?.("branch")
    try {
      const isOnDefault = !currentBranch || currentBranch === defaultBranch || currentBranch === "HEAD"
      if (isOnDefault && options?.openPullRequest) throw new CommitAndPrRefusal("protected_branch")
      if (isOnDefault) {
        const defaults = buildShortPullRequestFormDefaults({
          currentBranch,
          defaultBranch,
          branchPrefix: ports.branchPrefix,
          changedPaths: state.changedPaths ?? [],
          conversationTitle: ports.conversationTitle,
        })
        const targetBranch = state.branchName || defaults.branchName
        if (targetBranch === defaultBranch) {
          throw new CommitAndPrRefusal("protected_branch")
        }
        await ports.createAndSwitchBranch(targetBranch)
        currentBranch = targetBranch
      }
      state.branchName = currentBranch
    } catch (error) {
      return fail("branch", error)
    }
  } else if (!state.branchName) {
    state.branchName = currentBranch
  }

  // Step 3: Commit message
  if (startIndex <= 2 && needsCommit) {
    ports.onStepStart?.("commit_message")
    try {
      const suggested = await ports.suggestCommitMessage().catch(() => null)
      state.commitMessage = suggested?.trim() || buildFallbackCommitMessage({
        changedPaths: state.changedPaths ?? [],
        conversationTitle: ports.conversationTitle,
      })
    } catch (error) {
      return fail("commit_message", error)
    }
  }

  // Step 4: Commit
  if (startIndex <= 3 && needsCommit) {
    ports.onStepStart?.("commit")
    try {
      const message = state.commitMessage?.trim() || buildFallbackCommitMessage({
        changedPaths: state.changedPaths ?? [],
        conversationTitle: ports.conversationTitle,
      })
      const committed = await ports.commitStaged(message, statusToken)
      state.commitSha = committed.sha
    } catch (error) {
      return fail("commit", error)
    }
  }

  // An open pull request takes the commit on its branch: push, open nothing new.
  if (options?.openPullRequest) {
    ports.onStepStart?.("push")
    try {
      if (!ports.pushBranch) throw new Error("push_unavailable")
      await ports.pushBranch()
      return { ok: true, pullRequestUrl: options.openPullRequest.url, branchName: state.branchName || currentBranch, commitSha: state.commitSha ?? null }
    } catch (error) {
      return fail("push", error)
    }
  }

  // Step 5: Generate PR title & description
  if (startIndex <= 4) {
    ports.onStepStart?.("pr_description")
    try {
      const head = state.branchName || currentBranch
      const generated = ports.readPrTemplate ? null : await ports.generatePrDetails?.(head, defaultBranch).catch(() => null)
      const fallbackCommit = state.commitMessage || buildFallbackCommitMessage({
        changedPaths: state.changedPaths ?? [],
        conversationTitle: ports.conversationTitle,
      })
      state.prTitle = generated?.title?.trim() || fallbackCommit.split("\n")[0]?.trim() || "Pull request"
      state.prBody = template ?? (generated?.body?.trim() || buildFallbackPullRequestBody({
        changedPaths: state.changedPaths ?? [],
        commitMessage: fallbackCommit,
      }))
    } catch (error) {
      return fail("pr_description", error)
    }
  }

  // Local commit may already exist. Never publish from the editable preview
  // if the branch or Git snapshot changed while the user was reading it.
  if (ports.reviewPullRequest) {
    try {
      const expected = state.branchName || currentBranch
      const matches = (snapshot: typeof changes) => expected && expected !== "HEAD" && expected !== defaultBranch &&
        snapshot.currentBranch === expected && (snapshot.defaultBranch?.trim() || "main") === defaultBranch
        && !!snapshot.statusToken
      const before = await ports.readGitChanges()
      if (!matches(before)) throw new CommitAndPrRefusal("files_changed_since_confirm")
      const approved = await ports.reviewPullRequest({
        title: state.prTitle ?? "", body: state.prBody ?? "", head: expected, base: defaultBranch, draft: ports.createDraft === true,
        ...(state.commitSha ? { commitSha: state.commitSha } : {}),
      })
      if (!approved?.title.trim() || approved.cancelled) {
        if (approved) {
          state.prTitle = approved.title
          state.prBody = approved.body
        }
        return { ok:false, cancelled:true, failedStep:"create_pr", reason:"", resumeState:state }
      }
      state.prTitle = approved.title.trim()
      state.prBody = approved.body
      const now = await ports.readGitChanges()
      if (!matches(now) || before.statusToken !== now.statusToken) throw new CommitAndPrRefusal("files_changed_since_confirm")
    } catch (error) {
      return fail("create_pr", error)
    }
  }

  // Step 6: Push branch & create PR
  ports.onStepStart?.("create_pr")
  try {
    const title = state.prTitle?.trim() || "Pull request"
    const body = state.prBody ?? ""
    const created = await ports.createPullRequest({
      title,
      body,
      base: defaultBranch,
      draft: ports.createDraft,
    })
    return {
      ok: true,
      pullRequestUrl: created.url,
      branchName: state.branchName || currentBranch,
      commitSha: state.commitSha ?? null,
    }
  } catch (error) {
    return fail("create_pr", error)
  }
}
