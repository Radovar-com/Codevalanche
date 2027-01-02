import { lstatSync, realpathSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"

/**
 * The re-check door for a writer that holds an already-resolved root (an
 * app-data store root) and has no relative path left to re-resolve. Resolving
 * once and writing later leaves a check-then-use window: on Windows a junction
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
 * anywhere between the volume root and this directory.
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

function escapesResolvedRoot(relativePath: string) {
  return relativePath === ".."
    || relativePath.startsWith(`..${path.sep}`)
    || path.isAbsolute(relativePath)
}

function isNodeErrorCode(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === code)
}
