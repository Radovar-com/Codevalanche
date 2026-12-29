import { lstatSync, mkdirSync, realpathSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"

import { assertCodevalancheWorkspaceRootIdentity } from "./workspaceRootIdentity.ts"
import { isCodevalancheWorkspaceWritablePath, normalizeCodevalancheWorkspaceRelativePath } from "./workspacePathPolicyShared.ts"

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
