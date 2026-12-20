import { lstatSync, realpath, realpathSync, type BigIntStats } from "node:fs"
import fs from "node:fs/promises"
import { promisify } from "node:util"
import path from "node:path"
import { countCodevalancheStartupWork, measureCodevalancheStartupWork, measureCodevalancheStartupWorkAsync } from "../../observability/codevalancheStartupWork.ts"
import {
  hasCodevalancheWorkspaceSynchronousReadMemo,
  memoizeCodevalancheWorkspaceSynchronousRead,
} from "./workspaceRequestReadMemo.ts"

export type CodevalancheWorkspaceRootIdentity = Readonly<{
  schemaVersion: 1
  realPath: string
  device: string
  inode: string
  birthtimeMs: string
}>

export const CODEVALANCHE_WORKSPACE_ROOT_IS_SYMLINK_MESSAGE =
  "Codevalanche workspace root must be a physical directory, not a symlink or junction."
export const CODEVALANCHE_WORKSPACE_ROOT_TRAVERSES_SYMLINK_MESSAGE =
  "Codevalanche workspace root traverses a symlink or junction."

const ROOT_IDENTITY_CHANGED = "Codevalanche workspace root identity changed; refusing to access a replacement project or registry directory."
const registeredRootIdentities = new Map<string, CodevalancheWorkspaceRootIdentity>()

export function captureCodevalancheWorkspaceRootIdentity(
  workspaceRootInput: string,
): CodevalancheWorkspaceRootIdentity {
  return measureCodevalancheStartupWork("workspaceRootIdentity", () => captureWorkspaceRootIdentity(workspaceRootInput))
}

export function captureAvailableCodevalancheWorkspaceRootIdentity(workspaceRoot: string): CodevalancheWorkspaceRootIdentity | null {
  try { return captureCodevalancheWorkspaceRootIdentity(workspaceRoot) }
  catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null
    throw error
  }
}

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

/**
 * THE MEMO KEY, AND EXACTLY WHAT INVALIDATES IT.
 *
 * The key embeds the REGISTERED tuple — normalized root, realPath, device,
 * inode, birthtimeMs — so it is not "this path was fine once" but "this path was
 * fine while the registry said THIS about it". Three things therefore end a
 * memo, all of them without a timer:
 *
 *   1. the scope ends (it is `AsyncLocalStorage`, so one request/render/listing
 *      and no longer; nothing here is process-global and nothing has a TTL);
 *   2. `registerCodevalancheWorkspaceRootIdentity` stores a different tuple for
 *      the same path — the key changes and the next caller captures for real;
 *   3. `unregisterCodevalancheWorkspaceRootIdentity` removes the registration —
 *      there is then no key at all and every caller captures for real.
 *
 * Deliberately NOT part of the key: mtime. A live run writes into its own
 * workspace root constantly, and the tuple this module refuses a replacement on
 * is device/inode/birthtime + realPath, which mtime says nothing about.
 *
 * What one memo hit can miss is therefore bounded and stated: a root unmounted
 * and replaced by a DIFFERENT directory at the same path between two
 * resolutions inside one scope. The first resolution of that scope is always a
 * real `lstatSync` + `realpathSync.native`, an unregistered root is never
 * memoised at all, and the very next scope captures again.
 */
function registeredRootIdentityMemoKey(
  workspaceRoot: string,
  registered: CodevalancheWorkspaceRootIdentity,
) {
  return `workspace-root-identity:${normalizeComparableRoot(workspaceRoot)}:${registered.realPath}:${registered.device}:${registered.inode}:${registered.birthtimeMs}`
}

function captureAgainstRegisteredRootIdentity(
  workspaceRoot: string,
  registered: CodevalancheWorkspaceRootIdentity,
) {
  const key = registeredRootIdentityMemoKey(workspaceRoot, registered)
  if (hasCodevalancheWorkspaceSynchronousReadMemo(key)) {
    countCodevalancheStartupWork("workspaceRootIdentityShared")
  }
  return memoizeCodevalancheWorkspaceSynchronousRead(
    key,
    () => captureCodevalancheWorkspaceRootIdentity(workspaceRoot),
  )
}

export function registerCodevalancheWorkspaceRootIdentity(input: {
  workspaceRoot: string
  expectedIdentity?: CodevalancheWorkspaceRootIdentity | null
}) {
  const workspaceRoot = path.resolve(input.workspaceRoot)
  const key = normalizeComparableRoot(workspaceRoot)
  const existing = registeredRootIdentities.get(key)
  // A re-registration of an ALREADY registered root, with nothing durable to
  // compare against, asks the disk the same question
  // `assertCodevalancheWorkspaceRootIdentity` asks, and gets the same answer
  // from the same registration. It is the shape the boot path repeats most:
  // `registerCodevalancheWorkspaceInternalMetadataSidecar` re-registers the
  // project root and the sidecar root on EVERY manifest read, and the census
  // re-registers each registry directory on every entry. It goes through the
  // same scope memo, under the same key, with the same assertion after it.
  //
  // A FIRST registration, and any registration carrying an `expectedIdentity`
  // (the durable external-root pointer), still captures for real: the first
  // establishes the tuple everything else is compared against, and the second is
  // the check that a moved or replaced adopted project is caught at all.
  const captured = existing && !input.expectedIdentity
    ? captureAgainstRegisteredRootIdentity(workspaceRoot, existing)
    : captureCodevalancheWorkspaceRootIdentity(workspaceRoot)
  if (input.expectedIdentity) {
    assertCodevalancheWorkspaceRootIdentityMatches(captured, input.expectedIdentity)
  }
  if (existing) {
    assertCodevalancheWorkspaceRootIdentityMatches(captured, existing)
  } else {
    registeredRootIdentities.set(key, captured)
  }
  return captured
}

const portableRealpath = promisify(realpath)

async function readPhysicalRootPath(root: string): Promise<string> {
  if (process.platform === "win32" && !root.startsWith("\\\\")) {
    const physical = await measureCodevalancheStartupWorkAsync("workspaceRootRealpathNative",
      () => fs.realpath(/*turbopackIgnore: true*/ root))
    if (normalizeComparableRoot(physical) === normalizeComparableRoot(root)) return physical
    // DOS aliases, subst drives and reparse points require the existing full spelling and inode proof.
    return resolveWorkspaceRootRealPath(root)
  }
  const physical = await measureCodevalancheStartupWorkAsync("workspaceRootRealpathFallback",
    () => portableRealpath(/*turbopackIgnore: true*/ root))
  assertPhysicalSpelling(root, physical)
  return physical
}

/** Register only a manifest candidate that the caller is entitled to pin. */
export async function registerCodevalancheWorkspaceRootForRead(workspaceRootInput: string) {
  const workspaceRoot = path.resolve(workspaceRootInput)
  const key = normalizeComparableRoot(workspaceRoot)
  const before = registeredRootIdentities.get(key)
  if (before && hasCodevalancheWorkspaceSynchronousReadMemo(registeredRootIdentityMemoKey(workspaceRoot, before))) {
    return assertCodevalancheWorkspaceRootIdentity(workspaceRoot)
  }

  const captured = await measureCodevalancheStartupWorkAsync("workspaceRootIdentity", async () => {
    const first = await fs.lstat(/*turbopackIgnore: true*/ workspaceRoot, { bigint: true })
    assertPhysicalRoot(first)
    const firstPath = await readPhysicalRootPath(workspaceRoot)
    const last = await fs.lstat(/*turbopackIgnore: true*/ workspaceRoot, { bigint: true })
    assertPhysicalRoot(last)
    const lastPath = await readPhysicalRootPath(workspaceRoot)
    const identity = rootIdentity(last, lastPath)
    assertCodevalancheWorkspaceRootIdentityMatches(identity, rootIdentity(first, firstPath))
    return identity
  })

  const current = registeredRootIdentities.get(key)
  if (before && before !== current) assertCodevalancheWorkspaceRootIdentityMatches(current, before)
  if (before) assertCodevalancheWorkspaceRootIdentityMatches(captured, before)
  if (current) {
    assertCodevalancheWorkspaceRootIdentityMatches(captured, current)
    memoizeCodevalancheWorkspaceSynchronousRead(registeredRootIdentityMemoKey(workspaceRoot, current), () => captured)
  } else {
    registeredRootIdentities.set(key, captured)
  }
  return captured
}

export function assertCodevalancheWorkspaceRootIdentity(workspaceRootInput: string) {
  const workspaceRoot = path.resolve(workspaceRootInput)
  const registered = registeredRootIdentities.get(normalizeComparableRoot(workspaceRoot))
  const captured = registered
    ? captureAgainstRegisteredRootIdentity(workspaceRoot, registered)
    : captureCodevalancheWorkspaceRootIdentity(workspaceRoot)
  if (registered) {
    assertCodevalancheWorkspaceRootIdentityMatches(captured, registered)
  }
  return captured
}

export function unregisterCodevalancheWorkspaceRootIdentity(input: {
  workspaceRoot: string
  expectedIdentity?: CodevalancheWorkspaceRootIdentity | null
}) {
  const key = normalizeComparableRoot(input.workspaceRoot)
  const existing = registeredRootIdentities.get(key)
  if (!existing) return false
  if (input.expectedIdentity) {
    assertCodevalancheWorkspaceRootIdentityMatches(existing, input.expectedIdentity)
  }
  return registeredRootIdentities.delete(key)
}

export function parseCodevalancheWorkspaceRootIdentity(
  value: unknown,
): CodevalancheWorkspaceRootIdentity | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const candidate = value as Partial<CodevalancheWorkspaceRootIdentity>
  if (
    candidate.schemaVersion !== 1 ||
    typeof candidate.realPath !== "string" ||
    !path.isAbsolute(candidate.realPath) ||
    typeof candidate.device !== "string" ||
    candidate.device.length === 0 ||
    typeof candidate.inode !== "string" ||
    candidate.inode.length === 0 ||
    typeof candidate.birthtimeMs !== "string" ||
    candidate.birthtimeMs.length === 0
  ) {
    return null
  }
  return Object.freeze({
    schemaVersion: 1,
    realPath: candidate.realPath,
    device: candidate.device,
    inode: candidate.inode,
    birthtimeMs: candidate.birthtimeMs,
  })
}

function assertCodevalancheWorkspaceRootIdentityMatches(
  current: CodevalancheWorkspaceRootIdentity | undefined,
  expected: CodevalancheWorkspaceRootIdentity,
) {
  let samePath = !!current && normalizeComparableRoot(current.realPath) === normalizeComparableRoot(expected.realPath)
  if (current && !samePath && process.platform === "win32") {
    // Durable pointers from older versions can still contain a DOS spelling.
    // A fresh physical resolution must map that exact old path to this root.
    try { samePath = normalizeComparableRoot(current.realPath) === normalizeComparableRoot(resolveWorkspaceRootRealPath(expected.realPath)) } catch { samePath = false }
  }
  if (
    !current || !samePath ||
    current.device !== expected.device ||
    current.inode !== expected.inode ||
    current.birthtimeMs !== expected.birthtimeMs
  ) {
    throw new Error(ROOT_IDENTITY_CHANGED)
  }
}

function normalizeComparableRoot(value: string) {
  const normalized = path.resolve(value).replace(/\\/g, "/").replace(/\/+$/, "")
  return process.platform === "win32" ? normalized.toLowerCase() : normalized
}
