import path from "node:path"
import { createCodevalancheHarnessEnvironment, overlayCodevalancheHarnessEnvironment } from "./codevalancheHarnessEnvironmentPolicy.ts"
import { bindCodevalancheConnectionRunEnvironment, canBeginCodevalancheConnectionRun, inheritCodevalancheConnectionRunEnvironment } from "./codevalancheConnectionsRunCredentials.ts"
import { CODEVALANCHE_DESKTOP_SECRET_PROVIDERS } from "./codevalancheDesktopSecretsClient.ts"
import type { CodevalancheConnectionCredentialProviderId } from "../ai/codevalancheConnectionsContracts.ts"
import type { CodevalancheConnectionsRuntimeAuthority } from "./codevalancheConnectionsRuntimeBindings.ts"
import { CODEVALANCHE_ACP_API_KEY_PROVIDERS } from "./codevalancheAcpAuthPolicy.ts"

const FORBIDDEN = new Set(["ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_CONFIG_DIR", "GEMINI_CLI_HOME", "GOOGLE_APPLICATION_CREDENTIALS", "ANTIGRAVITY_CONFIG_DIR"])
const PROFILE = new Set(["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "TEMP", "TMP"])
/** Provider keys and vendor settings no third-party agent inherits from the person's own environment (dedicated and generic). */
const AGENT_AUTHENTICATION = new Set([
  ...CODEVALANCHE_DESKTOP_SECRET_PROVIDERS.map(row => row.envVar.toUpperCase()),
  "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS",
  "CURSOR_API_KEY", "CURSOR_AUTH_TOKEN", "AGENT_CLI_CREDENTIAL_STORE", "MODEL_API_KEY", "KIMI_API_KEY", "GROK_API_KEY",
  "OPENAI_BASE_URL", "ANTHROPIC_BASE_URL", "GEMINI_BASE_URL", "GOOGLE_GEMINI_BASE_URL",
])
const vendorSetting = /^(?:CURSOR_|GROK_|PI_|MUSE_|KIMI_|OPENCODE_|ANTIGRAVITY_|AGENT_CLI_CREDENTIAL_STORE$|NODE_COMPILE_CACHE$)/u
export function isCodevalancheAcpAgentAuthenticationName(name: string): boolean {
  const upper = name.toUpperCase()
  return AGENT_AUTHENTICATION.has(upper) || vendorSetting.test(upper)
}
/** Generic catalog agents are unaudited third-party programs: they also lose the person's other credentials. */
const PERSONAL_CREDENTIALS = new Set(["GITHUB_TOKEN", "GH_TOKEN", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN",
  "GOOGLE_APPLICATION_CREDENTIALS", "HF_TOKEN", "NPM_TOKEN", "CREATOR_DESKTOP_UPDATE_TOKEN"])
const credentialShaped = /(?:_API_KEY|_TOKEN|_SECRET|_PASSWORD)$/iu
const azureSecret = /^AZURE_\w*(?:SECRET|KEY|TOKEN|PASSWORD|CONNECTION_STRING|CERTIFICATE)/u
function isPersonalCredentialName(upper: string): boolean {
  return PERSONAL_CREDENTIALS.has(upper) || credentialShaped.test(upper) || azureSecret.test(upper)
}
const ownName = (name: string) => /^(?:CODEVALANCHE_|CREATOR_|AI_USAGE_|NEXT_PUBLIC_CODEVALANCHE_|NODE_OPTIONS$|NODE_REPL_EXTERNAL_MODULE$|ELECTRON_RUN_AS_NODE$)/u.test(name)

export function codevalancheAcpCredentialBindingAvailable(binding: { credentialConnectionId: string | null; credentialProviderId?: CodevalancheConnectionCredentialProviderId }, authority?: CodevalancheConnectionsRuntimeAuthority): boolean {
  return binding.credentialConnectionId === null || Boolean(binding.credentialProviderId
    && (CODEVALANCHE_ACP_API_KEY_PROVIDERS as readonly string[]).includes(binding.credentialProviderId) && canBeginCodevalancheConnectionRun({
    connectionId: binding.credentialConnectionId, providerId: binding.credentialProviderId, authority, env: {},
  }))
}

/** K5 policy for the generic transport; audited per-agent rules may withhold additional names. */
export function createCodevalancheAcpEnvironment(input: {
  source: Readonly<Record<string, string | undefined>>; home: string
  overrides?: Readonly<Record<string, string>>; forbiddenNames?: readonly string[]; platform?: NodeJS.Platform
  credential?: { connectionId: string; providerId: CodevalancheConnectionCredentialProviderId }; authority?: CodevalancheConnectionsRuntimeAuthority
  /** Audited dedicated profiles keep the person's ordinary tool credentials; generic catalog agents never do. */
  personalCredentials?: "withhold" | "inherit"
}): Record<string, string> {
  if (!path.isAbsolute(input.home)) throw new Error("acp_managed_home_required")
  const platform = input.platform ?? process.platform
  const forbidden = new Set([...FORBIDDEN, ...(input.forbiddenNames ?? []).map(name => name.toUpperCase())])
  for (const [name, value] of Object.entries(input.overrides ?? {})) {
    const upper = name.toUpperCase()
    if (forbidden.has(upper) || PROFILE.has(upper) || ownName(upper) || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)
      || typeof value !== "string" || value.includes("\0")) throw new Error("acp_environment_override_forbidden")
  }
  let boundSource = input.source, credentialKeys: string[] = []
  if (input.credential) {
    if (!(CODEVALANCHE_ACP_API_KEY_PROVIDERS as readonly string[]).includes(input.credential.providerId)) throw new Error("acp_key_binding_unqualified")
    const bound = bindCodevalancheConnectionRunEnvironment({ ...input.credential, authority: input.authority, env: { ...input.source } })
    if (!bound.lease) throw new Error("acp_key_binding_unqualified")
    boundSource = bound.env
    credentialKeys = CODEVALANCHE_DESKTOP_SECRET_PROVIDERS.filter(row => row.providerId === input.credential!.providerId).map(row => row.envVar)
  }
  const source = createCodevalancheHarnessEnvironment({ harness: "acp", source: boundSource, credentialKeys, platform })
  const bound = new Set(credentialKeys.map(name => name.toUpperCase()))
  for (const name of Object.keys(source)) {
    const upper = name.toUpperCase()
    if (forbidden.has(upper) || (!bound.has(upper) && (isCodevalancheAcpAgentAuthenticationName(upper)
      || (input.personalCredentials !== "inherit" && isPersonalCredentialName(upper))))) delete source[name]
  }
  const profile = { HOME: input.home, USERPROFILE: input.home,
    APPDATA: path.join(input.home, "appdata"), LOCALAPPDATA: path.join(input.home, "localappdata"),
    XDG_CONFIG_HOME: path.join(input.home, "config"), XDG_DATA_HOME: path.join(input.home, "data"),
    XDG_CACHE_HOME: path.join(input.home, "cache"), XDG_STATE_HOME: path.join(input.home, "state"),
    TEMP: path.join(input.home, "tmp"), TMP: path.join(input.home, "tmp") }
  const result = overlayCodevalancheHarnessEnvironment(overlayCodevalancheHarnessEnvironment(source, input.overrides ?? {}, platform), profile, platform) as Record<string, string>
  return inheritCodevalancheConnectionRunEnvironment(boundSource, result)
}
