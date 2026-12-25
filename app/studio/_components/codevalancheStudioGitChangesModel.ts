// Pure presentation model for the Studio Changes workbench. It owns no state,
// runs no Git, and reaches no filesystem: the server is the only authority for
// what is staged and what a commit contains. This module only decides what the
// panel may offer and what it must say.

import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { buildCodevalancheDiffStatsSnapshot } from "../../../lib/codevalanche/workspace/diff-stats/buildDiffStats.ts"
import { adaptCodevalancheGitDiffStatEntries } from "../../../lib/codevalanche/workspace/diff-stats/diffStatAdapters.ts"
import type { CodevalancheDiffStatEntry, CodevalancheDiffStatsSnapshot } from "../../../lib/codevalanche/workspace/diff-stats/diffStatTypes.ts"

export type CodevalancheStudioGitChangeGroup = "staged" | "unstaged" | "untracked"

export type CodevalancheStudioGitChange = {
  readonly path: string
  readonly indexStatus: string
  readonly worktreeStatus: string
  readonly renamedFrom: string | null
}

export type CodevalancheStudioGitFileTotal = {
  readonly path: string
  readonly originPath: string | null
  readonly added: number | null
  readonly deleted: number | null
  readonly binary: boolean
}

type CodevalancheStudioGitDiffTotals = {
  readonly files: readonly CodevalancheStudioGitFileTotal[]
  readonly filesChanged: number
  readonly linesAdded: number
  readonly linesDeleted: number
  readonly binaryFiles: number
  readonly renamedFiles: number
}

export type CodevalancheStudioGitChangesSnapshot = {
  readonly trackedAppStateWarning?: {
    readonly code: "app_state_already_tracked"
    readonly cleanupCommand: string
  } | null
  readonly repositoryRoot: string
  readonly agentCopyReadOnly?: boolean
  readonly headSha: string | null
  /** The checked-out branch, as the server reads it; absent on a detached head. */
  readonly branch?: string | null
  readonly staged: readonly CodevalancheStudioGitChange[]
  readonly unstaged: readonly CodevalancheStudioGitChange[]
  readonly untracked: readonly CodevalancheStudioGitChange[]
  readonly statusToken: string
  /** `null` when the server could not read numstat. Not the same as zero. */
  readonly diffTotals: {
    readonly staged: CodevalancheStudioGitDiffTotals
    readonly unstaged: CodevalancheStudioGitDiffTotals
  } | null
}

/** Group numstat is already in this status read; never substitute a net diff. */
export function buildCodevalancheStudioGitChangesDiffStats(snapshot: CodevalancheStudioGitChangesSnapshot): {
  staged: CodevalancheDiffStatsSnapshot
  unstaged: CodevalancheDiffStatsSnapshot
} {
  const groupSnapshot=(comparison:'staged'|'unstaged')=>{
    const totals=snapshot.diffTotals?.[comparison]??null
    const expectedPaths=new Set(snapshot[comparison].map(entry=>entry.path))
    const entries:CodevalancheDiffStatEntry[]=totals?[...adaptCodevalancheGitDiffStatEntries(totals.files,comparison)]:[]
    const measuredPaths=new Set(entries.map(entry=>entry.path))
    if(totals)for(const path of expectedPaths) {
      if(!measuredPaths.has(path))entries.push({comparison,path,originPath:null,counts:null,coverage:'unknown'})
    }
    return buildCodevalancheDiffStatsSnapshot({
      identity:JSON.stringify([snapshot.repositoryRoot,snapshot.statusToken,comparison]),
      scope:{kind:comparison,repositoryRoot:snapshot.repositoryRoot},
      sourceStatus:totals?'available':'unavailable',entries,
      sourceTotals:totals?{added:totals.linesAdded,deleted:totals.linesDeleted}:null,
      expectedFileCount:expectedPaths.size,untrackedFileCount:0,
    })
  }
  return {staged:groupSnapshot('staged'),unstaged:groupSnapshot('unstaged')}
}

export type CodevalancheStudioGitChangeRow = {
  readonly path: string
  readonly renamedFrom: string | null
  readonly group: CodevalancheStudioGitChangeGroup
  /** Stable across groups so a file present in two groups keeps two rows. */
  readonly rowKey: string
  readonly label: string
  readonly detail: string
  readonly canStage: boolean
  readonly canUnstage: boolean
  /**
   * Git's own line counts for this file in this group, or `null` when they are
   * genuinely unknown (totals unreadable, or an untracked file, which numstat
   * does not report). `null` renders as nothing, never as `+0 −0`.
   */
  readonly totals: string | null
}

export type CodevalancheStudioGitCommitGate =
  | { readonly ready: true }
  | { readonly ready: false; readonly reason: string }

export type CodevalancheStudioGitChangesView = {
  readonly rows: readonly CodevalancheStudioGitChangeRow[]
  readonly stagedCount: number
  readonly unstagedCount: number
  readonly untrackedCount: number
  readonly clean: boolean
  readonly summary: string
  readonly stagedPaths: readonly string[]
  readonly commitGate: CodevalancheStudioGitCommitGate
}

const COMMIT_MESSAGE_MAX_BYTES = 4096

/**
 * Describes one file honestly, including the case Git allows and a naive panel
 * hides: a file that is both staged and modified again afterwards. It gets one
 * row per group, because both statements are true of it.
 */
export function buildCodevalancheStudioGitChangesView(input: {
  readonly snapshot: CodevalancheStudioGitChangesSnapshot | null
  readonly commitMessage: string
}): CodevalancheStudioGitChangesView {
  const snapshot = input.snapshot
  const stagedTotals = indexTotals(snapshot?.diffTotals?.staged ?? null)
  const unstagedTotals = indexTotals(snapshot?.diffTotals?.unstaged ?? null)
  const rows: CodevalancheStudioGitChangeRow[] = [
    ...(snapshot?.staged ?? []).map((entry) => toRow(entry, "staged", stagedTotals)),
    ...(snapshot?.unstaged ?? []).map((entry) => toRow(entry, "unstaged", unstagedTotals)),
    ...(snapshot?.untracked ?? []).map((entry) => toRow(entry, "untracked", null)),
  ]
  const stagedCount = snapshot?.staged.length ?? 0
  const unstagedCount = snapshot?.unstaged.length ?? 0
  const untrackedCount = snapshot?.untracked.length ?? 0
  const clean = Boolean(snapshot) && rows.length === 0

  return {
    rows,
    stagedCount,
    unstagedCount,
    untrackedCount,
    clean,
    summary: !snapshot
      ? studioT("studio.remaining.git.loadingChanges")
      : clean
        ? studioT("studio.remaining.git.noLocalChanges")
        : studioT("studio.remaining.git.changeSummary", { stagedCount, unstagedCount, untrackedCount }),
    stagedPaths: (snapshot?.staged ?? []).map((entry) => entry.path),
    commitGate: resolveCodevalancheStudioGitCommitGate({
      stagedCount,
      commitMessage: input.commitMessage,
      hasSnapshot: Boolean(snapshot),
    }),
  }
}

/**
 * What the Changes panel is showing, decided from what the server said.
 *
 * Q41 (QA night, 25 Sep 2026): in a project that is not a Git repository the
 * panel printed the refusal's raw code and message
 * ("codevalanche_workspace_git_repository_not_initialized: …"), the branch
 * picker printed Git's own stderr twice, "Loading changes…" stayed on screen
 * after the read had failed, and Stage, Unstage, Discard, Commit, Generate
 * message and Create pull request were all offered for a repository that does
 * not exist. `not_a_repository` is now its own state: one plain sentence and
 * one action (Initialize Git), nothing that cannot work. `unreadable` is the
 * other failure — the read did not succeed — and it no longer claims to be
 * loading.
 */
export type CodevalancheStudioGitChangesPanelState =
  | "loading"
  | "ready"
  | "not_a_repository"
  | "inside_another_repository"
  /**
   * R3-14 (lane B4): Git itself is not installed. This used to read as
   * `not_a_repository`, so the panel offered "Initialize Git", which failed and
   * said "Try again" — a loop with no way out on a PC without Git. It now says
   * Git is needed and links to the installer, and offers nothing to retry.
   */
  | "git_missing"
  | "unreadable"

/** The server's code for "this folder is not the top of a Git repository". */
const CODEVALANCHE_STUDIO_GIT_NOT_A_REPOSITORY_CODE = "repository_not_initialized"

/** The server's code for "there is no Git on this computer" (`workspaceGit.ts`). */
const CODEVALANCHE_STUDIO_GIT_NOT_INSTALLED_CODE = "git_not_installed"

/** Git's own download page; the panel opens it in the system browser. */
export const CODEVALANCHE_STUDIO_GIT_INSTALL_URL = "https://git-scm.com/downloads"

/** Refusals that say there is no repository here to show; any other failed read says nothing about the last one. */
export function isCodevalancheStudioGitRepositoryAbsent(code: string | null | undefined): boolean {
  return code === "inside_another_repository" || code === CODEVALANCHE_STUDIO_GIT_NOT_INSTALLED_CODE || code === CODEVALANCHE_STUDIO_GIT_NOT_A_REPOSITORY_CODE
}

export function resolveCodevalancheStudioGitChangesPanelState(input: {
  readonly loading: boolean
  readonly hasSnapshot: boolean
  /** The last refusal, or null when there is none. */
  readonly error: { readonly code: string | null } | null
}): CodevalancheStudioGitChangesPanelState {
  if (input.hasSnapshot) return "ready"
  if (input.error?.code === "inside_another_repository") return "inside_another_repository"
  if (input.error?.code === CODEVALANCHE_STUDIO_GIT_NOT_INSTALLED_CODE) return "git_missing"
  if (input.error?.code === CODEVALANCHE_STUDIO_GIT_NOT_A_REPOSITORY_CODE) return "not_a_repository"
  if (input.loading || input.error === null) return "loading"
  return "unreadable"
}

/**
 * The one request "Initialize Git" sends: the server's own closed Activity Git
 * intent. No branch name, no path, no Git argv — the route resolves the
 * project root and the default branch itself.
 */
export function buildCodevalancheStudioGitInitializeRequest(): { readonly surface: "activity_git"; readonly action: "init" } {
  return { surface: "activity_git", action: "init" }
}

/**
 * Decides whether Commit may be offered at all, and says why when it may not.
 *
 * This gate is a courtesy, never the authority: the server re-checks the same
 * conditions against the real index, so a stale panel cannot talk it into a
 * commit.
 */
export function resolveCodevalancheStudioGitCommitGate(input: {
  readonly stagedCount: number
  readonly commitMessage: string
  readonly hasSnapshot: boolean
}): CodevalancheStudioGitCommitGate {
  if (!input.hasSnapshot) {
    return { ready: false, reason: studioT("studio.remaining.git.changesStillLoading") }
  }
  if (input.stagedCount === 0) {
    return { ready: false, reason: studioT("studio.remaining.git.stageFileBeforeCommit") }
  }
  const message = input.commitMessage.trim()
  if (message.length === 0) {
    return { ready: false, reason: studioT("studio.remaining.git.enterCommitMessage") }
  }
  if (byteLength(message) > COMMIT_MESSAGE_MAX_BYTES) {
    return {
      ready: false,
      reason: studioT("studio.remaining.git.commitMessageMaxBytes", { count: COMMIT_MESSAGE_MAX_BYTES }),
    }
  }
  return { ready: true }
}

/**
 * P1-8: what a commit takes when files are ticked in Changes.
 *
 * On 1.1.71 the commit was always the whole index, so ticking A while B was
 * already staged committed A and B. When anything is ticked, the ticked files
 * are the whole commit and every other staged file stays staged. `null` means
 * nothing is ticked and the commit is the staged set, as before. The server
 * re-checks the same selection against the real index.
 */
export type CodevalancheStudioGitSelectedCommit = {
  readonly paths: readonly string[]
  readonly remainsStaged: readonly string[]
}

export function buildCodevalancheStudioGitSelectedCommit(input: {
  readonly rows: readonly CodevalancheStudioGitChangeRow[]
  readonly selection: ReadonlySet<string>
}): CodevalancheStudioGitSelectedCommit | null {
  const paths: string[] = []
  for (const row of input.rows) {
    if (input.selection.has(row.rowKey) && !paths.includes(row.path)) paths.push(row.path)
  }
  if (paths.length === 0) return null
  const remainsStaged: string[] = []
  for (const row of input.rows) {
    if (row.group === "staged" && !paths.includes(row.path)) remainsStaged.push(row.path)
  }
  return { paths, remainsStaged }
}

/**
 * The line shown after a commit. It quotes the server-verified SHA and file
 * set rather than what the panel asked for, so the panel cannot claim a commit
 * the repository does not have.
 */
export function describeCodevalancheStudioGitCommitResult(input: {
  readonly sha: string
  readonly committedPaths: readonly string[]
}): string {
  const count = input.committedPaths.length
  return studioT("studio.remaining.git.committedFilesAsSha", { count, sha: input.sha.slice(0, 12) })
}

function toRow(
  entry: CodevalancheStudioGitChange,
  group: CodevalancheStudioGitChangeGroup,
  totals: ReadonlyMap<string, CodevalancheStudioGitFileTotal> | null,
): CodevalancheStudioGitChangeRow {
  return {
    path: entry.path,
    renamedFrom: entry.renamedFrom,
    group,
    rowKey: `${group}:${entry.path}`,
    label: entry.renamedFrom ? `${entry.renamedFrom} → ${entry.path}` : entry.path,
    detail: describeStatus(entry, group),
    canStage: group !== "staged",
    canUnstage: group === "staged",
    totals: describeFileTotal(totals?.get(entry.path) ?? null),
  }
}

function indexTotals(
  totals: CodevalancheStudioGitDiffTotals | null,
): ReadonlyMap<string, CodevalancheStudioGitFileTotal> | null {
  if (!totals) return null
  const byPath = new Map<string, CodevalancheStudioGitFileTotal>()
  // Keyed on the destination path, which is what the status entry carries for a
  // rename. Keying on the origin would leave every renamed file uncounted.
  for (const file of totals.files) byPath.set(file.path, file)
  return byPath
}

/**
 * `+12 −3`, or `Binary` for a file Git counts no lines in.
 *
 * A file absent from numstat yields `null`, not `+0 −0`: numstat omits
 * untracked files entirely, and printing zeroes for them would state that an
 * unreviewed new file adds nothing.
 */
export function describeFileTotal(file: CodevalancheStudioGitFileTotal | null): string | null {
  if (!file) return null
  if (file.binary) return studioT("studio.remaining.git.binary")
  if (file.added === null || file.deleted === null) return null
  return `+${file.added} −${file.deleted}`
}

/** The workbench header line: Git's arithmetic, not the panel's. */
export function describeCodevalancheStudioGitDiffTotals(
  snapshot: CodevalancheStudioGitChangesSnapshot | null,
): string | null {
  const totals = snapshot?.diffTotals
  if (!totals) return null
  const added = totals.staged.linesAdded + totals.unstaged.linesAdded
  const deleted = totals.staged.linesDeleted + totals.unstaged.linesDeleted
  const binary = totals.staged.binaryFiles + totals.unstaged.binaryFiles
  return binary > 0
    ? studioT("studio.remaining.git.diffTotalsWithBinary", { added, deleted, count: binary })
    : studioT("studio.remaining.git.diffTotals", { added, deleted })
}

function describeStatus(
  entry: CodevalancheStudioGitChange,
  group: CodevalancheStudioGitChangeGroup,
): string {
  if (group === "untracked") return studioT("studio.remaining.git.untracked")
  const code = group === "staged" ? entry.indexStatus : entry.worktreeStatus
  switch (code) {
    case "A": return studioT("studio.remaining.git.added")
    case "M": return studioT("studio.remaining.git.modified")
    case "D": return studioT("studio.remaining.git.deleted")
    case "R": return studioT("studio.remaining.git.renamed")
    case "C": return studioT("studio.remaining.git.copied")
    case "T": return studioT("studio.remaining.git.typeChanged")
    case "U": return studioT("studio.remaining.git.conflicted")
    default: return studioT("studio.remaining.git.changed")
  }
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length
}
