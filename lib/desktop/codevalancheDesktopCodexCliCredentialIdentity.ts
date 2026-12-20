import { createHash } from "node:crypto"
import { lstatSync, readFileSync, realpathSync } from "node:fs"

import {
  codevalancheDesktopCodexCliDirectoryIdentity as directoryIdentity,
  codevalancheDesktopCodexCliFileIdentity as fileIdentity,
  codevalancheDesktopCodexCliSamePath as samePath,
} from "./codevalancheDesktopCodexCliIsolationSeal.ts"
import { inspectCodevalancheDesktopCodexCliManagedAuth } from "./codevalancheDesktopCodexCliSanitizedAuth.ts"

const MAX_AUTH_JSON_BYTES = 1024 * 1024

export type CodevalancheDesktopCodexCliSourceAuthSeal = {
  readonly accountId: string
  readonly authFile: string
  readonly codexHome: string
  readonly codexHomeIdentity: string
  readonly identity: string
  readonly sha256: string
}

declare const codevalancheDesktopCodexCliSourceAuthorityFingerprintBrand: unique symbol
export type CodevalancheDesktopCodexCliSourceAuthorityFingerprint = string & {
  readonly [codevalancheDesktopCodexCliSourceAuthorityFingerprintBrand]: true
}

/** Exact read-only identity check. It never stages, copies, refreshes, or writes credentials. */
export function isCodevalancheDesktopCodexCliSourceAuthSealCurrent(
  source: CodevalancheDesktopCodexCliSourceAuthSeal,
  platform: NodeJS.Platform,
): boolean {
  try {
    const homeStats = lstatSync(source.codexHome, { bigint: true })
    const authStats = lstatSync(source.authFile, { bigint: true })
    if (
      homeStats.isSymbolicLink()
      || !homeStats.isDirectory()
      || directoryIdentity(homeStats) !== source.codexHomeIdentity
      || !samePath(realpathSync(source.codexHome), source.codexHome, platform)
      || authStats.isSymbolicLink()
      || !authStats.isFile()
      || authStats.nlink !== BigInt(1)
      || authStats.size <= BigInt(0)
      || authStats.size > BigInt(MAX_AUTH_JSON_BYTES)
      || !hasSafePermissions(authStats, platform)
      || !samePath(realpathSync(source.authFile), source.authFile, platform)
      || fileIdentity(authStats) !== source.identity
    ) return false
    const bytes = readFileSync(source.authFile)
    const inspected = inspectCodevalancheDesktopCodexCliManagedAuth(bytes)
    return inspected.state === "ready"
      && inspected.accountId === source.accountId
      && createHash("sha256").update(bytes).digest("hex") === source.sha256
  } catch {
    return false
  }
}

export function fingerprintCodevalancheDesktopCodexCliSourceAuthority(
  source: CodevalancheDesktopCodexCliSourceAuthSeal,
): CodevalancheDesktopCodexCliSourceAuthorityFingerprint {
  return createHash("sha256").update(JSON.stringify([
    source.accountId,
    source.sha256,
    source.identity,
    source.codexHomeIdentity,
  ])).digest("hex") as CodevalancheDesktopCodexCliSourceAuthorityFingerprint
}

function hasSafePermissions(stats: import("node:fs").BigIntStats, platform: NodeJS.Platform): boolean {
  if (platform === "win32") return true
  const uid = process.getuid?.()
  return uid !== undefined
    && stats.uid === BigInt(uid)
    && (stats.mode & BigInt(0o077)) === BigInt(0)
}
