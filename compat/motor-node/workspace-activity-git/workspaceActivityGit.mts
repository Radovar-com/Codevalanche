import path from "node:path"
import { ensureCodevalancheAppStateExcludedFromGit } from "../../../lib/codevalanche/workspace/git/codevalancheAppStateGitExclude.ts"
import { requireCodevalancheUserGitIdentity, CodevalancheGitIdentityMissingError } from "../../../lib/codevalanche/workspace/git/codevalancheSterileGitConfig.ts"

import {
  CodevalancheSterileGitError,
  CodevalancheGitExternalFilterBlockedError,
  execCodevalancheSterileGit,
  runCodevalancheSterileGit,
} from "../../../lib/codevalanche/workspace/git/codevalancheSterileGit.ts"
import { describeCodevalancheGitFailure, type CodevalancheGitPlainWordsCode } from "../../../lib/codevalanche/workspace/git/gitPlainWords.ts"
import { invalidateCodevalancheGitStatusCache } from "../../../lib/codevalanche/workspace/git/gitStatusCacheRegistry.ts"
import { assertWorkspaceGitCanInitialize, inspectWorkspaceGitRepository, CodevalancheWorkspaceGitError } from "../../../lib/codevalanche/workspace/workspaceGit.ts"
import { applyCodevalancheGitBranchPrefix } from "./workspaceGitSettings.mts"
import { withCodevalancheWorkspaceMutationLock } from "../../../lib/codevalanche/workspace/workspaceMutationMutex.ts"
import type { CodevalancheWorkspaceGitRepositoryState } from "../../../lib/codevalanche/workspace/workspaceGitModel.ts"

import type {
  CodevalancheWorkspaceActivityGitMutation,
  CodevalancheWorkspaceActivityGitMutationResult,
  CodevalancheWorkspaceActivityGitPolicy,
  CodevalancheWorkspaceActivityGitProgress,
  CodevalancheWorkspaceActivityGitState,
} from "../../../lib/codevalanche/workspace/workspaceActivityGit.ts"

type CodevalancheWorkspaceActivityGitProgressPhase = CodevalancheWorkspaceActivityGitProgress["phase"]
type CodevalancheWorkspaceActivityGitBranch = CodevalancheWorkspaceActivityGitState["branches"][number]

class CodevalancheWorkspaceActivityGitInputError extends Error {
  readonly code = "activity_git_intent_invalid"

  constructor(message: string) {
    super(message)
    this.name = "CodevalancheWorkspaceActivityGitInputError"
  }
}

const ACTIVITY_GIT_ACTIONS = new Set<CodevalancheWorkspaceActivityGitMutation["action"]>([
  "init",
  "commit",
  "push",
  "pull",
  "commit_and_push",
  "fetch",
  "create_branch",
  "checkout_branch",
])

function isCodevalancheWorkspaceActivityGitAction(value: unknown): value is CodevalancheWorkspaceActivityGitMutation["action"] {
  return typeof value === "string" && ACTIVITY_GIT_ACTIONS.has(value as CodevalancheWorkspaceActivityGitMutation["action"])
}

/** Parses the API's closed intent union. Git argv, cwd, URLs, and refspecs are never accepted. */
export function parseCodevalancheWorkspaceActivityGitMutation(value: unknown): CodevalancheWorkspaceActivityGitMutation {
  if (!isPlainRecord(value) || !isCodevalancheWorkspaceActivityGitAction(value.action)) {
    throw new CodevalancheWorkspaceActivityGitInputError("A supported Activity Git action is required.")
  }
  const action = value.action
  const allowed = action === "init"
    ? new Set(["action", "defaultBranch"])
    : action === "commit"
      ? new Set(["action", "message", "confirmDefaultBranch"])
      : action === "push"
        ? new Set(["action", "remote", "setUpstream", "confirmDefaultBranch"])
        : action === "pull"
          ? new Set(["action", "remote", "confirmDefaultBranch"])
          : action === "commit_and_push"
            ? new Set(["action", "message", "remote", "setUpstream", "confirmDefaultBranch"])
            : action === "fetch"
              ? new Set(["action", "remote"])
            : action === "create_branch"
              ? new Set(["action", "name", "checkout", "applyPrefix"])
              : new Set(["action", "name"])
  const unexpected = Object.keys(value).find((key) => !allowed.has(key))
  if (unexpected) throw new CodevalancheWorkspaceActivityGitInputError(`Unexpected Activity Git field: ${unexpected}.`)

  if (action === "init") {
    assertOptionalString(value.defaultBranch, "defaultBranch")
    return { action, ...(value.defaultBranch === undefined ? {} : { defaultBranch: value.defaultBranch as string }) }
  }
  if (action === "commit") {
    assertRequiredString(value.message, "message")
    assertOptionalBoolean(value.confirmDefaultBranch, "confirmDefaultBranch")
    return { action, message: value.message, ...(value.confirmDefaultBranch === undefined ? {} : { confirmDefaultBranch: value.confirmDefaultBranch as boolean }) }
  }
  if (action === "push") {
    assertOptionalString(value.remote, "remote")
    assertOptionalBoolean(value.setUpstream, "setUpstream")
    assertOptionalBoolean(value.confirmDefaultBranch, "confirmDefaultBranch")
    return {
      action,
      ...(value.remote === undefined ? {} : { remote: value.remote as string }),
      ...(value.setUpstream === undefined ? {} : { setUpstream: value.setUpstream as boolean }),
      ...(value.confirmDefaultBranch === undefined ? {} : { confirmDefaultBranch: value.confirmDefaultBranch as boolean }),
    }
  }
  if (action === "pull") {
    assertOptionalString(value.remote, "remote")
    assertOptionalBoolean(value.confirmDefaultBranch, "confirmDefaultBranch")
    return {
      action,
      ...(value.remote === undefined ? {} : { remote: value.remote as string }),
      ...(value.confirmDefaultBranch === undefined ? {} : { confirmDefaultBranch: value.confirmDefaultBranch as boolean }),
    }
  }
  if (action === "commit_and_push") {
    assertRequiredString(value.message, "message")
    assertOptionalString(value.remote, "remote")
    assertOptionalBoolean(value.setUpstream, "setUpstream")
    assertOptionalBoolean(value.confirmDefaultBranch, "confirmDefaultBranch")
    return {
      action,
      message: value.message,
      ...(value.remote === undefined ? {} : { remote: value.remote as string }),
      ...(value.setUpstream === undefined ? {} : { setUpstream: value.setUpstream as boolean }),
      ...(value.confirmDefaultBranch === undefined ? {} : { confirmDefaultBranch: value.confirmDefaultBranch as boolean }),
    }
  }
  if (action === "fetch") {
    assertOptionalString(value.remote, "remote")
    return { action, ...(value.remote === undefined ? {} : { remote: value.remote as string }) }
  }
  assertRequiredString(value.name, "name")
  if (action === "create_branch") {
    assertOptionalBoolean(value.checkout, "checkout")
    assertOptionalBoolean(value.applyPrefix, "applyPrefix")
    return {
      action,
      name: value.name,
      ...(value.checkout === undefined ? {} : { checkout: value.checkout as boolean }),
      ...(value.applyPrefix === undefined ? {} : { applyPrefix: value.applyPrefix as boolean }),
    }
  }
  return { action, name: value.name }
}

type StatusRead = Pick<CodevalancheWorkspaceActivityGitState,
  "headSha" | "currentBranch" | "detached" | "upstream" | "ahead" | "behind" |
  "staged" | "unstaged" | "untracked" | "conflicted" | "dirty">

const EMPTY_STATUS: StatusRead = {
  headSha: null,
  currentBranch: null,
  detached: false,
  upstream: null,
  ahead: 0,
  behind: 0,
  staged: 0,
  unstaged: 0,
  untracked: 0,
  conflicted: 0,
  dirty: false,
}

export async function readCodevalancheWorkspaceActivityGitState(input: {
  workspaceRoot: string
  /** Activity supplies its already captured repository/status/remote reading. */
  supplied?: {
    repository: CodevalancheWorkspaceGitRepositoryState
    status: StatusRead
    remoteOutput: string
  }
  readGit?: ActivityGitRead
}): Promise<CodevalancheWorkspaceActivityGitState> {
  const workspaceRoot = path.resolve(input.workspaceRoot)
  const repository = input.supplied?.repository ?? await inspectWorkspaceGitRepository(workspaceRoot)
  const readGit = input.readGit ?? ((args: string[]) => execCodevalancheSterileGit(args, { cwd: workspaceRoot }))
  if (repository.gitMissing) throw new CodevalancheWorkspaceGitError("git_not_installed", "Git is not installed on this computer.")
  if (!repository.initialized) {
    return {
      initialized: false,
      canInitialize: !repository.containingRepositoryRoot,
      containingRepositoryRoot: repository.containingRepositoryRoot ?? null,
      repositoryRoot: null,
      ...EMPTY_STATUS,
      defaultBranch: null,
      remotes: [],
      branches: [],
    }
  }

  const [status, remotes, worktrees] = await Promise.all([
    input.supplied ? input.supplied.status : readStatus(workspaceRoot),
    input.supplied ? parseRemotes(input.supplied.remoteOutput) : readRemotes(readGit),
    readWorktrees(readGit),
  ])
  const branchRead = await readBranches(readGit, worktrees.paths)
  // Unknown worktree occupancy must not advertise another branch as runnable.
  const branches = worktrees.available ? branchRead.branches : branchRead.branches.filter(branch => branch.current)
  const defaultBranch = await readDefaultBranch(readGit, remotes, branches, input.supplied !== undefined)
    || (["main", "master"].includes(status.currentBranch || "") ? status.currentBranch : null)
  return {
    initialized: true,
    canInitialize: false,
    containingRepositoryRoot: null,
    repositoryRoot: repository.repositoryRoot,
    ...status,
    defaultBranch,
    remotes,
    branches,
    worktreePath: worktrees.available && worktrees.mainPath
      ? comparableWorkspacePath(worktrees.mainPath) === comparableWorkspacePath(workspaceRoot) ? null : workspaceRoot
      : undefined,
    metadataAvailability: { branches: branchRead.available, worktrees: worktrees.available },
  }
}

export async function mutateCodevalancheWorkspaceActivityGit(input: {
  workspaceRoot: string
  mutation: CodevalancheWorkspaceActivityGitMutation
  policy?: CodevalancheWorkspaceActivityGitPolicy
  onProgress?: (progress: CodevalancheWorkspaceActivityGitProgress) => void
}): Promise<CodevalancheWorkspaceActivityGitMutationResult> {
  const workspaceRoot = path.resolve(input.workspaceRoot)
  const policy = input.policy ?? {}
  return withCodevalancheWorkspaceMutationLock(codevalancheWorkspaceActivityGitMutationLockKey(workspaceRoot), async () => {
    const trail: CodevalancheWorkspaceActivityGitProgress[] = []
    const progress = (phase: CodevalancheWorkspaceActivityGitProgressPhase, message: string) => {
      trail.push({ phase, message })
      input.onProgress?.({ phase, message })
    }
    progress("validating", "Validating repository and requested Git action.")
    let state = await readCodevalancheWorkspaceActivityGitState({ workspaceRoot })
    let pushReceipt: CodevalancheWorkspaceActivityGitMutationResult["push"] = null
    let createdBranch: string | null = null

    const fail = (
      code: string,
      message: string,
      extra: { detail?: string | null; failure?: CodevalancheGitPlainWordsCode | null } = {},
    ): CodevalancheWorkspaceActivityGitMutationResult => ({
      ok: false,
      code,
      message,
      state,
      progress: [...trail],
      detail: extra.detail ?? null,
      failure: extra.failure ?? null,
      push: pushReceipt,
      createdBranch,
    })

    try {
      if (input.mutation.action === "init") {
        if (state.initialized) return fail("repository_already_initialized", "This workspace is already a Git repository.")
        await assertWorkspaceGitCanInitialize(workspaceRoot)
        const defaultBranch = await validateBranchName(workspaceRoot, input.mutation.defaultBranch || "main")
        if (!defaultBranch.ok) return fail(defaultBranch.code, defaultBranch.message)
        progress("initializing", `Initializing ${defaultBranch.value}.`)
        await execCodevalancheSterileGit(["init", "--initial-branch", defaultBranch.value], { cwd: workspaceRoot })
        await ensureCodevalancheAppStateExcludedFromGit(workspaceRoot)
      } else {
        if (!state.initialized) return fail("repository_not_initialized", "Initialize Git before running this action.")
        if (state.detached && isHeadMutation(input.mutation.action)) {
          return fail("detached_head", "Check out a branch before committing, pulling, or pushing.")
        }

        if (input.mutation.action === "commit") {
          const gate = validateDefaultBranchConfirmation(state, input.mutation.confirmDefaultBranch)
          if (gate) return fail(gate.code, gate.message)
          const commit = await commitAll(workspaceRoot, input.mutation.message, progress)
          if (!commit.ok) return fail(commit.code, commit.message)
        } else if (input.mutation.action === "push") {
          const gate = validateDefaultBranchConfirmation(state, input.mutation.confirmDefaultBranch)
          if (gate) return fail(gate.code, gate.message)
          const push = await pushCurrentBranch(workspaceRoot, state, input.mutation, policy, progress)
          if (!push.ok) return fail(push.code, push.message, { failure: "failure" in push ? push.failure : null })
          pushReceipt = push.receipt
        } else if (input.mutation.action === "fetch") {
          const remote = resolveRemoteName(input.mutation.remote, state)
          if (!remote.ok) return fail(remote.code, remote.message)
          progress("fetching", `Fetching ${remote.value}.`)
          await execCodevalancheSterileGit(["fetch", remote.value], { cwd: workspaceRoot, timeoutMs: 120_000 })
        } else if (input.mutation.action === "pull") {
          const gate = validateDefaultBranchConfirmation(state, input.mutation.confirmDefaultBranch)
          if (gate) return fail(gate.code, gate.message)
          if (state.dirty) return fail("dirty_worktree", "Commit or discard local changes before pulling.")
          const remote = resolveRemoteName(input.mutation.remote, state)
          if (!remote.ok) return fail(remote.code, remote.message)
          progress("pulling", `Pulling ${remote.value} with fast-forward only.`)
          await execCodevalancheSterileGit(["pull", "--ff-only", remote.value, state.currentBranch!], { cwd: workspaceRoot })
        } else if (input.mutation.action === "commit_and_push") {
          const gate = validateDefaultBranchConfirmation(state, input.mutation.confirmDefaultBranch)
          if (gate) return fail(gate.code, gate.message)
          const commit = await commitAll(workspaceRoot, input.mutation.message, progress)
          if (!commit.ok) return fail(commit.code, commit.message)
          state = await readCodevalancheWorkspaceActivityGitState({ workspaceRoot })
          const push = await pushCurrentBranch(workspaceRoot, state, input.mutation, policy, progress)
          if (!push.ok) return fail(push.code, push.message, { failure: "failure" in push ? push.failure : null })
          pushReceipt = push.receipt
        } else if (input.mutation.action === "create_branch") {
          // The prefix is a preference, not a validation: it is applied BEFORE
          // the name is checked, so what Git sees is what the user will see.
          const requested = input.mutation.applyPrefix === false
            ? input.mutation.name
            : applyCodevalancheGitBranchPrefix({ branchPrefix: policy.branchPrefix ?? "", name: input.mutation.name })
          const branch = await validateBranchName(workspaceRoot, requested)
          if (!branch.ok) return fail(branch.code, branch.message)
          if (state.branches.some((candidate) => candidate.kind === "local" && candidate.name === branch.value)) {
            return fail("branch_already_exists", `Branch ${branch.value} already exists.`)
          }
          progress("creating_branch", `Creating ${branch.value}.`)
          await execCodevalancheSterileGit(
            input.mutation.checkout === false
              ? ["branch", branch.value]
              : ["switch", "-c", branch.value],
            { cwd: workspaceRoot },
          )
          createdBranch = branch.value
        } else if (input.mutation.action === "checkout_branch") {
          const branch = await validateBranchName(workspaceRoot, input.mutation.name)
          if (!branch.ok) return fail(branch.code, branch.message)
          if (state.dirty) return fail("dirty_worktree", "Commit or discard local changes before switching branches.")
          const existing = state.branches.find((candidate) => candidate.kind === "local" && candidate.name === branch.value)
          if (!existing) return fail("branch_not_found", `Branch ${branch.value} was not found.`)
          if (existing.worktreePath && normalizeComparablePath(existing.worktreePath) !== normalizeComparablePath(workspaceRoot)) {
            return fail("branch_checked_out_in_other_worktree", `${branch.value} is checked out in ${existing.worktreePath}.`)
          }
          progress("checking_out", `Checking out ${branch.value}.`)
          await execCodevalancheSterileGit(["switch", branch.value], { cwd: workspaceRoot })
        }
      }
    } catch (error) {
      if (error instanceof CodevalancheGitExternalFilterBlockedError) return fail(error.failureCode, error.message, { detail: error.stderr })
      if (error instanceof CodevalancheGitIdentityMissingError) return fail(error.code, error.message)
      if (error instanceof CodevalancheWorkspaceGitError) return fail(error.code, error.message)
      const words = describeCodevalancheGitFailure(error, { localOperation: !["fetch", "pull", "push", "commit_and_push"].includes(input.mutation.action) })
      return fail("git_command_failed", words.message, { detail: words.detail, failure: words.code })
    } finally {
      invalidateCodevalancheGitStatusCache(workspaceRoot)
    }

    progress("refreshing", "Refreshing repository state.")
    state = await readCodevalancheWorkspaceActivityGitState({ workspaceRoot })
    progress("complete", "Git action completed.")
    return {
      ok: true,
      code: "complete",
      message: "Git action completed.",
      state,
      progress: [...trail],
      detail: null,
      failure: null,
      push: pushReceipt,
      createdBranch,
    }
  })
}

async function readStatus(workspaceRoot: string): Promise<StatusRead> {
  const { stdout } = await execCodevalancheSterileGit(["status", "--porcelain=v2", "--branch", "--untracked-files=all"], {
    cwd: workspaceRoot,
  })
  const status: StatusRead = { ...EMPTY_STATUS }
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith("# branch.oid ")) status.headSha = line.slice(13).trim() === "(initial)" ? null : line.slice(13).trim()
    else if (line.startsWith("# branch.head ")) {
      const head = line.slice(14).trim()
      status.detached = head === "(detached)"
      status.currentBranch = status.detached ? null : head
    } else if (line.startsWith("# branch.upstream ")) status.upstream = line.slice(18).trim() || null
    else if (line.startsWith("# branch.ab ")) {
      const match = line.match(/\+(\d+)\s+-(\d+)/)
      status.ahead = Number(match?.[1] || 0)
      status.behind = Number(match?.[2] || 0)
    } else if (line.startsWith("? ")) status.untracked += 1
    else if (/^[12u] /.test(line)) {
      const xy = line.slice(2, 4)
      if (xy[0] && xy[0] !== ".") status.staged += 1
      if (xy[1] && xy[1] !== ".") status.unstaged += 1
      if (line.startsWith("u ") || xy.includes("U") || xy === "AA" || xy === "DD") status.conflicted += 1
    }
  }
  status.dirty = status.staged + status.unstaged + status.untracked + status.conflicted > 0
  return status
}

type ActivityGitRead = (args: string[]) => Promise<{ stdout: string; unavailable?: "output_limit" }>

async function readRemotes(readGit: ActivityGitRead) {
  const { stdout } = await readGit(["remote", "-v"])
  return parseRemotes(stdout)
}

function parseRemotes(stdout: string) {
  return [...new Set(stdout.split(/\r?\n/).map((line) => line.split(/\s+/)[0]?.trim() || "").filter(Boolean))].sort()
}

async function readWorktrees(readGit: ActivityGitRead) {
  const { stdout, unavailable } = await readGit(["worktree", "list", "--porcelain"])
  const result = new Map<string, string>()
  if (unavailable) return { paths: result, mainPath: null, available: false }
  let currentPath = ""
  let mainPath: string | null = null
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) { currentPath = path.resolve(line.slice(9).trim()); mainPath ??= currentPath }
    if (line.startsWith("branch refs/heads/") && currentPath) result.set(line.slice("branch refs/heads/".length).trim(), currentPath)
    if (!line.trim()) currentPath = ""
  }
  return { paths: result, mainPath, available: mainPath !== null }
}

async function readBranches(readGit: ActivityGitRead, worktrees: Map<string, string>) {
  const { stdout, unavailable } = await readGit([
    "for-each-ref",
    "--format=%(refname)%09%(upstream:short)%09%(HEAD)",
    "refs/heads",
    "refs/remotes",
  ])
  if (unavailable) return { branches: [], available: false }
  const branches = stdout.split(/\r?\n/).map((line): CodevalancheWorkspaceActivityGitBranch | null => {
    const [ref = "", upstream = "", head = ""] = line.split("\t")
    if (ref.startsWith("refs/heads/")) {
      const name = ref.slice("refs/heads/".length)
      return { name, kind: "local", current: head.trim() === "*", upstream: upstream || null, worktreePath: worktrees.get(name) || null }
    }
    if (ref.startsWith("refs/remotes/") && !ref.endsWith("/HEAD")) {
      return { name: ref.slice("refs/remotes/".length), kind: "remote", current: false, upstream: null, worktreePath: null }
    }
    return null
  }).filter((branch): branch is CodevalancheWorkspaceActivityGitBranch => branch !== null)
    .sort((left, right) => Number(right.current) - Number(left.current) || left.name.localeCompare(right.name))
  return { branches, available: true }
}

function comparableWorkspacePath(value: string) {
  const normalized = path.resolve(value).replace(/\\/g, "/")
  return process.platform === "win32" ? normalized.toLowerCase() : normalized
}

async function readDefaultBranch(
  readGit: ActivityGitRead,
  remotes: string[],
  branches: CodevalancheWorkspaceActivityGitBranch[],
  strict: boolean,
) {
  for (const remote of ["origin", ...remotes.filter((candidate) => candidate !== "origin")]) {
    if (!remotes.includes(remote)) continue
    try {
      const { stdout } = await readGit(["symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`])
      const branch = stdout.trim().slice(`${remote}/`.length)
      if (branch) return branch
    } catch (error) {
      if (strict) throw error
      // Fall through to conventional local names when the remote has no HEAD symbolic ref.
    }
  }
  for (const name of ["main", "master"]) {
    if (branches.some((branch) => branch.kind === "local" && branch.name === name)) return name
  }
  return null
}

async function validateBranchName(workspaceRoot: string, value: string) {
  const name = value.trim()
  if (!name || name.length > 255 || name.startsWith("-") || /[\0\r\n]/.test(name)) {
    return { ok: false as const, code: "invalid_branch_name", message: "Enter a valid branch name." }
  }
  try {
    await execCodevalancheSterileGit(["check-ref-format", "--branch", name], { cwd: workspaceRoot })
    return { ok: true as const, value: name }
  } catch {
    return { ok: false as const, code: "invalid_branch_name", message: "Enter a valid branch name." }
  }
}

function validateDefaultBranchConfirmation(state: CodevalancheWorkspaceActivityGitState, confirmed: boolean | undefined) {
  if (state.defaultBranch && state.currentBranch === state.defaultBranch && confirmed !== true) {
    return {
      code: "default_branch_confirmation_required",
      message: `Confirm this action on the default branch (${state.defaultBranch}).`,
    }
  }
  return null
}

async function commitAll(
  workspaceRoot: string,
  rawMessage: string,
  progress: (phase: CodevalancheWorkspaceActivityGitProgressPhase, message: string) => void,
) {
  const message = rawMessage.trim()
  if (!message || message.length > 1_000 || /[\0\r]/.test(message)) {
    return { ok: false as const, code: "invalid_commit_message", message: "Enter a commit message between 1 and 1,000 characters." }
  }
  await requireCodevalancheUserGitIdentity(workspaceRoot)
  progress("committing", "Staging workspace changes and creating a commit.")
  await ensureCodevalancheAppStateExcludedFromGit(workspaceRoot)
  await execCodevalancheSterileGit(["add", "-A"], { cwd: workspaceRoot })
  const staged = await execCodevalancheSterileGit(["diff", "--cached", "--quiet", "--exit-code"], { cwd: workspaceRoot })
    .then(() => false, (error) => error instanceof CodevalancheSterileGitError && error.code === 1 ? true : Promise.reject(error))
  if (!staged) return { ok: false as const, code: "no_changes", message: "There are no changes to commit." }
  await execCodevalancheSterileGit([
    "-c", "user.useConfigOnly=true",
    "commit", "--no-verify", "--no-gpg-sign", "-m", message,
  ], { cwd: workspaceRoot })
  return { ok: true as const }
}

async function pushCurrentBranch(
  workspaceRoot: string,
  state: CodevalancheWorkspaceActivityGitState,
  mutation: Extract<CodevalancheWorkspaceActivityGitMutation, { action: "push" | "commit_and_push" }>,
  policy: CodevalancheWorkspaceActivityGitPolicy,
  progress: (phase: CodevalancheWorkspaceActivityGitProgressPhase, message: string) => void,
) {
  const remote = resolveRemoteName(mutation.remote, state)
  if (!remote.ok) return remote
  if (!state.currentBranch) return { ok: false as const, code: "detached_head", message: "Check out a branch before pushing." }
  // A leased push states an explicit expected remote tip: the remote-tracking
  // ref, read here once at the start of the push (no push flow fetches), and
  // Git refuses the push if the real tip differs. No tracking ref means "the
  // branch must not exist remotely yet". There is no code path from any
  // setting to a bare --force.
  //
  // The lease alone is not enough: anything that fetches (the Fetch action, an
  // agent's `git fetch`, an IDE's background fetch) moves the tracking ref to
  // commits the person has never had locally, and a lease on THAT value would
  // replace them. So a forced push is admitted only when the branch has
  // contained that tip at some point — a fast-forward, or a rewrite (rebase,
  // amend) of work the branch once held. This is `--force-if-includes`, done
  // here because Git ignores that flag when the lease names an explicit value.
  let lease: string | null = null
  if (policy.forcePushWithLease) {
    const expectedTip = await readRemoteTrackingTip(workspaceRoot, remote.value, state.currentBranch)
    if (expectedTip && !(await localBranchHasContainedTip(workspaceRoot, state.currentBranch, expectedTip))) {
      return {
        ok: false as const,
        code: "force_push_unseen_remote_commits",
        message: `${remote.value}/${state.currentBranch} has commits your branch never contained, so Codevalanche did not force push over them. Pull or rebase onto them first, then push again.`,
        failure: "remote_moved" as const,
      }
    }
    lease = forceWithLeaseArgument(state.currentBranch, expectedTip)
  }
  progress(
    "pushing",
    lease
      ? `Force pushing ${state.currentBranch} to ${remote.value} with a lease on the known remote tip.`
      : `Pushing ${state.currentBranch} to ${remote.value}.`,
  )
  await execCodevalancheSterileGit([
    "push",
    "--porcelain",
    ...(mutation.setUpstream || !state.upstream ? ["--set-upstream"] : []),
    ...(lease ? [lease] : []),
    remote.value,
    state.currentBranch,
  ], { cwd: workspaceRoot, timeoutMs: 120_000 })
  return { ok: true as const, receipt: { remote: remote.value, branch: state.currentBranch, lease } }
}

export async function buildForceWithLeaseArgument(workspaceRoot: string, remote: string, branch: string) {
  return forceWithLeaseArgument(branch, await readRemoteTrackingTip(workspaceRoot, remote, branch))
}

function forceWithLeaseArgument(branch: string, expectedTip: string) {
  return `--force-with-lease=refs/heads/${branch}:${expectedTip}`
}

/** The remote-tracking tip for `remote/branch`, or "" when there is none. */
async function readRemoteTrackingTip(workspaceRoot: string, remote: string, branch: string) {
  const tracking = await runCodevalancheSterileGit(
    ["rev-parse", "--verify", "--quiet", `refs/remotes/${remote}/${branch}`],
    { cwd: workspaceRoot },
  )
  return tracking.exitCode === 0 && /^[a-f0-9]{40}$/.test(tracking.stdout.trim()) ? tracking.stdout.trim() : ""
}

/** How many of the branch's own reflog entries the "has contained" check walks. */
const FORCE_PUSH_REFLOG_ENTRY_LIMIT = 200

/**
 * True when `tip` is reachable from the branch now (a fast-forward) or from
 * one of the branch's reflog entries (the branch held it before a rebase or
 * an amend). False for commits that only ever arrived through a fetch. A
 * missing reflog or a Git error answers false: the push is then refused,
 * never forced blind.
 */
async function localBranchHasContainedTip(workspaceRoot: string, branch: string, tip: string) {
  const unreachable = async (excluded: readonly string[]) => {
    const counted = await runCodevalancheSterileGit(
      ["rev-list", "--ignore-missing", "--count", tip, ...excluded.map((value) => `^${value}`)],
      { cwd: workspaceRoot },
    )
    return counted.exitCode === 0 ? Number(counted.stdout.trim()) : Number.NaN
  }
  if (await unreachable([`refs/heads/${branch}`]) === 0) return true
  const reflog = await runCodevalancheSterileGit(
    ["log", "-g", "--format=%H", `-n${FORCE_PUSH_REFLOG_ENTRY_LIMIT}`, `refs/heads/${branch}`],
    { cwd: workspaceRoot },
  )
  if (reflog.exitCode !== 0) return false
  const entries = [...new Set(reflog.stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => /^[a-f0-9]{40}$/.test(line)))]
  if (entries.length === 0) return false
  return await unreachable(entries) === 0
}

function resolveRemoteName(requested: string | undefined, state: CodevalancheWorkspaceActivityGitState) {
  const remote = (requested || (state.upstream?.split("/")[0]) || (state.remotes.includes("origin") ? "origin" : state.remotes[0]) || "").trim()
  if (!remote || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(remote) || !state.remotes.includes(remote)) {
    return { ok: false as const, code: "invalid_remote_name", message: "Choose a configured named remote." }
  }
  return { ok: true as const, value: remote }
}

function isHeadMutation(action: CodevalancheWorkspaceActivityGitMutation["action"]) {
  return action === "commit" || action === "commit_and_push" || action === "pull" || action === "push"
}

function normalizeComparablePath(value: string) {
  const resolved = path.resolve(value).replace(/\\/g, "/").replace(/\/+$/, "")
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

function codevalancheWorkspaceActivityGitMutationLockKey(workspaceRoot: string) {
  return `activity-git:${normalizeComparablePath(workspaceRoot)}`
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function assertRequiredString(value: unknown, name: string): asserts value is string {
  if (typeof value !== "string") throw new CodevalancheWorkspaceActivityGitInputError(`${name} must be a string.`)
}

function assertOptionalString(value: unknown, name: string): asserts value is string | undefined {
  if (value !== undefined && typeof value !== "string") {
    throw new CodevalancheWorkspaceActivityGitInputError(`${name} must be a string when provided.`)
  }
}

function assertOptionalBoolean(value: unknown, name: string): asserts value is boolean | undefined {
  if (value !== undefined && typeof value !== "boolean") {
    throw new CodevalancheWorkspaceActivityGitInputError(`${name} must be a boolean when provided.`)
  }
}
