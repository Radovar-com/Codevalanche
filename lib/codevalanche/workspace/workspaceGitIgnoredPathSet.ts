/**
 * The paths git ignores in one project, as the file tree consults them (Q44,
 * lot C). Pure: no process, no file system, so the tree walk can import it
 * without pulling git into every module that imports the walk.
 * `workspaceGitIgnoredPaths.ts` is the one reader that asks git.
 */

export type CodevalancheWorkspaceGitIgnoredPaths = {
  readonly source: "git"
  /** Folders git ignores as a whole, relative to the project root, forward slashes, no trailing slash. */
  readonly directories: ReadonlySet<string>
  /** Single files git ignores inside folders it does not ignore as a whole. */
  readonly files: ReadonlySet<string>
  /** More entries than the bound below were reported; the rest were not read. */
  readonly truncated: boolean
}

/** Entries read from git's answer. The tree shows at most 4,000 entries, so this is far above what it can use. */
export const CODEVALANCHE_WORKSPACE_GIT_IGNORED_PATHS_MAX_ENTRIES = 20_000

/**
 * Git's NUL-separated answer as two sets. `./` alone means the enclosing
 * repository ignores the whole project: that is no answer about the project's
 * own files, so it is `null`, never "everything is ignored".
 */
export function parseCodevalancheWorkspaceGitIgnoredPaths(
  stdout: string,
  platform: NodeJS.Platform = process.platform,
): CodevalancheWorkspaceGitIgnoredPaths | null {
  const directories = new Set<string>()
  const files = new Set<string>()
  let truncated = false
  let count = 0
  for (const raw of stdout.split("\0")) {
    if (!raw) continue
    const normalized = raw.replace(/\\/gu, "/").replace(/^(?:\.\/)+/u, "")
    if (normalized === "" || normalized === "/") return null
    if (count >= CODEVALANCHE_WORKSPACE_GIT_IGNORED_PATHS_MAX_ENTRIES) {
      truncated = true
      break
    }
    count += 1
    if (normalized.startsWith("/") || normalized.split("/").includes("..")) continue
    if (normalized.endsWith("/")) {
      directories.add(toComparableKey(normalized.replace(/\/+$/u, ""), platform))
    } else {
      files.add(toComparableKey(normalized, platform))
    }
  }
  return { source: "git", directories, files, truncated }
}

/** True when git ignores this project-relative path (a folder as a whole, or the file itself). */
export function isCodevalancheWorkspacePathIgnoredByGit(
  ignored: CodevalancheWorkspaceGitIgnoredPaths | null | undefined,
  relativePath: string,
  kind: "file" | "directory",
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!ignored) return false
  const key = toComparableKey(relativePath.replace(/\\/gu, "/").replace(/\/+$/u, ""), platform)
  return kind === "directory" ? ignored.directories.has(key) : ignored.files.has(key)
}

/**
 * True when this path, or a folder above it, is one git ignores as a whole.
 * The on-demand listing of a folder uses it: everything under an ignored
 * folder is ignored too, and git will not re-include anything below it.
 */
export function isCodevalancheWorkspacePathInsideGitIgnoredDirectory(
  ignored: CodevalancheWorkspaceGitIgnoredPaths | null | undefined,
  relativePath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!ignored) return false
  const segments = relativePath.replace(/\\/gu, "/").split("/").filter(Boolean)
  for (let length = 1; length <= segments.length; length += 1) {
    if (ignored.directories.has(toComparableKey(segments.slice(0, length).join("/"), platform))) return true
  }
  return false
}

// Git on Windows answers in the case the files carry on disk, and the tree
// lists names from the same directory reads, but a project checked out with
// `core.ignorecase` can still disagree on a letter; the file system is
// case-insensitive there, so the comparison is too.
function toComparableKey(relativePath: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? relativePath.toLowerCase() : relativePath
}
