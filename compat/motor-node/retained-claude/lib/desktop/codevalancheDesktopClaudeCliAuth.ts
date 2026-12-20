/**
 * codevalancheDesktopClaudeCliAuth.ts
 *
 * Detection + status for the locally installed Claude Code CLI used as a
 * Codevalanche Desktop conversational provider (Option B: drive the user's own
 * `claude` binary, authenticated with their Claude subscription, never
 * handling the OAuth token ourselves).
 *
 * This module is intentionally read-only with respect to credentials:
 * - It NEVER reads, parses, or forwards the contents of the credentials file.
 *   It only checks for its presence to infer "signed in".
 * - The actual subscription token stays owned by the official Claude Code CLI
 *   (in ~/.claude/.credentials.json or the OS keychain). We only spawn the
 *   official binary, which reads its own credentials.
 *
 * Mirrors the shape of codevalancheDesktopCodexAuth's runtime-status conversion so
 * the model picker / provider-status surfaces treat Claude like Codex.
 */

import { readdirSync, statSync } from "node:fs"
import os from "node:os"
import { getEnvironment } from "../../../../../lib/config/environment.ts"
import path from "node:path"

import {
  buildCodevalancheProviderConnectionChecking,
  buildCodevalancheProviderConnectionNeedsAuth,
  buildCodevalancheProviderConnectionNotInstalled,
  buildCodevalancheProviderConnectionRunnable,
  projectCodevalancheProviderConnectionStatusToRuntimeStatusWord,
} from "../../../../../lib/ai/codevalancheProviderConnectionStatus.ts"
import type { CodevalancheDesktopRuntimeProviderStatus } from "../../../../../lib/desktop/codevalancheDesktopSettings.ts"
import { CODEVALANCHE_DESKTOP_CLAUDE_CLI_PROVIDER_ID } from "../../../../../lib/desktop/codevalancheDesktopClaudeCliModels.ts"
import {
  CODEVALANCHE_DESKTOP_CLAUDE_DEFAULT_MACOS_KEYCHAIN_FINGERPRINT,
  isCodevalancheDesktopClaudeCliVerdictUnanswered,
  readCodevalancheDesktopClaudeCliVerificationVerdict,
  readCodevalancheDesktopClaudeCliCredentialFingerprint,
  type CodevalancheDesktopClaudeCliVerdictReason,
  type CodevalancheDesktopClaudeCliVerificationState,
} from "./codevalancheDesktopClaudeCliAuthVerification.ts"

export {
  CODEVALANCHE_DESKTOP_CLAUDE_CLI_MODELS,
  CODEVALANCHE_DESKTOP_CLAUDE_CLI_PROVIDER_ID,
} from "../../../../../lib/desktop/codevalancheDesktopClaudeCliModels.ts"

type CodevalancheDesktopClaudeCliStatus = {
  /** Resolved path/command for the claude executable, or null when not found. */
  readonly executable: string | null
  /** Whether the executable was actually found on disk (absolute paths only). */
  readonly installed: boolean
  /** Whether the official CLI reports a bound first-party subscription session. */
  readonly signedIn: boolean
  /** Local hint only; never sufficient to claim the provider is executable. */
  readonly credentialPresent: boolean
  /** Opaque metadata binding used internally to prevent cross-rotation promotion. */
  readonly credentialFingerprint: string | null
  readonly verificationState: CodevalancheDesktopClaudeCliVerificationState
  /** Official auth-status account label; never read from credential bytes. */
  readonly accountRef?: string | null
  /**
   * Official auth-status `subscriptionType` VALUE (e.g. "max", "pro"). Null when
   * the CLI published none — Codevalanche never guesses a plan from anything else.
   */
  readonly planRef?: string | null
  /** Absolute path of the credentials file we probed (for diagnostics). */
  readonly credentialsPath: string
  /**
   * N33 (F1): why the verdict is what it is. An unanswered reason (timeout,
   * failed spawn, credential changed, not checked since the file changed) is
   * never published as "Sign in". Absent on a hand-built status: read as an
   * answer, the behaviour before this field existed.
   */
  readonly verdictReason?: CodevalancheDesktopClaudeCliVerdictReason
}

/**
 * Resolves the claude config directory, honoring CLAUDE_CONFIG_DIR the same way
 * the official CLI does, falling back to ~/.claude.
 */
export function resolveCodevalancheDesktopClaudeConfigDir(env: Record<string, string | undefined> = getEnvironment()): string {
  const override = env.CLAUDE_CONFIG_DIR?.trim()
  if (override) return path.resolve(override)
  return resolveCodevalancheDesktopClaudeDefaultConfigDir(env)
}

/**
 * Absolute path of the credentials file the official CLI writes after login.
 * We only check existence — never contents.
 */
export function resolveCodevalancheDesktopClaudeCredentialsPath(env: Record<string, string | undefined> = getEnvironment()): string {
  return path.join(resolveCodevalancheDesktopClaudeConfigDir(env), ".credentials.json")
}

/**
 * Resolves the claude executable. Prefers an explicit override, then the
 * native .exe shipped with the npm global install (so we can spawn without a
 * shell and pass args as a safe array), then a PATH-based fallback command.
 *
 * Returns an object so callers can distinguish "absolute file we verified" from
 * "PATH command we will trust the OS to resolve".
 */
export function resolveCodevalancheDesktopClaudeCliExecutable(
  env: Record<string, string | undefined> = getEnvironment(),
): { command: string; resolvedOnDisk: boolean } {
  const override = env.CODEVALANCHE_CLAUDE_CLI_PATH?.trim()
  if (override) {
    if (path.isAbsolute(override)) {
      return { command: override, resolvedOnDisk: isExistingFile(override) }
    }
    const resolvedOverride = resolveCommandOnPath(override, env)
    return { command: resolvedOverride || override, resolvedOnDisk: Boolean(resolvedOverride) }
  }

  if (process.platform === "win32") {
    const nestedClaudeExecutable = findNestedWindowsClaudeExecutable(env)
    const desktopBundledClaudeExecutable = findClaudeDesktopBundledWindowsExecutable(env)
    const userProfile = env.USERPROFILE?.trim()
    const candidates = [
      // Native Claude Code installer location (~/.local/bin/claude.exe). Prefer the
      // real .exe so it is spawned directly with no cmd.exe wrapper — this avoids the
      // Windows "The syntax of the command is incorrect." failure that happens when a
      // .cmd shim resolves onto a spaced path (e.g. C:\Program Files\nodejs\claude.cmd).
      userProfile ? path.join(userProfile, ".local", "bin", "claude.exe") : null,
      desktopBundledClaudeExecutable,
      // Claude Code 2.1.x from npm keeps its program in the platform package
      // nested under the wrapper. npm's claude.cmd runs bin/claude.exe, which
      // stays the vendor's 500-byte placeholder whenever the postinstall did
      // not run - always, when Codevalanche's update host installed it
      // (`--ignore-scripts`). The program is also a real .exe spawned with no
      // cmd.exe wrapper, so it goes before the shim that would run it.
      env.APPDATA
        ? path.join(env.APPDATA, "npm", "node_modules", "@anthropic-ai", "claude-code", "node_modules", "@anthropic-ai", "claude-code-win32-x64", "claude.exe")
        : null,
      env.APPDATA
        ? path.join(env.APPDATA, "npm", "claude.cmd")
        : null,
      env.APPDATA
        ? path.join(env.APPDATA, "npm", "claude.exe")
        : null,
      env.APPDATA
        ? path.join(env.APPDATA, "npm", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe")
        : null,
      nestedClaudeExecutable,
      env.LOCALAPPDATA
        ? path.join(env.LOCALAPPDATA, "Programs", "claude", "claude.exe")
        : null,
    ].filter((candidate): candidate is string => Boolean(candidate))
    for (const candidate of candidates) {
      if (isExistingFile(candidate)) return { command: candidate, resolvedOnDisk: true }
    }
    const pathResolved = resolveCommandOnPath("claude", env) || resolveCommandOnPath("claude.cmd", env)
    if (pathResolved) return { command: pathResolved, resolvedOnDisk: true }
    return { command: "claude.cmd", resolvedOnDisk: false }
  }

  const unixCandidates = [
    path.join(resolveCodevalancheDesktopClaudeHomeDirectory(env), ".local", "bin", "claude"),
    "/usr/local/bin/claude",
  ]
  for (const candidate of unixCandidates) {
    if (isExistingFile(candidate)) return { command: candidate, resolvedOnDisk: true }
  }
  const pathResolved = resolveCommandOnPath("claude", env)
  if (pathResolved) return { command: pathResolved, resolvedOnDisk: true }
  return { command: "claude", resolvedOnDisk: false }
}

/**
 * Resolves the account home at runtime without leaving a statically traceable
 * `homedir()/.claude` path in the route module. Next must not copy a user's
 * local Claude worktrees into the standalone payload while serving a status
 * probe. Explicit process environments preserve Node's usual HOME / USERPROFILE
 * precedence; the late host fallback keeps the existing behavior when neither
 * variable is available.
 */
function resolveCodevalancheDesktopClaudeHomeDirectory(
  env: Record<string, string | undefined>,
): string {
  const configuredHome = env.HOME?.trim() || env.USERPROFILE?.trim()
  if (configuredHome) return path.resolve(configuredHome)
  return readCodevalancheDesktopClaudeHostHomeDirectory()
}

function readCodevalancheDesktopClaudeHostHomeDirectory(): string {
  return os.homedir()
}

function resolveCodevalancheDesktopClaudeDefaultConfigDir(
  env: Record<string, string | undefined>,
): string {
  const segments = [
    resolveCodevalancheDesktopClaudeHomeDirectory(env),
    readCodevalancheDesktopClaudeConfigDirectorySegment(),
  ]
  return path.normalize(segments.join(path.sep))
}

function readCodevalancheDesktopClaudeConfigDirectorySegment(): string {
  return ".claude"
}

/**
 * Detects whether the local Claude Code CLI is installed and signed in.
 * No process is spawned and no credential bytes are read.
 */
export function detectCodevalancheDesktopClaudeCliStatus(
  env: Record<string, string | undefined> = getEnvironment(),
): CodevalancheDesktopClaudeCliStatus {
  const executable = resolveCodevalancheDesktopClaudeCliExecutable(env)
  const credentialsPath = resolveCodevalancheDesktopClaudeCredentialsPath(env)
  const fileCredentialFingerprint = readCodevalancheDesktopClaudeCliCredentialFingerprint(credentialsPath)
  const credentialFingerprint = fileCredentialFingerprint
    ?? resolveDefaultMacosKeychainFingerprint(env, executable.resolvedOnDisk)
  const credentialPresent = credentialFingerprint !== null
  // One read of the marker for the state, the plan and whether it is an answer.
  const verdict = readCodevalancheDesktopClaudeCliVerificationVerdict({
    credentialsPath,
    credentialFingerprint,
    env,
  })
  const verificationState = verdict.state
  const signedIn = executable.resolvedOnDisk && credentialPresent && verificationState === "verified"
  return {
    executable: executable.command,
    installed: executable.resolvedOnDisk,
    signedIn,
    credentialPresent,
    credentialFingerprint,
    verificationState,
    accountRef: null,
    planRef: verdict.planRef,
    credentialsPath,
    verdictReason: !executable.resolvedOnDisk
      ? "not_installed"
      : !credentialPresent
        ? "credential_missing"
        : verificationState === "verified"
          ? "verified"
          : verificationState === "invalid"
            ? verdict.refusedByRun ? "run_refused" : "signed_out"
            // A recorded `unverified` is the CLI's own answer about this exact
            // credential (a console login, a non-first-party route). No record
            // for it means the file changed since the last check: no answer.
            : verdict.recorded ? "disqualified" : "not_yet_verified",
  }
}

function resolveDefaultMacosKeychainFingerprint(
  env: Record<string, string | undefined>,
  executableInstalled: boolean,
): string | null {
  if (process.platform !== "darwin" || !executableInstalled) return null
  // Claude Code owns its macOS subscription token in Keychain, so Codevalanche has
  // no credential file to fingerprint. The fixed non-secret identity only
  // permits the official `auth status --json` probe; it never proves login by
  // itself. A custom CLAUDE_CONFIG_DIR is intentionally excluded because the
  // machine Keychain is shared and cannot prove a per-profile account binding.
  if (env.CLAUDE_CONFIG_DIR?.trim()) return null
  return CODEVALANCHE_DESKTOP_CLAUDE_DEFAULT_MACOS_KEYCHAIN_FINGERPRINT
}

/**
 * Converts the CLI status into the runtime provider status the model/provider
 * API adapters understand, so Claude shows "ready" only when it can actually run.
 */
/** Nothing is attested until the live verification passes. Stated, not omitted. */
const CLAUDE_CLI_NO_ATTESTED_CAPABILITIES = Object.freeze({
  textChat: false,
  externalAgent: false,
})

/**
 * N33 (F1): the sign-in check has no answer about this session yet (it timed
 * out, could not start, or the credential was rewritten since the last live
 * check). Every surface shows that as "checking", never as "Sign in".
 */
function isCodevalancheDesktopClaudeCliVerificationPending(status: {
  readonly verificationState: CodevalancheDesktopClaudeCliVerificationState
  readonly verdictReason?: CodevalancheDesktopClaudeCliVerdictReason
}): boolean {
  return status.verificationState !== "verified"
    && status.verificationState !== "invalid"
    && isCodevalancheDesktopClaudeCliVerdictUnanswered(status.verdictReason)
}

export function convertCodevalancheDesktopClaudeCliStatusToRuntimeProviderStatus(
  status: CodevalancheDesktopClaudeCliStatus,
): CodevalancheDesktopRuntimeProviderStatus {
  if (!status.installed) {
    const message = "Install Claude Code (npm i -g @anthropic-ai/claude-code) to use Claude on your subscription."
    return {
      providerId: CODEVALANCHE_DESKTOP_CLAUDE_CLI_PROVIDER_ID,
      status: "not_signed_in",
      message,
      authMode: null,
      capabilities: CLAUDE_CLI_NO_ATTESTED_CAPABILITIES,
      connection: buildCodevalancheProviderConnectionNotInstalled({
        providerId: CODEVALANCHE_DESKTOP_CLAUDE_CLI_PROVIDER_ID,
        installHint: message,
      }),
    }
  }
  if (!status.credentialPresent) {
    const message = "Run `claude` in a terminal and sign in with your Claude subscription, then reconnect."
    return {
      providerId: CODEVALANCHE_DESKTOP_CLAUDE_CLI_PROVIDER_ID,
      status: "not_signed_in",
      message,
      authMode: null,
      capabilities: CLAUDE_CLI_NO_ATTESTED_CAPABILITIES,
      connection: buildCodevalancheProviderConnectionNeedsAuth({
        providerId: CODEVALANCHE_DESKTOP_CLAUDE_CLI_PROVIDER_ID,
        authMode: null,
        remediation: message,
      }),
    }
  }
  if (isCodevalancheDesktopClaudeCliVerificationPending(status)) {
    // N33 (F1): the check produced no answer about the session (a timeout, a
    // failed start, the credential file rewritten since the last check).
    // That is "still checking", never "Sign in"; it grants nothing either.
    const connection = buildCodevalancheProviderConnectionChecking(CODEVALANCHE_DESKTOP_CLAUDE_CLI_PROVIDER_ID, "probe-in-flight")
    return {
      providerId: CODEVALANCHE_DESKTOP_CLAUDE_CLI_PROVIDER_ID,
      status: projectCodevalancheProviderConnectionStatusToRuntimeStatusWord(connection),
      message: "Claude Code did not answer the sign-in check yet. Codevalanche will check again shortly.",
      authMode: null,
      capabilities: CLAUDE_CLI_NO_ATTESTED_CAPABILITIES,
      connection,
    }
  }
  if (!status.signedIn || status.verificationState !== "verified") {
    const message = status.verificationState === "invalid"
      ? "Claude rejected the saved session. Reconnect Claude Code, then verify the subscription again."
      : "Claude credentials were found but have not passed a live verification. Verify the subscription in Settings."
    return {
      providerId: CODEVALANCHE_DESKTOP_CLAUDE_CLI_PROVIDER_ID,
      status: "not_signed_in",
      message,
      authMode: null,
      capabilities: CLAUDE_CLI_NO_ATTESTED_CAPABILITIES,
      // A credential file on disk proves nothing; only the live verification
      // grants runnable, so every ANSWER short of it is a needs-auth arm (an
      // unanswered check is the `checking` arm above).
      connection: buildCodevalancheProviderConnectionNeedsAuth({
        providerId: CODEVALANCHE_DESKTOP_CLAUDE_CLI_PROVIDER_ID,
        authMode: null,
        remediation: message,
      }),
    }
  }
  const readyMessage = "Claude Code subscription is ready for native Full Access runs. Workspace-scoped execution remains unavailable until its separate qualification gate passes."
  return {
    providerId: CODEVALANCHE_DESKTOP_CLAUDE_CLI_PROVIDER_ID,
    status: "ready",
    message: readyMessage,
    authMode: "unknown",
    accountRef: status.accountRef ?? null,
    capabilities: { textChat: true, externalAgent: true },
    connection: buildCodevalancheProviderConnectionRunnable({
      providerId: CODEVALANCHE_DESKTOP_CLAUDE_CLI_PROVIDER_ID,
      authMode: "unknown",
      capabilities: { textChat: true, externalAgent: true },
      detail: readyMessage,
      // The value the official auth-status JSON published, not a guess. When the
      // CLI published none, the plan reads as explicitly absent with this reason.
      plan: status.planRef ?? null,
      planAbsentReason: "Claude Code did not publish a subscription type for this account.",
    }),
  }
}

function isExistingFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

function resolveCommandOnPath(
  command: string,
  env: Record<string, string | undefined>,
): string | null {
  if (path.isAbsolute(command)) return isExistingFile(command) ? command : null
  const pathValue = env.PATH || env.Path || env.path || ""
  if (!pathValue.trim()) return null
  const extensions = process.platform === "win32"
    ? buildWindowsExecutableExtensions(command, env.PATHEXT || env.PathExt || env.pathext)
    : [""]
  for (const entry of pathValue.split(path.delimiter)) {
    const directory = entry.trim().replace(/^"|"$/g, "")
    if (!directory) continue
    for (const extension of extensions) {
      const candidate = path.join(directory, command + extension)
      if (isExistingFile(candidate)) return candidate
    }
  }
  return null
}

function findNestedWindowsClaudeExecutable(env: Record<string, string | undefined>): string | null {
  if (!env.APPDATA) return null
  const anthropicRoot = path.join(env.APPDATA, "npm", "node_modules", "@anthropic-ai")
  const directCandidates = [
    path.join(anthropicRoot, "claude-code-win32-x64", "claude.exe"),
    path.join(anthropicRoot, "claude-code", "node_modules", "@anthropic-ai", "claude-code-win32-x64", "claude.exe"),
  ]
  for (const candidate of directCandidates) {
    if (isExistingFile(candidate)) return candidate
  }

  let entries: string[]
  try {
    entries = readdirSync(anthropicRoot)
  } catch {
    return null
  }

  for (const entry of entries) {
    if (!/^\.?claude-code[-\w]*$/i.test(entry)) continue
    const candidate = path.join(anthropicRoot, entry, "node_modules", "@anthropic-ai", "claude-code-win32-x64", "claude.exe")
    if (isExistingFile(candidate)) return candidate
  }

  return null
}

function findClaudeDesktopBundledWindowsExecutable(
  env: Record<string, string | undefined>,
): string | null {
  if (!env.APPDATA) return null
  const versionsRoot = path.join(env.APPDATA, "Claude", "claude-code")
  let versions: string[]
  try {
    versions = readdirSync(versionsRoot)
  } catch {
    return null
  }
  versions.sort((left, right) => right.localeCompare(left, undefined, {
    numeric: true,
    sensitivity: "base",
  }))
  for (const version of versions) {
    const candidate = path.join(versionsRoot, version, "claude.exe")
    if (isExistingFile(candidate)) return candidate
  }
  return null
}

function buildWindowsExecutableExtensions(command: string, pathExt: string | undefined): string[] {
  if (/\.[^.\\/]+$/i.test(command)) return [""]
  const configured = (pathExt || ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((extension) => extension.trim())
    .filter(Boolean)
  const normalized = Array.from(new Set(configured.map((extension) => (
    extension.startsWith(".") ? extension : `.${extension}`
  ))))
  return ["", ...normalized]
}
