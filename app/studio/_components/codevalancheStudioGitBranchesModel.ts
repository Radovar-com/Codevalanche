import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
// Pure presentation model for the Studio branch / worktree picker. No state, no
// process, no filesystem: it turns the server's branch read model into rows and
// says, per branch, whether Codevalanche may check it out here.

import type {
  CodevalancheGitBranchReadModel,
  CodevalancheGitWorktreeEntry,
} from "@/lib/codevalanche/workspace/git/gitStatusWorktrees"

type CodevalancheStudioGitBranchRow = {
  readonly refName: string
  readonly shortName: string
  readonly rowKey: string
  readonly isHead: boolean
  readonly subject: string
  readonly detail: string
  /**
   * False when another worktree already holds this branch. Git refuses that
   * checkout, so offering it would be offering an action that cannot succeed.
   */
  readonly selectable: boolean
  readonly blockedReason: string | null
}

type CodevalancheStudioGitWorktreeRow = {
  readonly path: string
  readonly rowKey: string
  readonly label: string
  readonly detail: string
}

export type CodevalancheStudioGitBranchesView =
  | { readonly kind: "loading"; readonly summary: string }
  | {
      readonly kind: "ready"
      readonly branches: readonly CodevalancheStudioGitBranchRow[]
      readonly worktrees: readonly CodevalancheStudioGitWorktreeRow[]
      readonly summary: string
    }
  | { readonly kind: "unavailable"; readonly code: string; readonly summary: string }

export type CodevalancheStudioGitBranchesResponse =
  | { readonly ok: true; readonly branches: CodevalancheGitBranchReadModel }
  | { readonly ok: false; readonly code?: string; readonly error?: string }

export type CodevalancheStudioGitPathPlatform = "win32" | "posix"

export function buildCodevalancheStudioGitBranchesView(input: {
  readonly response: CodevalancheStudioGitBranchesResponse | null
  readonly currentWorktreePath: string | null
  readonly pathPlatform?: CodevalancheStudioGitPathPlatform
}): CodevalancheStudioGitBranchesView {
  if (input.response === null) return { kind: "loading", summary: studioT("studio.git.branches.reading") }
  if (!input.response.ok) {
    // An unreadable ref list is never rendered as "this repository has no
    // branches" — a repository always has at least one.
    return {
      kind: "unavailable",
      code: input.response.code ?? "branches_unavailable",
      summary: input.response.error ?? studioT("studio.git.branches.readFailed"),
    }
  }

  const model = input.response.branches
  const platform = input.pathPlatform ?? readWorktreePathPlatform(input.currentWorktreePath)
  const here = input.currentWorktreePath === null
    ? null
    : normalizeWorktreePath(input.currentWorktreePath, platform)

  const local = model.branches.map((branch) => {
    const holder = branch.checkedOutInWorktree
    const heldElsewhere = holder !== null
      && (here === null || normalizeWorktreePath(holder, platform) !== here)
    return {
      refName: branch.refName,
      shortName: branch.shortName,
      rowKey: `branch:${branch.refName}`,
      isHead: branch.isHead,
      subject: branch.subject,
      detail: describeBranchDetail(branch.upstream, branch.committerDateIso),
      selectable: !heldElsewhere && !branch.isHead,
      blockedReason: heldElsewhere
        ? studioT("studio.git.branch.blockedElsewhere", { holder })
        : branch.isHead
          ? studioT("studio.git.branch.blockedHere")
          : null,
    }
  })
  const onlyOnServer = selectCodevalancheStudioServerOnlyBranches(
    model.remoteBranches,
    (branch) => branch.shortName,
    model.branches.map((branch) => ({ name: branch.shortName, upstream: branch.upstream })),
  ).map((branch) => ({
    refName: branch.refName,
    shortName: branch.shortName,
    rowKey: `branch:${branch.refName}`,
    isHead: false,
    subject: branch.subject,
    detail: branch.committerDateIso?.slice(0, 10) ?? "",
    selectable: true,
    blockedReason: null,
  }))
  const branches = [...local, ...onlyOnServer]

  return {
    kind: "ready",
    branches,
    worktrees: model.worktrees.map(toWorktreeRow),
    summary: studioT("studio.count.branches", { count: branches.length })
      + ` · ${studioT("studio.count.worktrees", { count: model.worktrees.length })}`,
  }
}

/** The branches of the server that have no branch here yet: choosing one makes it. */
export function selectCodevalancheStudioServerOnlyBranches<Branch>(
  remote: readonly Branch[],
  nameOf: (branch: Branch) => string,
  local: readonly { readonly name: string; readonly upstream: string | null }[],
): readonly Branch[] {
  const here = new Set(local.flatMap((branch) => [branch.name, branch.upstream]))
  return remote.filter((branch) => {
    const name = nameOf(branch)
    const own = name.slice(name.indexOf("/") + 1)
    return own !== "HEAD" && !here.has(name) && !here.has(own)
  })
}

function describeBranchDetail(upstream: string | null, committerDateIso: string | null): string {
  const parts: string[] = []
  if (upstream) parts.push(studioT("studio.git.branch.tracks", { upstream }))
  else parts.push(studioT("studio.git.branch.noUpstream"))
  if (committerDateIso) parts.push(committerDateIso.slice(0, 10))
  return parts.join(" · ")
}

function toWorktreeRow(worktree: CodevalancheGitWorktreeEntry): CodevalancheStudioGitWorktreeRow {
  const state = worktree.bare
    ? studioT("studio.git.worktree.bare")
    : worktree.detached
      ? studioT("studio.git.worktree.detached")
      : worktree.branch
        ? shortRef(worktree.branch)
        : studioT("studio.git.worktree.unknownRef")
  const flags: string[] = []
  if (worktree.locked) {
    flags.push(worktree.locked.reason
      ? studioT("studio.git.worktree.lockedReason", { reason: worktree.locked.reason })
      : studioT("studio.git.worktree.locked"))
  }
  if (worktree.prunable) {
    flags.push(worktree.prunable.reason
      ? studioT("studio.git.worktree.prunableReason", { reason: worktree.prunable.reason })
      : studioT("studio.git.worktree.prunable"))
  }
  return {
    path: worktree.path,
    rowKey: `worktree:${worktree.path}`,
    label: worktree.path,
    detail: [state, ...flags].join(" · "),
  }
}

function shortRef(refName: string): string {
  return refName.startsWith("refs/heads/") ? refName.slice("refs/heads/".length) : refName
}

/**
 * Git reports worktree paths with forward slashes; a caller's own path on
 * Windows arrives with backslashes and arbitrary case. Comparing them raw would
 * report the current worktree as "some other worktree" and grey out the branch
 * the user is standing on.
 */
export function normalizeWorktreePath(value: string, platform = readWorktreePathPlatform(value)): string {
  const slashed = value.replace(/\\/g, "/").replace(/\/+$/, "")
  return platform === "win32" ? slashed.toLowerCase() : slashed
}

function readWorktreePathPlatform(path: string | null): CodevalancheStudioGitPathPlatform {
  if (typeof process !== "undefined") return process.platform === "win32" ? "win32" : "posix"
  // A native PC drive/UNC spelling is evidence; navigator's viewer OS is not.
  // Ambiguous POSIX/forward-UNC spellings stay case-sensitive without metadata.
  return path && /^(?:[A-Za-z]:[\\/]|\\\\)/u.test(path) ? "win32" : "posix"
}
