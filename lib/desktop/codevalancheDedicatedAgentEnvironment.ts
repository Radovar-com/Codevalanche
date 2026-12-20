import path from "node:path"
import type { CodevalancheConnectionCredentialProviderId } from "../ai/codevalancheConnectionsContracts.ts"
import { createCodevalancheAcpEnvironment, codevalancheAcpCredentialBindingAvailable, isCodevalancheAcpAgentAuthenticationName } from "./codevalancheAcpEnvironment.ts"
import { CODEVALANCHE_ACP_API_KEY_PROVIDERS } from "./codevalancheAcpAuthPolicy.ts"
import { inheritCodevalancheConnectionRunEnvironment } from "./codevalancheConnectionsRunCredentials.ts"
import { overlayCodevalancheHarnessEnvironment } from "./codevalancheHarnessEnvironmentPolicy.ts"
import type { CodevalancheConnectionsRuntimeAuthority } from "./codevalancheConnectionsRuntimeBindings.ts"

const keyProviders: Readonly<Record<string, readonly CodevalancheConnectionCredentialProviderId[]>> = {
  cursor: [], "grok-build": ["grok"], pi: CODEVALANCHE_ACP_API_KEY_PROVIDERS, muse: ["meta"], "kimi-code": ["moonshot"], antigravity: [],
  opencode: CODEVALANCHE_ACP_API_KEY_PROVIDERS,
}
const nativeProviderIds: Readonly<Record<string, string>> = { anthropic: "anthropic", openai: "openai", gemini: "google", deepseek: "deepseek", grok: "xai", zai: "zai", moonshot: "moonshotai", meta: "meta" }
export function codevalancheDedicatedNativeProviderId(providerId: CodevalancheConnectionCredentialProviderId): string | null { return nativeProviderIds[providerId] ?? null }
/** Dedicated profile settings, not a protocol or execution qualification. Keys remain in their existing native owner. */
export function createCodevalancheDedicatedAgentEnvironment(input: {
  agentId: string; home: string; source: Readonly<Record<string, string | undefined>>
  credential?: { connectionId: string; providerId: CodevalancheConnectionCredentialProviderId }
  authority?: CodevalancheConnectionsRuntimeAuthority
  nativeProviderId?: string
}): Record<string, string> {
  if (!Object.hasOwn(keyProviders, input.agentId)) throw new Error("dedicated_agent_not_qualified")
  if (input.credential && !keyProviders[input.agentId]!.includes(input.credential.providerId)) throw new Error("dedicated_agent_key_provider_forbidden")
  if (input.agentId === "opencode" && (!input.nativeProviderId || (input.credential
    ? input.nativeProviderId !== codevalancheDedicatedNativeProviderId(input.credential.providerId)
    : !["openai", "github-copilot"].includes(input.nativeProviderId)))) throw new Error("dedicated_agent_provider_binding_changed")
  if (input.credential && !codevalancheAcpCredentialBindingAvailable({ credentialConnectionId: input.credential.connectionId,
    credentialProviderId: input.credential.providerId }, input.authority)) throw new Error("acp_key_binding_unqualified")
  const source: Record<string, string> = {}
  for (const [name, value] of Object.entries(input.source)) if (typeof value === "string" && !isCodevalancheAcpAgentAuthenticationName(name)) source[name] = value
  const env = createCodevalancheAcpEnvironment({ source, home: input.home, credential: input.credential, authority: input.authority, personalCredentials: "inherit" })
  const settings: Record<string, string> = { NODE_COMPILE_CACHE: path.join(input.home, "node-compile-cache") }
  switch (input.agentId) {
    case "cursor":
      // Cursor's Windows file credentials use APPDATA/Cursor; CURSOR_CONFIG_DIR alone is insufficient.
      Object.assign(settings, { CURSOR_CONFIG_DIR: path.join(input.home, "cursor-config"), CURSOR_DATA_DIR: path.join(input.home, "cursor-data"), AGENT_CLI_CREDENTIAL_STORE: "file" })
      break
    case "grok-build":
      Object.assign(settings, { GROK_HOME: path.join(input.home, "grok"), GROK_LOG_FILE: path.join(input.home, "grok", "agent.log"), GROK_DISABLE_AUTOUPDATER: "1" })
      break
    case "pi":
      Object.assign(settings, { PI_CODING_AGENT_DIR: path.join(input.home, "pi"), PI_SKIP_VERSION_CHECK: "1", PI_TELEMETRY: "0" })
      break
    case "opencode":
      Object.assign(settings, { OPENCODE_TEST_HOME: input.home, OPENCODE_CONFIG_DIR: path.join(input.home, "opencode-config"),
        OPENCODE_TEST_MANAGED_CONFIG_DIR: path.join(input.home, "managed"), OPENCODE_PURE: "true", OPENCODE_DISABLE_AUTOUPDATE: "true",
        OPENCODE_DISABLE_MODELS_FETCH: "true", OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_DISABLE_CLAUDE_CODE: "true",
        OPENCODE_DISABLE_LSP_DOWNLOAD: "true", OPENCODE_DISABLE_EXTERNAL_SKILLS: "true",
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ enabled_providers: [input.nativeProviderId], autoupdate: false, share: "disabled", plugin: [], permission: { "*": "ask" } }),
        ...(input.credential ? { OPENCODE_AUTH_CONTENT: "{}" } : {}) })
      break
    case "kimi-code":
      settings.KIMI_CODE_HOME = path.join(input.home, "kimi")
      break
    // Muse's documented settings are under XDG/HOME, already replaced by the existing profile builder.
    case "muse":
      Object.assign(settings, { TBH_CREDENTIAL_BACKEND: "file", TBH_DISABLE_TELEMETRY: "1", MUSE_EXPERIMENTAL_SDK_ENABLED: "on" })
      break
  }
  return inheritCodevalancheConnectionRunEnvironment(env, overlayCodevalancheHarnessEnvironment(env, settings) as Record<string, string>)
}
