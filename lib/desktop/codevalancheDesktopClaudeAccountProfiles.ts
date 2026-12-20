/**
 * Additional Claude subscription accounts, each isolated in its own config
 * home under Codevalanche's user data — never inside the user's real `~/.claude`.
 *
 * One profile = one directory the Claude CLI treats as `CLAUDE_CONFIG_DIR`.
 * Sign-in happens through the CLI itself pointed at that directory, so the
 * credential file is the CLI's own artifact; Codevalanche never reads or writes
 * token material, only the non-secret account identity the CLI records in
 * `.claude.json` (`oauthAccount.emailAddress` / `accountUuid`).
 *
 * The connection id derives EXACTLY like the primary account's: the same
 * `deriveCodevalancheProviderConnection({ driverId: "anthropic-cli", accountRef })`
 * over the same normalized (trimmed, lowercased) email the auth probe
 * publishes. Any other spelling would mint an id no run input could bind to.
 *
 * A profile with no readable identity is listed but publishes no connection —
 * it is a sign-in that never completed, and offering it in the picker would
 * offer an account no run could execute as.
 */

import { mkdirSync, readdirSync, readFileSync, rmSync, lstatSync, existsSync } from "node:fs"
import { writeFileAtomicDurableSync } from "../../desktop/bridge/durable-file-io.mjs"
import { randomBytes } from "node:crypto"
import { isCodevalancheDesktopAccountProfileAliasWritable, isCodevalancheDesktopAccountProfileDirectory } from "./codevalancheDesktopAccountProfilePaths.ts"
import path from "node:path"

import { deriveCodevalancheProviderConnection } from "../ai/codevalancheProviderConnectionDerivation.ts"
import { resolveCodevalancheProviderConnectionCapacity } from "./codevalancheProviderPeerConnections.ts"
import { resolveCodevalancheDesktopClaudeConfigDir } from "../../compat/motor-node/retained-claude/lib/desktop/codevalancheDesktopClaudeCliAuth.ts"
import { markCodevalancheDesktopAccountConfiguredIdentityChanged, projectCodevalancheDesktopConfiguredAccountProfiles, readCodevalancheDesktopAccountConfiguredIdentity } from "./codevalancheDesktopAccountConfiguredIdentity.ts"
import { isCodevalancheDesktopManagedConnectionDetached } from "./codevalancheDesktopManagedConnectionConfigurationStore.ts"

const CODEVALANCHE_DESKTOP_CLAUDE_ACCOUNT_PROFILES_DIRNAME = "claude-account-profiles"

export type CodevalancheDesktopClaudeAccountProfile = {
  readonly profileId: string
  /** The directory the CLI runs against as CLAUDE_CONFIG_DIR. */
  readonly home: string
  /** Normalized account email, or null while sign-in has not completed. */
  readonly accountRef: string | null
  /** Display alias: the stored alias, else the email, else the profile id. */
  readonly alias: string
  /** Canonical connection id; null exactly when accountRef is null. */
  readonly connectionId: string | null
}

function resolveCodevalancheDesktopClaudeAccountProfilesRoot(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const userData = env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
  if (!userData || !path.isAbsolute(userData)) return null
  return path.join(userData, CODEVALANCHE_DESKTOP_CLAUDE_ACCOUNT_PROFILES_DIRNAME)
}

const PROFILE_ID_PATTERN = /^acct_[0-9a-f]{8}$/u

export function listCodevalancheDesktopClaudeAccountProfiles(
  env: Record<string, string | undefined> = process.env,
): CodevalancheDesktopClaudeAccountProfile[] {
  const root = resolveCodevalancheDesktopClaudeAccountProfilesRoot(env)
  if (!root || !isCodevalancheDesktopAccountProfileDirectory(root)) return []
  let entries: string[]
  try {
    entries = readdirSync(root)
  } catch {
    return []
  }
  const profiles: CodevalancheDesktopClaudeAccountProfile[] = []
  for (const entry of entries.sort()) {
    if (!PROFILE_ID_PATTERN.test(entry)) continue
    const home = path.join(/*turbopackIgnore: true*/ root, entry)
    try {
      if (lstatSync(home).isSymbolicLink()) continue
      if (!lstatSync(home).isDirectory()) continue
    } catch {
      continue
    }
    const accountRef = readClaudeProfileAccountRef(home)
    const alias = readClaudeProfileAlias(home) ?? accountRef ?? entry
    profiles.push({
      profileId: entry,
      home,
      accountRef,
      alias,
      connectionId: accountRef === null
        ? null
        : deriveCodevalancheProviderConnection({
            driverId: "anthropic-cli",
            accountRef,
            credentialScope: "",
          }).connectionId as string,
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
function listCodevalancheDesktopClaudeAttachedAccountProfiles(
  env: Record<string, string | undefined> = process.env,
): CodevalancheDesktopClaudeAccountProfile[] {
  return listCodevalancheDesktopClaudeAccountProfiles(env).filter(profile => {
    const id = readCodevalancheDesktopAccountConfiguredIdentity("claude-code", profile.profileId, env)
    return !id || !isCodevalancheDesktopManagedConnectionDetached(id, env)
  })
}

/** Create an empty profile home ready for a CLI sign-in. */
export function createCodevalancheDesktopClaudeAccountProfile(
  env: Record<string, string | undefined> = process.env,
  options: { readonly reservedConnections?: number; readonly profileId?: string } = {},
): { profileId: string; home: string } | null {
  const reservedConnections = normalizeReservedConnections(options.reservedConnections)
  if (resolveCodevalancheProviderConnectionCapacity({
    managedProfiles: listCodevalancheDesktopClaudeAttachedAccountProfiles(env).length,
    reservedConnections,
  }).atLimit) return null
  const root = resolveCodevalancheDesktopClaudeAccountProfilesRoot(env)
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

export function listCodevalancheDesktopClaudeConfiguredAccountProfiles(env: Record<string, string | undefined> = process.env) {
  return projectCodevalancheDesktopConfiguredAccountProfiles("claude-code", listCodevalancheDesktopClaudeAccountProfiles(env), env)
}

/** Remove one unlinked profile home inside the managed root. */
export function removeCodevalancheDesktopClaudeAccountProfile(
  profileId: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!PROFILE_ID_PATTERN.test(profileId)) return false
  const root = resolveCodevalancheDesktopClaudeAccountProfilesRoot(env)
  if (!root || !isCodevalancheDesktopAccountProfileDirectory(root)) return false
  const home = path.join(/*turbopackIgnore: true*/ root, profileId)
  if (!isCodevalancheDesktopAccountProfileDirectory(home)) return false
  rmSync(home, { recursive: true, force: true })
  markCodevalancheDesktopAccountConfiguredIdentityChanged()
  return true
}

export function setCodevalancheDesktopClaudeAccountProfileAlias(
  profileId: string,
  alias: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!PROFILE_ID_PATTERN.test(profileId)) return false
  const root = resolveCodevalancheDesktopClaudeAccountProfilesRoot(env)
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
export function resolveCodevalancheDesktopClaudeProfileHomeForConnection(
  connectionId: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): { profileId: string; home: string } | null {
  const trimmed = (connectionId || "").trim()
  if (!trimmed) return null
  if (trimmed.startsWith("cvconn_")) {
    const profile = listCodevalancheDesktopClaudeAccountProfiles(env).find(row => readCodevalancheDesktopAccountConfiguredIdentity("claude-code", row.profileId, env) === trimmed)
    return profile ? { profileId: profile.profileId, home: profile.home } : null
  }
  {
    const configDir = resolveCodevalancheDesktopClaudeConfigDir(env)
    const accountRef = readClaudeProfileAccountRef(env.CLAUDE_CONFIG_DIR?.trim() ? configDir : path.dirname(configDir))
    if (accountRef && deriveCodevalancheProviderConnection({ driverId: "anthropic-cli", accountRef, credentialScope: "" }).connectionId === trimmed) return null
  }
  for (const profile of listCodevalancheDesktopClaudeAccountProfiles(env)) {
    if (profile.connectionId === trimmed) return { profileId: profile.profileId, home: profile.home }
  }
  return null
}

function readClaudeProfileAccountRef(home: string): string | null {
  try {
    const parsed = JSON.parse(readFileSync(path.join(home, ".claude.json"), "utf8")) as {
      oauthAccount?: { emailAddress?: unknown }
    }
    const email = parsed?.oauthAccount?.emailAddress
    if (typeof email !== "string") return null
    const normalized = email.trim().toLowerCase()
    return normalized.length > 0 ? normalized : null
  } catch {
    return null
  }
}

function readClaudeProfileAlias(home: string): string | null {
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
