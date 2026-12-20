/** Only these fixed whole-workspace operations can use the page store exclusion.
 * User-supplied filenames keep Git's literal pathspec semantics. */
const wholeWorkspace = new Set([
  ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"],
  ["status", "--porcelain=v2", "--branch", "--untracked-files=all"],
  ["diff", "--numstat", "-z"],
  ["diff", "--cached", "--numstat", "-z"],
  ["diff", "--find-renames", "--binary"],
  ["diff", "--cached", "--find-renames", "--binary"],
  ["diff", "--cached", "--find-renames"],
  ["diff", "--cached", "--stat"],
  ["add", "-A"],
].map(args => args.join("\0")))

export function pageStoreExclusion(args: readonly string[]): string[] | undefined {
  if (!wholeWorkspace.has(args.join("\0"))) return undefined
  // [.] matches a literal dot without naming an ignored directory as an explicit add target.
  const prefix = process.platform === "win32" ? ":(top,exclude,icase,glob)" : ":(top,exclude,glob)"
  return [prefix + "[.]creator/pagini", prefix + "[.]creator/pagini/**"]
}

export function isProjectPageStorePath(value: string): boolean {
  const path = process.platform === "win32" ? value.toLowerCase() : value
  return path === ".creator/pagini" || path.startsWith(".creator/pagini/")
}

export const PAGE_INDEX_CHECK = ["diff", "--cached", "--name-only", "--no-renames", "-z", "--", ".creator/pagini"]

export function pageStoreIndexCheck(args: readonly string[]): boolean {
  return args.length === PAGE_INDEX_CHECK.length && PAGE_INDEX_CHECK.every((part, index) => args[index] === part)
}
