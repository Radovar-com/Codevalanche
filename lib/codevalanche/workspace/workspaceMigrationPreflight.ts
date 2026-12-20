import fs from "node:fs/promises"
import { writeScratchFile } from "../../../desktop/bridge/durable-file-io.mjs"
import path from "node:path"

/**
 * Shared primitives for the destructive-migration preflights (legacy metadata
 * sidecar copy, legacy workspace root rename). Both preflights previously
 * carried a copy-pasted ancestor walk with no containment bound, and both
 * write a probe file into whatever directory that walk landed on.
 */

/**
 * The structured identity of a migration preflight refusal. A refusal is about
 * the move (the destination, the volumes, the probe); the workspace being moved
 * exists. Callers that ask "is the workspace missing?" decide on this code, never
 * on an ENOENT that the refusal's message happens to quote.
 */
const CODEVALANCHE_WORKSPACE_MIGRATION_PREFLIGHT_REFUSED = "workspace_migration_preflight_refused"

export function createCodevalancheWorkspaceMigrationPreflightRefusal(message: string, cause?: unknown): Error {
  const refusal = cause === undefined ? new Error(message) : new Error(message, { cause })
  return Object.assign(refusal, { code: CODEVALANCHE_WORKSPACE_MIGRATION_PREFLIGHT_REFUSED })
}

export function describeCodevalancheWorkspaceMigrationPreflightError(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Walks up from `targetPath` to the nearest directory that already exists and
 * returns it, refusing rather than climbing past `containmentRoot`.
 *
 * The bound is the point of this helper: the caller writes a preflight probe
 * file into the returned directory and runs `statfs` against it, so an
 * unbounded walk means a probe write at an arbitrary location above Codevalanche's
 * storage. Refuses closed on anything that is not a physical directory
 * (a symlink or a Windows junction is a refusal, never a traversal).
 */
export async function resolveContainedNearestExistingAncestorDirectory(input: {
  targetPath: string
  containmentRoot: string
  refusalPrefix: string
}): Promise<string> {
  const containmentRoot = path.resolve(input.containmentRoot)
  const targetPath = path.resolve(input.targetPath)
  if (!isPathAtOrBelowRoot(containmentRoot, targetPath)) {
    throw createCodevalancheWorkspaceMigrationPreflightRefusal(
      `${input.refusalPrefix}: ${targetPath} is outside the containment root ${containmentRoot}.`,
    )
  }

  let candidate = targetPath
  for (;;) {
    let stats: Awaited<ReturnType<typeof fs.lstat>> | null = null
    try {
      stats = await fs.lstat(/*turbopackIgnore: true*/ candidate)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw createCodevalancheWorkspaceMigrationPreflightRefusal(
          `${input.refusalPrefix}: could not inspect ${candidate}: ${describeCodevalancheWorkspaceMigrationPreflightError(error)}`,
          error,
        )
      }
    }
    if (stats) {
      if (stats.isSymbolicLink() || !stats.isDirectory()) {
        throw createCodevalancheWorkspaceMigrationPreflightRefusal(`${input.refusalPrefix}: ${candidate} is not a physical directory.`)
      }
      return candidate
    }
    if (isSameResolvedPath(candidate, containmentRoot)) {
      throw createCodevalancheWorkspaceMigrationPreflightRefusal(
        `${input.refusalPrefix}: no existing directory was found at or below the containment root ${containmentRoot}.`,
      )
    }
    const parent = path.dirname(candidate)
    if (parent === candidate) {
      throw createCodevalancheWorkspaceMigrationPreflightRefusal(
        `${input.refusalPrefix}: no existing ancestor directory was found for ${targetPath}.`,
      )
    }
    candidate = parent
  }
}

/**
 * Writes and removes a zero-byte probe inside `probeDirectory` to prove the
 * destination is really writable (a permission-bit read is not proof). The
 * probe path is asserted to stay inside `probeDirectory` before it is written.
 */
export async function assertCodevalancheWorkspaceMigrationDestinationIsWritable(input: {
  probeDirectory: string
  probeFilePrefix: string
  refusalPrefix: string
}) {
  const probeDirectory = path.resolve(input.probeDirectory)
  const probeFilePath = path.join(/*turbopackIgnore: true*/ 
    probeDirectory,
    `${input.probeFilePrefix}${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`,
  )
  if (path.dirname(probeFilePath) !== probeDirectory) {
    throw createCodevalancheWorkspaceMigrationPreflightRefusal(`${input.refusalPrefix}: refusing to write a preflight probe outside ${probeDirectory}.`)
  }
  try {
    await writeScratchFile(/*turbopackIgnore: true*/ probeFilePath, "")
  } catch (error) {
    throw createCodevalancheWorkspaceMigrationPreflightRefusal(
      `${input.refusalPrefix}: destination is not writable at ${probeDirectory}: ${describeCodevalancheWorkspaceMigrationPreflightError(error)}`,
      error,
    )
  } finally {
    await fs.rm(/*turbopackIgnore: true*/ probeFilePath, { force: true }).catch(() => undefined)
  }
}

function normalizeMigrationPathForComparison(value: string) {
  const resolved = path.resolve(value)
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

function isSameResolvedPath(left: string, right: string) {
  return normalizeMigrationPathForComparison(left) === normalizeMigrationPathForComparison(right)
}

function isPathAtOrBelowRoot(root: string, candidate: string) {
  const relative = path.relative(
    normalizeMigrationPathForComparison(root),
    normalizeMigrationPathForComparison(candidate),
  )
  return relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}
