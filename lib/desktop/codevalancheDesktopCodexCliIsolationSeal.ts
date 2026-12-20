import { createHash } from "node:crypto"
import { lstatSync, readFileSync, readdirSync, realpathSync, type BigIntStats } from "node:fs"
import { lstat, readFile, readdir, realpath } from "node:fs/promises"
import path from "node:path"

type CodevalancheDesktopCodexCliSealedDirectory = {
  readonly identity: string
  readonly path: string
}

export type CodevalancheDesktopCodexCliFileSeal = {
  readonly filePath: string
  readonly identity: string
  readonly sha256: string
}

export type CodevalancheDesktopCodexCliAuthenticationSeal =
  CodevalancheDesktopCodexCliFileSeal

export type CodevalancheDesktopCodexCliRequestIsolationSeal = {
  readonly appData: CodevalancheDesktopCodexCliSealedDirectory
  readonly codexHome: CodevalancheDesktopCodexCliSealedDirectory
  readonly localAppData: CodevalancheDesktopCodexCliSealedDirectory
  readonly osHome: CodevalancheDesktopCodexCliSealedDirectory
  readonly root: CodevalancheDesktopCodexCliSealedDirectory
  readonly temp: CodevalancheDesktopCodexCliSealedDirectory
  readonly workspace: CodevalancheDesktopCodexCliSealedDirectory
}

const ROOT_ENTRIES = [
  "app-data", "codex-home", "local-app-data", "os-home", "temp", "workspace",
] as const

export async function isCodevalancheDesktopCodexCliRequestIsolationSealed(
  input: CodevalancheDesktopCodexCliRequestIsolationSeal,
  authentication: CodevalancheDesktopCodexCliAuthenticationSeal,
  environmentConfiguration: CodevalancheDesktopCodexCliFileSeal,
  platform: NodeJS.Platform,
): Promise<boolean> {
  try {
    const [root, workspace, temp, osHome, appData, localAppData, codexHome, auth,
      environmentConfig] = await Promise.all([
      inspectDirectory(input.root, platform),
      inspectDirectory(input.workspace, platform),
      inspectDirectory(input.temp, platform),
      inspectDirectory(input.osHome, platform),
      inspectDirectory(input.appData, platform),
      inspectDirectory(input.localAppData, platform),
      inspectDirectory(input.codexHome, platform),
      inspectFile(authentication, platform),
      inspectFile(environmentConfiguration, platform),
    ])
    return hasExactEntries(root, ROOT_ENTRIES)
      && hasExactEntries(workspace, [])
      && hasExactEntries(temp, [])
      && hasExactEntries(osHome, [])
      && hasExactEntries(appData, [])
      && hasExactEntries(localAppData, [])
      && hasExactEntries(codexHome, ["auth.json", "environments.toml"])
      && auth
      && environmentConfig
  } catch {
    return false
  }
}

export function isCodevalancheDesktopCodexCliRequestIsolationSealedAtSpawn(
  input: CodevalancheDesktopCodexCliRequestIsolationSeal,
  authentication: CodevalancheDesktopCodexCliAuthenticationSeal,
  environmentConfiguration: CodevalancheDesktopCodexCliFileSeal,
  platform: NodeJS.Platform,
): boolean {
  try {
    return hasExactEntries(inspectDirectorySync(input.root, platform), ROOT_ENTRIES)
      && hasExactEntries(inspectDirectorySync(input.workspace, platform), [])
      && hasExactEntries(inspectDirectorySync(input.temp, platform), [])
      && hasExactEntries(inspectDirectorySync(input.osHome, platform), [])
      && hasExactEntries(inspectDirectorySync(input.appData, platform), [])
      && hasExactEntries(inspectDirectorySync(input.localAppData, platform), [])
      && hasExactEntries(inspectDirectorySync(input.codexHome, platform), [
        "auth.json", "environments.toml",
      ])
      && inspectFileSync(authentication, platform)
      && inspectFileSync(environmentConfiguration, platform)
  } catch {
    return false
  }
}

export function codevalancheDesktopCodexCliFileIdentity(stats: {
  dev: bigint; ino: bigint; size: bigint; mode: bigint; mtimeNs: bigint
  ctimeNs: bigint; birthtimeNs: bigint
}): string {
  return [
    stats.dev, stats.ino, stats.size, stats.mode, stats.mtimeNs, stats.ctimeNs,
    stats.birthtimeNs,
  ].join(":")
}

export function codevalancheDesktopCodexCliDirectoryIdentity(stats: {
  dev: bigint; ino: bigint; mode: bigint; birthtimeNs: bigint
}): string {
  return [stats.dev, stats.ino, stats.mode, stats.birthtimeNs].join(":")
}

export function codevalancheDesktopCodexCliSamePath(
  left: string,
  right: string,
  platform: NodeJS.Platform,
): boolean {
  const normalize = (value: string) => {
    const normalized = path.resolve(value).replace(/\\/g, "/")
    return platform === "win32" ? normalized.toLowerCase() : normalized
  }
  return normalize(left) === normalize(right)
}

type DirectoryInspection = { readonly entries: readonly string[] }

async function inspectDirectory(
  seal: CodevalancheDesktopCodexCliSealedDirectory,
  platform: NodeJS.Platform,
): Promise<DirectoryInspection> {
  const [resolved, stats, entries] = await Promise.all([
    realpath(seal.path), lstat(seal.path, { bigint: true }), readdir(seal.path),
  ])
  if (
    !codevalancheDesktopCodexCliSamePath(resolved, seal.path, platform)
    || stats.isSymbolicLink()
    || !stats.isDirectory()
    || codevalancheDesktopCodexCliDirectoryIdentity(stats) !== seal.identity
  ) throw new Error("request_isolation_failed")
  return { entries: [...entries].sort() }
}

function inspectDirectorySync(
  seal: CodevalancheDesktopCodexCliSealedDirectory,
  platform: NodeJS.Platform,
): DirectoryInspection {
  const resolved = realpathSync(seal.path)
  const stats = lstatSync(seal.path, { bigint: true })
  if (
    !codevalancheDesktopCodexCliSamePath(resolved, seal.path, platform)
    || stats.isSymbolicLink()
    || !stats.isDirectory()
    || codevalancheDesktopCodexCliDirectoryIdentity(stats) !== seal.identity
  ) throw new Error("request_isolation_failed")
  return { entries: readdirSync(seal.path).sort() }
}

async function inspectFile(
  seal: CodevalancheDesktopCodexCliFileSeal,
  platform: NodeJS.Platform,
): Promise<boolean> {
  const [resolved, stats, bytes] = await Promise.all([
    realpath(seal.filePath), lstat(seal.filePath, { bigint: true }), readFile(seal.filePath),
  ])
  return fileMatches(seal, resolved, stats, bytes, platform)
}

function inspectFileSync(
  seal: CodevalancheDesktopCodexCliFileSeal,
  platform: NodeJS.Platform,
): boolean {
  return fileMatches(
    seal,
    realpathSync(seal.filePath),
    lstatSync(seal.filePath, { bigint: true }),
    readFileSync(seal.filePath),
    platform,
  )
}

function fileMatches(
  seal: CodevalancheDesktopCodexCliFileSeal,
  resolved: string,
  stats: BigIntStats,
  bytes: Buffer,
  platform: NodeJS.Platform,
): boolean {
  return codevalancheDesktopCodexCliSamePath(resolved, seal.filePath, platform)
    && !stats.isSymbolicLink()
    && stats.isFile()
    && stats.nlink === BigInt(1)
    && codevalancheDesktopCodexCliFileIdentity(stats) === seal.identity
    && createHash("sha256").update(bytes).digest("hex") === seal.sha256
}

function hasExactEntries(
  inspection: DirectoryInspection,
  expected: readonly string[],
): boolean {
  return inspection.entries.length === expected.length
    && inspection.entries.every((entry, index) => entry === expected[index])
}
