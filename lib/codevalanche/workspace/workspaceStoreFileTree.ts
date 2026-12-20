import { createHash, type Hash } from "node:crypto"
import { lstatSync, mkdirSync, realpathSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"

import type { CodevalancheWorkspaceTreeEntry } from "./workspaceSchemas.ts"
import { assertCodevalancheWorkspaceRootIdentity } from "./workspaceRootIdentity.ts"
import { isCodevalancheWorkspaceGeneratedDirectoryName } from "./workspaceGeneratedArtifactPolicy.ts"
import {
  isCodevalancheWorkspacePathIgnoredByGit,
  type CodevalancheWorkspaceGitIgnoredPaths,
} from "./workspaceGitIgnoredPathSet.ts"
import { isCodevalancheWorkspaceCredentialOrInternalPath } from "./workspacePathPolicy.ts"
import { isCodevalancheWorkspaceWritablePath, normalizeCodevalancheWorkspaceRelativePath } from "./workspacePathPolicyShared.ts"
import { decodeWorkspaceFileTextOrRefuse } from "./workspaceTextEncoding.ts"


export async function collectWorkspaceFilesForDuplicate(
  workspaceRoot: string,
  relativePath = "",
): Promise<Array<{ relativePath: string; bytes: Buffer; textContent: string | null }>> {
  const directoryPath = relativePath
    ? resolveWorkspaceFilePath(workspaceRoot, relativePath)
    : workspaceRoot
  const entries = await fs.readdir(/*turbopackIgnore: true*/ directoryPath, { withFileTypes: true })
  const files: Array<{ relativePath: string; bytes: Buffer; textContent: string | null }> = []

  for (const entry of entries) {
    if (
      entry.isDirectory()
      && isCodevalancheWorkspaceGeneratedDirectoryName(entry.name, relativePath)
    ) {
      continue
    }

    const childRelativePath = relativePath
      ? `${relativePath.replace(/\\/g, "/")}/${entry.name}`
      : entry.name

    if (isCodevalancheWorkspaceCredentialOrInternalPath(childRelativePath)) {
      continue
    }

    if (entry.isSymbolicLink()) {
      continue
    }

    const childPath = resolveWorkspaceFilePath(workspaceRoot, childRelativePath)

    if (entry.isDirectory()) {
      files.push(...await collectWorkspaceFilesForDuplicate(workspaceRoot, childRelativePath))
      continue
    }

    if (entry.isFile()) {
      const bytes = await fs.readFile(/*turbopackIgnore: true*/ childPath)
      files.push({
        relativePath: childRelativePath,
        bytes,
        textContent: decodeLosslessUtf8Text(bytes),
      })
    }
  }

  return files
}

function decodeLosslessUtf8Text(bytes: Buffer) {
  if (bytes.includes(0)) return null
  const content = bytes.toString("utf8")
  return Buffer.from(content, "utf8").equals(bytes) ? content : null
}

export function resolveWorkspaceFilePath(workspaceRoot: string, relativePath: string) {
  const normalizedPath = normalizeWorkspaceRelativePath(relativePath)
  const absoluteWorkspaceRoot = path.resolve(workspaceRoot)
  const rootIdentity = assertCodevalancheWorkspaceRootIdentity(absoluteWorkspaceRoot)
  const resolvedPath = path.resolve(absoluteWorkspaceRoot, normalizedPath)
  const relativeToRoot = path.relative(absoluteWorkspaceRoot, resolvedPath)

  if (escapesResolvedRoot(relativeToRoot)) {
    throw new Error(`Workspace path escapes root: ${relativePath}`)
  }

  const existingAncestor = assertWorkspacePathDoesNotTraverseLink({
    absoluteWorkspaceRoot,
    relativePath,
    resolvedPath,
  })

  if (process.platform === "win32" && typeof realpathSync.native === "function") {
    const realAncestor = realpathSync.native(/*turbopackIgnore: true*/ existingAncestor)
    const canonicalTarget = path.resolve(realAncestor, path.relative(existingAncestor, resolvedPath))
    const canonicalRelative = path.relative(rootIdentity.realPath, canonicalTarget)
    if (escapesResolvedRoot(canonicalRelative)) throw new Error(`Workspace symlink escapes root: ${relativePath}`)
    if (canonicalRelative.replace(/\\/g, "/").toLowerCase() !== normalizedPath.replace(/\\/g, "/").toLowerCase()) {
      throw new Error(`Unsafe Windows short-name alias; use the full path: ${canonicalRelative.replace(/\\/g, "/")}`)
    }
    return resolvedPath
  }
  const realWorkspaceRoot = rootIdentity.realPath
  let current = resolvedPath
  while (true) {
    try {
      const realCurrent = realpathSync(/*turbopackIgnore: true*/ current)
      const realRel = path.relative(realWorkspaceRoot, realCurrent)
      if (escapesResolvedRoot(realRel)) {
        throw new Error(`Workspace symlink escapes root: ${relativePath}`)
      }
      break
    } catch (error: unknown) {
      if (!isNodeErrorCode(error, "ENOENT")) throw error
      // A root can disappear after its identity was memoized for this read.
      // Preserve its ENOENT instead of testing an ancestor outside the root.
      if (current === absoluteWorkspaceRoot) throw error
      const parent = path.dirname(current)
      if (parent === current) {
        throw new Error(`Workspace path has no existing contained ancestor: ${relativePath}`)
      }
      current = parent
    }
  }

  return resolvedPath
}

/**
 * Re-runs containment immediately before a workspace write and fails closed if
 * the path no longer resolves to the physical target validated earlier.
 *
 * The mutation kernel resolves every target path up front, but then runs
 * conformance, acquires a commit lease and writes the mutation journal before
 * it touches project files. Anything able to create entries inside the
 * workspace during that window (the agent terminal, an extracted archive, a
 * preview process) can swap an intermediate directory for a junction or symlink
 * and redirect the write outside the root: the check-then-use window. Resolving
 * again at the last instant shrinks that window to the write primitive itself.
 *
 * When the caller is about to create a file, the parent directory is
 * materialized between two resolutions on purpose. The first resolution proves
 * no link sits on the path before any side effect; the second runs once every
 * ancestor exists, so realpath validates the directory chain the write will
 * actually use instead of stopping at the deepest existing ancestor.
 */
export async function prepareContainedWorkspaceWritePath(input: {
  workspaceRoot: string
  relativePath: string
  expectedFilePath: string
  createParentDirectory: boolean
}): Promise<string> {
  assertWorkspaceWritePathStillContained(input)

  if (input.createParentDirectory) {
    await fs.mkdir(/*turbopackIgnore: true*/ path.dirname(input.expectedFilePath), { recursive: true })
    assertWorkspaceWritePathStillContained(input)
  }

  return input.expectedFilePath
}

function assertWorkspaceWritePathStillContained(input: {
  workspaceRoot: string
  relativePath: string
  expectedFilePath: string
}) {
  const reresolvedPath = resolveWorkspaceFilePath(input.workspaceRoot, input.relativePath)
  if (path.resolve(reresolvedPath) !== path.resolve(input.expectedFilePath)) {
    throw new Error(
      `Workspace path changed between containment check and write: ${input.relativePath}`,
    )
  }
}

/**
 * The re-check door for writers whose target is NOT derived from a
 * (workspaceRoot, relativePath) pair.
 *
 * `prepareContainedWorkspaceWritePath` above closes the check-then-use window by
 * re-running the caller's own resolution. Most writers cannot use it: they hold
 * an already-resolved root (an orchestration journal root, a telemetry root, an
 * app-data store root, a `.creator` sidecar path) and have no relative path left
 * to re-resolve. Those writers used to resolve once and write later, which is
 * the same check-then-use window in a different shape — on Windows a junction
 * can be swapped onto any ancestor between the two moments.
 *
 * This door re-derives PHYSICAL truth from the filesystem at the last instant
 * instead of re-running a caller-supplied resolver, so it cannot be satisfied by
 * handing it a stale value. It proves, immediately before the write:
 *
 *   1. the containment root is a physical directory (no link at any depth),
 *   2. the target is lexically inside that root,
 *   3. every ancestor segment between the root and the target exists and is a
 *      physical directory — no symlink, no junction, no reparse point,
 *   4. the leaf, if it exists, is a regular file rather than a link,
 *   5. independently, `realpath` of the target's parent equals the parent.
 *
 * Every failure mode REFUSES, including "could not verify" (EPERM against a
 * locked handle, ENOTDIR on a raced replacement). A writer that cannot express a
 * re-check refuses rather than writing unchecked.
 */
export async function prepareContainedWriteUnderRoot(input: {
  containmentRoot: string
  filePath: string
  refusalLabel: string
  createParentDirectory: boolean
}): Promise<string> {
  if (input.createParentDirectory) {
    // First pass, before any side effect: prove no link sits on the part of the
    // chain that already exists. Ancestors that do not exist yet are exactly
    // what the mkdir is about to create, so a missing ancestor is tolerated here
    // and refused by the strict pass below.
    assertContainedWriteTargetUnderRoot({ ...input, allowMissingAncestors: true })
    await fs.mkdir(/*turbopackIgnore: true*/ path.dirname(path.resolve(input.filePath)), { recursive: true })
  }
  return assertContainedWriteTargetUnderRoot(input)
}

/** Synchronous counterpart for lease/driver code that is intentionally sync. */
export function prepareContainedWriteUnderRootSync(input: {
  containmentRoot: string
  filePath: string
  refusalLabel: string
  createParentDirectory: boolean
}): string {
  if (input.createParentDirectory) {
    assertContainedWriteTargetUnderRoot({ ...input, allowMissingAncestors: true })
    mkdirSync(/*turbopackIgnore: true*/ path.dirname(path.resolve(/*turbopackIgnore: true*/ input.filePath)), { recursive: true })
  }
  return assertContainedWriteTargetUnderRoot(input)
}

function assertContainedWriteTargetUnderRoot(input: {
  containmentRoot: string
  filePath: string
  refusalLabel: string
  allowMissingAncestors?: boolean
}): string {
  const root = assertPhysicalWorkspaceDirectory(input.containmentRoot, input.refusalLabel)
  const target = path.resolve(input.filePath)
  const relative = path.relative(root, target)
  if (relative === "" || escapesResolvedRoot(relative)) {
    throw new Error(
      `${input.refusalLabel} escapes its containment root: ${target} is not inside ${root}`,
    )
  }

  const segments = relative.split(path.sep).filter(Boolean)
  let current = root
  for (let index = 0; index < segments.length; index += 1) {
    current = path.join(current, segments[index] as string)
    const isLeaf = index === segments.length - 1
    let stats: ReturnType<typeof lstatSync>
    try {
      stats = lstatSync(/*turbopackIgnore: true*/ current)
    } catch (error: unknown) {
      if (isNodeErrorCode(error, "ENOENT")) {
        // The pre-mkdir pass stops at the first missing segment on purpose: its
        // job is to prove the EXISTING prefix carries no link before the mkdir
        // materializes the rest. It makes no claim about what is not there yet.
        if (input.allowMissingAncestors) return target
        // A missing leaf is the normal create case; every ancestor above it has
        // been proven physical by this walk, and the realpath cross-check below
        // still runs. A missing ANCESTOR means the directory chain this write
        // depends on does not exist, so nothing was verified: refuse.
        if (isLeaf) break
        throw new Error(
          `${input.refusalLabel} has a missing ancestor directory: ${current}`,
        )
      }
      throw new Error(
        `${input.refusalLabel} could not be verified: ${current} `
        + `(${error instanceof Error ? error.message : String(error)})`,
      )
    }
    if (stats.isSymbolicLink()) {
      throw new Error(
        `${input.refusalLabel} resolves through a symlink or junction: ${current}`,
      )
    }
    if (!isLeaf && !stats.isDirectory()) {
      throw new Error(`${input.refusalLabel} has a non-directory ancestor: ${current}`)
    }
    if (isLeaf && !stats.isFile() && !stats.isDirectory()) {
      throw new Error(`${input.refusalLabel} target is not a regular file: ${current}`)
    }
  }

  // Independent second mechanism. The per-segment walk above already implies
  // this, but realpath asks the OS to resolve the whole chain in one call, so a
  // reparse point that lstat reports as an ordinary directory is still caught.
  assertPhysicalWorkspaceDirectory(path.dirname(target), input.refusalLabel)
  return target
}

/**
 * Fail-closed proof that a directory Codevalanche is about to write inside is
 * PHYSICAL: not a link itself, and reached through no link at any depth.
 *
 * `realpathSync` resolves the WHOLE ancestor chain, so requiring the resolved
 * path to equal the path itself proves that no junction or symlink sits
 * anywhere between the volume root and this directory. That is what makes this
 * usable by the callers that need it: the orchestration journals hold an
 * already-resolved root across the lifetime of a store object and cannot
 * re-derive it from a workspace root, so they have no relative path to hand to
 * `resolveWorkspaceFilePath`. The semantics are deliberately identical to the
 * root check the product already ships in
 * `captureCodevalancheWorkspaceRootIdentity`, so this introduces no new class of
 * refusal — a layout that trips this one already trips that one.
 *
 * Every failure mode REFUSES. On Windows realpath can fail for reasons that
 * have nothing to do with the caller (EPERM against a locked handle, UNKNOWN on
 * some network redirectors, ENOTDIR on a raced replacement). "Could not verify"
 * must never mean "permit", so an unresolvable path is refused exactly like a
 * detected redirect is.
 */
export function assertPhysicalWorkspaceDirectory(directoryPath: string, refusalLabel: string) {
  const absolutePath = path.resolve(directoryPath)
  let realDirectoryPath: string
  try {
    const stats = lstatSync(/*turbopackIgnore: true*/ absolutePath)
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error("path is not a physical directory")
    }
    realDirectoryPath = realpathSync(/*turbopackIgnore: true*/ absolutePath)
  } catch (error: unknown) {
    throw new Error(
      `${refusalLabel} could not be verified as a physical directory: ${absolutePath} `
      + `(${error instanceof Error ? error.message : String(error)})`,
    )
  }
  if (normalizeComparableDirectory(realDirectoryPath) !== normalizeComparableDirectory(absolutePath)) {
    throw new Error(
      `${refusalLabel} resolves through a symlink or junction: ${absolutePath} -> ${realDirectoryPath}`,
    )
  }
  return absolutePath
}

function normalizeComparableDirectory(value: string) {
  const normalized = path.resolve(value).replace(/\\/g, "/").replace(/\/+$/, "")
  return process.platform === "win32" ? normalized.toLowerCase() : normalized
}

function assertWorkspacePathDoesNotTraverseLink(input: {
  absoluteWorkspaceRoot: string
  relativePath: string
  resolvedPath: string
}) {
  const relativeSegments = path.relative(input.absoluteWorkspaceRoot, input.resolvedPath)
    .split(path.sep)
    .filter(Boolean)
  let current = input.absoluteWorkspaceRoot
  let existingAncestor = current

  for (const segment of relativeSegments) {
    current = path.join(current, segment)
    try {
      if (lstatSync(/*turbopackIgnore: true*/ current).isSymbolicLink()) {
        throw new Error(`Workspace symlink or junction traversal is not allowed: ${input.relativePath}`)
      }
      existingAncestor = current
    } catch (error: unknown) {
      if (isNodeErrorCode(error, "ENOENT")) return existingAncestor
      throw error
    }
  }
  return existingAncestor
}

function escapesResolvedRoot(relativePath: string) {
  return relativePath === ".."
    || relativePath.startsWith(`..${path.sep}`)
    || path.isAbsolute(relativePath)
}

/**
 * How much of a project one tree read is allowed to touch.
 *
 * The tree is read on every Studio page render for the selected project and
 * shipped whole to the browser. Unbounded, a real-world monorepo (300k files
 * once node_modules and friends are skipped) took 200 seconds to walk and
 * produced a 115 MB payload — measured on this repository's own parent folder —
 * which is a request that dies before it renders, and a "Studio recovery"
 * screen for the user. These limits keep the walk under a second and the
 * payload under a megabyte; a directory that hits them is marked `truncated`
 * so the Files panel can say so instead of pretending the project ends there.
 *
 * Callers that need the complete tree (checkpoint bundles) pass their own
 * budget; the default is for interactive reads.
 */
export type CodevalancheWorkspaceTreeBudget = {
  /** Total entries (files + directories) still allowed across the whole walk. */
  remaining: number
  /** Deepest directory level that is still descended into. */
  maxDepth: number
  /** Most entries listed for one directory. */
  maxDirectoryChildren: number
}

export const CODEVALANCHE_WORKSPACE_TREE_DEFAULT_BUDGET: Readonly<CodevalancheWorkspaceTreeBudget> = {
  remaining: 4_000,
  maxDepth: 12,
  maxDirectoryChildren: 400,
}

export function createCodevalancheWorkspaceTreeBudget(
  overrides: Partial<CodevalancheWorkspaceTreeBudget> = {},
): CodevalancheWorkspaceTreeBudget {
  return { ...CODEVALANCHE_WORKSPACE_TREE_DEFAULT_BUDGET, ...overrides }
}

/** A budget that reads everything; for callers that must see the whole project. */
export function createUnboundedCodevalancheWorkspaceTreeBudget(): CodevalancheWorkspaceTreeBudget {
  return {
    remaining: Number.POSITIVE_INFINITY,
    maxDepth: Number.POSITIVE_INFINITY,
    maxDirectoryChildren: Number.POSITIVE_INFINITY,
  }
}

/**
 * `directoryPath` is the directory's absolute path, already proven to sit
 * inside the workspace by the caller: the root is the validated workspace root
 * itself, and every deeper directory is a non-link entry listed from a
 * validated parent. Re-resolving each entry through `resolveWorkspaceFilePath`
 * (an lstat per path segment, per entry) was most of the walk's cost on a
 * large project and proved nothing new.
 *
 * #167: answers the first `limit` entries the tree shows, in its order, and
 * whether it shows more than that. Every entry is sorted, but only as many are
 * classified (link, credential or internal path, generated folder) as the
 * listing needs: a folder of 20,000 files paid those checks 20,000 times, on
 * the event loop, to list 400. Sorting before filtering lists the same entries
 * in the same order: the sort is stable and its order is fixed by each entry
 * alone, so the shown entries keep exactly the order they had among
 * themselves.
 */
async function readVisibleDirectoryEntries(directoryPath: string, relativePath: string, limit: number) {
  const entries = await fs.readdir(/*turbopackIgnore: true*/ directoryPath, { withFileTypes: true })
  entries.sort((left, right) => {
    if (left.isDirectory() !== right.isDirectory()) {
      return left.isDirectory() ? -1 : 1
    }
    return left.name.localeCompare(right.name)
  })
  const prefix = childPathPrefix(relativePath)
  const listed: typeof entries = []
  for (const entry of entries) {
    const visible = !entry.isSymbolicLink()
      && !isCodevalancheWorkspaceCredentialOrInternalPath(prefix + entry.name)
      && (!entry.isDirectory()
        || !isCodevalancheWorkspaceGeneratedDirectoryName(entry.name, relativePath))
    if (!visible) continue
    if (listed.length >= limit) return { listed, more: true }
    listed.push(entry)
  }
  return { listed, more: false }
}

/** What a child's tree path starts with: `""` at the root, else the folder's path (forward slashes) and `/`. */
function childPathPrefix(relativePath: string) {
  return relativePath ? `${relativePath.replace(/\\/g, "/")}/` : ""
}

export async function readTreeEntries(
  workspaceRoot: string,
  relativePath: string,
  budget: CodevalancheWorkspaceTreeBudget = createCodevalancheWorkspaceTreeBudget(),
): Promise<CodevalancheWorkspaceTreeEntry[]> {
  return (await readTreeSnapshot(workspaceRoot, relativePath, budget)).entries
}

export type CodevalancheWorkspaceTreeSnapshot = {
  entries: CodevalancheWorkspaceTreeEntry[]
  /** The root listing itself is incomplete; nested flags stay on directories. */
  truncated: boolean
}

/**
 * Q44 (lot C): what git ignores, for the interactive Files tree only.
 *
 * Absent -- every caller before lot C, and the checkpoint bundle that must see
 * the whole project -- the walk is exactly what it was. Present, an entry git
 * ignores is kept (nothing the user made disappears) and marked `ignored`, and
 * a folder git ignores as a whole is listed but NOT walked: its contents are
 * read only when someone opens it. `insideIgnoredDirectory` is that on-demand
 * read: everything listed under a folder git ignores is ignored too.
 */
export type CodevalancheWorkspaceTreeReadOptions = {
  readonly gitIgnored?: CodevalancheWorkspaceGitIgnoredPaths | null
  readonly insideIgnoredDirectory?: boolean
}

export async function readTreeSnapshot(
  workspaceRoot: string,
  relativePath: string,
  budget: CodevalancheWorkspaceTreeBudget = createCodevalancheWorkspaceTreeBudget(),
  options: CodevalancheWorkspaceTreeReadOptions = {},
): Promise<CodevalancheWorkspaceTreeSnapshot> {
  const directoryPath = relativePath
    ? resolveWorkspaceFilePath(workspaceRoot, relativePath)
    : workspaceRoot
  return readTreeDirectory(directoryPath, relativePath, budget, 0, options)
}

/**
 * A directory's own listing is completed before any of its subdirectories is
 * descended into, and subdirectories are walked one at a time in listing
 * order. So the budget is spent deterministically (the same project always
 * shows the same entries), and the files a reader looks for first — README,
 * package.json, the top of the tree — are never the ones the budget cuts.
 * Files inside one directory are stat'ed together; that fan-out is bounded by
 * `maxDirectoryChildren`.
 */
async function readTreeDirectory(
  directoryPath: string,
  relativePath: string,
  budget: CodevalancheWorkspaceTreeBudget,
  depth: number,
  options: CodevalancheWorkspaceTreeReadOptions = {},
): Promise<{ entries: CodevalancheWorkspaceTreeEntry[]; truncated: boolean }> {
  const { listed, more } = await readVisibleDirectoryEntries(directoryPath, relativePath, budget.maxDirectoryChildren)
  let truncated = more
  const entries: CodevalancheWorkspaceTreeEntry[] = []
  const pendingFiles: Array<{ index: number; absolutePath: string }> = []
  const pendingDirectories: Array<{ index: number; relativePath: string; absolutePath: string }> = []
  const prefix = childPathPrefix(relativePath)

  for (const entry of listed) {
    if (budget.remaining <= 0) {
      truncated = true
      break
    }
    budget.remaining -= 1
    const childRelativePath = prefix + entry.name
    const isDirectory = entry.isDirectory()
    const ignored = options.insideIgnoredDirectory === true || isCodevalancheWorkspacePathIgnoredByGit(
      options.gitIgnored,
      childRelativePath,
      isDirectory ? "directory" : "file",
    )
    if (isDirectory) {
      // Q44: a folder git ignores is shown, not walked. Its files are listed
      // when someone opens it, so it never spends the budget the project's
      // own files need.
      if (!ignored) {
        pendingDirectories.push({ index: entries.length, relativePath: childRelativePath, absolutePath: path.join(/*turbopackIgnore: true*/ directoryPath, entry.name) })
      }
      entries.push({ path: childRelativePath, name: entry.name, kind: "directory", children: [], ...(ignored ? { ignored: true } : {}) })
    } else {
      pendingFiles.push({ index: entries.length, absolutePath: path.join(/*turbopackIgnore: true*/ directoryPath, entry.name) })
      entries.push({ path: childRelativePath, name: entry.name, kind: "file", ...(ignored ? { ignored: true } : {}) })
    }
  }

  await Promise.all(pendingFiles.map(async (file) => {
    const stats = await fs.stat(/*turbopackIgnore: true*/ file.absolutePath)
    entries[file.index] = { ...entries[file.index]!, size: stats.size }
  }))

  for (const directory of pendingDirectories) {
    // Listed but not descended: at the depth limit, or the budget is spent.
    // Either way the reader is told the directory holds more than it shows.
    if (depth + 1 >= budget.maxDepth || budget.remaining <= 0) {
      entries[directory.index] = { ...entries[directory.index]!, truncated: true }
      continue
    }
    const child = await readTreeDirectory(directory.absolutePath, directory.relativePath, budget, depth + 1, options)
    entries[directory.index] = {
      ...entries[directory.index]!,
      children: child.entries,
      ...(child.truncated ? { truncated: true } : {}),
    }
  }

  return { entries, truncated }
}

/**
 * Cheap cache revision for authored tree shape. It walks visible directories
 * and records sorted entry names/kinds, but does not stat/read every file.
 * Including entry identity avoids relying on coarse directory timestamps when
 * an external editor creates a file immediately after the previous scan.
 */
// The key must cover exactly the displayed projection. A shallower walk hides
// visible external additions until TTL expiry; counting only directories can
// instead hash hundreds of child listings that the displayed tree never visits.
// This walk remains cheaper than the tree: it never stats individual files.
export const CODEVALANCHE_WORKSPACE_TREE_TOPOLOGY_BUDGET = CODEVALANCHE_WORKSPACE_TREE_DEFAULT_BUDGET

export async function readWorkspaceTreeTopologyRevision(
  workspaceRoot: string,
  relativePath = "",
  budget: CodevalancheWorkspaceTreeBudget = { ...CODEVALANCHE_WORKSPACE_TREE_TOPOLOGY_BUDGET },
): Promise<string> {
  // The revision used to be the concatenated shape of every directory — 27 MB
  // of string for a large project, rebuilt on every page render even when the
  // tree itself was served from cache. It is a cache key, so it is now a digest
  // of the same walk the tree read makes, under the same budget: what the tree
  // cannot show, its key does not need to track.
  // #167: not quite the same walk since Q44, and so not derivable from it: it
  // does not ask git, so it walks into the folders git ignores (which the tree
  // lists without walking) and spends its budget there too. A file added in
  // such a folder can change git's answer, and so the tree; this walk sees it.
  const hash = createHash("sha256")
  const directoryPath = relativePath
    ? resolveWorkspaceFilePath(workspaceRoot, relativePath)
    : workspaceRoot
  await appendTopologyRevision(hash, directoryPath, relativePath, budget, 0)
  return hash.digest("hex")
}

async function appendTopologyRevision(
  hash: Hash,
  directoryPath: string,
  relativePath: string,
  budget: CodevalancheWorkspaceTreeBudget,
  depth: number,
): Promise<void> {
  const [stats, { listed, more }] = await Promise.all([
    fs.stat(/*turbopackIgnore: true*/ directoryPath),
    readVisibleDirectoryEntries(directoryPath, relativePath, Math.min(budget.maxDirectoryChildren, Math.max(0, budget.remaining))),
  ])
  // Match readTreeDirectory: charge all parent entries before visiting children.
  budget.remaining -= listed.length
  // One update per directory instead of one per entry: a digest of pieces is
  // the digest of their concatenation, and every piece ends in an ASCII
  // character, so no character straddles two pieces and the UTF-8 bytes hashed
  // are exactly the ones the per-entry updates hashed.
  let shape = `${relativePath || "."}:${stats.mtimeMs}:`
  for (const entry of listed) {
    shape += `${entry.isDirectory() ? "d" : "f"}:${entry.name},`
  }
  hash.update(shape + (more ? "[truncated]" : "["))
  const prefix = childPathPrefix(relativePath)
  for (const entry of listed) {
    if (!entry.isDirectory()) continue
    if (budget.remaining <= 0) {
      hash.update("[budget]")
      return
    }
    if (depth + 1 >= budget.maxDepth) continue
    await appendTopologyRevision(hash, path.join(/*turbopackIgnore: true*/ directoryPath, entry.name), prefix + entry.name, budget, depth + 1)
  }
  hash.update("]")
}

/**
 * The bytes on disk, unchanged.
 *
 * This is the read the compare-and-swap baseline is computed from, because it
 * is the read the Rust kernel performs on its own side
 * (`codevalanche-workspace-kernel/src/patch.rs` -> `verify_baseline` ->
 * `sha256_hex(&read_bytes(..))`). Hashing a utf8-DECODED copy instead made
 * every file that is not valid UTF-8 permanently fail its own baseline.
 */
export async function readRequiredWorkspaceFileBytes(workspaceRoot: string, relativePath: string) {
  const filePath = resolveWorkspaceFilePath(workspaceRoot, relativePath)
  const stats = await fs.stat(/*turbopackIgnore: true*/ filePath)
  if (!stats.isFile()) {
    throw new Error(`Workspace path is not a file: ${relativePath}`)
  }
  return fs.readFile(/*turbopackIgnore: true*/ filePath)
}

/**
 * The file as text, or a typed refusal when it is not text this product can
 * carry. Callers that only need the digest or the existence of a file must use
 * the byte reads above: decoding to answer either question is what corrupted
 * the duplicate and rename paths.
 */
export async function readRequiredWorkspaceFile(workspaceRoot: string, relativePath: string) {
  const bytes = await readRequiredWorkspaceFileBytes(workspaceRoot, relativePath)
  return decodeWorkspaceFileTextOrRefuse(bytes, relativePath)
}

export async function assertWorkspaceFileDoesNotExist(workspaceRoot: string, relativePath: string) {
  const filePath = resolveWorkspaceFilePath(workspaceRoot, relativePath)
  const existingBytes = await readWorkspaceFileBytesIfExists(filePath)
  if (existingBytes !== null) {
    throw new Error(`Workspace file already exists: ${relativePath}`)
  }
}

export async function readWorkspaceFileBytesIfExists(filePath: string) {
  try {
    return await fs.readFile(/*turbopackIgnore: true*/ filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return null
    }
    throw error
  }
}

export async function readWorkspaceFileIfExists(filePath: string) {
  try {
    return await fs.readFile(/*turbopackIgnore: true*/ filePath, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return null
    }
    throw error
  }
}

function normalizeWorkspaceRelativePath(value: string) {
  if (!value.trim()) {
    throw new Error("Workspace path must not be empty")
  }
  const normalized = normalizeCodevalancheWorkspaceRelativePath(value)
  if (!isCodevalancheWorkspaceWritablePath(normalized)) {
    throw new Error(`Unsafe workspace path: ${value}`)
  }
  return normalized.split("/").filter(Boolean).join(path.sep)
}

function isNodeErrorCode(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === code)
}
