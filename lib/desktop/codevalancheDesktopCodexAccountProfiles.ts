/**
 * Additional Codex subscription accounts, each isolated in its own config
 * home under Codevalanche's user data — never inside the user's real `~/.codex`.
 *
 * One profile = one directory the Codex CLI treats as `CODEX_HOME`. Sign-in
 * happens through the CLI itself pointed at that directory, so `auth.json` is
 * the CLI's own artifact; Codevalanche never writes token material, only reads the
 * non-secret account id the managed-auth inspector already publishes for the
 * primary account.
 *
 * The connection id derives EXACTLY like the run executor's native check:
 * `deriveCodevalancheProviderInstance({ driverId: "codex", binding: { kind:
 * "account", accountRef } })` over the inspected account id. Any other
 * derivation would mint an id the executor's exact-account gate refuses.
 *
 * A profile with no readable identity is listed but publishes no connection —
 * it is a sign-in that never completed, and offering it in the picker would
 * offer an account no run could execute as.
 */

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { writeFileAtomicDurableSync } from "../../desktop/bridge/durable-file-io.mjs"
import { randomBytes } from "node:crypto"
import { isCodevalancheDesktopAccountProfileAliasWritable, isCodevalancheDesktopAccountProfileDirectory } from "./codevalancheDesktopAccountProfilePaths.ts"
import path from "node:path"

import { deriveCodevalancheProviderInstance } from "../ai/codevalancheProviderConnectionDerivation.ts"
import { inspectCodevalancheDesktopCodexCliManagedAuth } from "./codevalancheDesktopCodexCliSanitizedAuth.ts"
import { resolveCodevalancheProviderConnectionCapacity } from "./codevalancheProviderPeerConnections.ts"
import { inspectCodevalancheDesktopCodexCliSourceAuth } from "./codevalancheDesktopCodexCliSourceAuth.ts"
import { markCodevalancheDesktopAccountConfiguredIdentityChanged, projectCodevalancheDesktopConfiguredAccountProfiles, readCodevalancheDesktopAccountConfiguredIdentity } from "./codevalancheDesktopAccountConfiguredIdentity.ts"
import { isCodevalancheDesktopManagedConnectionDetached } from "./codevalancheDesktopManagedConnectionConfigurationStore.ts"

const CODEVALANCHE_DESKTOP_CODEX_ACCOUNT_PROFILES_DIRNAME = "codex-account-profiles"

export type CodevalancheDesktopCodexAccountProfile = {
  readonly profileId: string
  /** The directory the CLI runs against as CODEX_HOME. */
  readonly home: string
  /** Inspected account id, or null while sign-in has not completed. */
  readonly accountRef: string | null
  /** The account's email from its own credential — display only. */
  readonly email: string | null
  /** Plan tier the managed auth reports, when the identity is readable. */
  readonly planTier: string | null
  /** Display alias: the stored alias, else the account id, else the profile id. */
  readonly alias: string
  /** Canonical connection id; null exactly when accountRef is null. */
  readonly connectionId: string | null
}

function resolveCodevalancheDesktopCodexAccountProfilesRoot(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const userData = env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
  if (!userData || !path.isAbsolute(userData)) return null
  return path.join(userData, CODEVALANCHE_DESKTOP_CODEX_ACCOUNT_PROFILES_DIRNAME)
}

const PROFILE_ID_PATTERN = /^acct_[0-9a-f]{8}$/u

/** Identity only, from a declared native home; readiness stays with the harness. */
export function readCodevalancheDesktopCodexDefaultConnectionId(env: Record<string, string | undefined>): string | null {
  if (!env.CODEX_HOME?.trim()) return null
  const source = inspectCodevalancheDesktopCodexCliSourceAuth(env, process.platform)
  if (source.state !== "present" && !(source.state === "reconnect_required" && source.renewable)) return null
  return deriveCodevalancheProviderInstance({ driverId: "codex", binding: { kind: "account", accountRef: source.accountRef } }).providerInstanceId as string
}

export function listCodevalancheDesktopCodexAccountProfiles(
  env: Record<string, string | undefined> = process.env,
): CodevalancheDesktopCodexAccountProfile[] {
  const root = resolveCodevalancheDesktopCodexAccountProfilesRoot(env)
  if (!root || !isCodevalancheDesktopAccountProfileDirectory(root)) return []
  let entries: string[]
  try {
    entries = readdirSync(root)
  } catch {
    return []
  }
  const profiles: CodevalancheDesktopCodexAccountProfile[] = []
  for (const entry of entries.sort()) {
    if (!PROFILE_ID_PATTERN.test(entry)) continue
    const home = path.join(/*turbopackIgnore: true*/ root, entry)
    try {
      const stats = lstatSync(home)
      if (stats.isSymbolicLink() || !stats.isDirectory()) continue
    } catch {
      continue
    }
    const identity = readCodexProfileIdentity(home)
    const alias = readCodexProfileAlias(home) ?? identity?.email ?? identity?.accountRef ?? entry
    profiles.push({
      profileId: entry,
      home,
      accountRef: identity?.accountRef ?? null,
      email: identity?.email ?? null,
      planTier: identity?.planTier ?? null,
      alias,
      connectionId: identity === null
        ? null
        : deriveCodevalancheProviderInstance({
            driverId: "codex",
            binding: { kind: "account", accountRef: identity.accountRef },
          }).providerInstanceId as string,
    })
  }
  return profiles
}

/**
 * The profiles the person still has: every listed profile except one whose
 * connection was deleted in AI connections ("Delete connection" marks it
 * detached and keeps the home and its sign-in on disk). Readers that SHOW an
 * account or USE its sign-in on their own (the accounts list, the usage
 * rings, the picker peers, background quota checks) read this list, so a
 * deleted account stops being shown and its saved sign-in stops being used.
 * The plain list above stays whole on purpose: the run guard must still find
 * a detached profile to refuse it by name; without it a run would fall back
 * to the default home and run as the primary account instead.
 */
function listCodevalancheDesktopCodexAttachedAccountProfiles(
  env: Record<string, string | undefined> = process.env,
): CodevalancheDesktopCodexAccountProfile[] {
  return listCodevalancheDesktopCodexAccountProfiles(env).filter(profile => {
    const id = readCodevalancheDesktopAccountConfiguredIdentity("codex", profile.profileId, env)
    return !id || !isCodevalancheDesktopManagedConnectionDetached(id, env)
  })
}

/** Create an empty profile home ready for a CLI sign-in. */
export function createCodevalancheDesktopCodexAccountProfile(
  env: Record<string, string | undefined> = process.env,
  options: { readonly reservedConnections?: number; readonly profileId?: string } = {},
): { profileId: string; home: string } | null {
  const reservedConnections = normalizeReservedConnections(options.reservedConnections)
  if (resolveCodevalancheProviderConnectionCapacity({
    managedProfiles: listCodevalancheDesktopCodexAttachedAccountProfiles(env).length,
    reservedConnections,
  }).atLimit) return null
  const root = resolveCodevalancheDesktopCodexAccountProfilesRoot(env)
  if (!root) return null
  if (!existsSync(root)) mkdirSync(root, { recursive: true })
  if (!isCodevalancheDesktopAccountProfileDirectory(root)) return null
  // A server-owned durable login intent may reserve the locator before mkdir.
  // Existing directories are never adopted: a collision must fail closed.
  const profileId = options.profileId ?? `acct_${randomBytes(4).toString("hex")}`
  if (!PROFILE_ID_PATTERN.test(profileId)) return null
  const home = path.join(root, profileId)
  try { mkdirSync(home) } catch { return null }
  return { profileId, home }
}

function normalizeReservedConnections(value: number | undefined): number {
  return Number.isSafeInteger(value) && Number(value) > 0
    ? Number(value)
    : 0
}

export function listCodevalancheDesktopCodexConfiguredAccountProfiles(env: Record<string, string | undefined> = process.env) {
  return projectCodevalancheDesktopConfiguredAccountProfiles("codex", listCodevalancheDesktopCodexAccountProfiles(env), env)
}

/** Remove one unlinked profile home inside the managed root. */
export function removeCodevalancheDesktopCodexAccountProfile(
  profileId: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!PROFILE_ID_PATTERN.test(profileId)) return false
  const root = resolveCodevalancheDesktopCodexAccountProfilesRoot(env)
  if (!root || !isCodevalancheDesktopAccountProfileDirectory(root)) return false
  const home = path.join(/*turbopackIgnore: true*/ root, profileId)
  if (!isCodevalancheDesktopAccountProfileDirectory(home)) return false
  rmSync(home, { recursive: true, force: true })
  markCodevalancheDesktopAccountConfiguredIdentityChanged()
  return true
}

export function setCodevalancheDesktopCodexAccountProfileAlias(
  profileId: string,
  alias: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!PROFILE_ID_PATTERN.test(profileId)) return false
  const root = resolveCodevalancheDesktopCodexAccountProfilesRoot(env)
  if (!root || !isCodevalancheDesktopAccountProfileDirectory(root)) return false
  const home = path.join(/*turbopackIgnore: true*/ root, profileId)
  if (!isCodevalancheDesktopAccountProfileDirectory(home)) return false
  if (!isCodevalancheDesktopAccountProfileAliasWritable(home)) return false
  const trimmed = alias.trim().slice(0, 64)
  if (!trimmed) return false
  writeFileAtomicDurableSync(path.join(home, "codevalanche-profile.json"), `${JSON.stringify({ alias: trimmed })}\n`)
  markCodevalancheDesktopAccountConfiguredIdentityChanged()
  return true
}

/**
 * The profile home a bound run input names, or null when the connection id is
 * the primary account's (or unknown). Null therefore means "run against the
 * default credential", exactly the single-account behavior.
 */
export function resolveCodevalancheDesktopCodexProfileHomeForConnection(
  connectionId: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): { profileId: string; home: string } | null {
  const trimmed = (connectionId || "").trim()
  if (!trimmed) return null
  if (trimmed.startsWith("cvconn_")) {
    const profile = listCodevalancheDesktopCodexAccountProfiles(env).find(row => readCodevalancheDesktopAccountConfiguredIdentity("codex", row.profileId, env) === trimmed)
    return profile ? { profileId: profile.profileId, home: profile.home } : null
  }
  if (readCodevalancheDesktopCodexDefaultConnectionId(env) === trimmed) return null
  for (const profile of listCodevalancheDesktopCodexAccountProfiles(env)) {
    if (profile.connectionId === trimmed) return { profileId: profile.profileId, home: profile.home }
  }
  return null
}

function readCodexProfileIdentity(home: string): { accountRef: string; email: string | null; planTier: string | null } | null {
  let bytes: Buffer
  try {
    bytes = readFileSync(path.join(home, "auth.json"))
  } catch {
    return null
  }
  const inspected = inspectCodevalancheDesktopCodexCliManagedAuth(bytes)
  if (inspected.state !== "ready" && !(inspected.state === "reconnect_required" && inspected.renewable)) return null
  return { accountRef: inspected.accountId, email: inspected.email, planTier: inspected.planType ?? null }
}

function readCodexProfileAlias(home: string): string | null {
  for (const fileName of ["codevalanche-profile.json", "creator-profile.json"]) {
    try {
      const parsed = JSON.parse(readFileSync(path.join(/*turbopackIgnore: true*/ home, fileName), "utf8")) as {
        alias?: unknown
      }
      const alias = typeof parsed.alias === "string" ? parsed.alias.trim() : ""
      if (alias) return alias
    } catch {
      // A current file takes precedence when valid; otherwise the legacy alias
      // remains a safe display-only fallback after the product rename.
    }
  }
  return null
}
