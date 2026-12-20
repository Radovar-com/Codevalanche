/**
 * Codevalanche control-plane credentials must never be inherited by a harness.
 *
 * This is deliberately an exact, reviewable denylist plus the retired update
 * credential family, whose bare contract name must not ship in the product.
 * Intermediate application/credential wrappers still use that contract.
 * N1 final harness processes use codevalancheHarnessEnvironmentPolicy instead;
 * this intermediate environment must never be inherited wholesale by a CLI.
 */

import { CODEVALANCHE_DESKTOP_REMOTE_TEXT_CREDENTIAL_ENV_KEYS } from "./codevalancheDesktopRuntimeCredentialAuthority.ts"
import {
  inheritCodevalancheDesktopProviderCredentialCustody,
  withholdCodevalancheDesktopAppProvidedCredential,
} from "./codevalancheDesktopProviderCredentialProvenance.ts"
import {
  CODEVALANCHE_DESKTOP_ADMISSION_SECRET_ENV,
  CODEVALANCHE_DESKTOP_LAUNCH_TOKEN_ENV,
  CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA_ENV,
  CODEVALANCHE_DESKTOP_USER_DATA_DIR_ENV,
  CODEVALANCHE_SESSION_SECRET_ENV,
} from "./codevalancheDesktopSidecarLaunchEnvironment.ts"
import { claudeOwnerSettingsSetEnv } from "./settings/server/index.ts"
import { createCodevalancheHarnessEnvironment, overlayCodevalancheHarnessEnvironment } from "./codevalancheHarnessEnvironmentPolicy.ts"

/** Undo only the shell's declared runtime overlay, preserving ambient user values. */
export function createCodevalancheDesktopHarnessChildBaseEnv(
  source: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const result = { ...source }
  const sameName = (left: string, right: string) => process.platform === "win32"
    ? left.toUpperCase() === right.toUpperCase() : left === right
  const markerName = Object.keys(result).find((key) => sameName(key, CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA_ENV))
  if (!markerName) return result
  const raw = result[markerName]
  delete result[markerName]
  if (!raw) return result
  try {
    const delta = JSON.parse(raw) as { v?: unknown; added?: unknown; original?: unknown }
    if (delta.v !== 1 || !Array.isArray(delta.added) || !delta.original || typeof delta.original !== "object") return result
    const allowed = new Set(["NODE_ENV", "PORT", "HOSTNAME", "NODEFAULTCURRENTDIRECTORYINEXEPATH"])
    for (const name of delta.added) {
      if (typeof name !== "string" || !allowed.has(name.toUpperCase())) continue
      for (const key of Object.keys(result)) if (sameName(key, name)) delete result[key]
    }
    for (const [name, value] of Object.entries(delta.original)) {
      if (!allowed.has(name.toUpperCase()) || typeof value !== "string") continue
      for (const key of Object.keys(result)) if (sameName(key, name)) delete result[key]
      result[name] = value
    }
  } catch { /* An unknown marker must not erase the user's environment. */ }
  return result
}

/**
 * N1: the environment a Claude Code run child is spawned with. NO_PROXY's case
 * aliases are merged into one name BEFORE the final policy, which on Windows
 * keeps a single spelling, so the person's exclusions survive.
 */
export function createCodevalancheDesktopClaudeRunFinalEnv(env: Record<string, string | undefined>, options: { localLoopback: boolean }): Record<string, string> {
  let childEnv = createCodevalancheDesktopHarnessChildBaseEnv(env)
  if (options.localLoopback) childEnv = withCodevalancheLocalLoopbackNoProxy(childEnv)
  return createCodevalancheHarnessEnvironment({ harness: "claude-code", source: childEnv, credentialKeys: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"] })
}

export function withCodevalancheLocalLoopbackNoProxy(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const result = { ...env }
  const keys = Object.keys(result).filter((key) => key.toUpperCase() === "NO_PROXY")
  const names = new Set(keys.flatMap((key) => (result[key] || "").split(",").map((value) => value.trim()).filter(Boolean)))
  for (const name of ["127.0.0.1", "localhost", "::1"]) names.add(name)
  for (const key of keys) delete result[key]
  result.NO_PROXY = [...names].join(",")
  if (process.platform !== "win32" && keys.includes("no_proxy")) result.no_proxy = result.NO_PROXY
  return result
}

export const CODEVALANCHE_DESKTOP_CHILD_ENV_SECRET_DENYLIST = [
  // Lot F — F3 (audit A1): the key the shell mints at every launch
  // (`desktop/src-tauri/src/sidecar.rs`, `build_sidecar_environment`) for the
  // usage ledger's request-shape digests (`lib/ai-usage/recorderEventBuilder.ts`).
  // Only the sidecar computes them; a child holding the key could forge or link
  // them. Pinned from the Rust source by
  // tests/codevalanche-desktop-sidecar-secret-child-env-parity.test.mts.
  "AI_USAGE_DIGEST_SECRET",
  // Lot G — G3 (SEC-04): credentials the product itself reads (the account
  // service, the entitlements provider, the insights store, the update feed)
  // that no shell injects, so the sidecar-parity list never saw them; set in
  // dev or by an operator, every child inherited them. Pinned from the
  // product's own source by
  // tests/codevalanche-desktop-sidecar-secret-child-env-parity.test.mts.
  "CODEVALANCHE_ACCOUNTS_ADMIN_TOKEN",
  "CODEVALANCHE_ACCOUNTS_SERVICE_CLIENT_SECRET",
  "CODEVALANCHE_DATABASE_URL",
  "CODEVALANCHE_DESKTOP_UPDATE_FEED_AUTHORIZATION",
  "CODEVALANCHE_ENTITLEMENTS_API_TOKEN",
  "CODEVALANCHE_INSIGHTS_DATABASE_URL",
  "CODEVALANCHE_AGENT_EVENT_LOG_AUDIT_KEY_PATH",
  "CODEVALANCHE_AGENT_TOOL_REVIEW_SECRET",
  "CODEVALANCHE_AUDIT_SIEM_TOKEN",
  CODEVALANCHE_DESKTOP_ADMISSION_SECRET_ENV,
  "CODEVALANCHE_DESKTOP_AGENT_SESSION_TOKEN",
  "CODEVALANCHE_DESKTOP_EXTERNAL_AGENT_SMOKE_LAUNCH_TOKEN",
  "CODEVALANCHE_DESKTOP_EXTERNAL_AGENT_SMOKE_SECRET",
  "CODEVALANCHE_DESKTOP_INSTALL_SMOKE_LAUNCH_TOKEN",
  "CODEVALANCHE_DESKTOP_INSTALL_SMOKE_SECRET",
  CODEVALANCHE_DESKTOP_LAUNCH_TOKEN_ENV,
  "CODEVALANCHE_DESKTOP_LOCAL_AI_SMOKE_LAUNCH_TOKEN",
  "CODEVALANCHE_DESKTOP_LOCAL_AI_SMOKE_SECRET",
  "CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_EPOCH",
  "CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_PATH",
  "CODEVALANCHE_DESKTOP_SMOKE_LAUNCH_TOKEN",
  "CODEVALANCHE_DESKTOP_SMOKE_SECRET",
  "CODEVALANCHE_ENGINE_TOKEN",
  "CODEVALANCHE_ENTERPRISE_AUTH_HEADER_SECRET",
  "CODEVALANCHE_EXTERNAL_AGENT_MCP_SECRET",
  "CODEVALANCHE_GITHUB_TOKEN",
  "CODEVALANCHE_LOCAL_ENGINE_API_KEY",
  "CODEVALANCHE_LOCAL_ENGINE_INSTALL_CONFIRMATION_TOKEN",
  "CODEVALANCHE_LOCAL_ENGINE_UNINSTALL_CONFIRMATION_TOKEN",
  "CODEVALANCHE_LOCAL_MODEL_DOWNLOAD_CONFIRMATION_TOKEN",
  "CODEVALANCHE_LOCAL_MODEL_REMOVE_CONFIRMATION_TOKEN",
  "CODEVALANCHE_MCP_PAIRING_SECRET",
  "CODEVALANCHE_MCP_TOKEN",
  "CODEVALANCHE_MOBILE_RELAY_AUTH_TOKEN",
  "CODEVALANCHE_PACK_SIGNING_PRIVATE_KEY",
  "CODEVALANCHE_REFRESH_TOKEN",
  CODEVALANCHE_SESSION_SECRET_ENV,
  "CODEVALANCHE_SIGNING_KEY",
  // The local speech engine's base URL carries its per-launch access key.
  "CODEVALANCHE_VOICE_LOCAL_ENDPOINT",
  "CODEVALANCHE_VOICE_LOCAL_TOKEN",
  "CODEVALANCHE_VOICE_MODEL_DOWNLOAD_CONFIRMATION_TOKEN",
  "CODEVALANCHE_VOICE_MODEL_REMOVE_CONFIRMATION_TOKEN",
] as const

const CODEVALANCHE_DESKTOP_CHILD_ENV_SECRET_DENYLIST_NORMALIZED = new Set<string>(
  CODEVALANCHE_DESKTOP_CHILD_ENV_SECRET_DENYLIST.map((key) => key.toUpperCase()),
)

/**
 * Publish/update credentials under either prefix. The the reference system still
 * carries the pre-rename `CREATOR_DESKTOP_UPDATE_TOKEN` (a GitHub PAT) in the
 * user environment; on 2026-09-03 an agent running INSIDE the app read it from
 * its own environment and reported it, because only the new prefix was
 * stripped. Both prefixes are Codevalanche's own and stay out.
 *
 * Owner law (20 Oct 2026, "let the agents see my variables from the terminal"):
 * the person's own `GH_TOKEN` / `GITHUB_TOKEN` are theirs, exactly as their
 * terminal has them, so `git push` and `gh` work from an agent. Only
 * Codevalanche's own update credentials are withheld here.
 */
export function isCodevalancheDesktopUpdateCredentialKey(key: string): boolean {
  const normalized = key.toUpperCase()
  const updatePrefixed = normalized.startsWith("CODEVALANCHE_DESKTOP_UPDATE") || normalized.startsWith("CREATOR_DESKTOP_UPDATE")
  // Lot G — G3 (SEC-04): `_AUTHORIZATION` too — the feed's authorization
  // header (`…_UPDATE_FEED_AUTHORIZATION`), under either prefix.
  return updatePrefixed && (normalized.endsWith("_TOKEN") || normalized.endsWith("_PAT") || normalized.endsWith("_SECRET") || normalized.endsWith("_AUTHORIZATION"))
}

/**
 * The same environment minus every provider API key Codevalanche loaded into
 * the sidecar from its OWN store.
 *
 * Used by the BYOK gateway route, whose child is pointed at a THIRD PARTY's
 * endpoint and is handed exactly one credential the app holds — the vendor's
 * own — not also the other keys saved in Settings > AI Providers. The keys are
 * named by the same table the runtime credential authority uses, so a provider
 * added there is covered here without a second edit.
 *
 * Owner law (20 Oct 2026, "let the agents see my variables from the terminal"):
 * only the APP's keys are withheld. Which ones are the app's is read from the
 * shell's runtime delta (R05 provenance) in `provenance` — the environment that
 * still carries it — and a key the person exported themselves passes through,
 * as it does in their terminal; one the app overwrote comes back exactly.
 *
 * Native children may retain explicitly selected provider keys. Intermediate
 * wrappers still need the original credentials to resolve the selected route;
 * apply this at the native child boundary, after that resolution.
 */
export function stripCodevalancheDesktopLoadedProviderApiKeys(
  env: Record<string, string | undefined>,
  allowedProviderKeys: readonly string[] = [],
  provenance: Record<string, string | undefined> = env,
): Record<string, string | undefined> {
  const stripped: Record<string, string | undefined> = { ...env }
  const allowed = new Set(allowedProviderKeys.map(key => key.toUpperCase()))
  for (const key of Object.values(CODEVALANCHE_DESKTOP_REMOTE_TEXT_CREDENTIAL_ENV_KEYS)) {
    if (allowed.has(key.toUpperCase())) continue
    withholdCodevalancheDesktopAppProvidedCredential(provenance, stripped as Record<string, string>, key)
  }
  return inheritCodevalancheDesktopProviderCredentialCustody(env, stripped)
}

/** Normal parent/CLI environment minus only reviewed Codevalanche-internal secrets. */
export function createSafeCodevalancheDesktopOsEnv(
  env: Record<string, string | undefined>,
): Record<string, string> {
  const safeEnv: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string") continue
    const normalizedKey = key.toUpperCase()
    if (CODEVALANCHE_DESKTOP_CHILD_ENV_SECRET_DENYLIST_NORMALIZED.has(normalizedKey)) continue
    if (isCodevalancheDesktopUpdateCredentialKey(normalizedKey)) continue
    safeEnv[key] = value
  }
  return safeEnv
}

/**
 * Runtime provider/tool wrappers additionally receive the two locators needed
 * to resolve credentials without exposing their values to the harness child.
 */
export function createSafeCodevalancheDesktopExecutionEnv(
  env: Record<string, string | undefined>,
): Record<string, string> {
  const safeEnv = createSafeCodevalancheDesktopOsEnv(env)
  copyExplicitCodevalancheDesktopEnvKeys(safeEnv, env, [
    "ELECTRON_RUN_AS_NODE",
    "CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_PATH",
    "CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_EPOCH",
  ])
  return safeEnv
}

/** The official Codex CLI receives the native parent environment only. */
export function createSafeCodevalancheDesktopCodexCliExecutionEnv(
  env: Record<string, string | undefined>,
): Record<string, string> {
  return inheritCodevalancheDesktopProviderCredentialCustody(env, createSafeCodevalancheDesktopOsEnv(env))
}

/**
 * The environment a Codex run child is spawned with, once its route is known.
 *   - Other vendors' loaded keys are stripped; a gateway keeps its own vendor
 *     key, a subscription the native OpenAI environment.
 *   - R05 / H-L5-01 (owner decision: the subscription and the app's key are
 *     separate): the SUBSCRIPTION child never receives an `OPENAI_API_KEY` the
 *     app saved; the user's own exported key, if the app overwrote one, comes
 *     back exactly. `credentialSource` is the provider environment that still
 *     carries the shell's delta and its custody.
 *   - MCP server credentials use a private per-server channel, never the
 *     environment inherited by agent commands. Legacy direct merges refuse.
 */
export function createCodevalancheDesktopCodexRunChildEnv(input: {
  credentialSource: Record<string, string | undefined>
  runEnv: Record<string, string | undefined>
  route: "subscription" | "gateway" | "other"
  gatewayCredentialEnvKey?: string
  serverSecretEnv?: Readonly<Record<string, string>>
  /** Explicit selected local/gateway credential overlay, never ambient state. */
  localCredentialEnv?: Readonly<Record<string, string>>
}): Record<string, string> {
  const kept = input.route === "gateway" && input.gatewayCredentialEnvKey ? [input.gatewayCredentialEnvKey]
    : input.route === "subscription" ? ["OPENAI_API_KEY"] : []
  // runEnv no longer carries the shell delta; the app's keys are read from the
  // credential source that does.
  const childEnv = stripCodevalancheDesktopLoadedProviderApiKeys(input.runEnv, kept, input.credentialSource) as Record<string, string>
  if (input.route === "subscription") withholdCodevalancheDesktopAppProvidedCredential(input.credentialSource, childEnv, "OPENAI_API_KEY")
  if (Object.keys(input.serverSecretEnv ?? {}).length > 0) throw new Error("codex_mcp_private_credential_channel_required")
  const explicit = input.localCredentialEnv ?? {}
  return createCodevalancheHarnessEnvironment({ harness: "codex", source: overlayCodevalancheHarnessEnvironment(childEnv, explicit), credentialKeys: [...kept, ...Object.keys(explicit)] })
}

/** OpenAI BYOK uses the same native CLI environment contract. */
export function createSafeCodevalancheDesktopOpenAiCodexCliExecutionEnv(
  env: Record<string, string | undefined>,
): Record<string, string> {
  return createSafeCodevalancheDesktopExecutionEnv(env)
}

/**
 * The official Gemini CLI owns its own credential store under `~/.gemini` and
 * inherits the normal CLI environment, with Codevalanche control-plane secrets
 * removed above. Nothing Codevalanche-specific is ADDED: this harness needs no
 * metadata path from us, and adding one would be Codevalanche configuring a
 * harness that configures itself.
 */
export function createSafeCodevalancheDesktopGeminiCliExecutionEnv(
  env: Record<string, string | undefined>,
): Record<string, string> {
  return createSafeCodevalancheDesktopOsEnv(env)
}

/**
 * Claude CLI runtime wrappers add only their required Codevalanche metadata paths;
 * the underlying CLI still receives the normal inherited environment. The copy
 * keeps the sidecar's private record of the user's original provider keys
 * (R05), so the subscription child can hand back a key the user exported.
 */
export function createSafeCodevalancheDesktopClaudeCliExecutionEnv(
  env: Record<string, string | undefined>,
): Record<string, string> {
  const safeEnv = createSafeCodevalancheDesktopExecutionEnv(env)
  copyExplicitCodevalancheDesktopEnvKeys(safeEnv, env, [
    "CLAUDE_CONFIG_DIR",
    "CODEVALANCHE_DESKTOP_CLAUDE_VERIFICATION_PATH",
    CODEVALANCHE_DESKTOP_USER_DATA_DIR_ENV,
    "CODEVALANCHE_DESKTOP_CLAUDE_THREADS_PATH",
  ])
  return inheritCodevalancheDesktopProviderCredentialCustody(env, safeEnv)
}

/** Anthropic BYOK keeps the normal CLI environment and selected metadata paths. */
export function createSafeCodevalancheDesktopAnthropicClaudeCliExecutionEnv(
  env: Record<string, string | undefined>,
): Record<string, string> {
  const safeEnv = createSafeCodevalancheDesktopExecutionEnv(env)
  copyExplicitCodevalancheDesktopEnvKeys(safeEnv, env, [
    "ANTHROPIC_API_KEY",
    CODEVALANCHE_DESKTOP_USER_DATA_DIR_ENV,
    "CODEVALANCHE_DESKTOP_CLAUDE_THREADS_PATH",
  ])
  return safeEnv
}

/**
 * The official Claude child owns its credential store and inherits the normal
 * CLI environment, with Codevalanche control-plane credentials removed above.
 *
 * R05 / H-L5-01 (owner decision): this is the SUBSCRIPTION child, so an
 * `ANTHROPIC_API_KEY` the app saved (declared in the shell's runtime delta, at
 * boot or by a reload) is withheld, and the user's own exported key, if the
 * app overwrote one, is handed back exactly. A key the user exported and the
 * app never touched passes through, as it does when `claude` runs natively.
 */
export function createSafeCodevalancheDesktopClaudeCliChildEnv(
  env: Record<string, string | undefined>,
  options: ClaudeChildEnvOptions = {},
): Record<string, string> {
  const safeEnv = createSafeCodevalancheDesktopOsEnv(createCodevalancheDesktopHarnessChildBaseEnv(stripCodevalancheDesktopLoadedProviderApiKeys(env, ["ANTHROPIC_API_KEY"])))
  withholdCodevalancheDesktopAppProvidedCredential(env, safeEnv, "ANTHROPIC_API_KEY")
  copyExplicitCodevalancheDesktopEnvKeys(safeEnv, env, ["CLAUDE_CONFIG_DIR"])
  keepClaudeMcpToolCallsOnTheUsersClock(safeEnv, options)
  return createCodevalancheHarnessEnvironment({ harness: "claude-code", source: safeEnv, credentialKeys: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"] })
}

export function createSafeCodevalancheDesktopAnthropicClaudeCliChildEnv(
  env: Record<string, string | undefined>,
  options: ClaudeChildEnvOptions = {},
): Record<string, string> {
  const safeEnv = createSafeCodevalancheDesktopOsEnv(createCodevalancheDesktopHarnessChildBaseEnv(stripCodevalancheDesktopLoadedProviderApiKeys(env, ["ANTHROPIC_API_KEY"])))
  copyExplicitCodevalancheDesktopEnvKeys(safeEnv, env, ["ANTHROPIC_API_KEY"])
  keepClaudeMcpToolCallsOnTheUsersClock(safeEnv, options)
  return createCodevalancheHarnessEnvironment({ harness: "claude-code", source: safeEnv, credentialKeys: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"] })
}

/** The run's working directory, where Claude Code reads its project settings. */
type ClaudeChildEnvOptions = { workspaceRoot?: string | null }

/**
 * Codevalanche's permission prompt, browser and computer-use tools reach the
 * Claude child as MCP tools, and Claude Code bounds an MCP tool call with
 * `MCP_TOOL_TIMEOUT` (milliseconds). An approval or a question is answered
 * on the user's clock, exactly as Claude Code's own interactive prompt waits,
 * so the bound is pushed out of the way -- but only as a DEFAULT (#64, owner
 * law "100% natural"): the variable bounds the owner's own MCP servers too,
 * so a value the owner exported (in any spelling Windows treats as that name)
 * or wrote in Claude Code's own settings is left for Claude Code to apply.
 *
 * UPF 1.5 (15 Oct 2026): the bound is ONE DAY, not 30 days. A question or an
 * approval nobody answers in a day is not coming; 30 days kept a hung MCP
 * call (a stuck server, a tool that never returns) holding the run, its
 * harness process and its slot for a month. A day still covers a person away
 * overnight; past it Claude Code ends the call with its own timeout error and
 * the run reports it. The owner's own value still wins, as above.
 */
export const CODEVALANCHE_CLAUDE_MCP_TOOL_TIMEOUT_MS = 24 * 60 * 60 * 1000
function keepClaudeMcpToolCallsOnTheUsersClock(safeEnv: Record<string, string>, options: ClaudeChildEnvOptions): void {
  if (Object.keys(safeEnv).some((key) => key.toUpperCase() === "MCP_TOOL_TIMEOUT")) return
  if (claudeOwnerSettingsSetEnv("MCP_TOOL_TIMEOUT", { env: safeEnv, workspaceRoot: options.workspaceRoot })) return
  safeEnv.MCP_TOOL_TIMEOUT = String(CODEVALANCHE_CLAUDE_MCP_TOOL_TIMEOUT_MS)
}

export function copyExplicitCodevalancheDesktopEnvKeys(
  target: Record<string, string>,
  source: Record<string, string | undefined>,
  keys: readonly string[],
): void {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === "string" && value.length > 0) target[key] = value
  }
}
