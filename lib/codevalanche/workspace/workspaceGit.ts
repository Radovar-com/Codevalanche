import {
  CodevalancheWorkspaceGitError,
  classifyCodevalancheGitAvailabilityError,
  isCodevalancheGitExecutableMissing,
  assertWorkspaceGitCommitMessage,
  assertWorkspaceGitRepositoryRelativePath,
  assertWorkspaceGitStatusToken,
  type CodevalancheWorkspaceGitChangeGroup,
  type CodevalancheWorkspaceGitChange,
  type CodevalancheWorkspaceGitStatus,
  type CodevalancheWorkspaceGitDiffTotals,
  type CodevalancheWorkspaceGitCommit,
  type CodevalancheWorkspaceGitRepositoryState,
} from "./workspaceGitModel.ts"
export {
  CodevalancheWorkspaceGitError,
  classifyCodevalancheGitAvailabilityError,
  isOptionalCodevalancheGitInspectionFailure,
  assertWorkspaceGitCommitMessage,
  assertWorkspaceGitRepositoryRelativePath,
  assertWorkspaceGitStatusToken,
  CODEVALANCHE_WORKSPACE_GIT_COMMIT_MESSAGE_MAX_BYTES,
  type CodevalancheWorkspaceGitErrorCode,
  type CodevalancheWorkspaceGitChangeGroup,
  type CodevalancheWorkspaceGitChange,
  type CodevalancheWorkspaceGitStatus,
  type CodevalancheWorkspaceGitDiffTotals,
  type CodevalancheWorkspaceGitCommit,
  type CodevalancheWorkspaceGitRepositoryState,
} from "./workspaceGitModel.ts"
import {
  readCodevalancheUntrackedContentIdentities,
  assertCodevalancheUntrackedContentCurrent,
  type CodevalancheUntrackedContentIdentity,
} from "./git/gitUntrackedContentIdentity.ts"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import { createExclusiveFile } from "../../../desktop/bridge/durable-file-io.mjs"
import path from "node:path"
import { ensureCodevalancheAppStateExcludedFromGit } from "./git/codevalancheAppStateGitExclude.ts"
import { climbsCodevalancheWorkspacePath } from "./workspacePathPolicyShared.ts"
import { requireCodevalancheUserGitIdentity } from "./git/codevalancheSterileGitConfig.ts"
import { readCodevalancheGitTrackedPatchFingerprint } from "./git/codevalancheSterileGit.ts"

import { CODEVALANCHE_GIT_IGNORE_WHITESPACE_ARGS } from "../../desktop/git/index.ts"
import {
  execCodevalancheSterileGit,
  CodevalancheSterileGitError,
  inspectCodevalancheGitExternalFilters,
  CodevalancheGitVersionUnsupportedError,
} from "./git/codevalancheSterileGit.ts"
import type { CodevalancheGitStatusCache } from "./git/gitStatusCache.ts"
import { readCodevalancheTrackedAppStateWarning } from "./git/gitTrackedAppState.ts"
import {
  codevalancheGitStatusCache,
  invalidateCodevalancheGitStatusCache,
} from "./git/gitStatusCacheRegistry.ts"
import {
  readCodevalancheGitDiffTotals,
} from "./git/gitStatusDiffTotals.ts"
import type {
  CodevalancheGitStatusEntry,
  CodevalancheGitStatusReadModel,
} from "./git/gitStatusPorcelainV2.ts"
import { readCodevalancheGitStatus } from "./git/gitStatusReader.ts"
import { isProjectPageStorePath, PAGE_INDEX_CHECK } from "./git/gitPagePaths.ts"
import {
  buildCodevalancheGitHunkPatch,
  parseCodevalancheGitFilePatch,
  selectCodevalancheGitHunk,
  type CodevalancheGitFilePatch,
} from "./git/gitPatchHunks.ts"

const CODEVALANCHE_MANAGED_GIT_MARKER = "codevalanche-managed-v1"

function refuseMissingCodevalancheGit(): never {
  throw new CodevalancheWorkspaceGitError("git_not_installed", "Git is not installed on this computer.")
}

export async function assertWorkspaceGitCanInitialize(workspaceRoot: string) {
  const existing = await inspectWorkspaceGitRepository(workspaceRoot)
  if (existing.gitMissing) refuseMissingCodevalancheGit()
  if (existing.initialized) {
    throw new Error("codevalanche_workspace_git_init_refused_existing_repository")
  }
  if (existing.containingRepositoryRoot) {
    throw new CodevalancheWorkspaceGitError("inside_another_repository", `This folder belongs to the Git repository at ${existing.containingRepositoryRoot}. Open that repository root as a project to use Git.`, existing.containingRepositoryRoot)
  }
}

export async function initializeWorkspaceGitRepo(workspaceRoot: string) {
  await assertWorkspaceGitCanInitialize(workspaceRoot)

  await execCodevalancheSterileGit("init --initial-branch main".split(" "), {
    cwd: workspaceRoot,
  })
  await ensureCodevalancheAppStateExcludedFromGit(workspaceRoot)
  await writeCodevalancheManagedGitMarker(workspaceRoot)
  // A path that was "not a repository" a moment ago now is one. Any cached
  // refusal for it is now a lie about a repository that exists.
  invalidateCodevalancheGitStatusCache(workspaceRoot)
}

export async function inspectWorkspaceGitRepository(
  workspaceRoot: string,
): Promise<CodevalancheWorkspaceGitRepositoryState> {
  try {
    const { stdout: topLevelOutput } = await execCodevalancheSterileGit(
      ["rev-parse", "--show-toplevel"],
      { cwd: workspaceRoot },
    )
    const repositoryRoot = topLevelOutput.trim()
    if (!repositoryRoot || normalizeComparablePath(repositoryRoot) !== normalizeComparablePath(workspaceRoot)) {
      return { initialized: false, headSha: null, repositoryRoot: null, ...(repositoryRoot ? { containingRepositoryRoot: path.resolve(repositoryRoot) } : {}) }
    }

    let headSha: string | null
    try {
      const head = await execCodevalancheSterileGit(["rev-parse", "--verify", "HEAD"], { cwd: workspaceRoot })
      headSha = head.stdout.trim() || null
    } catch (error) {
      if (error instanceof CodevalancheSterileGitError && error.code === 128 && /^fatal: (?:Needed a single revision|unknown revision|ambiguous argument 'HEAD')/i.test(error.stderr.trim())) headSha = null
      else throw error
    }
    return {
      initialized: true,
      headSha,
      repositoryRoot: path.resolve(repositoryRoot),
    }
  } catch (error) {
    if (error instanceof CodevalancheGitVersionUnsupportedError) throw error
    if (isCodevalancheGitExecutableMissing(error)) {
      return { initialized: false, headSha: null, repositoryRoot: null, gitMissing: true }
    }
    const unavailable = classifyCodevalancheGitAvailabilityError(error)
    if (unavailable) throw unavailable
    if ((error as { code?: unknown })?.code === "git_version_unsupported") throw error
    if (error instanceof CodevalancheSterileGitError) {
      if (error.code === 128 && /^fatal: not a git repository/i.test(error.stderr.trim())) return { initialized: false, headSha: null, repositoryRoot: null }
      if (/^fatal: detected dubious ownership/i.test(error.stderr.trim())) throw new CodevalancheWorkspaceGitError("git_dubious_ownership", "Git does not trust this folder's ownership. Review it in your Git client before using Git here.")
      if (error.code === 124) throw new CodevalancheWorkspaceGitError("git_timed_out", "Git did not finish inspecting this folder in time. Retry after the local Git operation has finished.")
    }
    throw new CodevalancheWorkspaceGitError("git_inspection_failed", `Git could not inspect this folder: ${error instanceof Error ? error.message : "unavailable"}`)
  }
}

export async function commitWorkspaceGitSnapshot(input: {
  workspaceRoot: string
  message: string
  paths?: string[]
  gitManagement?: "codevalanche" | "external_read_only"
}) {
  if (input.gitManagement === "external_read_only") {
    return null
  }
  if (
    input.gitManagement !== "codevalanche" &&
    !await isCodevalancheManagedWorkspaceGitRepo(input.workspaceRoot)
  ) {
    return null
  }
  if (!await workspaceGitHasNoExecutableFilters(input.workspaceRoot)) {
    return null
  }

  const hasPathScope = input.paths !== undefined
  const paths = normalizeGitPaths(input.paths).filter(path => !isProjectPageStorePath(path))
  if (hasPathScope && paths.length === 0) {
    return null
  }
  await assertProjectPageIndexSafe(input.workspaceRoot)

  // `finally`, not a trailing call: `add` runs before the "anything staged?"
  // question, so the index has already moved on the early-return path and on
  // the throwing path. Invalidating only on success would leave a stale model
  // cached in exactly the cases a caller is least likely to re-read.
  try {
    if (hasPathScope) {
      // A PATH SCOPE MUST BE ABLE TO NAME A FILE THAT IS GONE.
      //
      // `git add -- <path>` refuses a path it cannot match in the working tree
      // (`fatal: pathspec '<path>' did not match any files`, exit 128) and the
      // whole commit throws with it. So a mutation that DELETED a file failed
      // here, after the deletion had already landed on disk. Measured
      // 2026-09-14 on the product server: undoing a native turn that created
      // `notes-a.txt` removed the file correctly and then answered 500, which
      // also cost the caller its redo snapshot.
      //
      // Two different cases hide behind that one error, and they need different
      // answers. A TRACKED file that is gone is a removal git must record:
      // `--all` stages exactly that, within the scope, and is not `add -A` over
      // the tree. A file that was never tracked and is now gone has nothing to
      // stage at all — naming it is not an error, it is a no-op — so it is
      // dropped from the scope rather than handed to git to refuse.
      const stageable = await selectStageableWorkspaceGitPaths(input.workspaceRoot, paths)
      if (stageable.length === 0) return null
      await unstageWorkspaceGitIndex(input.workspaceRoot)
      await execCodevalancheSterileGit(["add", "--all", "--pathspec-from-file=-", "--pathspec-file-nul"], {
        cwd: input.workspaceRoot,
        stdin: `${stageable.join("\0")}\0`,
      })
    } else {
      await execCodevalancheSterileGit(["add", "-A"], { cwd: input.workspaceRoot })
    }

    const stagedChanges = await hasStagedWorkspaceGitChanges(input.workspaceRoot)
    if (!stagedChanges) {
      return null
    }
    await assertProjectPageIndexSafe(input.workspaceRoot)

    await execCodevalancheSterileGit(
      [
        "-c",
        "user.name=Codevalanche V2",
        "-c",
        "user.email=codevalanche-v2@local",
        "commit",
        "--no-verify",
        "--no-gpg-sign",
        "-m",
        input.message,
      ],
      { cwd: input.workspaceRoot },
    )
    return await getWorkspaceGitHeadSha(input.workspaceRoot)
  } finally {
    invalidateCodevalancheGitStatusCache(input.workspaceRoot)
  }
}

export async function listWorkspaceGitCommits(input: {
  workspaceRoot: string
  limit?: number
}): Promise<CodevalancheWorkspaceGitCommit[]> {
  const limit = Math.max(1, Math.min(input.limit || 12, 30))

  try {
    const { stdout } = await execCodevalancheSterileGit(
      ["log", "-n", String(limit), "--pretty=format:%H%x09%cI%x09%s"],
      { cwd: input.workspaceRoot },
    )

    return stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [sha, createdAt, ...messageParts] = line.split("\t")
        return {
          sha,
          createdAt,
          message: messageParts.join("\t"),
        }
      })
  } catch {
    return []
  }
}

export async function getWorkspaceGitHeadSha(workspaceRoot: string) {
  try {
    const { stdout } = await execCodevalancheSterileGit(
      ["rev-parse", "--verify", "HEAD"],
      { cwd: workspaceRoot },
    )
    return stdout.trim() || null
  } catch {
    return null
  }
}

export async function getWorkspaceGitRootCommitSha(workspaceRoot: string) {
  try {
    const { stdout } = await execCodevalancheSterileGit(
      ["rev-list", "--max-parents=0", "HEAD"],
      { cwd: workspaceRoot },
    )
    return stdout.split(/\r?\n/).find(Boolean)?.trim() || null
  } catch {
    return null
  }
}

export async function listWorkspaceGitChangedFiles(input: {
  workspaceRoot: string
  baseSha: string
  headSha?: string | null
}) {
  try {
    const range = input.headSha ? `${input.baseSha}..${input.headSha}` : input.baseSha
    const { stdout } = await execCodevalancheSterileGit(
      ["diff", "--name-only", "-z", "--end-of-options", range],
      { cwd: input.workspaceRoot },
    )
    return stdout
      .split("\0")
      .filter(Boolean)
  } catch {
    return []
  }
}

export async function buildWorkspaceGitDiffPatch(input: {
  workspaceRoot: string
  baseSha: string
  headSha?: string | null
}) {
  try {
    const range = input.headSha ? `${input.baseSha}..${input.headSha}` : input.baseSha
    const { stdout } = await execCodevalancheSterileGit(
      ["diff", "--find-renames", "--binary", "--end-of-options", range],
      { cwd: input.workspaceRoot, maxBuffer: 16 * 1024 * 1024 },
    )
    return stdout
  } catch {
    return ""
  }
}

/**
 * Reads the working state of the one repository this workspace owns.
 *
 * Binding first: a workspace whose root is not itself the repository top level
 * is refused rather than reported against an enclosing repository, so Changes
 * can never show or stage another project's files.
 */
export async function readWorkspaceGitStatus(input: {
  workspaceRoot: string
  /**
   * The status-model cache to consult. Defaults to the process-wide instance
   * that every Codevalanche write door already invalidates, so the shipped path is
   * cache-aware by default and staleness is opt-out, never opt-in.
   */
  cache?: CodevalancheGitStatusCache
}): Promise<CodevalancheWorkspaceGitStatus> {
  return (await captureWorkspaceGitStatus({ ...input, reuseUntrackedStatusCache: true })).status
}

async function captureWorkspaceGitStatus(input: {
  workspaceRoot: string
  cache?: CodevalancheGitStatusCache
  reuseUntrackedStatusCache?: boolean
}): Promise<{
  status: CodevalancheWorkspaceGitStatus
  untrackedContent: Map<string, CodevalancheUntrackedContentIdentity>
}> {
  const repository = await requireBoundWorkspaceGitRepository(input.workspaceRoot)
  const cwd = input.workspaceRoot

  // ONE parser owns `git status` for the whole product. This used to run
  // `--porcelain=v1` and re-split it inline, which meant the tested read model
  // and the shipped read were two different interpretations of Git's output.
  //
  // FRESH, NOT CACHE-FIRST — and that is a measured decision, not an oversight.
  // `readCodevalancheGitStatusCached` keys on (repository, HEAD oid, index mtime,
  // index size). A user saving a file in their editor moves NONE of those, so
  // the cached model answers "clean" for a working tree that is not, and the
  // Changes workbench shows the user an empty list of their own edits. That is
  // not a hypothetical: wiring the cached reader here turned the shipped route
  // test red with `unstaged: []` against two modified files.
  //
  // The cache is still written and still honours every write door's
  // invalidation, so a caller whose question really is index-shaped keeps it.
  // A read that includes working-tree state cannot be served from a key that
  // does not observe the working tree.
  const capture = await readCodevalancheGitStatus({
    repositoryPath: cwd,
    cache: input.cache ?? codevalancheGitStatusCache,
  })
  const [stagedPatch, unstagedPatch, diffTotals, trackedAppStateWarning] = await Promise.all([
    readWorkspaceGitTrackedPatch(cwd, true),
    readWorkspaceGitTrackedPatch(cwd, false),
    readWorkspaceGitDiffTotals(cwd),
    readCodevalancheTrackedAppStateWarning(cwd, capture.key, capture.cacheable),
  ])

  const grouped = groupWorkspaceGitStatusModel(capture.model)
  const untrackedContent = await readCodevalancheUntrackedContentIdentities(cwd, grouped.untracked.map((entry) => entry.path), {
    reuseStatusCache: input.reuseUntrackedStatusCache === true,
  })

  const status: CodevalancheWorkspaceGitStatus = {
    repositoryRoot: repository.repositoryRoot!,
    trackedAppStateWarning,
    headSha: repository.headSha,
    branch: capture.model.branch.headBranch,
    detached: capture.model.branch.detached,
    upstream: capture.model.branch.upstream,
    ahead: capture.model.branch.ahead,
    behind: capture.model.branch.behind,
    staged: grouped.staged,
    unstaged: grouped.unstaged,
    untracked: grouped.untracked,
    statusToken: createHash("sha256").update(JSON.stringify({
      headSha: repository.headSha,
      porcelain: fingerprintWorkspaceGitStatusModel(capture.model),
      stagedPatch,
      unstagedPatch,
      untrackedContent: [...untrackedContent],
    })).digest("hex"),
    diffTotals,
  }
  return { status, untrackedContent }
}

/**
 * Projects the porcelain-v2 read model onto the three groups the Changes
 * workbench renders.
 *
 * It iterates `model.entries`, NOT `model.staged`/`model.unstaged`. Those two
 * arrays exclude unmerged entries by design — the read model reports conflicts
 * in their own `conflicted` bucket — and a workbench that consumed them would
 * silently stop showing conflicted files. Here a conflict keeps the v1
 * behaviour it has always had: both of its columns are non-empty, so it appears
 * in both groups and the user can see it.
 */
export function groupWorkspaceGitStatusModel(model: CodevalancheGitStatusReadModel): {
  readonly staged: readonly CodevalancheWorkspaceGitChange[]
  readonly unstaged: readonly CodevalancheWorkspaceGitChange[]
  readonly untracked: readonly CodevalancheWorkspaceGitChange[]
} {
  const staged: CodevalancheWorkspaceGitChange[] = []
  const unstaged: CodevalancheWorkspaceGitChange[] = []
  const untracked: CodevalancheWorkspaceGitChange[] = []
  for (const entry of model.entries) {
    // Ignored files were never part of this surface; `--untracked-files=all`
    // without `--ignored` does not produce them, and the skip is defence in
    // depth rather than a filter the user could be surprised by.
    if (entry.kind === "ignored") continue
    const change = toWorkspaceGitChange(entry)
    if (entry.kind === "untracked") {
      untracked.push(change)
      continue
    }
    if (change.indexStatus !== " ") staged.push(change)
    if (change.worktreeStatus !== " ") unstaged.push(change)
  }
  return { staged, unstaged, untracked }
}

/**
 * Porcelain v2 writes `.` for "this column is unchanged" where v1 wrote a
 * space, and reports an untracked file as `. ?` rather than `??`. The workbench
 * contract, the client model and every existing test speak v1's alphabet, so
 * the translation happens here, once, instead of in each reader.
 */
function toWorkspaceGitChange(entry: CodevalancheGitStatusEntry): CodevalancheWorkspaceGitChange {
  if (entry.kind === "untracked") {
    return { path: entry.path, indexStatus: "?", worktreeStatus: "?", renamedFrom: null }
  }
  return {
    path: entry.path,
    indexStatus: entry.indexStatus === "." ? " " : entry.indexStatus,
    worktreeStatus: entry.worktreeStatus === "." ? " " : entry.worktreeStatus,
    renamedFrom: entry.originPath,
  }
}

/**
 * The status half of `statusToken`.
 *
 * Deliberately excludes the branch's upstream and ahead/behind counts. Those
 * move on a `git fetch`, which changes nothing the user reviewed, and folding
 * them in would refuse a perfectly valid stage as "stale". HEAD is already a
 * separate field of the token.
 */
function fingerprintWorkspaceGitStatusModel(model: CodevalancheGitStatusReadModel): string {
  return JSON.stringify(model.entries.map((entry) => [
    entry.kind,
    entry.path,
    entry.originPath,
    entry.indexStatus,
    entry.worktreeStatus,
    entry.headOid,
    entry.indexOid,
    entry.headMode,
    entry.indexMode,
    entry.worktreeMode,
    entry.submodule,
    entry.stageOids,
  ]))
}

/**
 * Both halves of the numstat read. A failure degrades to `null` rather than to
 * zeroes: totals are a decoration on the file list, and taking down the whole
 * Changes view because line counts could not be read would be the wrong trade —
 * but reporting "+0 −0" for an unreadable diff would be a lie.
 */
async function readWorkspaceGitDiffTotals(
  cwd: string,
): Promise<CodevalancheWorkspaceGitDiffTotals | null> {
  try {
    const [staged, unstaged] = await Promise.all([
      readCodevalancheGitDiffTotals({ repositoryPath: cwd, staged: true, maxBuffer: 16 * 1024 * 1024 }),
      readCodevalancheGitDiffTotals({ repositoryPath: cwd, staged: false, maxBuffer: 16 * 1024 * 1024 }),
    ])
    return { staged, unstaged }
  } catch {
    return null
  }
}

/**
 * The exact diff for one validated path, in the group the caller is reviewing.
 *
 * An untracked file has no Git-side predecessor, so it is rendered with
 * `--no-index` against the empty tree rather than being silently reported as
 * having no changes.
 */
/**
 * The Source Control patch for one file.
 *
 * `ignoreWhitespace` goes to GIT, not to the renderer: the flags below are
 * `CODEVALANCHE_GIT_IGNORE_WHITESPACE_ARGS`, the same definition of "whitespace"
 * the in-process read-model engine uses, so the two surfaces cannot disagree
 * about the same file. Hiding those lines after the fact would leave the hunk
 * headers and line counts describing rows the user was told were not there.
 *
 * Whitespace-blind patches are display-only. Hunk actions reread with
 * ignoreWhitespace=false and preserve patch bytes before sending them to apply.
 */
export async function readWorkspaceGitFileDiff(input: {
  workspaceRoot: string
  filePath: string
  group: CodevalancheWorkspaceGitChangeGroup
  ignoreWhitespace?: boolean
}, outputEncoding: "utf8" | "latin1" = "utf8"): Promise<string> {
  await requireBoundWorkspaceGitRepository(input.workspaceRoot)
  const filePath = assertWorkspaceGitRepositoryRelativePath(input.filePath)
  const cwd = input.workspaceRoot
  const { group, ignoreWhitespace } = input
  const args = buildWorkspaceGitFileDiffArgs({ filePath, group, ignoreWhitespace })

  if (group === "untracked") {
    // Untracked content is not in HEAD or the index, so the only honest
    // comparison is against nothing. Exit code 1 simply means "differs".
    const { stdout } = await execCodevalancheSterileGitAllowingDifference(args, { cwd, maxBuffer: 16 * 1024 * 1024 })
    return stdout
  }

  const { stdout } = await execCodevalancheSterileGit(args, { cwd, maxBuffer: 16 * 1024 * 1024, outputEncoding })
  return stdout
}

/**
 * The exact argv `readWorkspaceGitFileDiff` builds, without running git.
 *
 * Extracted so a test can prove the whitespace flag actually reaches git's
 * argument vector on every group. Running git would prove more, but nothing in
 * the repository's fast lane may spawn one, and "the flag is in argv" is the
 * half this vertical is responsible for — the rest is git's own documented
 * behaviour.
 */
export function buildWorkspaceGitFileDiffArgs(input: {
  filePath: string
  group: CodevalancheWorkspaceGitChangeGroup
  ignoreWhitespace?: boolean
}): string[] {
  const whitespaceArgs = input.ignoreWhitespace === true
    ? [...CODEVALANCHE_GIT_IGNORE_WHITESPACE_ARGS]
    : []
  if (input.group === "untracked") {
    return ["diff", "--no-index", ...whitespaceArgs, "--binary", "--", "/dev/null", input.filePath]
  }
  return [
    "diff",
    ...(input.group === "staged" ? ["--cached"] : []),
    ...whitespaceArgs,
    "--find-renames",
    "--binary",
    "--",
    input.filePath,
  ]
}

/**
 * Stages exactly the named files and nothing else.
 *
 * Every path is validated and then checked against the status the caller
 * actually reviewed, so a request can only move files the user saw. Validation
 * and staleness are settled before the first mutation, which is what keeps a
 * partially-valid request from half-staging.
 */
export async function stageWorkspaceGitPaths(input: {
  workspaceRoot: string
  paths: readonly unknown[]
  expectedStatusToken: unknown
}): Promise<CodevalancheWorkspaceGitStatus> {
  const { paths, status } = await planWorkspaceGitIndexChange({
    workspaceRoot: input.workspaceRoot,
    paths: input.paths,
    expectedStatusToken: input.expectedStatusToken,
    isEligible: (candidate, current) =>
      current.unstaged.some((entry) => entry.path === candidate) ||
      current.untracked.some((entry) => entry.path === candidate),
    ineligibleDetail: "has no working-tree change to stage",
  })
  void status

  try {
    await execCodevalancheSterileGit(["add", "--pathspec-from-file=-", "--pathspec-file-nul"], {
      cwd: input.workspaceRoot, stdin: `${paths.join("\0")}\0`,
    })
  } finally {
    invalidateCodevalancheGitStatusCache(input.workspaceRoot)
  }
  return readWorkspaceGitStatus({ workspaceRoot: input.workspaceRoot })
}

/**
 * Restores the index entry for exactly the named files, leaving working-tree
 * bytes untouched.
 *
 * Uses the pathspec form of reset, which by construction cannot touch the
 * working tree — there is deliberately no `--hard` anywhere in this vertical.
 */
export async function unstageWorkspaceGitPaths(input: {
  workspaceRoot: string
  paths: readonly unknown[]
  expectedStatusToken: unknown
}): Promise<CodevalancheWorkspaceGitStatus> {
  const { paths, status } = await planWorkspaceGitIndexChange({
    workspaceRoot: input.workspaceRoot,
    paths: input.paths,
    expectedStatusToken: input.expectedStatusToken,
    isEligible: (candidate, current) =>
      current.staged.some((entry) => entry.path === candidate),
    ineligibleDetail: "is not staged",
  })
  if (!status.headSha) {
    throw new CodevalancheWorkspaceGitError(
      "unborn_head",
      "This repository has no commit yet, so there is no committed state to restore the index to.",
    )
  }

  try {
    await execCodevalancheSterileGit(["reset", "--quiet", "HEAD", "--pathspec-from-file=-", "--pathspec-file-nul"], {
      cwd: input.workspaceRoot,
      stdin: `${paths.join("\0")}\0`,
    })
  } finally {
    invalidateCodevalancheGitStatusCache(input.workspaceRoot)
  }
  return readWorkspaceGitStatus({ workspaceRoot: input.workspaceRoot })
}

export type CodevalancheWorkspaceGitCommitResult = {
  readonly sha: string
  readonly message: string
  /** The paths the new commit provably contains, read back from the commit. */
  readonly committedPaths: readonly string[]
  readonly status: CodevalancheWorkspaceGitStatus
}

/**
 * Creates one local commit from exactly what is already staged.
 *
 * Nothing is added here: unlike the scaffold snapshot path this never runs
 * `add`, so unstaged and untracked files stay out of the commit by
 * construction rather than by intention. Success is reported only after the
 * resulting commit is read back and its file set compared with the reviewed
 * staged set, so "committed" is never an inference from a zero exit code.
 */
export async function commitWorkspaceGitStagedChanges(input: {
  workspaceRoot: string
  message: unknown
  expectedStatusToken: unknown
}): Promise<CodevalancheWorkspaceGitCommitResult> {
  const message = assertWorkspaceGitCommitMessage(input.message)
  await assertProjectPageIndexSafe(input.workspaceRoot)
  const status = await readWorkspaceGitStatus({ workspaceRoot: input.workspaceRoot })
  assertWorkspaceGitStatusToken({
    expected: input.expectedStatusToken,
    actual: status.statusToken,
  })
  if (status.staged.length === 0) {
    throw new CodevalancheWorkspaceGitError(
      "nothing_staged",
      "Stage at least one file before committing.",
    )
  }

  // A rename can be reported as one entry with an origin or as a delete plus an
  // add, depending on rename detection. Accept either reading of the same move.
  const reviewed = new Set<string>()
  for (const entry of status.staged) {
    reviewed.add(entry.path)
    if (entry.renamedFrom) reviewed.add(entry.renamedFrom)
  }

  const previousHeadSha = status.headSha
  await requireCodevalancheUserGitIdentity(input.workspaceRoot)
  try {
    await execCodevalancheSterileGit(
      [
        "-c",
        "user.useConfigOnly=true",
        "commit",
        "--no-verify",
        "--no-gpg-sign",
        "-m",
        message,
      ],
      { cwd: input.workspaceRoot },
    )
  } finally {
    // A failed `commit` can still have advanced HEAD (the verification below
    // exists because Git's exit code is not the authority here), so the cache
    // has to be dropped on both outcomes.
    invalidateCodevalancheGitStatusCache(input.workspaceRoot)
  }

  const sha = await getWorkspaceGitHeadSha(input.workspaceRoot)
  if (!sha || sha === previousHeadSha) {
    throw new CodevalancheWorkspaceGitError(
      "commit_verification_failed",
      "Git reported success but HEAD did not advance. The index was left as it was; refresh Changes.",
    )
  }

  const committedPaths = await readWorkspaceGitCommitPaths(input.workspaceRoot, sha)
  const unexpected = committedPaths.filter((candidate) => !reviewed.has(candidate))
  const missing = [...reviewed].filter((candidate) => !committedPaths.includes(candidate))
  if (unexpected.length > 0 || missing.length > 0) {
    throw new CodevalancheWorkspaceGitError(
      "commit_verification_failed",
      `Commit ${sha} does not match the reviewed staged set. Review the repository before continuing.`,
    )
  }

  return {
    sha,
    message,
    committedPaths,
    status: await readWorkspaceGitStatus({ workspaceRoot: input.workspaceRoot }),
  }
}

/**
 * Reads back the exact paths a commit touched, so the verified set comes from
 * the repository rather than from what the caller intended.
 */
async function readWorkspaceGitCommitPaths(workspaceRoot: string, sha: string) {
  const { stdout } = await execCodevalancheSterileGit(
    ["show", "--pretty=format:", "--name-only", "--no-renames", "--diff-merges=first-parent", "-z", sha],
    { cwd: workspaceRoot, maxBuffer: 16 * 1024 * 1024 },
  )
  return [...new Set(stdout.split("\0").filter(Boolean))]
}

async function planWorkspaceGitIndexChange(input: {
  workspaceRoot: string
  paths: readonly unknown[]
  expectedStatusToken: unknown
  isEligible: (candidate: string, status: CodevalancheWorkspaceGitStatus) => boolean
  ineligibleDetail: string
}): Promise<{ paths: string[]; status: CodevalancheWorkspaceGitStatus; untrackedContent: Map<string, CodevalancheUntrackedContentIdentity> }> {
  if (!Array.isArray(input.paths) || input.paths.length === 0) {
    throw new CodevalancheWorkspaceGitError(
      "paths_required",
      "Select at least one file before staging or unstaging.",
    )
  }
  const paths = [...new Set(input.paths.map(assertWorkspaceGitRepositoryRelativePath))]
  const { status, untrackedContent } = await captureWorkspaceGitStatus({ workspaceRoot: input.workspaceRoot })
  assertWorkspaceGitStatusToken({
    expected: input.expectedStatusToken,
    actual: status.statusToken,
  })

  for (const candidate of paths) {
    if (!input.isEligible(candidate, status)) {
      throw new CodevalancheWorkspaceGitError(
        "path_not_changed",
        `"${candidate}" ${input.ineligibleDetail} in the reviewed status. Refresh Changes and try again.`,
      )
    }
  }
  return { paths, status, untrackedContent }
}

async function requireBoundWorkspaceGitRepository(workspaceRoot: string) {
  const repository = await inspectWorkspaceGitRepository(workspaceRoot)
  if (repository.gitMissing) refuseMissingCodevalancheGit()
  if (repository.containingRepositoryRoot) throw new CodevalancheWorkspaceGitError("inside_another_repository", `This folder belongs to the Git repository at ${repository.containingRepositoryRoot}. Open that repository root as a project to use Git.`, repository.containingRepositoryRoot)
  if (!repository.initialized || !repository.repositoryRoot) {
    throw new CodevalancheWorkspaceGitError(
      "repository_not_initialized",
      "This workspace is not the top level of a Git repository.",
    )
  }
  return repository
}

async function readWorkspaceGitTrackedPatch(cwd: string, cached: boolean) {
  return readCodevalancheGitTrackedPatchFingerprint(cwd, cached)
}

/**
 * `git diff --no-index` reports a difference with exit code 1, which is not a
 * failure. Anything else still raises.
 */
async function execCodevalancheSterileGitAllowingDifference(
  args: string[],
  options: { cwd: string; maxBuffer?: number },
) {
  try {
    return await execCodevalancheSterileGit(args, options)
  } catch (error) {
    const exitCode = typeof error === "object" && error !== null && "code" in error
      ? (error as { code?: unknown }).code
      : null
    const stdout = typeof error === "object" && error !== null && "stdout" in error
      ? (error as { stdout?: unknown }).stdout
      : null
    if (exitCode === 1 && typeof stdout === "string") {
      return { stdout, stderr: "" }
    }
    throw error
  }
}

/**
 * Parses `status --porcelain=v1 -z`. NUL framing is what makes paths with
 * spaces, quotes, or newlines survive intact; rename entries carry their origin
 * in a second record.
 */
async function workspaceGitHasNoExecutableFilters(workspaceRoot: string) {
  const inspection = await inspectCodevalancheGitExternalFilters(workspaceRoot)
  if (!inspection.ok) {
    return false
  }
  return inspection.names.length === 0
}

async function writeCodevalancheManagedGitMarker(workspaceRoot: string) {
  const markerPath = await resolveCodevalancheManagedGitMarkerPath(workspaceRoot)
  await createExclusiveFile(/*turbopackIgnore: true*/ markerPath, `${CODEVALANCHE_MANAGED_GIT_MARKER}\n`)
}

async function isCodevalancheManagedWorkspaceGitRepo(workspaceRoot: string) {
  try {
    const markerPath = await resolveCodevalancheManagedGitMarkerPath(workspaceRoot)
    return (await fs.readFile(/*turbopackIgnore: true*/ markerPath, "utf8")).trim() === CODEVALANCHE_MANAGED_GIT_MARKER
  } catch {
    return false
  }
}

async function resolveCodevalancheManagedGitMarkerPath(workspaceRoot: string) {
  const [{ stdout: gitDirOutput }, { stdout: markerOutput }] = await Promise.all([
    execCodevalancheSterileGit(["rev-parse", "--absolute-git-dir"], { cwd: workspaceRoot }),
    execCodevalancheSterileGit(["rev-parse", "--git-path", CODEVALANCHE_MANAGED_GIT_MARKER], {
      cwd: workspaceRoot,
    }),
  ])
  const gitDir = path.resolve(gitDirOutput.trim())
  const rawMarkerPath = markerOutput.trim()
  const markerPath = path.resolve(workspaceRoot, rawMarkerPath)
  const relative = path.relative(gitDir, markerPath)
  if (
    !rawMarkerPath ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error("codevalanche_workspace_git_marker_outside_git_dir")
  }
  return markerPath
}

async function unstageWorkspaceGitIndex(workspaceRoot: string) {
  try {
    await execCodevalancheSterileGit(["reset", "--mixed", "--quiet"], {
      cwd: workspaceRoot,
    })
  } catch {
    // A freshly initialized repository may not have HEAD yet. Path-scoped
    // commits are only used after scaffold, but keep the helper tolerant.
  }
}

export async function assertProjectPageIndexSafe(workspaceRoot: string): Promise<void> {
  const { stdout } = await execCodevalancheSterileGit(PAGE_INDEX_CHECK, { cwd: workspaceRoot })
  if (stdout) {
    throw new CodevalancheWorkspaceGitError("private_page_staged", "Private project page data is staged. Review the Git index before committing.")
  }
}

async function hasStagedWorkspaceGitChanges(workspaceRoot: string) {
  try {
    await execCodevalancheSterileGit(
      ["diff", "--cached", "--quiet", "--exit-code"],
      { cwd: workspaceRoot },
    )
    return false
  } catch (error) {
    const exitCode = typeof error === "object" && error !== null && "code" in error
      ? (error as { code?: unknown }).code
      : null
    if (exitCode === 1) {
      return true
    }
    throw error
  }
}

/**
 * The subset of a path scope `git add` can actually act on: the paths that are
 * still on disk, plus the ones git already tracks (so a deletion is recorded).
 * A path that is neither is a no-op, and git spells a no-op as a fatal error.
 */
export async function selectStageableWorkspaceGitPaths(
  workspaceRoot: string,
  paths: readonly string[],
): Promise<string[]> {
  if (paths.length === 0) return []
  const tracked = new Set<string>()
  try {
    for (const batch of batchWorkspaceGitPaths(paths)) {
      const listed = await execCodevalancheSterileGit(["ls-files", "-z", "--", ...batch], {
        cwd: workspaceRoot,
      })
      for (const entry of listed.stdout.split("\0")) {
        if (entry) tracked.add(entry)
      }
    }
  } catch {
    // An unreadable index is not a reason to drop the scope: fall through and
    // let the existence check below decide, exactly as it would for a fresh
    // repository.
  }
  const stageable: string[] = []
  for (const candidate of paths) {
    if (tracked.has(candidate)) {
      stageable.push(candidate)
      continue
    }
    try {
      await fs.access(path.join(workspaceRoot, candidate))
      stageable.push(candidate)
    } catch {
      // Never tracked, no longer here: nothing to stage.
    }
  }
  return stageable
}

function normalizeGitPaths(paths: string[] | undefined) {
  return [...new Set((paths || []).map((candidate) => candidate.replace(/\\/g, "/"))
    .filter((candidate) => candidate.trim().length > 0 && !candidate.startsWith("/") && !climbsCodevalancheWorkspacePath(candidate)))]
}

// ls-files and diff have no pathspec-from-file input. Leave room for the
// executable/config arguments and Windows quoting below the 32K limit.
function batchWorkspaceGitPaths(paths: readonly string[]): string[][] {
  const batches: string[][] = []
  let batch: string[] = []
  let length = 0
  for (const candidate of paths) {
    const cost = candidate.length * 2 + 3
    if (length + cost > 12_000 && batch.length) {
      batches.push(batch)
      batch = []
      length = 0
    }
    batch.push(candidate)
    length += cost
  }
  if (batch.length) batches.push(batch)
  return batches
}

function normalizeComparablePath(value: string) {
  const resolved = path.resolve(value).replace(/\\/g, "/").replace(/\/+$/, "")
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

// Preflight every path before discarding any bytes. Inspect parents only:
// unlinking a final-component link does not delete its target. realpath also
// detects volume mount junctions that libuv does not mark as symbolic links.
async function assertWorkspaceGitDiscardPathsContained(cwd: string, paths: readonly string[]) {
  let physicalRoot: string
  try { physicalRoot = await fs.realpath(cwd) }
  catch { throw new CodevalancheWorkspaceGitError("path_check_failed", "The repository path could not be checked. Nothing was discarded.") }
  for (const candidate of paths) {
    const segments = candidate.split("/")
    for (let index = 1; index < segments.length; index += 1) {
      const parentName = segments.slice(0, index).join("/")
      const parent = path.resolve(cwd, ...segments.slice(0, index))
      try {
        const stats = await fs.lstat(parent)
        const physicalParent = await fs.realpath(parent)
        const relative = path.relative(physicalRoot, physicalParent)
        if (stats.isSymbolicLink() || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
          throw new CodevalancheWorkspaceGitError("path_through_link", `"${candidate}" passes through the link "${parentName}". Nothing was discarded.`)
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") break
        if (error instanceof CodevalancheWorkspaceGitError) throw error
        throw new CodevalancheWorkspaceGitError("path_check_failed", `"${parentName}" could not be checked for links. Nothing was discarded.`)
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Discard and per-hunk operations
// ---------------------------------------------------------------------------

export type CodevalancheWorkspaceGitHunkOperation = "stage" | "unstage" | "discard"

/**
 * THE ONLY FUNCTION IN THIS MODULE THAT THROWS AWAY WORKING-TREE BYTES.
 *
 * It refuses unless the caller passes `confirm: true`, which the route only
 * forwards after the panel has shown the user which files it is about to
 * discard. Tracked changes are undone by applying the reviewed unstaged patch
 * in reverse (a deleted file comes back, a modified file returns to its index
 * version); untracked files are removed from disk after a containment check.
 * Staged changes are NOT discarded here: unstage first, then discard, so the
 * two steps are visible as two decisions.
 */
export async function discardWorkspaceGitPaths(input: {
  workspaceRoot: string
  paths: readonly unknown[]
  expectedStatusToken: unknown
  confirm: unknown
}): Promise<CodevalancheWorkspaceGitStatus> {
  if (input.confirm !== true) {
    throw new CodevalancheWorkspaceGitError(
      "discard_confirmation_required",
      "Discarding changes cannot be undone. Confirm the files to discard first.",
    )
  }
  const { paths, status, untrackedContent } = await planWorkspaceGitIndexChange({
    workspaceRoot: input.workspaceRoot,
    paths: input.paths,
    expectedStatusToken: input.expectedStatusToken,
    isEligible: (candidate, current) =>
      current.unstaged.some((entry) => entry.path === candidate) ||
      current.untracked.some((entry) => entry.path === candidate),
    ineligibleDetail: "has no working-tree change to discard",
  })
  const tracked = paths.filter((candidate) => status.unstaged.some((entry) => entry.path === candidate))
  const untracked = paths.filter((candidate) => status.untracked.some((entry) => entry.path === candidate))
  const cwd = input.workspaceRoot

  await assertWorkspaceGitDiscardPathsContained(cwd, paths)
  for (const candidate of untracked) {
    await assertCodevalancheUntrackedContentCurrent(cwd, candidate, untrackedContent.get(candidate))
  }

  try {
    if (tracked.length > 0) {
      const patches: string[] = []
      for (const batch of batchWorkspaceGitPaths(tracked)) {
        const { stdout } = await execCodevalancheSterileGit(
          ["diff", "--binary", "--", ...batch],
          { cwd, maxBuffer: 16 * 1024 * 1024, outputEncoding: "latin1" },
        )
        patches.push(stdout)
      }
      const patch = patches.join("")
      if (patch.trim()) {
        await execCodevalancheSterileGit(
          ["apply", "--reverse", "--whitespace=nowarn"],
          { cwd, stdin: Buffer.from(patch, "latin1"), maxBuffer: 16 * 1024 * 1024 },
        )
      }
    }
    for (const candidate of untracked) {
      const absolute = path.resolve(cwd, candidate)
      const relative = path.relative(path.resolve(cwd), absolute)
      if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
        throw new CodevalancheWorkspaceGitError("path_invalid", `"${candidate}" is outside the repository.`)
      }
      await assertWorkspaceGitDiscardPathsContained(cwd, [candidate])
      await assertCodevalancheUntrackedContentCurrent(cwd, candidate, untrackedContent.get(candidate))
      await fs.unlink(/*turbopackIgnore: true*/ absolute)
    }
  } finally {
    invalidateCodevalancheGitStatusCache(cwd)
  }
  return readWorkspaceGitStatus({ workspaceRoot: cwd })
}

/**
 * The hunks of one file in one group, parsed from the exact patch `git apply`
 * would receive. Always read WITHOUT whitespace-ignoring, because a patch
 * produced with `-w` is not applicable; the panel may show a whitespace-blind
 * diff, but a hunk it acts on is always the real one.
 */
export async function readWorkspaceGitFileHunks(input: {
  workspaceRoot: string
  filePath: string
  group: CodevalancheWorkspaceGitChangeGroup
}): Promise<CodevalancheGitFilePatch> {
  const patch = await readWorkspaceGitFileDiff({
    workspaceRoot: input.workspaceRoot,
    filePath: input.filePath,
    group: input.group,
    ignoreWhitespace: false,
  })
  return parseCodevalancheGitFilePatch(patch)
}

/**
 * Stages, unstages or discards exactly one hunk.
 *
 * The hunk is identified by index AND header: a patch that moved under the
 * panel (a save between read and click) fails as `hunk_stale` rather than
 * applying the neighbour that now sits at that index. Discard requires the
 * same explicit confirmation as a whole-file discard.
 */
export async function applyWorkspaceGitHunk(input: {
  workspaceRoot: string
  filePath: unknown
  group: unknown
  hunkIndex: unknown
  hunkHeader: unknown
  operation: CodevalancheWorkspaceGitHunkOperation
  expectedStatusToken: unknown
  confirm?: unknown
}): Promise<CodevalancheWorkspaceGitStatus> {
  const filePath = assertWorkspaceGitRepositoryRelativePath(input.filePath)
  const expectedGroup: CodevalancheWorkspaceGitChangeGroup = input.operation === "unstage" ? "staged" : "unstaged"
  if (input.group !== expectedGroup) {
    throw new CodevalancheWorkspaceGitError(
      "group_invalid",
      input.operation === "unstage"
        ? "Only a staged hunk can be unstaged."
        : "Only an unstaged hunk can be staged or discarded; an untracked file is staged whole.",
    )
  }
  if (input.operation === "discard" && input.confirm !== true) {
    throw new CodevalancheWorkspaceGitError(
      "discard_confirmation_required",
      "Discarding a hunk cannot be undone. Confirm it first.",
    )
  }
  if (input.operation === "discard") {
    await assertWorkspaceGitDiscardPathsContained(input.workspaceRoot, [filePath])
  }
  // The fresh status read binds the repository before inspecting the index.
  const status = await readWorkspaceGitStatus({ workspaceRoot: input.workspaceRoot })
  assertWorkspaceGitStatusToken({ expected: input.expectedStatusToken, actual: status.statusToken })
  const listed = expectedGroup === "staged" ? status.staged : status.unstaged
  if (!listed.some((entry) => entry.path === filePath)) {
    throw new CodevalancheWorkspaceGitError(
      "path_not_changed",
      `"${filePath}" is not ${expectedGroup} in the reviewed status. Refresh Changes and try again.`,
    )
  }
  const rawPatch = await readWorkspaceGitFileDiff({ workspaceRoot: input.workspaceRoot, filePath, group: expectedGroup }, "latin1")
  const parsed = parseCodevalancheGitFilePatch(rawPatch)
  if (parsed.binary || parsed.hunks.length === 0) {
    throw new CodevalancheWorkspaceGitError("hunk_unavailable", `"${filePath}" has no text hunks to act on.`)
  }
  const hunkIndex = typeof input.hunkIndex === "number" ? input.hunkIndex : Number.NaN
  const hunk = selectCodevalancheGitHunk({
    patch: parsed,
    hunkIndex,
    hunkHeader: typeof input.hunkHeader === "string"
      && parsed.hunks[hunkIndex]
      && Buffer.from(parsed.hunks[hunkIndex]!.header, "latin1").toString("utf8") === input.hunkHeader
      ? parsed.hunks[hunkIndex]!.header : "",
  })
  if (!hunk) {
    throw new CodevalancheWorkspaceGitError(
      "hunk_stale",
      "That hunk is no longer where the panel saw it. Refresh Changes and try again.",
    )
  }
  const patch = buildCodevalancheGitHunkPatch({ patch: parsed, hunkIndexes: [hunk.index] })
  const args = input.operation === "stage"
    ? ["apply", "--cached", "--whitespace=nowarn"]
    : input.operation === "unstage"
      ? ["apply", "--cached", "--reverse", "--whitespace=nowarn"]
      : ["apply", "--reverse", "--whitespace=nowarn"]
  try {
    await execCodevalancheSterileGit(args, { cwd: input.workspaceRoot, stdin: Buffer.from(patch, "latin1"), maxBuffer: 16 * 1024 * 1024 })
  } finally {
    invalidateCodevalancheGitStatusCache(input.workspaceRoot)
  }
  return readWorkspaceGitStatus({ workspaceRoot: input.workspaceRoot })
}

