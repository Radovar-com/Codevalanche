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

/**
 * Files (each path once) and lines of the whole folder, for the subtitle.
 * `lines` null: Git gave no line counts, or every change is a new file, which
 * it does not count. Unknown is never written as zero.
 */
export function summarizeCodevalancheStudioGitChanges(
  snapshot: CodevalancheStudioGitChangesSnapshot | null,
): { files: number; lines: { added: number; deleted: number } | null } | null {
  if (!snapshot) return null
  const tracked = [...snapshot.staged, ...snapshot.unstaged]
  const files = new Set([...tracked, ...snapshot.untracked].map((entry) => entry.path)).size
  const totals = snapshot.diffTotals
  return {
    files,
    lines: !totals || (tracked.length === 0 && files > 0) ? null : {
      added: totals.staged.linesAdded + totals.unstaged.linesAdded,
      deleted: totals.staged.linesDeleted + totals.unstaged.linesDeleted,
    },
  }
}

function normalize(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\/\/\?\//u, "").replace(/^\.\//u, "")
}

/**
 * A row belongs to the conversation when one of its turns named that file, by
 * its old or its new name. Both sides are paths from the folder Git shows
 * here: the server refuses a folder that is not the top of its repository, and
 * an agent's copy is shown from the copy's own top. So the whole path decides:
 * the same name in another folder is another file. A path outside this folder
 * is not guessed at. A repository inside the project is one row in Git's list;
 * a file named inside it touches that row.
 */
function isCodevalancheStudioGitRowTouched(
  row: { readonly path: string; readonly renamedFrom?: string | null },
  touched: readonly string[],
  repositoryRoot: string,
): boolean {
  const root = normalize(repositoryRoot).replace(/\/+$/u, "")
  const windows = /^(?:[a-z]:|\/\/|UNC\/)/iu.test(root)
  const fold = (path: string) => windows ? path.toLowerCase() : path
  // An older copy lies inside the project, and its files may be named from there.
  const copy = root.lastIndexOf("/.creator-worktrees/")
  const tops = [root, ...(copy < 0 ? [] : [root.slice(copy + 1)])].map((top) => `${fold(top)}/`)
  const named = touched.map((candidate) => {
    const path = fold(normalize(candidate))
    const top = tops.find((folder) => path.startsWith(folder))
    return top ? path.slice(top.length) : path
  })
  return [row.path, row.renamedFrom].some((name) => {
    if (!name) return false
    const own = fold(normalize(name)).replace(/\/+$/u, "")
    return named.some((path) => path === own || path.startsWith(`${own}/`))
  })
}

/**
 * The sections the list shows. `touched` null: the conversation's files are
 * not known, so the whole folder is shown whatever the scope asks.
 */
export function layoutCodevalancheStudioGitChanges(
  rows: readonly CodevalancheStudioGitChangeRow[],
  input: { scope: CodevalancheStudioGitChangesScope; touched: readonly string[] | null; repositoryRoot: string },
): CodevalancheStudioGitChangesSection[] {
  const scoped = input.scope === "conversation" && input.touched
    ? rows.filter((row) => isCodevalancheStudioGitRowTouched(row, input.touched!, input.repositoryRoot))
    : rows
  if (!scoped.some((row) => row.group === "staged")) {
    return scoped.length ? [{ group: null, rows: scoped }] : []
  }
  return (["staged", "unstaged", "untracked"] as const)
    .map((group) => ({ group, rows: scoped.filter((row) => row.group === group) }))
    .filter((section) => section.rows.length > 0)
}

/**
 * The ticks an action may use: only those on rows the list shows. A row the
 * filter hides keeps its tick for when the whole folder is shown again, but
 * no button acts on a file the reader cannot see.
 */
export function shownCodevalancheStudioGitSelection(
  sections: readonly CodevalancheStudioGitChangesSection[],
  selection: ReadonlySet<string>,
): ReadonlySet<string> {
  return new Set(sections.flatMap((section) => section.rows.map((row) => row.rowKey)).filter((rowKey) => selection.has(rowKey)))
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
