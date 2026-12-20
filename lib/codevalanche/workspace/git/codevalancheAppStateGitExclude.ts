import { realpathSync } from "node:fs"
import fs from "node:fs/promises"
import { appendFileDurable } from "../../../../desktop/bridge/durable-file-io.mjs"
import path from "node:path"
import { assertPhysicalWorkspaceDirectory } from "../workspaceStoreFileTree.ts"
import { getWorkspaceStorageRoot } from "../workspaceStoragePaths.ts"
import { execCodevalancheSterileGit } from "./codevalancheSterileGit.ts"

// Writes only Git's local info/exclude, never rootDir project content.
// The owner approved this metadata change for adopted repositories (D-R03-1).
const INTERNAL_DIRECTORIES = [".creator", ".creator-worktrees"] as const
const completed = new Map<string, Promise<boolean>>()

function logInternalExcludeFailure(error: unknown): void {
  void import("../../../observability/logger.ts")
    .then(({ createLogger }) => {
      createLogger("codevalanche.git-internal-exclusion").warn(
        { reason: error instanceof Error ? error.message : "unavailable" },
        "Codevalanche internal Git exclusion was not updated:",
      )
    })
    .catch(() => undefined)
}

/** Best effort: an annotation failure must not make an editor Save fail. */
export async function ensureCodevalancheAppStateExcludedFromGit(workspaceRoot: string): Promise<boolean> {
  try {
    const root = path.resolve(/*turbopackIgnore: true*/ workspaceRoot)
    const identity = await fs.lstat(/*turbopackIgnore: true*/ root)
    if (!identity.isDirectory() || identity.isSymbolicLink()) return false
    const gitIdentity = await findGitMetadataIdentity(root)
    // A folder with no .git in its ancestor chain needs no Git processes on
    // every Save. The next call repeats the cheap discovery, so init is seen.
    if (!gitIdentity) return false
    const spelling = process.platform === "win32" ? root.toLowerCase() : root
    const key = `${spelling}:${identity.dev}:${identity.ino}:${identity.birthtimeMs}:${gitIdentity}`
    const previous = completed.get(key)
    if (previous) return await previous
    const pending = updateLocalExclude(root, isManagedWorkspaceRoot(root))
    completed.set(key, pending)
    if (completed.size > 256) completed.delete(completed.keys().next().value!)
    const result = await pending
    if (!result && completed.get(key) === pending) completed.delete(key)
    return result
  } catch (error) {
    logInternalExcludeFailure(error)
    return false
  }
}

async function updateLocalExclude(root: string, managed: boolean): Promise<boolean> {
  try {
    const [top, prefixResult, common] = await Promise.all([
      execCodevalancheSterileGit(["rev-parse", "--show-toplevel"], { cwd: root }),
      execCodevalancheSterileGit(["rev-parse", "--show-prefix"], { cwd: root }),
      execCodevalancheSterileGit(["rev-parse", "--git-common-dir"], { cwd: root }),
    ])
    const repositoryRoot = path.resolve(/*turbopackIgnore: true*/ top.stdout.replace(/\r?\n$/, ""))
    // Git canonicalizes Windows 8.3/case aliases itself. Comparing the two
    // spellings lexically incorrectly classified an adopted root as outside.
    const relative = prefixResult.stdout.replace(/\r?\n$/, "").replace(/\/$/, "")
    if (relative.split("/").includes("..") || path.isAbsolute(relative)) return false
    // A managed workspace's repository is at its root. A prefix means Git walked
    // past an empty or broken `.git` here into a repository above the storage root.
    if (managed && relative !== "") return false
    const canonicalRoot = path.resolve(/*turbopackIgnore: true*/ repositoryRoot, relative)
    const commonDirectory = assertPhysicalWorkspaceDirectory(path.resolve(/*turbopackIgnore: true*/ canonicalRoot, common.stdout.replace(/\r?\n$/, "")), "Git internal exclusion directory")
    const info = path.join(/*turbopackIgnore: true*/ commonDirectory, "info")
    await fs.mkdir(info).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error
    })
    assertPhysicalWorkspaceDirectory(info, "Git internal exclusion info directory")
    const file = path.join(/*turbopackIgnore: true*/ info, "exclude")
    const checkFile = async () => {
      const stats = await fs.lstat(/*turbopackIgnore: true*/ file).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null
        throw error
      })
      if (stats && (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1)) throw new Error("Git exclude file is not a physical file")
    }
    await checkFile()
    const bytes = await fs.readFile(/*turbopackIgnore: true*/ file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return Buffer.alloc(0)
      throw error
    })
    const prefix = relative ? `/${relative.split("/").map(escapeGitignoreSegment).join("/")}` : ""
    const lines = new Set(bytes.toString("utf8").replace(/^\uFEFF/, "").split(/\r?\n/))
    const missing = INTERNAL_DIRECTORIES.map((name) => `${prefix}/${name}/`).filter((line) => !lines.has(line))
    if (missing.length === 0) return true
    // Recheck after mkdir/read and immediately before append. Existing patterns
    // and their original encoding/line endings are never rewritten.
    assertPhysicalWorkspaceDirectory(commonDirectory, "Git internal exclusion directory")
    assertPhysicalWorkspaceDirectory(info, "Git internal exclusion info directory")
    await checkFile()
    const separator = bytes.length && bytes[bytes.length - 1] !== 0x0a ? "\n" : ""
    await appendFileDurable(file, `${separator}${missing.join("\n")}\n`)
    return true
  } catch (error) {
    if ((error as { code?: unknown }).code !== 128) {
      logInternalExcludeFailure(error)
    }
    return false
  }
}

/**
 * A workspace Codevalanche manages lives under its own storage root; its Git
 * repository, when it has one, is at its root. Walking further up would find a
 * repository the user keeps ABOVE the storage root (a home or dotfiles repo) and
 * write Codevalanche's exclude lines into it (owner decision, 4 Oct 2026). An
 * adopted project folder keeps the full upward discovery (D-R03-1).
 */
function isManagedWorkspaceRoot(root: string): boolean {
  // Physical identity, not spelling: a Windows 8.3 alias or a different case
  // of the same folder is the same managed workspace (Sol G2, 4 Oct 2026).
  const physical = (value: string) => {
    try { return realpathSync.native(value) } catch { return path.resolve(/*turbopackIgnore: true*/ value) }
  }
  const fold = (value: string) => (process.platform === "win32" ? value.toLowerCase() : value)
  const relative = path.relative(fold(physical(getWorkspaceStorageRoot())), fold(physical(root)))
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
}

async function findGitMetadataIdentity(root: string): Promise<string | null> {
  const managed = isManagedWorkspaceRoot(root)
  let directory = root
  while (true) {
    const marker = path.join(/*turbopackIgnore: true*/ directory, ".git")
    const stats = await fs.lstat(/*turbopackIgnore: true*/ marker).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null
      throw error
    })
    if (stats) return `${marker}:${stats.dev}:${stats.ino}:${stats.birthtimeMs}:${stats.mtimeMs}:${stats.size}`
    if (managed) return null
    const parent = path.dirname(directory)
    if (parent === directory) return null
    directory = parent
  }
}

function escapeGitignoreSegment(segment: string): string {
  return segment.replace(/[\\*?[\]!# ]/g, "\\$&")
}
