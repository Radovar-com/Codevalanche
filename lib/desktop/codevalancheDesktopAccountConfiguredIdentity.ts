import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs"
import path from "node:path"
import { isCodevalancheConnectionInstanceId } from "../ai/codevalancheConnectionIdentity.ts"

export type CodevalancheDesktopManagedAccountHarnessId = "codex" | "claude-code"
const CODEVALANCHE_DESKTOP_ACCOUNT_CONFIGURED_IDENTITY_FILENAME = "codevalanche-connection.json"
const PROFILE_ID = /^acct_[0-9a-f]{8}$/u
const ROOT_NAMES = { codex: "codex-account-profiles", "claude-code": "claude-account-profiles" } as const
const GENERATION = Symbol.for("codevalanche.desktop.accountConfiguredIdentity.generation.v1")

export type CodevalancheDesktopConfiguredAccountProfile = Readonly<{
  configuredConnectionId: string
  legacyConnectionId: string | null
  profileId: string
  alias: string
  accountRef: string | null
  driverId: "codex" | "anthropic-cli"
  harnessId: CodevalancheDesktopManagedAccountHarnessId
}>

function readCodevalancheDesktopAccountConfiguredIdentityGeneration(): number {
  return (globalThis as Record<symbol, number | undefined>)[GENERATION] ?? 0
}
export function markCodevalancheDesktopAccountConfiguredIdentityChanged(): void {
  ;(globalThis as Record<symbol, number | undefined>)[GENERATION] = readCodevalancheDesktopAccountConfiguredIdentityGeneration() + 1
}

function samePath(left: string, right: string): boolean {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right
}

/** The server resolves a closed locator; callers cannot supply a home or ID. */
function managedLocator(harnessId: CodevalancheDesktopManagedAccountHarnessId, profileId: string, env: Record<string, string | undefined>) {
  if (!PROFILE_ID.test(profileId) || !Object.hasOwn(ROOT_NAMES, harnessId)) return null
  const userData = env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
  if (!userData || !path.isAbsolute(userData)) return null
  const root = path.join(userData, ROOT_NAMES[harnessId])
  const home = path.join(root, profileId)
  try {
    for (const directory of [userData, root, home]) {
      const stats = lstatSync(directory, { bigint: true })
      if (!stats.isDirectory() || stats.isSymbolicLink() || !samePath(realpathSync(directory), path.resolve(directory))) return null
    }
    return { root, home, file: path.join(home, CODEVALANCHE_DESKTOP_ACCOUNT_CONFIGURED_IDENTITY_FILENAME) }
  } catch { return null }
}

/** Read-only projection. Invalid/unknown/foreign metadata stays unresolved. */
export function readCodevalancheDesktopAccountConfiguredIdentity(harnessId: CodevalancheDesktopManagedAccountHarnessId, profileId: string, env: Record<string, string | undefined> = process.env): string | null {
  const locator = managedLocator(harnessId, profileId, env)
  if (!locator) return null
  let descriptor: number | undefined
  try {
    const before = lstatSync(locator.file, { bigint: true })
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== BigInt(1) || before.size > BigInt(4096)) return null
    descriptor = openSync(locator.file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const opened = fstatSync(descriptor, { bigint: true })
    if (opened.dev !== before.dev || opened.ino !== before.ino || opened.nlink !== BigInt(1)) return null
    const parsed: unknown = JSON.parse(readFileSync(descriptor, "utf8"))
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
    const record = parsed as Record<string, unknown>
    if (Object.keys(record).sort().join(",") !== "configuredConnectionId,harnessId,profileId,schemaVersion"
      || record.schemaVersion !== 1 || record.harnessId !== harnessId || record.profileId !== profileId
      || !isCodevalancheConnectionInstanceId(record.configuredConnectionId)) return null
    const after = lstatSync(locator.file, { bigint: true })
    if (after.dev !== opened.dev || after.ino !== opened.ino || after.nlink !== BigInt(1) || !managedLocator(harnessId, profileId, env)) return null
    return record.configuredConnectionId
  } catch { return null }
  finally { if (descriptor !== undefined) closeSync(descriptor) }
}

export function projectCodevalancheDesktopConfiguredAccountProfiles(harnessId: CodevalancheDesktopManagedAccountHarnessId, profiles: readonly { profileId: string; alias: string; accountRef: string | null; connectionId: string | null }[], env: Record<string, string | undefined>): CodevalancheDesktopConfiguredAccountProfile[] {
  return profiles.flatMap(profile => {
    const configuredConnectionId = readCodevalancheDesktopAccountConfiguredIdentity(harnessId, profile.profileId, env)
    return configuredConnectionId ? [{ configuredConnectionId, legacyConnectionId: profile.connectionId, profileId: profile.profileId, alias: profile.alias, accountRef: profile.accountRef, driverId: harnessId === "codex" ? "codex" as const : "anthropic-cli" as const, harnessId }] : []
  })
}
