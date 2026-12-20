import { createHash } from "node:crypto"
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs"
import path from "node:path"
import { isCodevalancheConnectionInstanceId } from "../ai/codevalancheConnectionIdentity.ts"
import { readCodevalancheDesktopAccountConfiguredIdentity } from "./codevalancheDesktopAccountConfiguredIdentity.ts"
import { readConfiguredNativeSlotIdentity } from "./codevalancheDesktopConfiguredNativeSlots.ts"
import { resolveCodevalancheDesktopCodexHome } from "./codevalancheDesktopCodexHome.ts"
import { inspectCodevalancheDesktopCodexCliSourceAuth } from "./codevalancheDesktopCodexCliSourceAuth.ts"
import { resolveCodevalancheDesktopClaudeConfigDir } from "../../compat/motor-node/retained-claude/lib/desktop/codevalancheDesktopClaudeCliAuth.ts"
import { readCodevalancheDesktopClaudeCliCredentialFingerprint } from "../../compat/motor-node/retained-claude/lib/desktop/codevalancheDesktopClaudeCliAuthVerification.ts"
import { readCodevalancheDesktopManagedConnectionConfiguration } from "./codevalancheDesktopManagedConnectionConfigurationStore.ts"

export type CodevalancheConfiguredAuthenticationTarget =
  | Readonly<{ kind: "managed_profile"; harnessId: "codex" | "claude-code"; profileId: string; configuredConnectionId: string }>
  | Readonly<{ kind: "native_slot"; slot: "codex-primary" | "claude-primary"; configuredConnectionId: string }>
export type CodevalancheConfiguredAuthenticationPrivateSource = Readonly<{
  providerId: "codex" | "anthropic-cli"; connectionId: string; sourceKey: string
  fingerprint: string | null; subject: string | null; credentialPresent: boolean
  environmentId: string; managedRevision: number; policyRevision: number; detached: boolean
}>
type CodevalancheConfiguredAuthenticationIdentity = Omit<CodevalancheConfiguredAuthenticationPrivateSource, "managedRevision" | "policyRevision" | "detached">
const hash = (value: string) => createHash("sha256").update(value).digest("hex")
const samePath = (left: string, right: string) => process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right
export function configuredAuthenticationSourceKey(target: CodevalancheConfiguredAuthenticationTarget): string {
  return target.kind === "managed_profile" ? "profile:" + target.harnessId + ":" + target.profileId : "slot:" + target.slot
}
function validDirectory(home: string): boolean {
  try { const stat = lstatSync(home); return stat.isDirectory() && !stat.isSymbolicLink() && samePath(realpathSync(home), path.resolve(home)) } catch { return false }
}
function privateFileState(file: string): "missing" | "valid" | "invalid" {
  try {
    const stat = lstatSync(file, { bigint: true })
    return stat.isFile() && !stat.isSymbolicLink() && stat.nlink === BigInt(1) && stat.size <= BigInt(1024 * 1024)
      && samePath(realpathSync(file), path.resolve(file)) ? "valid" : "invalid"
  } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "invalid" }
}
/** Reads only noncredential account metadata; opaque credential bytes are never parsed here. */
function claudeSubject(home: string): string | null {
  const file = path.join(home, ".claude.json")
  let descriptor: number | undefined
  try {
    const before = lstatSync(file, { bigint: true })
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== BigInt(1) || before.size > BigInt(256 * 1024)) return null
    descriptor = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const opened = fstatSync(descriptor, { bigint: true })
    if (opened.dev !== before.dev || opened.ino !== before.ino || opened.nlink !== BigInt(1)) return null
    const record = JSON.parse(readFileSync(descriptor, "utf8").replace(/^\uFEFF/u, "")) as { oauthAccount?: { emailAddress?: unknown } }
    const value = record?.oauthAccount?.emailAddress
    const after = lstatSync(file, { bigint: true })
    if (after.dev !== opened.dev || after.ino !== opened.ino || after.nlink !== BigInt(1)) return null
    return typeof value === "string" && value.trim().length > 0 && value.length <= 512 ? value.trim().toLowerCase() : null
  } catch { return null } finally { if (descriptor !== undefined) closeSync(descriptor) }
}
export function resolveCodevalancheDesktopConfiguredAuthenticationIdentity(
  target: CodevalancheConfiguredAuthenticationTarget, environment: Record<string, string | undefined>,
): { identity: CodevalancheConfiguredAuthenticationIdentity; env: Record<string, string | undefined>; home: string } | null {
  const env = { ...environment }
  const root = env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
  if (!root || !path.isAbsolute(root) || !validDirectory(root) || !isCodevalancheConnectionInstanceId(target.configuredConnectionId)) return null
  if (target.kind === "native_slot" && target.slot !== "codex-primary" && target.slot !== "claude-primary") return null
  if (target.kind === "managed_profile" && target.harnessId !== "codex" && target.harnessId !== "claude-code") return null
  const harness = target.kind === "managed_profile" ? target.harnessId : target.slot === "codex-primary" ? "codex" : "claude-code"
  let home: string
  if (target.kind === "managed_profile") {
    if (!/^acct_[a-f0-9]{8}$/u.test(target.profileId)
      || readCodevalancheDesktopAccountConfiguredIdentity(harness, target.profileId, env) !== target.configuredConnectionId) return null
    home = path.join(root, harness === "codex" ? "codex-account-profiles" : "claude-account-profiles", target.profileId)
  } else {
    if (readConfiguredNativeSlotIdentity(target.slot, env) !== target.configuredConnectionId) return null
    home = harness === "codex" ? resolveCodevalancheDesktopCodexHome(env) : resolveCodevalancheDesktopClaudeConfigDir(env)
  }
  if (!validDirectory(home)) return null
  const sourceKey = configuredAuthenticationSourceKey(target)
  const scoped = { ...env }
  let fingerprint: string | null, subject: string | null, credentialPresent: boolean
  if (harness === "codex") {
    scoped.CODEX_HOME = home; scoped.CODEVALANCHE_DESKTOP_CODEX_HOME = home
    const auth = inspectCodevalancheDesktopCodexCliSourceAuth(scoped, process.platform)
    if (auth.state !== "absent" && auth.state !== "present" && !(auth.state === "reconnect_required" && auth.renewable)) return null
    credentialPresent = auth.state !== "absent"
    fingerprint = auth.state === "absent" ? null : hash(auth.identity)
    subject = auth.state === "absent" ? null : auth.accountRef
  } else {
    scoped.CLAUDE_CONFIG_DIR = home
    const credentials = path.join(home, ".credentials.json")
    const metadataHome = target.kind === "managed_profile" || environment.CLAUDE_CONFIG_DIR?.trim() ? home : path.dirname(home)
    if (privateFileState(credentials) === "invalid" || privateFileState(path.join(metadataHome, ".claude.json")) === "invalid") return null
    fingerprint = readCodevalancheDesktopClaudeCliCredentialFingerprint(credentials)
    credentialPresent = fingerprint !== null
    subject = claudeSubject(metadataHome)
    if (fingerprint) fingerprint = hash(fingerprint)
  }
  return { home, env: scoped, identity: { providerId: harness === "codex" ? "codex" : "anthropic-cli", connectionId: target.configuredConnectionId,
    sourceKey, fingerprint, subject, credentialPresent, environmentId: "desktop-" + hash(path.resolve(root)).slice(0, 24),
  } }
}

/** Fresh authentication work still requires the current next-run policy owner. */
export function resolveCodevalancheDesktopConfiguredAuthenticationSource(
  target: CodevalancheConfiguredAuthenticationTarget, environment: Record<string, string | undefined>,
): { source: CodevalancheConfiguredAuthenticationPrivateSource; env: Record<string, string | undefined>; home: string } | null {
  if (!target || typeof target !== "object") return null
  const metadata = readCodevalancheDesktopManagedConnectionConfiguration(environment)
  if (metadata.state === "invalid") return null
  const sourceKey = configuredAuthenticationSourceKey(target)
  const policy = metadata.entries.find(row => row.connectionId === target.configuredConnectionId || row.sourceKey === sourceKey)
  if (policy && (policy.connectionId !== target.configuredConnectionId || policy.sourceKey !== sourceKey)) return null
  const current = resolveCodevalancheDesktopConfiguredAuthenticationIdentity(target, environment)
  return current ? { home: current.home, env: current.env, source: { ...current.identity,
    managedRevision: policy?.revision ?? 0, policyRevision: policy?.policyRevision ?? policy?.revision ?? 0, detached: policy?.detached ?? false } } : null
}
