import fs from "node:fs/promises"
import { mkdirSync } from "node:fs"
import path from "node:path"

import {
  prepareContainedWriteUnderRoot,
  prepareContainedWriteUnderRootSync,
  resolveWorkspaceFilePath,
} from "./workspaceStoreFileTree.ts"

const CODEVALANCHE_WORKSPACE_INTERNAL_ROOT = ".creator"

/**
 * Resolves an internal Codevalanche metadata path while enforcing the exact same
 * no-traversal/no-link boundary as project-file reads and writes. Callers may
 * pass either a path relative to `.creator` or an existing `.creator/...` path.
 */
export function resolveCodevalancheWorkspaceInternalMetadataPath(
  workspaceRoot: string,
  ...relativeSegments: string[]
): string {
  // Not yet proven: `resolveWorkspaceFilePath` below captures this root's
  // identity before it touches anything under it.
  const metadataStorageRoot = path.resolve(workspaceRoot)
  const joined = relativeSegments
    .map((segment) => segment.trim().replace(/\\/g, "/"))
    .filter(Boolean)
    .join("/")
  const internalRelativePath = joined === CODEVALANCHE_WORKSPACE_INTERNAL_ROOT
    ? ""
    : joined.startsWith(`${CODEVALANCHE_WORKSPACE_INTERNAL_ROOT}/`)
      ? joined.slice(CODEVALANCHE_WORKSPACE_INTERNAL_ROOT.length + 1)
      : joined
  const pathSegments = internalRelativePath.split("/").filter(Boolean)
  if (pathSegments.some((segment) => segment === "." || segment === "..")) {
    throw new Error(`Codevalanche workspace metadata path escapes root: ${joined}`)
  }

  // The full target walk below validates .creator and every descendant, as
  // well as freshly checking the physical root: it is this call's one capture
  // of the storage root. Walking .creator separately and recapturing the same
  // root adds no additional path to that boundary.
  // This lexical prefix is used only for the final containment comparison.
  const codevalancheRoot = path.resolve(metadataStorageRoot, CODEVALANCHE_WORKSPACE_INTERNAL_ROOT)
  const relativePath = pathSegments.length > 0
    ? `${CODEVALANCHE_WORKSPACE_INTERNAL_ROOT}/${pathSegments.join("/")}`
    : CODEVALANCHE_WORKSPACE_INTERNAL_ROOT
  const resolvedPath = resolveWorkspaceFilePath(metadataStorageRoot, relativePath)
  const relativeToCodevalancheRoot = path.relative(codevalancheRoot, resolvedPath)
  if (
    relativeToCodevalancheRoot === ".." ||
    relativeToCodevalancheRoot.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativeToCodevalancheRoot)
  ) {
    throw new Error(`Codevalanche workspace metadata path escapes root: ${joined}`)
  }
  return resolvedPath
}

/** Creates an internal metadata directory, then revalidates it after mkdir. */
export async function ensureCodevalancheWorkspaceInternalMetadataDirectory(
  workspaceRoot: string,
  ...relativeSegments: string[]
): Promise<string> {
  const directoryPath = resolveCodevalancheWorkspaceInternalMetadataPath(workspaceRoot, ...relativeSegments)
  await fs.mkdir(/*turbopackIgnore: true*/ directoryPath, { recursive: true })
  return resolveCodevalancheWorkspaceInternalMetadataPath(workspaceRoot, ...relativeSegments)
}

/** Synchronous counterpart for lease/driver code that is intentionally sync. */
function ensureCodevalancheWorkspaceInternalMetadataDirectorySync(
  workspaceRoot: string,
  ...relativeSegments: string[]
): string {
  const directoryPath = resolveCodevalancheWorkspaceInternalMetadataPath(workspaceRoot, ...relativeSegments)
  mkdirSync(/*turbopackIgnore: true*/ directoryPath, { recursive: true })
  return resolveCodevalancheWorkspaceInternalMetadataPath(workspaceRoot, ...relativeSegments)
}

/**
 * The re-check door for every `.creator` metadata writer.
 *
 * These writers all shared one shape: call
 * `resolveCodevalancheWorkspaceInternalMetadataPath` once, then hand the result to an
 * atomic write that happens later, often after a lock acquisition and an await.
 * Resolving is not the same as writing, and the gap between them is the
 * check-then-use window: a junction dropped on `.creator` or on any directory
 * beneath it during that gap redirects the write out of the workspace.
 *
 * This closes the window with BOTH available mechanisms, because they fail
 * independently. Re-running the caller's own resolver catches a change in what
 * the path resolves TO; the physical
 * walk in `prepareContainedWriteUnderRoot` catches a link planted on the chain
 * regardless of what any resolver believes. Everything refuses.
 */
export async function prepareContainedCodevalancheMetadataWritePath(input: {
  workspaceRoot: string
  relativeSegments: string[]
  refusalLabel: string
}): Promise<string> {
  const codevalancheRoot = await ensureCodevalancheWorkspaceInternalMetadataDirectory(input.workspaceRoot)
  return prepareContainedWriteUnderRoot({
    containmentRoot: codevalancheRoot,
    filePath: resolveCodevalancheWorkspaceInternalMetadataPath(
      input.workspaceRoot,
      ...input.relativeSegments,
    ),
    refusalLabel: input.refusalLabel,
    createParentDirectory: true,
  })
}

/** Synchronous counterpart for lease/driver code that is intentionally sync. */
export function prepareContainedCodevalancheMetadataWritePathSync(input: {
  workspaceRoot: string
  relativeSegments: string[]
  refusalLabel: string
}): string {
  const codevalancheRoot = ensureCodevalancheWorkspaceInternalMetadataDirectorySync(input.workspaceRoot)
  return prepareContainedWriteUnderRootSync({
    containmentRoot: codevalancheRoot,
    filePath: resolveCodevalancheWorkspaceInternalMetadataPath(
      input.workspaceRoot,
      ...input.relativeSegments,
    ),
    refusalLabel: input.refusalLabel,
    createParentDirectory: true,
  })
}
