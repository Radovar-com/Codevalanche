import { lstatSync, realpathSync, type BigIntStats } from "node:fs"
import path from "node:path"
import { measureCodevalancheStartupWork } from "../../observability/codevalancheStartupWork.ts"

type CodevalancheWorkspaceRootIdentity = Readonly<{
  schemaVersion: 1
  realPath: string
  device: string
  inode: string
  birthtimeMs: string
}>

const CODEVALANCHE_WORKSPACE_ROOT_IS_SYMLINK_MESSAGE =
  "Codevalanche workspace root must be a physical directory, not a symlink or junction."
const CODEVALANCHE_WORKSPACE_ROOT_TRAVERSES_SYMLINK_MESSAGE =
  "Codevalanche workspace root traverses a symlink or junction."

function captureWorkspaceRootIdentity(workspaceRootInput: string): CodevalancheWorkspaceRootIdentity {
  const workspaceRoot = path.resolve(workspaceRootInput)
  const stats = lstatSync(/*turbopackIgnore: true*/ workspaceRoot, { bigint: true })
  assertPhysicalRoot(stats)
  return rootIdentity(stats, resolveWorkspaceRootRealPath(workspaceRoot))
}

function assertPhysicalSpelling(root: string, physical: string): void {
  if (normalizeComparableRoot(physical) !== normalizeComparableRoot(root)) {
    throw new Error(CODEVALANCHE_WORKSPACE_ROOT_TRAVERSES_SYMLINK_MESSAGE)
  }
}

function assertPhysicalRoot(stats: BigIntStats): void {
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error(CODEVALANCHE_WORKSPACE_ROOT_IS_SYMLINK_MESSAGE)
  }
}

function rootIdentity(stats: BigIntStats, realPath: string): CodevalancheWorkspaceRootIdentity {
  return Object.freeze({
    schemaVersion: 1 as const,
    realPath,
    device: stats.dev.toString(),
    inode: stats.ino.toString(),
    birthtimeMs: stats.birthtimeMs.toString(),
  })
}

function resolveWorkspaceRootRealPath(workspaceRoot: string): string {
  // The JS realpath implementation walks every ancestor synchronously. Keep
  // the same fresh physical check, using libuv's single native resolution on
  // ordinary Windows paths. UNC/extended paths retain their existing behavior.
  if (process.platform === "win32" && !workspaceRoot.startsWith("\\\\") && typeof realpathSync.native === "function") {
    const nativePath = measureCodevalancheStartupWork("workspaceRootRealpathNative",
      () => realpathSync.native(/*turbopackIgnore: true*/ workspaceRoot))
    if (normalizeComparableRoot(nativePath) === normalizeComparableRoot(workspaceRoot)) return nativePath
    // subst maps a drive root, not a directory entry. Translate that root
    // before checking spelling changes; links below it still face all guards.
    const driveRoot = path.parse(workspaceRoot).root
    const physicalDriveRoot = realpathSync.native(/*turbopackIgnore: true*/ driveRoot)
    const comparableRequest = normalizeComparableRoot(physicalDriveRoot) === normalizeComparableRoot(driveRoot)
      ? workspaceRoot : path.resolve(physicalDriveRoot, path.relative(driveRoot, workspaceRoot))
    const requestedParts = normalizeComparableRoot(comparableRequest).split("/")
    const nativeParts = normalizeComparableRoot(nativePath).split("/")
    if (requestedParts.length !== nativeParts.length || requestedParts.some((part, index) => part !== nativeParts[index] && !/~\d+(?:\.[^/]*)?$/.test(part))) {
      throw new Error(CODEVALANCHE_WORKSPACE_ROOT_TRAVERSES_SYMLINK_MESSAGE)
    }
    // JS resolution preserves DOS aliases but resolves junctions. Prove the
    // chain with it, then retain the native long spelling as the identity.
    const physicalSpelling = measureCodevalancheStartupWork("workspaceRootRealpathFallback",
      () => realpathSync(/*turbopackIgnore: true*/ workspaceRoot))
    assertPhysicalSpelling(workspaceRoot, physicalSpelling)
    // A volume-GUID reparse directory can escape the JS symlink test. A DOS
    // alias names the same directory entry; a reparse entry has another inode.
    let ancestor = workspaceRoot
    while (true) {
      const entry = lstatSync(/*turbopackIgnore: true*/ ancestor, { bigint: true })
      const nativeAncestor = realpathSync.native(/*turbopackIgnore: true*/ ancestor)
      const target = lstatSync(/*turbopackIgnore: true*/ nativeAncestor, { bigint: true })
      if (entry.isSymbolicLink() || entry.dev !== target.dev || entry.ino !== target.ino || entry.birthtimeMs !== target.birthtimeMs) throw new Error(CODEVALANCHE_WORKSPACE_ROOT_TRAVERSES_SYMLINK_MESSAGE)
      const parent = path.dirname(ancestor)
      if (parent === ancestor) break
      ancestor = parent
    }
    return nativePath
  }
  const physicalSpelling = measureCodevalancheStartupWork("workspaceRootRealpathFallback",
    () => realpathSync(/*turbopackIgnore: true*/ workspaceRoot))
  assertPhysicalSpelling(workspaceRoot, physicalSpelling)
  return physicalSpelling
}

/** The root as it is on the disk now: a physical directory, reached through no link. */
export function assertCodevalancheWorkspaceRootIdentity(workspaceRoot: string) {
  return measureCodevalancheStartupWork("workspaceRootIdentity", () => captureWorkspaceRootIdentity(workspaceRoot))
}

function normalizeComparableRoot(value: string) {
  const normalized = path.resolve(value).replace(/\\/g, "/").replace(/\/+$/, "")
  return process.platform === "win32" ? normalized.toLowerCase() : normalized
}
