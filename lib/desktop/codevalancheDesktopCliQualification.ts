/**
 * codevalancheDesktopCliQualification.ts
 *
 * The qualification contract for the local coding CLIs Codevalanche drives
 * (Codex, Claude Code, ZCode) plus explicit blocked/not-run rows for CLI
 * families Codevalanche does not yet have authority to execute.
 *
 * This module answers the class of failure "it works in my terminal but Codevalanche
 * says nothing useful": for every CLI the user gets the executable Codevalanche would
 * actually run, where that path came from, the version Codevalanche actually read,
 * an honest compatibility verdict, the readiness evidence, and one concrete
 * remediation.
 *
 * The governing rule, learned the hard way: **the executable shown must be the
 * executable the product runs.** A generic search that finds some other binary
 * with the same name is a diagnostic, never a verdict. Discovery therefore
 * produces a trail of everything examined, but only the provider's own runtime
 * resolver may select the winner, and readiness must be bound to that same file.
 *
 * Deliberate boundaries:
 * - PURE. No `node:` imports, no process spawning, no filesystem. The Settings
 *   panel is a client component and imports this file directly; server-only
 *   modules must never be reachable from it.
 * - Separate from `CodevalancheDesktopRuntimeProviderStatus`. Runtime provider status
 *   answers "may this provider run a turn"; qualification answers "is this CLI
 *   installed, current, and the one Codevalanche will execute".
 * - Nothing a child process printed is ever carried into this contract. Version
 *   probes yield a parsed version or a sanitized code, never captured output.
 */

import type { CodevalancheDesktopCliCompatibility } from "./codevalancheDesktopCliVersionPolicy.ts"
import { qualificationReply, qualificationFailure, qualificationStatus, qualificationFailed } from "../generated/contracts/workspace-routes/provider-displays.ts"
import { codevalancheRoutePath } from "../generated/contracts/workspace-routes/index.ts"

/**
 * Whether a row offers the in-app Sign in button (lot C, C3). One rule for the
 * button and for the sentence that points to it: Codex and Claude Code always
 * sign in through Codevalanche; Gemini and Kimi only when their sign-in
 * executable is the row's own verified executable.
 */
export function offersCodevalancheDesktopCliInAppSignIn(cli: {
  readonly cliId: string
  readonly state: string
  readonly executablePath: string | null
  readonly signInExecutablePath: string | null
}): boolean {
  return cli.state === "auth_required"
    && (cli.cliId === "codex" || cli.cliId === "claude"
      || ((cli.cliId === "gemini" || cli.cliId === "kimi") && hasCodevalancheDesktopCliRowBoundSignInExecutable(cli)))
}

export function hasCodevalancheDesktopCliRowBoundSignInExecutable(cli: {
  readonly executablePath: string | null
  readonly signInExecutablePath: string | null
}): boolean {
  if (!cli.executablePath || !cli.signInExecutablePath) return false
  const normalize = (value: string) => value.replace(/\//gu, "\\").toLowerCase()
  return normalize(cli.executablePath) === normalize(cli.signInExecutablePath)
}

export type { CodevalancheDesktopCliCompatibility } from "./codevalancheDesktopCliVersionPolicy.ts"

export const CODEVALANCHE_DESKTOP_CLI_IDS = ["codex", "claude", "zcode", "gemini", "kimi"] as const

export const CODEVALANCHE_DESKTOP_EXECUTABLE_CLI_IDS = ["codex", "claude", "zcode", "gemini", "kimi"] as const

export type CodevalancheDesktopCliId = typeof CODEVALANCHE_DESKTOP_CLI_IDS[number]

export const CODEVALANCHE_DESKTOP_CLI_UPDATE_ROUTE_SCHEMA = "codevalanche.desktop.cli-update-route@2" as const

export type CodevalancheDesktopCliUpdateRouteUnavailableReason =
  | "not_installed"
  | "no_verified_update_authority"
  | "unmanaged_install"
  | "filesystem_evidence_missing"
  | "package_prefix_unverified"
  | "package_manifest_invalid"
  | "package_bin_invalid"
  | "ownership_escape"
  | "ownership_mismatch"
  | "executable_path_mismatch"
  | "version_mismatch"
  | "qualification_route_mismatch"
  | "route_fingerprint_invalid"
  | "legacy_unverified"
  | "unsupported_platform"

export type CodevalancheDesktopCliUpdateRouteSelectedExecutable = {
  /** The exact path returned by the provider runtime resolver, never a PATH look-alike. */
  readonly path: string | null
  /** The version read from that exact executable during qualification. */
  readonly version: string | null
}

type CodevalancheDesktopCliUpdateRouteCommon = {
  readonly schema: typeof CODEVALANCHE_DESKTOP_CLI_UPDATE_ROUTE_SCHEMA
  readonly cliId: CodevalancheDesktopCliId
  /** Stable identity for one provider, route kind, and selected executable path. */
  readonly routeId: string
  /** Canonical corruption checksum over every serialized route field except itself; never mutation authority. */
  readonly fingerprint: string
  readonly selectedExecutable: CodevalancheDesktopCliUpdateRouteSelectedExecutable
}

export type CodevalancheDesktopCliUpdateRoute =
  | (CodevalancheDesktopCliUpdateRouteCommon & {
    readonly kind: "claude_native_self_update"
    readonly cliId: "claude"
    readonly evidence: {
      readonly kind: "claude_native_install"
      readonly officialInstallPath: string
      readonly canonicalExecutablePath: string
      readonly filesystemEntry: "regular_file"
      readonly symbolicLink: false
    }
  })
  | (CodevalancheDesktopCliUpdateRouteCommon & {
    readonly kind: "codevalanche_release"
    readonly cliId: "codex"
    readonly evidence: {
      readonly kind: "codevalanche_bundled_codex"
      readonly canonicalExecutablePath: string
      readonly pinnedCodexVersion: string
      readonly codevalancheVersion: string
      readonly applicationUpdateAuthority: "codevalanche_application_release"
      readonly immediateCliReplacement: false
    }
  })
  | (CodevalancheDesktopCliUpdateRouteCommon & {
    /** Codex's own program replaced from its official GitHub release (never npm). */
    readonly kind: "codex_release_update"
    readonly cliId: "codex"
    readonly evidence: {
      readonly kind: "codex_release_install"
      readonly canonicalExecutablePath: string
      readonly filesystemEntry: "regular_file"
      readonly symbolicLink: false
    }
  })
  | (CodevalancheDesktopCliUpdateRouteCommon & {
    readonly kind: "unavailable"
    readonly reason: CodevalancheDesktopCliUpdateRouteUnavailableReason
    readonly evidence: {
      readonly kind: "refusal"
      readonly detail: string
    }
  })

export function isCodevalancheDesktopCliUpdateRouteShape(
  value: unknown,
): value is CodevalancheDesktopCliUpdateRoute {
  if (!isPlainRecord(value)
    || value.schema !== CODEVALANCHE_DESKTOP_CLI_UPDATE_ROUTE_SCHEMA
    || !hasOnlyKeys(value, value.kind === "unavailable"
      ? ["schema", "kind", "cliId", "routeId", "fingerprint", "selectedExecutable", "reason", "evidence"]
      : ["schema", "kind", "cliId", "routeId", "fingerprint", "selectedExecutable", "evidence"])
    || typeof value.routeId !== "string"
    || typeof value.fingerprint !== "string"
    || !isPlainRecord(value.selectedExecutable)
    || !hasOnlyKeys(value.selectedExecutable, ["path", "version"])
    || !(value.selectedExecutable.path === null || typeof value.selectedExecutable.path === "string")
    || !(value.selectedExecutable.version === null || typeof value.selectedExecutable.version === "string")
    || !isPlainRecord(value.evidence)) return false

  if (value.kind === "claude_native_self_update") {
    return value.cliId === "claude"
      && hasOnlyKeys(value.evidence, ["kind", "officialInstallPath", "canonicalExecutablePath", "filesystemEntry", "symbolicLink"])
      && value.evidence.kind === "claude_native_install"
      && typeof value.evidence.officialInstallPath === "string"
      && typeof value.evidence.canonicalExecutablePath === "string"
      && value.evidence.filesystemEntry === "regular_file"
      && value.evidence.symbolicLink === false
  }
  if (value.kind === "codevalanche_release") {
    return value.cliId === "codex"
      && hasOnlyKeys(value.evidence, [
        "kind", "canonicalExecutablePath", "pinnedCodexVersion", "codevalancheVersion",
        "applicationUpdateAuthority", "immediateCliReplacement",
      ])
      && value.evidence.kind === "codevalanche_bundled_codex"
      && typeof value.evidence.canonicalExecutablePath === "string"
      && typeof value.evidence.pinnedCodexVersion === "string"
      && typeof value.evidence.codevalancheVersion === "string"
      && value.evidence.applicationUpdateAuthority === "codevalanche_application_release"
      && value.evidence.immediateCliReplacement === false
  }
  if (value.kind === "codex_release_update") {
    return value.cliId === "codex"
      && hasOnlyKeys(value.evidence, ["kind", "canonicalExecutablePath", "filesystemEntry", "symbolicLink"])
      && value.evidence.kind === "codex_release_install"
      && typeof value.evidence.canonicalExecutablePath === "string"
      && value.evidence.filesystemEntry === "regular_file"
      && value.evidence.symbolicLink === false
  }
  if (value.kind === "unavailable") {
    return (CODEVALANCHE_DESKTOP_CLI_IDS as readonly unknown[]).includes(value.cliId)
      && isCodevalancheDesktopCliUpdateRouteUnavailableReason(value.reason)
      && hasOnlyKeys(value.evidence, ["kind", "detail"])
      && value.evidence.kind === "refusal"
      && typeof value.evidence.detail === "string"
  }
  return false
}

function isCodevalancheDesktopCliUpdateRouteUnavailableReason(
  value: unknown,
): value is CodevalancheDesktopCliUpdateRouteUnavailableReason {
  return typeof value === "string" && [
    "not_installed",
    "no_verified_update_authority",
    "unmanaged_install",
    "filesystem_evidence_missing",
    "package_prefix_unverified",
    "package_manifest_invalid",
    "package_bin_invalid",
    "ownership_escape",
    "ownership_mismatch",
    "executable_path_mismatch",
    "version_mismatch",
    "qualification_route_mismatch",
    "route_fingerprint_invalid",
    "legacy_unverified",
    "unsupported_platform",
  ].includes(value)
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

function hasOnlyKeys(value: Readonly<Record<string, unknown>>, expected: readonly string[]): boolean {
  const keys = Object.keys(value)
  return keys.length === expected.length && expected.every((key) => Object.hasOwn(value, key))
}

export function deriveCodevalancheDesktopCliUpdateRouteId(input: {
  readonly schema: typeof CODEVALANCHE_DESKTOP_CLI_UPDATE_ROUTE_SCHEMA
  readonly kind: CodevalancheDesktopCliUpdateRoute["kind"]
  readonly cliId: CodevalancheDesktopCliId
  readonly selectedExecutable: CodevalancheDesktopCliUpdateRouteSelectedExecutable
}): string {
  const digest = fingerprintDigest(stableRouteJson({
    schema: input.schema,
    kind: input.kind,
    cliId: input.cliId,
    selectedExecutablePath: input.selectedExecutable.path,
  }))
  return `codevalanche.cli-update-route/${input.kind}/${digest}`
}

export function deriveCodevalancheDesktopCliUpdateRouteFingerprint(payload: object): string {
  // Corruption checksum only. It is deliberately unkeyed and must never grant
  // process or mutation authority; Electron main revalidates from local state.
  return `fnv1a32:${fingerprintDigest(stableRouteJson(payload))}`
}

export function verifyCodevalancheDesktopCliUpdateRouteDerivation(
  route: unknown,
): route is CodevalancheDesktopCliUpdateRoute {
  if (!isCodevalancheDesktopCliUpdateRouteShape(route)) return false
  const { fingerprint, ...payload } = route
  return route.routeId === deriveCodevalancheDesktopCliUpdateRouteId(route)
    && fingerprint === deriveCodevalancheDesktopCliUpdateRouteFingerprint(payload)
}

export function buildCodevalancheDesktopCliUnavailableUpdateRoute(input: {
  readonly cliId: CodevalancheDesktopCliId
  readonly executablePath: string | null
  readonly detectedVersion: string | null
  readonly reason: CodevalancheDesktopCliUpdateRouteUnavailableReason
  readonly detail: string
}): CodevalancheDesktopCliUpdateRoute {
  const payload = {
    schema: CODEVALANCHE_DESKTOP_CLI_UPDATE_ROUTE_SCHEMA,
    kind: "unavailable" as const,
    cliId: input.cliId,
    selectedExecutable: {
      path: input.executablePath,
      version: input.detectedVersion,
    },
    reason: input.reason,
    evidence: { kind: "refusal" as const, detail: input.detail },
  }
  const withIdentity = {
    ...payload,
    routeId: deriveCodevalancheDesktopCliUpdateRouteId(payload),
  }
  return {
    ...withIdentity,
    fingerprint: deriveCodevalancheDesktopCliUpdateRouteFingerprint(withIdentity),
  }
}

function stableRouteJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableRouteJson).join(",")}]`
  const record = value as Readonly<Record<string, unknown>>
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableRouteJson(record[key])}`).join(",")}}`
}

function fingerprintDigest(value: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index)
    hash ^= unit & 0xff
    hash = Math.imul(hash, 0x01000193) >>> 0
    hash ^= unit >>> 8
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, "0")
}

/**
 * Ordered, explainable discovery sources. The order is the search order, and it
 * is the same order the UI prints, so a user can see what was examined.
 */
export const CODEVALANCHE_DESKTOP_CLI_DISCOVERY_SOURCES = [
  /** A path the user (or Codevalanche) configured explicitly. */
  "configured_path",
  /** The PATH this Codevalanche process inherited from whatever launched it. */
  "inherited_path",
  /** A documented install location for this CLI on this platform. */
  "official_location",
  /** PATH read from a login shell, for platforms where the GUI PATH differs. */
  "login_shell_path",
  /** npm global bin directory derived from the real node binary on disk. */
  "npm_global_prefix",
  /** A runtime bundle Codevalanche executes through another interpreter. */
  "bundled_runtime",
  /** The provider's own executable resolver — the product's actual authority. */
  "runtime_resolver",
] as const

export type CodevalancheDesktopCliDiscoverySource = typeof CODEVALANCHE_DESKTOP_CLI_DISCOVERY_SOURCES[number]

export type CodevalancheDesktopCliDiscoveryCandidate = {
  readonly source: CodevalancheDesktopCliDiscoverySource
  readonly path: string
  /** Whether this exact path exists as a file right now. */
  readonly exists: boolean
  /**
   * Whether this candidate is even allowed to become the answer. Everything
   * outside the provider's runtime resolver is `false`: it is recorded so a
   * PATH problem is diagnosable, and it can never masquerade as the route.
   */
  readonly selectable: boolean
  /** Why the candidate was considered; shown in the discovery trail. */
  readonly detail: string
}

export type CodevalancheDesktopCliDiscoveryResult = {
  readonly cliId: CodevalancheDesktopCliId
  /** The executable Codevalanche would actually spawn, or null when none qualified. */
  readonly executablePath: string | null
  readonly source: CodevalancheDesktopCliDiscoverySource | null
  /** Every candidate examined, in search order. */
  readonly trail: readonly CodevalancheDesktopCliDiscoveryCandidate[]
  /**
   * Set when the winning path is a Windows shim (.cmd/.bat). Codevalanche will not
   * hand an unvalidated argument to cmd.exe, so this changes how the version is
   * probed and is worth surfacing.
   */
  readonly isWindowsShim: boolean
  readonly searchedAt: string
}

/**
 * The six states the owner asked to see. `installed` is deliberately weaker than
 * `ready`: the binary is present and version-qualified, but no readiness
 * evidence was produced for it.
 */
export const CODEVALANCHE_DESKTOP_CLI_QUALIFICATION_STATES = [
  "missing",
  "installed",
  "unsupported",
  "auth_required",
  "ready",
  "error",
  "blocked",
] as const

export type CodevalancheDesktopCliQualificationState = typeof CODEVALANCHE_DESKTOP_CLI_QUALIFICATION_STATES[number]

/**
 * What actually proved the readiness half of the verdict.
 *
 * `credential_present` is explicitly NOT a remote health claim: a credential
 * artifact was found and validated locally, and nothing was asked of the vendor.
 * It is used only where the provider's own existing law already treats that as
 * sufficient to run (Codex, ZCode). Where the law demands more — Claude Code
 * requires a passed live verification —
 * an unconfirmed credential is `credential_unverified` and does not read as
 * ready. Qualification reports each provider's law; it does not invent one.
 */
export type CodevalancheDesktopCliReadinessEvidence =
  | { readonly kind: "none"; readonly detail: string }
  | { readonly kind: "credential_absent"; readonly detail: string }
  | { readonly kind: "credential_unverified"; readonly detail: string }
  | { readonly kind: "credential_present"; readonly detail: string }
  | { readonly kind: "credential_rejected"; readonly detail: string }
  | { readonly kind: "local_verification_passed"; readonly detail: string }

/** Which qualified executable a readiness verdict is allowed to speak for. */
export type CodevalancheDesktopCliReadinessBinding = "execution" | "sign_in"

export type CodevalancheDesktopCliReadinessResult = {
  readonly evidence: CodevalancheDesktopCliReadinessEvidence
  /**
   * The executable whose on-disk state produced this evidence. Readiness for a
   * file Codevalanche will not run is not readiness, so this is checked, not trusted.
   */
  readonly authorityExecutablePath: string | null
  readonly binding: CodevalancheDesktopCliReadinessBinding
}

/**
 * Fail-closed binding check. Returns null when the readiness authority is the
 * qualified executable, or an actionable reason when the two disagree.
 *
 * Path comparison is case-insensitive on Windows only, matching the filesystem.
 */
export function checkCodevalancheDesktopCliReadinessBinding(input: {
  readonly readiness: CodevalancheDesktopCliReadinessResult
  readonly executionExecutablePath: string | null
  readonly signInExecutablePath: string | null
  readonly platform: string
}): string | null {
  const expected = input.readiness.binding === "sign_in"
    ? input.signInExecutablePath
    : input.executionExecutablePath
  const actual = input.readiness.authorityExecutablePath
  // A verdict that names no executable cannot be bound to one; that is only
  // legitimate when nothing was qualified either.
  if (actual === null && expected === null) return null
  if (actual === null) {
    return `readiness was decided without naming an executable, but Codevalanche would run ${expected}. Re-run the check; if it repeats, this tool's readiness and execution paths have diverged and Codevalanche must not report it as usable.`
  }
  if (expected === null) {
    return `readiness was decided from ${actual}, but Codevalanche has no qualified executable to run. Re-run the check; if it repeats, reinstall the tool so both agree.`
  }
  if (isSameCodevalancheDesktopCliPath(actual, expected, input.platform)) return null
  return `readiness was decided from ${actual}, but Codevalanche would run ${expected}. Codevalanche will not report a tool as usable on the strength of a different file; reinstall or repoint the tool so both are the same.`
}

export function isSameCodevalancheDesktopCliPath(
  left: string,
  right: string,
  platform: string,
): boolean {
  if (platform === "win32") {
    return left.replace(/\//gu, "\\").toLowerCase() === right.replace(/\//gu, "\\").toLowerCase()
  }
  return left === right
}

export type CodevalancheDesktopCliRemediationKind =
  | "install"
  | "repair_codevalanche"
  | "upgrade"
  | "login"
  | "fix_path"
  | "blocked"
  | "none"

export type CodevalancheDesktopCliRemediation = {
  readonly kind: CodevalancheDesktopCliRemediationKind
  /** One sentence the user can act on. Never "an error occurred". */
  readonly message: string
  /** A copyable command when one exists, otherwise null. */
  readonly command: string | null
}

export type CodevalancheDesktopCliQualification = {
  readonly runtimeSource?: "bundled" | "active-pack"
  readonly runtimeFallbackReason?: "runtime_pack_verification_failed"
  readonly cliId: CodevalancheDesktopCliId
  readonly label: string
  readonly state: CodevalancheDesktopCliQualificationState
  /** The executable Codevalanche runs for this CLI's primary job. */
  readonly executablePath: string | null
  /** One sentence naming what that executable is for. */
  readonly executableRole: string
  /**
   * Set only where signing in uses a different executable than execution.
   */
  readonly signInExecutablePath: string | null
  /** Stated when the execution route is not the CLI the row is named after. */
  readonly runtimeRouteNote: string | null
  readonly discoverySource: CodevalancheDesktopCliDiscoverySource | null
  readonly discoveryTrail: readonly CodevalancheDesktopCliDiscoveryCandidate[]
  readonly detectedVersion: string | null
  readonly compatibility: CodevalancheDesktopCliCompatibility
  readonly readiness: CodevalancheDesktopCliReadinessEvidence
  readonly remediation: CodevalancheDesktopCliRemediation
  /** ISO timestamp of the check that produced this row. */
  readonly checkedAt: string
  /** Set only when this CLI's own probe failed; never hides the other rows. */
  readonly error: string | null
  /** Provider-specific update authority, bound to this exact runtime executable. */
  readonly updateRoute: CodevalancheDesktopCliUpdateRoute
}

export type CodevalancheDesktopCliQualificationReport = {
  readonly schema: "codevalanche.desktop.cli-qualification@2"
  readonly platform: string
  readonly checkedAt: string
  readonly clis: readonly CodevalancheDesktopCliQualification[]
}

export const CODEVALANCHE_DESKTOP_CLI_LABELS: Readonly<Record<CodevalancheDesktopCliId, string>> = Object.freeze({
  codex: "Codex CLI",
  claude: "Claude Code CLI",
  zcode: "ZCode",
  gemini: "Google Gemini CLI",
  kimi: "Moonshot/Kimi CLI",
})

/**
 * Install commands, and only where the command genuinely installs the thing
 * Codevalanche needs.
 *
 * Codex is absent on purpose: Codevalanche runs the binary it ships, pinned by
 * SHA-256, so `npm i -g @openai/codex` would install something Codevalanche will
 * never execute and would read as a fix that changes nothing.
 */
export const CODEVALANCHE_DESKTOP_CLI_INSTALL_COMMANDS: Readonly<Record<CodevalancheDesktopCliId, string | null>> = Object.freeze({
  codex: null,
  claude: "npm i -g @anthropic-ai/claude-code",
  zcode: null,
  gemini: "npm i -g @google/gemini-cli",
  kimi: "npm i -g @moonshot-ai/kimi-code",
})

export const CODEVALANCHE_DESKTOP_CLI_LOGIN_COMMANDS: Readonly<Record<CodevalancheDesktopCliId, string | null>> = Object.freeze({
  codex: "codex login",
  claude: "claude",
  zcode: null,
  gemini: "gemini",
  kimi: "kimi",
})

/**
 * The single place a state is decided. Kept pure and total so the contract test
 * can enumerate every input combination instead of trusting the caller.
 *
 * Precedence is deliberate: an error never masquerades as missing, a missing
 * binary is never called unsupported, and an unsupported version is reported
 * before authentication, because upgrading is what unblocks the user.
 */
export function deriveCodevalancheDesktopCliQualificationState(input: {
  readonly executablePath: string | null
  readonly compatibility: CodevalancheDesktopCliCompatibility
  readonly readiness: CodevalancheDesktopCliReadinessEvidence
  readonly error: string | null
}): CodevalancheDesktopCliQualificationState {
  if (input.error) return "error"
  if (!input.executablePath) return "missing"
  if (input.compatibility.kind === "unsupported") return "unsupported"
  if (input.readiness.kind === "local_verification_passed") return "ready"
  if (input.readiness.kind === "credential_present") return "ready"
  if (input.readiness.kind === "credential_absent") return "auth_required"
  if (input.readiness.kind === "credential_unverified") return "auth_required"
  if (input.readiness.kind === "credential_rejected") return "auth_required"
  return "installed"
}

/**
 * The remediation is derived from the same inputs as the state so the two can
 * never disagree. Every branch returns something the user can do next — and
 * something that would actually change the outcome.
 */
export function deriveCodevalancheDesktopCliRemediation(input: {
  readonly cliId: CodevalancheDesktopCliId
  readonly state: CodevalancheDesktopCliQualificationState
  readonly discoverySource: CodevalancheDesktopCliDiscoverySource | null
  readonly compatibility: CodevalancheDesktopCliCompatibility
  readonly readiness: CodevalancheDesktopCliReadinessEvidence
  readonly error: string | null
}): CodevalancheDesktopCliRemediation {
  const label = CODEVALANCHE_DESKTOP_CLI_LABELS[input.cliId]
  if (input.state === "blocked") {
    return {
      kind: "blocked",
      message: `Codevalanche can't safely run ${label} here, so it offers no install or update for it.`,
      command: null,
    }
  }
  if (input.state === "error") {
    return {
      kind: "fix_path",
      // The sentence settings.cli.remediation.errorNoDetail translates (the Settings rows show that key); the raw check
      // error stays in `input.error` and the diagnostics, never inside a sentence people read.
      message: `${label} could not be qualified. Re-run the check; if it repeats, set an explicit path for ${label} and restart Codevalanche.`,
      command: null,
    }
  }
  if (input.state === "missing") return buildCodevalancheDesktopCliMissingRemediation(input.cliId, label)
  if (input.state === "unsupported" && input.compatibility.kind === "unsupported") {
    if (input.cliId === "codex") {
      return {
        kind: "repair_codevalanche",
        message: `The Codex binary shipped with Codevalanche is ${input.compatibility.detectedVersion}, but this build requires ${input.compatibility.requirement}. Repair or reinstall Codevalanche; installing a Codex CLI yourself will not change this.`,
        command: null,
      }
    }
    return {
      kind: "upgrade",
      message: `${label} ${input.compatibility.detectedVersion} does not satisfy ${input.compatibility.requirement} required by ${input.compatibility.authority}. Update ${label}, then re-run this check.`,
      command: CODEVALANCHE_DESKTOP_CLI_INSTALL_COMMANDS[input.cliId],
    }
  }
  if (input.state === "auth_required") {
    const command = CODEVALANCHE_DESKTOP_CLI_LOGIN_COMMANDS[input.cliId]
    // Where to sign in depends on the tool. ZCode has no login command because
    // its sign-in lives inside the ZCode application; telling that user to open
    // a terminal would send them somewhere the action does not exist.
    const where = command ? "in a terminal" : `in the ${label} app`
    if (input.readiness.kind === "credential_rejected") {
      return {
        kind: "login",
        message: `${label} is installed but its saved session was rejected. Sign in again ${where}, then re-run this check.`,
        command,
      }
    }
    if (input.readiness.kind === "credential_unverified") {
      return {
        kind: "login",
        message: `${label} is installed and a saved session exists, but it has not been confirmed. Confirm the connection, then re-run this check.`,
        command,
      }
    }
    return {
      kind: "login",
      message: `${label} is installed but no signed-in session was found. Sign in ${where}, then re-run this check.`,
      command,
    }
  }
  if (input.state === "installed") {
    return {
      kind: "none",
      message: `${label} is installed and Codevalanche can reach it. No sign-in evidence is required for this CLI.`,
      command: null,
    }
  }
  // ready
  if (input.discoverySource === "login_shell_path") {
    return {
      kind: "none",
      message: `${label} is ready. Codevalanche found it through a login shell, not the inherited PATH — if it ever disappears, add its directory to the PATH your desktop session uses.`,
      command: null,
    }
  }
  return { kind: "none", message: `${label} is ready.`, command: null }
}

function buildCodevalancheDesktopCliMissingRemediation(
  cliId: CodevalancheDesktopCliId,
  label: string,
): CodevalancheDesktopCliRemediation {
  if (cliId === "codex") {
    // Codevalanche executes only the Codex binary it ships. If that is gone, the
    // Codevalanche install is damaged; a globally installed codex would not be used.
    return {
      kind: "repair_codevalanche",
      message: "The Codex binary that ships with Codevalanche is missing from this installation. Repair or reinstall Codevalanche — installing a Codex CLI yourself will not be used, because Codevalanche only runs its own pinned binary.",
      command: null,
    }
  }
  const command = CODEVALANCHE_DESKTOP_CLI_INSTALL_COMMANDS[cliId]
  return {
    kind: "install",
    message: command
      ? `${label} was not found in any location Codevalanche searches. Install it, then re-run this check.`
      : `${label} was not found in any location Codevalanche searches. Install the ${label} application, then re-run this check.`,
    command,
  }
}

/** Human label for a discovery source, used by the panel and by tests. */
export const CODEVALANCHE_DESKTOP_CLI_DISCOVERY_SOURCE_LABELS: Readonly<
  Record<CodevalancheDesktopCliDiscoverySource, string>
> = Object.freeze({
  configured_path: "Configured path",
  inherited_path: "Inherited PATH",
  official_location: "Official install location",
  login_shell_path: "Login-shell PATH",
  npm_global_prefix: "npm global prefix",
  bundled_runtime: "Bundled runtime",
  runtime_resolver: "Provider runtime resolver",
})

export const CODEVALANCHE_DESKTOP_CLI_STATE_LABELS: Readonly<
  Record<CodevalancheDesktopCliQualificationState, string>
> = Object.freeze({
  missing: "Missing",
  installed: "Installed",
  unsupported: "Unsupported",
  auth_required: "Auth required",
  ready: "Ready",
  error: "Error",
  blocked: "BLOCKED/NOT RUN",
})

export type CodevalancheDesktopCliQualificationTone = "success" | "warning" | "danger" | "muted"

export const CODEVALANCHE_DESKTOP_CLI_STATE_TONES: Readonly<
  Record<CodevalancheDesktopCliQualificationState, CodevalancheDesktopCliQualificationTone>
> = Object.freeze({
  missing: "muted",
  installed: "success",
  unsupported: "warning",
  auth_required: "warning",
  ready: "success",
  error: "danger",
  blocked: "warning",
})

/**
 * One sentence naming the evidence behind the badge, so the UI never implies a
 * remote health check it did not perform.
 */
export function describeCodevalancheDesktopCliEvidence(
  qualification: CodevalancheDesktopCliQualification,
): string {
  if (qualification.state === "error") {
    return `Proof: none — the check itself failed (${qualification.error ?? "unknown error"}).`
  }
  if (!qualification.executablePath) {
    return `Proof: no executable was found in ${qualification.discoveryTrail.length} searched location(s).`
  }
  const versionPart = qualification.detectedVersion
    ? `version ${qualification.detectedVersion} read from the executable`
    : "no version could be read from the executable"
  return `Proof: executable found on disk, ${versionPart}; ${qualification.readiness.detail}`
}

export const CODEVALANCHE_DESKTOP_CLI_QUALIFICATION_PATH = codevalancheRoutePath("/api/codevalanche-desktop/providers/qualification")

export type CodevalancheDesktopCliQualificationFetch = (
  input: string,
  init?: { method?: string; cache?: RequestCache },
) => Promise<{ ok: boolean; status?: number; json(): Promise<unknown> }>

export type CodevalancheDesktopCliQualificationClientResult = {
  readonly kind?: "refused" | "unavailable" | "invalid"
  readonly ok: boolean
  readonly report: CodevalancheDesktopCliQualificationReport | null
  readonly error: string | null
}

/**
 * Transport helper for the panel. A transport failure returns a typed result
 * instead of throwing, so one dead endpoint never blanks the Settings section.
 */
export async function fetchCodevalancheDesktopCliQualification(
  fetchImpl: CodevalancheDesktopCliQualificationFetch = fetch,
  options: { readonly refresh?: boolean } = {},
): Promise<CodevalancheDesktopCliQualificationClientResult> {
  try {
    const response = await fetchImpl(CODEVALANCHE_DESKTOP_CLI_QUALIFICATION_PATH, {
      method: options.refresh ? "POST" : "GET",
      cache: "no-store",
    })
    if (!options.refresh) {
      const body: unknown = await response.json().catch(() => undefined)
      if (!response.ok) {
        const refusal = qualificationFailure.safeParse(body).data
        const kind = response.status === 405 ? "unavailable"
          : refusal && (response.status === undefined || response.status === qualificationFailed) ? "refused" : "invalid"
        return { ok: false, report: null, kind, error: refusal?.error ?? "cli_qualification_unavailable" }
      }
      const payload = qualificationReply.safeParse(body).data
      const report = payload && (response.status === undefined || response.status === qualificationStatus)
        ? readCodevalancheDesktopCliQualificationReport(payload.report) : null
      if (!report) return { ok: false, report: null, kind: "invalid", error: "cli_qualification_unavailable" }
      return { ok: true, report, error: null }
    }
    // Refresh also accepts older replies without the ok flag.
    const body: unknown = await response.json()
    const refreshed = qualificationReply.pick({ report: true }).safeParse(body).data
    const report = readCodevalancheDesktopCliQualificationReport(refreshed?.report)
    if (!response.ok || !report) {
      return {
        ok: false,
        report: null,
        error: qualificationFailure.pick({ error: true }).safeParse(body).data?.error ?? "cli_qualification_unavailable",
      }
    }
    return { ok: true, report, error: null }
  } catch (error) {
    return {
      ok: false,
      report: null,
      ...(!options.refresh ? { kind: "unavailable" as const } : {}),
      error: error instanceof Error ? error.message : "cli_qualification_fetch_failed",
    }
  }
}

export function readCodevalancheDesktopCliQualificationReport(
  value: unknown,
): CodevalancheDesktopCliQualificationReport | null {
  if (!isPlainRecord(value)
    || (value.schema !== "codevalanche.desktop.cli-qualification@1"
      && value.schema !== "codevalanche.desktop.cli-qualification@2")
    || typeof value.platform !== "string"
    || typeof value.checkedAt !== "string"
    || !Array.isArray(value.clis)) return null
  const legacy = value.schema === "codevalanche.desktop.cli-qualification@1"
  const clis: CodevalancheDesktopCliQualification[] = []
  for (const row of value.clis) {
    if (!isPlainRecord(row) || typeof row.cliId !== "string" || typeof row.label !== "string") return null
    if (!(CODEVALANCHE_DESKTOP_CLI_IDS as readonly unknown[]).includes(row.cliId)) continue
    if (row.runtimeSource !== undefined && row.runtimeSource !== "bundled" && row.runtimeSource !== "active-pack") return null
    if (row.runtimeFallbackReason !== undefined && row.runtimeFallbackReason !== "runtime_pack_verification_failed") return null
    const executablePath = typeof row.executablePath === "string" ? row.executablePath : null
    const detectedVersion = typeof row.detectedVersion === "string" ? row.detectedVersion : null
    const updateRoute = legacy
      ? buildCodevalancheDesktopCliUnavailableUpdateRoute({
        cliId: row.cliId as CodevalancheDesktopCliId,
        executablePath,
        detectedVersion,
        reason: "legacy_unverified",
        detail: "Legacy qualification did not carry canonical update ownership evidence.",
      })
      : verifyCodevalancheDesktopCliUpdateRouteDerivation(row.updateRoute)
        ? row.updateRoute
        : null
    if (!updateRoute) return null
    clis.push({ ...row, executablePath, detectedVersion, updateRoute } as CodevalancheDesktopCliQualification)
  }
  return {
    schema: "codevalanche.desktop.cli-qualification@2",
    platform: value.platform,
    checkedAt: value.checkedAt,
    clis,
  }
}

/**
 * Q53 — ONE answer to "is this CLI signed in", in the payload every Settings
 * surface reads.
 *
 * Measured on 0.2.7811 (25 Sep 2026): Settings ▸ Setup Guide said "Claude Code
 * 2.1.280: not signed in" (it reads the inventory row's `runtime`), while the
 * same row's Installed CLIs badge said "Ready". The qualification reads the
 * saved verification marker on its own, in parallel with the runtime status
 * that runs the live check (`codevalancheDesktopRuntimeInventory.ts`), so one
 * payload could carry both answers. The runtime status is the published
 * verdict — the live check, the saved marker and a run's own refusal (Q53) —
 * so a row whose runtime says "not signed in" is never drawn "Ready".
 *
 * Only a `ready` row is ever changed, and only to `auth_required`, with the
 * runtime's own sentence as the evidence. Nothing is ever promoted.
 */
export function reconcileCodevalancheDesktopCliQualificationWithRuntimeSignIn(
  qualification: CodevalancheDesktopCliQualification,
  runtime: { readonly status: string; readonly message?: string | null } | null,
): CodevalancheDesktopCliQualification {
  if (!runtime || runtime.status !== "not_signed_in" || qualification.state !== "ready") return qualification
  const readiness: CodevalancheDesktopCliReadinessEvidence = {
    kind: "credential_rejected",
    detail: String(runtime.message || "").trim() || `${qualification.label} is not signed in.`,
  }
  const state = deriveCodevalancheDesktopCliQualificationState({
    executablePath: qualification.executablePath,
    compatibility: qualification.compatibility,
    readiness,
    error: qualification.error,
  })
  return {
    ...qualification,
    readiness,
    state,
    remediation: deriveCodevalancheDesktopCliRemediation({
      cliId: qualification.cliId,
      state,
      discoverySource: qualification.discoverySource,
      compatibility: qualification.compatibility,
      readiness,
      error: qualification.error,
    }),
  }
}
