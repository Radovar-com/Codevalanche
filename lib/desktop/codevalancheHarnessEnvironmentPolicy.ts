/** N1: replacement environment at the selected harness's FINAL process boundary.
 * Owner law (20 Oct 2026, "let the agents see my variables from the terminal";
 * #31 "agents with no barriers, 100% natural"): an agent gets the person's own
 * environment exactly as their terminal has it — GITHUB_TOKEN, NPM_TOKEN, AWS_*,
 * DATABASE_URL, their own provider keys, any custom variable. Only what
 * Codevalanche itself injects or holds is withheld, by its exact name or by the
 * app's own prefixes, never because a user variable's name looks secret.
 * Connector/MCP secrets never live in this environment: they travel through
 * the private MCP channel (codevalancheHarnessMcpPrivateLaunch.ts).
 */
import { CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA_ENV } from "./codevalancheDesktopSidecarLaunchEnvironment.ts"
import { withholdCodevalancheDesktopAppProvidedCredential } from "./codevalancheDesktopProviderCredentialProvenance.ts"

export type CodevalancheEnvironmentHarness = "codex" | "claude-code" | "gemini-cli" | "kimi-cli" | "zcode" | "deepseek-harness" | "acp"

// Codevalanche's own namespaces: everything the shell (sidecar.rs) and the app
// set (the shell delta marker included), the pre-rename CREATOR_ family (the
// update token among them), the usage ledger's AI_USAGE_* (the shell mints
// AI_USAGE_DIGEST_SECRET per launch) and the app's NEXT_PUBLIC_CODEVALANCHE_*.
const APP_PREFIX = /^(?:CODEVALANCHE_|CREATOR_|AI_USAGE_|NEXT_PUBLIC_CODEVALANCHE_)/u
// The sidecar's own Next/Turbopack runtime (the standalone server writes
// __NEXT_PRIVATE_STANDALONE_CONFIG into its process); the same shape as
// isHostNextRuntimeEnvKey in workspaceCommandRunner.ts. Left in place they
// would point the person's own Next project at Codevalanche's build.
const SIDECAR_RUNTIME_PREFIX = /^(?:NEXT_PRIVATE_|__NEXT)/u
const SIDECAR_RUNTIME = new Set(["NEXT_RUNTIME", "TURBOPACK", "TURBOPACK_ROOT"])
// Names the shell never forwards from the person to the sidecar (FORBIDDEN_ENV
// in sidecar.rs), so a value here was put there by Codevalanche, not by them.
const SHELL_REFUSED = new Set(["NODE_OPTIONS", "NODE_REPL_EXTERNAL_MODULE", "ELECTRON_RUN_AS_NODE"])
// The messaging token a parent Claude Code session hands its own children.
const INHERITED_MESSAGING = "CLAUDE_CODE_MESSAGING_TOKEN"
// The user's own runtime values (#64). The sidecar's injected ones are undone by
// createCodevalancheDesktopHarnessChildBaseEnv, which also deletes the shell delta
// marker; while the marker is still present the values may be the sidecar's, so
// they are kept only once it is gone.
const USER_RUNTIME = new Set(["NODE_ENV", "PORT", "HOSTNAME"])
// The values Codevalanche itself generates for ONE Codex run against its local
// engine: the per-run engine grant (`env_key`) and the managed headers the
// generated config names through `env_http_headers`. Exact names, kept only
// when the launch selected them, never matched by prefix.
const APP_GENERATED_CODEX = new Set([
  "CODEVALANCHE_LOCAL_ENGINE_API_KEY", "CODEVALANCHE_LOCAL_ENGINE_CACHE_AFFINITY",
  "CODEVALANCHE_LOCAL_INSTANCE_BINDING", "CODEVALANCHE_LOCAL_RUN_ID",
])
// Provider keys a launch may select. A key from Codevalanche's own store sits in
// the sidecar under the name a person would export (every name of the runtime
// credential table is here), and the shell delta declares it the app's; it
// reaches a child only when the launch selected it.
const PROVIDER_CREDENTIALS = new Set([
  "OPENAI_API_KEY", "CODEX_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS",
  "DEEPSEEK_API_KEY", "XAI_API_KEY", "GROK_API_KEY", "ZAI_API_KEY", "MOONSHOT_API_KEY", "META_API_KEY", "CODEX_LOCAL_API_KEY", "DSH_MODEL_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
])

function isCodevalancheOwnName(name: string): boolean {
  return APP_PREFIX.test(name) || SIDECAR_RUNTIME_PREFIX.test(name) || SIDECAR_RUNTIME.has(name)
    || SHELL_REFUSED.has(name) || name === INHERITED_MESSAGING
}

export function createCodevalancheHarnessEnvironment(input: {
  harness: CodevalancheEnvironmentHarness
  source: Readonly<Record<string, string | undefined>>
  credentialKeys?: readonly string[]
  platform?: NodeJS.Platform
}): Record<string, string> {
  const platform = input.platform ?? process.platform
  const credentials = new Set((input.credentialKeys ?? []).map(key => key.toUpperCase())
    .filter(key => PROVIDER_CREDENTIALS.has(key) || (input.harness === "codex" && APP_GENERATED_CODEX.has(key))))
  const result: Record<string, string> = {}, seen = new Map<string, string>()
  const shellDeltaPending = Object.keys(input.source).some(key => key.toUpperCase() === CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA_ENV)
  for (const [key, value] of Object.entries(input.source)) {
    if (typeof value !== "string") continue
    const name = key.toUpperCase()
    if (isCodevalancheOwnName(name) && !credentials.has(name)) continue
    if (shellDeltaPending && USER_RUNTIME.has(name)) continue
    if (platform === "win32") {
      // Windows names are case-insensitive. Among case aliases the canonical
      // UPPERCASE spelling wins: it is the spelling every value the app selects
      // uses, and the one a Node spawn on Windows hands the child. Otherwise the
      // first alias is kept.
      const kept = seen.get(name)
      if (kept !== undefined) {
        if (kept === name || key !== name) continue
        delete result[kept]
      }
    }
    result[key] = value
    seen.set(name, key)
  }
  // A key the shell or a reload put in from Codevalanche's own store (declared
  // in the delta, while it is still present) is the app's, not the person's:
  // it stays out unless this launch selected it, and the person's own value,
  // if the app overwrote one, comes back exactly. Undeclared keys are theirs.
  for (const name of PROVIDER_CREDENTIALS) {
    if (!credentials.has(name)) withholdCodevalancheDesktopAppProvidedCredential(input.source, result, name)
  }
  return result
}

/** N1: lays a trusted, explicitly selected overlay over a base environment on a
 * fresh clone. Windows environment names are case-insensitive, so a base entry
 * that is only a case alias of an overlay name is dropped and the overlay wins;
 * elsewhere names are distinct and only the exact name is replaced. Inputs are
 * never mutated. */
export function overlayCodevalancheHarnessEnvironment(
  base: Readonly<Record<string, string | undefined>>,
  overlay: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): Record<string, string | undefined> {
  const overlayNames = new Set(Object.keys(overlay).map(key => platform === "win32" ? key.toUpperCase() : key))
  const result: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(base)) {
    if (overlayNames.has(platform === "win32" ? key.toUpperCase() : key)) continue
    result[key] = value
  }
  for (const [key, value] of Object.entries(overlay)) result[key] = value
  return result
}
