import { createHash } from "node:crypto"
import { createReadStream, lstatSync, realpathSync } from "node:fs"
import { lstat, realpath } from "node:fs/promises"
import path from "node:path"

const MAX_CLI_BINARY_BYTES = 1024 * 1024 * 1024
const CACHE = Symbol.for("codevalanche.desktop.codexNativeBinary.v1")
const cells = globalThis as typeof globalThis & { [CACHE]?: Map<string, Promise<CodevalancheDesktopCodexCliNativeBinarySnapshot>> }
const verifiedBinaries = cells[CACHE] ??= new Map()

export type CodevalancheDesktopCodexCliNativeBinarySnapshot = {
  readonly executablePath: string
  readonly identity: string
  readonly sha256: string
}

/**
 * WHICH identity rule refused the binary. Fixed words only: never a path, a
 * digest or a file id, so the word can travel into a models answer and a log.
 *
 * Every refusal is still the one `native_cli_identity_mismatch` (the message is
 * unchanged); this only says which of the rules it was. Before it existed the
 * installed app refused, from 18 to 24 Sep 2026, a binary that hashed to the
 * pin because a probe had left a second hard link to it, and nothing on the
 * wire or in the log could say so (lane CX).
 */
export type CodevalancheDesktopCodexCliNativeIdentityDetail =
  | "symbolic_link"
  | "not_regular_file"
  | "multiple_links"
  | "size_out_of_bounds"
  | "path_not_canonical"
  | "changed_while_hashing"
  | "changed_before_spawn"

export class CodevalancheDesktopCodexCliNativeIdentityError extends Error {
  readonly detail: CodevalancheDesktopCodexCliNativeIdentityDetail

  constructor(detail: CodevalancheDesktopCodexCliNativeIdentityDetail) {
    super("native_cli_identity_mismatch")
    this.name = "CodevalancheDesktopCodexCliNativeIdentityError"
    this.detail = detail
  }
}

export async function inspectCodevalancheDesktopCodexCliNativeBinary(
  executableInput: string,
  platform: NodeJS.Platform,
  expectedPin?: string,
): Promise<CodevalancheDesktopCodexCliNativeBinarySnapshot> {
  const executablePath = path.resolve(executableInput)
  const before = await lstat(executablePath, { bigint: true })
  const refusal = describeUntrustedShape(before)
  if (refusal) throw new CodevalancheDesktopCodexCliNativeIdentityError(refusal)
  const resolved = await realpath(executablePath)
  if (!samePath(resolved, executablePath, platform)) {
    throw new CodevalancheDesktopCodexCliNativeIdentityError("path_not_canonical")
  }
  // Every hit rechecks shape/canonical path. Identity includes volume, file id,
  // size, times and link count; a pin change cannot claim an earlier hash.
  const key = expectedPin ? JSON.stringify([platform, executablePath, fileIdentity(before), expectedPin]) : null
  const cached = key ? verifiedBinaries.get(key) : null
  const hash = cached ?? (async () => {
    const digest = createHash("sha256")
    for await (const chunk of createReadStream(executablePath)) digest.update(chunk as Buffer)
    const after = await lstat(executablePath, { bigint: true })
    if (fileIdentity(before) !== fileIdentity(after)) {
      throw new CodevalancheDesktopCodexCliNativeIdentityError("changed_while_hashing")
    }
    return Object.freeze({ executablePath, identity: fileIdentity(after), sha256: digest.digest("hex") })
  })()
  if (key && !cached) {
    verifiedBinaries.set(key, hash)
    while (verifiedBinaries.size > 16) verifiedBinaries.delete(verifiedBinaries.keys().next().value!)
  }
  try {
    const snapshot = await hash
    assertCodevalancheDesktopCodexCliNativeBinaryIdentityAtSpawn(snapshot, platform)
    if (key && snapshot.sha256 !== expectedPin) verifiedBinaries.delete(key)
    return snapshot
  } catch (error) {
    if (key && verifiedBinaries.get(key) === hash) verifiedBinaries.delete(key)
    throw error
  }
}

export function assertCodevalancheDesktopCodexCliNativeBinaryIdentityAtSpawn(
  input: CodevalancheDesktopCodexCliNativeBinarySnapshot,
  platform: NodeJS.Platform,
): void {
  const resolved = realpathSync(input.executablePath)
  const stats = lstatSync(input.executablePath, { bigint: true })
  if (!samePath(resolved, input.executablePath, platform)) {
    throw new CodevalancheDesktopCodexCliNativeIdentityError("path_not_canonical")
  }
  if (stats.isSymbolicLink()) throw new CodevalancheDesktopCodexCliNativeIdentityError("symbolic_link")
  if (!stats.isFile()) throw new CodevalancheDesktopCodexCliNativeIdentityError("not_regular_file")
  if (stats.nlink !== BigInt(1)) throw new CodevalancheDesktopCodexCliNativeIdentityError("multiple_links")
  if (fileIdentity(stats) !== input.identity) {
    throw new CodevalancheDesktopCodexCliNativeIdentityError("changed_before_spawn")
  }
}

/**
 * The shape rules, in the order they were always checked. `nlink` must be
 * exactly one: a second name for these bytes lives in a directory the product
 * does not own, and an in-place installer overwrite writes THROUGH it.
 */
function describeUntrustedShape(stats: {
  isSymbolicLink(): boolean
  isFile(): boolean
  nlink: bigint
  size: bigint
}): CodevalancheDesktopCodexCliNativeIdentityDetail | null {
  if (stats.isSymbolicLink()) return "symbolic_link"
  if (!stats.isFile()) return "not_regular_file"
  if (stats.nlink !== BigInt(1)) return "multiple_links"
  if (stats.size <= BigInt(0) || stats.size > BigInt(MAX_CLI_BINARY_BYTES)) return "size_out_of_bounds"
  return null
}

function samePath(left: string, right: string, platform: NodeJS.Platform): boolean {
  const normalize = (value: string) => {
    const normalized = path.resolve(value).replace(/\\/g, "/")
    return platform === "win32" ? normalized.toLowerCase() : normalized
  }
  return normalize(left) === normalize(right)
}

function fileIdentity(stats: {
  dev: bigint
  ino: bigint
  size: bigint
  mode: bigint
  mtimeNs: bigint
  ctimeNs: bigint
  birthtimeNs: bigint
  nlink: bigint
}): string {
  return [
    stats.dev,
    stats.ino,
    stats.size,
    stats.mode,
    stats.mtimeNs,
    stats.ctimeNs,
    stats.birthtimeNs,
    stats.nlink,
  ].join(":")
}
