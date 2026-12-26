import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes.ts"
import { codevalancheExecutionPathKey } from "../../../lib/codevalanche/workspace/workspaceExecutionContext.ts"
import { normalizeConversationSearchNeedle } from "../../../lib/codevalanche/workspace/workspaceConversationSearchText.ts"

/**
 * THE ONE LIST BEHIND THE PROJECT PICKER.
 *
 * WHY A MODEL FILE. The picker shows two kinds of thing that a user does not
 * distinguish while looking for one: projects Codevalanche already knows, and plain
 * folders on the machine it does not. Every product worth copying here merges
 * them into a single searchable list and routes the click by what the entry
 * turned out to be. Keeping that routing in one pure module means the rule is
 * testable without a browser, and there is exactly one place that decides what
 * happens when a row is chosen.
 */

export type CodevalancheProjectPickerEntry =
  | {
      readonly kind: "project"
      readonly id: string
      readonly name: string
      readonly path: string | null
      readonly isGitRepository: boolean
    }
  | {
      readonly kind: "folder"
      readonly name: string
      readonly path: string
      readonly isGitRepository: boolean
    }

/**
 * Search runs over the name AND the path, because "tally" and "under Desktop"
 * are both things a user types when hunting for the same directory. One key for
 * both entry kinds, so a project and a raw folder can never rank differently
 * for a reason the user cannot see.
 */
function codevalancheProjectPickerSearchKey(entry: CodevalancheProjectPickerEntry): string {
  return `${entry.name} ${entry.path ?? ""}`.toLowerCase()
}

/**
 * The sidebar's folding rule (case, diacritics, NFD names, Turkish "İ"), so
 * "scoala" finds "Școala" here exactly as it does in the sidebar and Settings.
 */
export function matchesCodevalancheProjectSearch(text: string, query: string): boolean {
  const needle = normalizeConversationSearchNeedle(query)
  return needle.length === 0 || normalizeConversationSearchNeedle(text).includes(needle)
}

export function codevalancheProjectPickerMatches(entry: CodevalancheProjectPickerEntry, query: string): boolean {
  return matchesCodevalancheProjectSearch(codevalancheProjectPickerSearchKey(entry), query)
}

export function toCodevalancheProjectPickerEntry(workspace: CodevalancheWorkspaceSummary): CodevalancheProjectPickerEntry {
  return {
    kind: "project",
    id: workspace.id,
    name: workspace.name,
    path: workspace.rootDir ?? null,
    isGitRepository: workspace.gitInitialized === true,
  }
}

/**
 * A folder that IS a project Codevalanche already knows is not offered twice. The
 * comparison is on the resolved path, without letter case on Windows only (on
 * Linux `App` and `app` are two folders), because Windows hands
 * back `C:\Users\...` where a stored manifest may hold `c:\users\...` and a
 * duplicate row is how a user concludes the two are different places.
 */
export function normalizeCodevalancheProjectPath(candidate: string | null | undefined): string | null {
  if (!candidate) return null
  return codevalancheExecutionPathKey(candidate) || null
}

export function dedupeFoldersAgainstProjects(input: {
  readonly folders: readonly CodevalancheProjectPickerEntry[]
  readonly projects: readonly CodevalancheProjectPickerEntry[]
}): readonly CodevalancheProjectPickerEntry[] {
  const claimed = new Set(
    input.projects
      .map((project) => normalizeCodevalancheProjectPath(project.path))
      .filter((path): path is string => path !== null),
  )
  return input.folders.filter((folder) => {
    const normalized = normalizeCodevalancheProjectPath(folder.path)
    return normalized === null || !claimed.has(normalized)
  })
}

export type CodevalancheProjectPickerSelection =
  | { readonly action: "select-project"; readonly workspaceId: string }
  | { readonly action: "adopt-folder"; readonly path: string }

/**
 * ONE click handler for both kinds of row.
 *
 * A row that resolves to a project Codevalanche already has selects it — adopting it
 * a second time would fork the same directory into two projects, which is the
 * defect this branch exists to prevent. Anything else is a folder the user is
 * asking Codevalanche to start working in.
 */
export function resolveCodevalancheProjectPickerSelection(
  entry: CodevalancheProjectPickerEntry,
): CodevalancheProjectPickerSelection {
  if (entry.kind === "project") return { action: "select-project", workspaceId: entry.id }
  return { action: "adopt-folder", path: entry.path }
}

/** Trailing separators stripped, then the last segment; the folder's own name. */
export function codevalancheProjectNameFromPath(candidate: string): string {
  const trimmed = candidate.replace(/[\\/]+$/, "")
  const separatorIndex = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"))
  const name = separatorIndex === -1 ? trimmed : trimmed.slice(separatorIndex + 1)
  return name.length > 0 ? name : candidate
}
