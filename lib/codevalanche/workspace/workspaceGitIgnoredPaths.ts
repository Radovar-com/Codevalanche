/**
 * WHAT GIT IGNORES IN A PROJECT, ASKED ONCE PER FILE-TREE READ (Q44, lot C).
 *
 * Measured on 0.2.7811 (QA night, 25 Sep 2026): the Files panel of a git project
 * listed `.codex-logs`, `.codex-runtime` and `.codex-temp` with every file in
 * them -- agent scratch folders the project's `.gitignore` already covers --
 * while `node_modules` and `dist` were hidden. The tree only knew a fixed list
 * of generated folder names (`workspaceGeneratedArtifactPolicy.ts`); anything
 * else git ignores was walked and listed like source, and a folder of a few
 * hundred logs spent the tree's entry budget before the project's own files.
 *
 * Git's own answer, not a second reading of `.gitignore`: one
 * `git ls-files --others --ignored --exclude-standard --directory -z`, run from
 * the project folder through the sterile door. It is read-only (no index
 * refresh, no lock), it honours `.gitignore` files at every depth and
 * `.git/info/exclude`, and `--directory` collapses a folder whose contents are
 * all ignored to ONE entry (`.codex-logs/`) instead of naming every file in it,
 * so a heavy ignored folder costs one line here and is never walked by the tree.
 * Paths come back relative to the folder the command ran in, which is the
 * project root even when the project sits inside a larger repository.
 * Measured: 54 ms on the owner's Sample Travel repository (67 entries), 132 ms
 * on this repository (144 entries, node_modules included as one line).
 *
 * NOT A REPOSITORY, NO GIT PROCESS. A project whose folder and ancestors carry
 * no `.git` entry is answered with `null` from a few `stat` calls; the tree
 * then keeps the fixed list and nothing more, exactly as before. The same
 * `null` covers every case git cannot answer (git missing, a refusal, a
 * timeout, and a project the enclosing repository ignores as a whole): the
 * caller treats it as "no git answer", never as "nothing is ignored".
 *
 * WHY NOT `git status --ignored`. It also names ignored entries inside folders
 * git tracks nothing in, but it refreshes the index and the sterile door first
 * inspects the filter configuration: measured 313-385 ms on Sample Travel and
 * 3.6-4.5 s on this repository, against 30 ms and 70 ms here, on every tree
 * rebuild. The price of `ls-files`: a folder git tracks NOTHING in (a new
 * folder, or every folder of a repository without a first commit) is answered
 * as one untracked folder, so what git ignores INSIDE it is not named and the
 * tree shows those entries as it always did. Ignored entries at the project's
 * top level, and inside folders that hold a tracked file, are named.
 *
 * Known difference from a terminal `git status`: the sterile door replaces the
 * user's global git configuration, so a personal global excludes file
 * (`core.excludesFile`) is not applied. The project's own rules are.
 */

import fs from "node:fs/promises"
import path from "node:path"

import { runCodevalancheSterileGit, type CodevalancheSterileGitResult } from "./git/codevalancheSterileGit.ts"
import {
  parseCodevalancheWorkspaceGitIgnoredPaths,
  type CodevalancheWorkspaceGitIgnoredPaths,
} from "./workspaceGitIgnoredPathSet.ts"

export type { CodevalancheWorkspaceGitIgnoredPaths } from "./workspaceGitIgnoredPathSet.ts"

export type CodevalancheWorkspaceGitIgnoredPathsRunner = (
  args: string[],
  options: { cwd: string; timeoutMs: number; windowsHide: boolean },
) => Promise<CodevalancheSterileGitResult>

// `--no-empty-directory` keeps the answer compact: without it git also names,
// one by one, every file of a folder whose files are all ignored (measured on
// Sample Travel: `.codex-logs/` AND its four logs). The price is that an EMPTY
// folder git ignores is not named, so it shows undimmed -- with nothing in it.
const CODEVALANCHE_WORKSPACE_GIT_IGNORED_PATHS_ARGS: readonly string[] = Object.freeze([
  "ls-files",
  "--others",
  "--ignored",
  "--exclude-standard",
  "--directory",
  "--no-empty-directory",
  "-z",
  "--",
  ".",
])

/** One tree read waits at most this long for git; past it the tree is built without git's answer. */
const CODEVALANCHE_WORKSPACE_GIT_IGNORED_PATHS_TIMEOUT_MS = 8_000

const defaultRunner: CodevalancheWorkspaceGitIgnoredPathsRunner = (args, options) =>
  runCodevalancheSterileGit(args, options)

/**
 * The `.git` entry (folder, or file for a linked worktree or submodule) that
 * makes this folder part of a repository, or null. Walks up to the volume root
 * the way git's own discovery does; a few `stat` calls, no process.
 */
async function findCodevalancheWorkspaceGitRepositoryMarker(workspaceRoot: string): Promise<string | null> {
  let current = path.resolve(workspaceRoot)
  for (let depth = 0; depth < 64; depth += 1) {
    const candidate = path.join(/*turbopackIgnore: true*/ current, ".git")
    try {
      await fs.stat(/*turbopackIgnore: true*/ candidate)
      return candidate
    } catch {
      // Not here: keep walking up.
    }
    const parent = path.dirname(current)
    if (parent === current) return null
    current = parent
  }
  return null
}

export async function readCodevalancheWorkspaceGitIgnoredPaths(
  workspaceRoot: string,
  deps: {
    readonly runGit?: CodevalancheWorkspaceGitIgnoredPathsRunner
    readonly findRepositoryMarker?: (workspaceRoot: string) => Promise<string | null>
    readonly platform?: NodeJS.Platform
  } = {},
): Promise<CodevalancheWorkspaceGitIgnoredPaths | null> {
  const findMarker = deps.findRepositoryMarker ?? findCodevalancheWorkspaceGitRepositoryMarker
  try {
    if (!await findMarker(workspaceRoot)) return null
    const result = await (deps.runGit ?? defaultRunner)([...CODEVALANCHE_WORKSPACE_GIT_IGNORED_PATHS_ARGS], {
      cwd: workspaceRoot,
      timeoutMs: CODEVALANCHE_WORKSPACE_GIT_IGNORED_PATHS_TIMEOUT_MS,
      windowsHide: true,
    })
    if (result.exitCode !== 0) return null
    return parseCodevalancheWorkspaceGitIgnoredPaths(result.stdout, deps.platform ?? process.platform)
  } catch {
    return null
  }
}
