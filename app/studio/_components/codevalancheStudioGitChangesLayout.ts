/**
 * 1.1.36, bug 13 (Maintainer, 8 Nov 2026): the Changes panel showed Git's status
 * of the whole project folder as three always-present groups, two "Nothing
 * staged" lines, totals three times, a commit box with nothing to commit and
 * the branches under it all. Pure: what the list shows.
 *
 *  - one list; the staged / changed / new grouping only when something is
 *    staged (otherwise there is nothing to tell apart);
 *  - one status letter per row, the folder dimmed and the file name bold;
 *  - the counts once, in the subtitle;
 *  - "This conversation" only when the conversation's own turns said which
 *    files they changed (never guessed).
 */
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys.ts"
import type { CodevalancheStudioGitChangeGroup, CodevalancheStudioGitChangeRow, CodevalancheStudioGitChangesSnapshot } from "./codevalancheStudioGitChangesModel"

export type CodevalancheStudioGitChangesScope = "conversation" | "folder"

export type CodevalancheStudioGitChangesSection = {
  /** null: the one flat list, without a heading. */
  readonly group: CodevalancheStudioGitChangeGroup | null
  readonly rows: readonly CodevalancheStudioGitChangeRow[]
}

/** "src/app/App.tsx" → folder "src/app/", name "App.tsx"; a rename shows its destination. */
export function splitCodevalancheStudioGitPath(path: string): { folder: string; name: string } {
  const slash = path.lastIndexOf("/")
  return slash < 0 ? { folder: "", name: path } : { folder: path.slice(0, slash + 1), name: path.slice(slash + 1) }
}

/** The one-letter status Git itself uses: M, A, D, R, C, U (unmerged), ? → "U" is avoided: new files read "A". */
export function codevalancheStudioGitStatusLetter(
  entry: { indexStatus?: string; worktreeStatus?: string; renamedFrom?: string | null } | undefined,
  group: CodevalancheStudioGitChangeGroup,
): string {
  if (group === "untracked") return "A"
  const code = (group === "staged" ? entry?.indexStatus : entry?.worktreeStatus) ?? ""
  if (entry?.renamedFrom) return "R"
  return /^[MADRCU]$/u.test(code) ? code : "M"
}

/** Files (each path once) and lines, for the subtitle. Untracked files have no line counts. */
export function summarizeCodevalancheStudioGitChanges(snapshot: CodevalancheStudioGitChangesSnapshot | null): { files: number; added: number; deleted: number } | null {
  if (!snapshot) return null
  const paths = new Set([...snapshot.staged, ...snapshot.unstaged, ...snapshot.untracked].map((entry) => entry.path))
  const totals = snapshot.diffTotals
  return {
    files: paths.size,
    added: (totals?.staged.linesAdded ?? 0) + (totals?.unstaged.linesAdded ?? 0),
    deleted: (totals?.staged.linesDeleted ?? 0) + (totals?.unstaged.linesDeleted ?? 0),
  }
}

function normalize(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//u, "").replace(/^\/+/u, "")
}

/** A row belongs to the conversation when one of its turns named that file (paths compared from the end, so a repository below the project folder still matches). */
export function isCodevalancheStudioGitRowTouched(path: string, touched: readonly string[]): boolean {
  const own = normalize(path)
  return touched.some((candidate) => {
    const other = normalize(candidate)
    return other.length > 0 && (other === own || own.endsWith(`/${other}`) || other.endsWith(`/${own}`))
  })
}

/**
 * The sections the list shows. `touched` null: the conversation's files are
 * not known, so the whole folder is shown whatever the scope asks.
 */
export function layoutCodevalancheStudioGitChanges(
  rows: readonly CodevalancheStudioGitChangeRow[],
  input: { scope: CodevalancheStudioGitChangesScope; touched: readonly string[] | null },
): CodevalancheStudioGitChangesSection[] {
  const scoped = input.scope === "conversation" && input.touched
    ? rows.filter((row) => isCodevalancheStudioGitRowTouched(row.path, input.touched!))
    : rows
  if (!scoped.some((row) => row.group === "staged")) {
    return scoped.length ? [{ group: null, rows: scoped }] : []
  }
  return (["staged", "unstaged", "untracked"] as const)
    .map((group) => ({ group, rows: scoped.filter((row) => row.group === group) }))
    .filter((section) => section.rows.length > 0)
}

export function deriveCodevalancheStudioGitSelectionControls(input: {
  readonly rows: readonly CodevalancheStudioGitChangeRow[]
  readonly selection: ReadonlySet<string>
  readonly hasSnapshot: boolean
}): {
  readonly stageable: readonly CodevalancheStudioGitChangeRow[]
  readonly unstageable: readonly CodevalancheStudioGitChangeRow[]
  readonly discardable: readonly CodevalancheStudioGitChangeRow[]
  readonly stageReasonKey: CodevalancheStudioLocaleKey | null
  readonly unstageReasonKey: CodevalancheStudioLocaleKey | null
  readonly discardReasonKey: CodevalancheStudioLocaleKey | null
} {
  const selectedRows = input.rows.filter((row) => input.selection.has(row.rowKey))
  const stageable = selectedRows.filter((row) => row.canStage)
  const unstageable = selectedRows.filter((row) => row.canUnstage)
  // Discard reaches only working-tree changes: unstaged and untracked rows.
  // A staged file is unstaged first, so throwing work away is always two
  // visible decisions, never one click on the wrong row.
  const discardable = selectedRows.filter((row) => row.group !== "staged")
  return {
    stageable,
    unstageable,
    discardable,
    stageReasonKey: !input.hasSnapshot
      ? "studio.remaining.git.changesStillLoading"
      : stageable.length === 0
        ? "studio.git.selectFileToStage"
        : null,
    unstageReasonKey: !input.hasSnapshot
      ? "studio.remaining.git.changesStillLoading"
      : unstageable.length === 0
        ? "studio.git.selectFileToUnstage"
        : null,
    discardReasonKey: !input.hasSnapshot
      ? "studio.remaining.git.changesStillLoading"
      : discardable.length === 0
        ? "studio.git.selectFileToDiscard"
        : null,
  }
}
