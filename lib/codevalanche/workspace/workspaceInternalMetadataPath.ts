import fs from "node:fs/promises"
import { lstatSync, mkdirSync } from "node:fs"
import path from "node:path"

import { getActiveSessionContext } from "../session/SessionContext.ts"
import { getActiveCodevalancheWorkspaceTenantContext } from "./workspaceTenantContext.ts"

import {
  prepareContainedWriteUnderRoot,
  prepareContainedWriteUnderRootSync,
  resolveWorkspaceFilePath,
} from "./workspaceStoreFileTree.ts"
import {
  assertCodevalancheWorkspaceRootIdentity,
  registerCodevalancheWorkspaceRootIdentity,
  unregisterCodevalancheWorkspaceRootIdentity,
} from "./workspaceRootIdentity.ts"

const CODEVALANCHE_WORKSPACE_INTERNAL_ROOT = ".creator"
const metadataSidecarRootsByWorkspaceRoot = new Map<string, Map<string | null, string>>()
/**
 * Roots of projects deleted in this process. A late write that resolved its
 * project before "Delete project" took the lock would otherwise fall back to
 * the root itself: `.creator` recreated inside the person's code folder, or a
 * deleted in-app project brought back as a half folder (#94). Adopting the
 * same folder again lifts the mark.
 */
const retiredMetadataRoots = new Set<string>()

/** A disappearing adopted root must not turn its registered sidecar into absent data. */
export function hasCodevalancheWorkspaceInternalMetadataSidecar(workspaceRoot: string) {
  return (metadataSidecarRootsByWorkspaceRoot.get(normalizeWorkspaceRootKey(workspaceRoot))?.size ?? 0) > 0
}

/**
 * Binds an adopted project root to Codevalanche's tenant registry sidecar. This is
 * deliberately process-local: the durable workspace-root pointer is read and
 * re-registers the binding whenever a workspace is opened after restart.
 */
export function registerCodevalancheWorkspaceInternalMetadataSidecar(input: {
  workspaceRoot: string
  sidecarRoot: string
  tenantId?: string
}) {
  const workspaceRoot = path.resolve(input.workspaceRoot)
  const sidecarRoot = path.resolve(input.sidecarRoot)
  const relative = path.relative(workspaceRoot, sidecarRoot)
  if (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
  ) {
    throw new Error("Codevalanche workspace metadata sidecar must stay outside the adopted project root.")
  }
  const key = normalizeWorkspaceRootKey(workspaceRoot)
  const tenantKey = normalizeTenantKey(input.tenantId)
  const bindings = metadataSidecarRootsByWorkspaceRoot.get(key) ?? new Map<string | null, string>()
  const previous = bindings.get(tenantKey)
  if (previous && normalizeWorkspaceRootKey(previous) !== normalizeWorkspaceRootKey(sidecarRoot)) {
    throw new Error("Codevalanche workspace metadata sidecar is already bound to a different registry root.")
  }

  // Validate conflicts before registering either physical root identity. A
  // refused duplicate adoption must not leave identity state behind for the
  // newly-created (and subsequently rolled back) registry directory.
  // Complete the physical validation before either registration as well, so
  // there is no fallible post-registration check that can leave half-applied
  // identity state.
  assertCodevalancheWorkspaceMetadataStorageRootIsPhysicalDirectory(sidecarRoot)
  registerCodevalancheWorkspaceRootIdentity({ workspaceRoot })
  registerCodevalancheWorkspaceRootIdentity({ workspaceRoot: sidecarRoot })
  bindings.set(tenantKey, sidecarRoot)
  metadataSidecarRootsByWorkspaceRoot.set(key, bindings)
  retiredMetadataRoots.delete(key)
}

export function unregisterCodevalancheWorkspaceInternalMetadataSidecar(input: {
  workspaceRoot: string
  sidecarRoot?: string
  tenantId?: string
}) {
  const key = normalizeWorkspaceRootKey(input.workspaceRoot)
  const bindings = metadataSidecarRootsByWorkspaceRoot.get(key)
  if (!bindings || bindings.size === 0) return false

  let deleted = false
  const tenantKey = normalizeTenantKey(input.tenantId)
  if (input.tenantId !== undefined) {
    const existing = bindings.get(tenantKey)
    if (!existing) return false
    if (input.sidecarRoot && normalizeWorkspaceRootKey(existing) !== normalizeWorkspaceRootKey(input.sidecarRoot)) {
      return false
    }
    bindings.delete(tenantKey)
    unregisterCodevalancheWorkspaceRootIdentity({ workspaceRoot: existing })
    deleted = true
  } else if (input.sidecarRoot) {
    const requestedSidecarKey = normalizeWorkspaceRootKey(input.sidecarRoot)
    for (const [candidateTenant, candidateRoot] of bindings) {
      if (normalizeWorkspaceRootKey(candidateRoot) !== requestedSidecarKey) continue
      bindings.delete(candidateTenant)
      unregisterCodevalancheWorkspaceRootIdentity({ workspaceRoot: candidateRoot })
      deleted = true
      break
    }
  } else if (bindings.size === 1) {
    const [[candidateTenant, candidateRoot]] = bindings
    bindings.delete(candidateTenant)
    unregisterCodevalancheWorkspaceRootIdentity({ workspaceRoot: candidateRoot })
    deleted = true
  }

  if (bindings.size === 0) metadataSidecarRootsByWorkspaceRoot.delete(key)
  if (deleted) {
    if (bindings.size === 0) {
      unregisterCodevalancheWorkspaceRootIdentity({ workspaceRoot: input.workspaceRoot })
    }
  }
  return deleted
}

export function resolveCodevalancheWorkspaceMetadataStorageRoot(
  workspaceRoot: string,
  input: { tenantId?: string | null } = {},
) {
  const metadataStorageRoot = selectCodevalancheWorkspaceMetadataStorageRoot(workspaceRoot, input)
  assertCodevalancheWorkspaceRootIdentity(metadataStorageRoot)
  return metadataStorageRoot
}

/**
 * Picks the metadata storage root and proves every root it consulted EXCEPT
 * the one it returns. The returned root is NOT yet proven: the caller owns that
 * proof and must make it, synchronously, before touching anything under it.
 *
 * There are exactly two callers. `resolveCodevalancheWorkspaceMetadataStorageRoot`
 * proves the returned root on the next line, so it asks the disk the same
 * questions in the same order as before this split. The internal metadata path
 * resolver hands the returned root straight to `resolveWorkspaceFilePath`,
 * whose first filesystem access is that same root's identity capture. That
 * resolver used to capture the storage root TWICE per call, once here and once
 * there, a few microseconds apart in one synchronous call with no I/O between
 * them; the LATER capture is the one kept, so the last root check before the
 * caller uses the path is where it was, and a root swapped at any moment before
 * it is refused exactly as before: any swap the removed capture would have
 * caught happened before the kept one, which refuses it too.
 */
function selectCodevalancheWorkspaceMetadataStorageRoot(
  workspaceRoot: string,
  input: { tenantId?: string | null },
) {
  const resolvedRoot = path.resolve(workspaceRoot)
  const bindings = metadataSidecarRootsByWorkspaceRoot.get(normalizeWorkspaceRootKey(resolvedRoot))
  if (!bindings?.size && retiredMetadataRoots.has(normalizeWorkspaceRootKey(resolvedRoot))) {
    // ENOENT: to every reader the deleted project's metadata is simply absent.
    throw Object.assign(new Error("Codevalanche workspace not found: its project was deleted."), { code: "ENOENT" })
  }
  const explicitTenantContext = input.tenantId !== undefined
  const activeTenantId = explicitTenantContext
    ? normalizeOptionalTenantKey(input.tenantId)
    : getActiveSessionContext()?.claims.tenantId ??
      getActiveCodevalancheWorkspaceTenantContext()?.tenantId ?? null
  const hasActiveTenantContext = explicitTenantContext || activeTenantId !== null

  if (bindings && bindings.size > 0 && hasActiveTenantContext) {
    const sidecarRoot = activeTenantId === null ? undefined : bindings.get(activeTenantId)
    if (!sidecarRoot) {
      throw new Error("Codevalanche workspace metadata sidecar is not bound for the active account.")
    }
    assertCodevalancheWorkspaceRootIdentity(resolvedRoot)
    return sidecarRoot
  }

  // Backward compatibility for genuinely context-free internal callers is
  // intentionally limited to one unambiguous binding. Once a tenant is known,
  // even one foreign binding is a deny rather than a fallback.
  const unambiguousSidecarRoot = bindings?.size === 1
    ? bindings.values().next().value
    : undefined
  if (bindings && bindings.size > 1) {
    throw new Error("Codevalanche workspace metadata sidecar requires an active account context.")
  }
  if (unambiguousSidecarRoot) {
    assertCodevalancheWorkspaceRootIdentity(resolvedRoot)
    return unambiguousSidecarRoot
  }
  return resolvedRoot
}

function normalizeTenantKey(value: string | undefined): string | null {
  if (value === undefined) return null
  const normalized = value.trim()
  if (!normalized) throw new Error("Codevalanche workspace metadata sidecar tenant id must not be empty.")
  return normalized
}

function normalizeOptionalTenantKey(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null
  return normalizeTenantKey(value)
}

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
  // identity before it touches anything under it (see the selector).
  const metadataStorageRoot = selectCodevalancheWorkspaceMetadataStorageRoot(workspaceRoot, {})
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

function assertCodevalancheWorkspaceMetadataStorageRootIsPhysicalDirectory(metadataStorageRoot: string) {
  assertCodevalancheWorkspaceRootIdentity(metadataStorageRoot)
  const stats = lstatSync(/*turbopackIgnore: true*/ metadataStorageRoot)
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error("Codevalanche workspace metadata storage root must be a physical directory.")
  }
}

function normalizeWorkspaceRootKey(value: string) {
  const resolved = path.resolve(value).replace(/\\/g, "/").replace(/\/+$/, "")
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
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
export function ensureCodevalancheWorkspaceInternalMetadataDirectorySync(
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
 * the path resolves TO (including a re-bound sidecar registration); the physical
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
