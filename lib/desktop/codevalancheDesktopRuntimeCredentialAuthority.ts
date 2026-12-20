import type { CodevalancheDesktopRuntimeProviderStatus } from "./codevalancheDesktopSettings.ts"
import {
  buildCodevalancheProviderConnectionNeedsAuth,
  buildCodevalancheProviderConnectionRunnable,
  buildCodevalancheProviderConnectionStale,
} from "../ai/codevalancheProviderConnectionStatus.ts"
import { isCodevalancheDesktopSecretAuthorityCurrent } from "../ai/codevalancheDesktopSecretAuthority.ts"
import { resolveCodevalancheApiKeyHarnessGateway } from "../ai/codevalancheApiKeyHarnessGateways.ts"
import { getCodevalancheConnectionsRuntimeAuthority } from "./codevalancheConnectionsRuntimeBindings.ts"

export { isCodevalancheDesktopSecretAuthorityCurrent } from "../ai/codevalancheDesktopSecretAuthority.ts"

export const CODEVALANCHE_DESKTOP_REMOTE_TEXT_CREDENTIAL_ENV_KEYS = {
  openai: "OPENAI_API_KEY",
  gemini: "GEMINI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  grok: "XAI_API_KEY",
  zai: "ZAI_API_KEY",
  moonshot: "MOONSHOT_API_KEY",
  meta: "META_API_KEY",
  // The env key `deepseekChatCompletionsRuntime.ts:198` actually reads, and the
  // one `secrets_store.rs:91` writes. Without this row an admitted DeepSeek
  // model could never carry a runnable `textChat` attestation, so admission
  // alone would still have produced an empty picker.
  deepseek: "DEEPSEEK_API_KEY",
} as const

type CodevalancheDesktopRuntimeCredentialProviderId =
  keyof typeof CODEVALANCHE_DESKTOP_REMOTE_TEXT_CREDENTIAL_ENV_KEYS

function isCodevalancheDesktopRuntimeCredentialProviderId(
  providerId: string,
): providerId is CodevalancheDesktopRuntimeCredentialProviderId {
  return Object.prototype.hasOwnProperty.call(
    CODEVALANCHE_DESKTOP_REMOTE_TEXT_CREDENTIAL_ENV_KEYS,
    providerId,
  )
}

export function isCodevalancheDesktopProviderCredentialLoaded(
  providerId: string,
  env: Record<string, string | undefined>,
  readAuthorityText?: (filePath: string) => string,
): boolean {
  if (!isCodevalancheDesktopSecretAuthorityCurrent(env, readAuthorityText)) return false
  if (!isCodevalancheDesktopRuntimeCredentialProviderId(providerId)) return true
  return hasCurrentCodevalancheDesktopProviderCredential(providerId, env)
}

function hasCurrentCodevalancheDesktopProviderCredential(providerId: CodevalancheDesktopRuntimeCredentialProviderId, env: Record<string, string | undefined>): boolean {
  const authority = getCodevalancheConnectionsRuntimeAuthority()
  if (authority.hasNativeSnapshot()) {
    try {
      const lease = authority.capture({ connectionId: `codevalanche-secret://${providerId}`, providerId })
      // No stored default: the ambient env key is used exactly as in 1.0.1.
      if (lease) return Boolean(authority.readCredential(lease).trim())
    } catch { return false }
  }
  const envKey = CODEVALANCHE_DESKTOP_REMOTE_TEXT_CREDENTIAL_ENV_KEYS[providerId]
  return Boolean(env[envKey]?.trim())
}

/**
 * Runtime statuses represent the credential authority of this exact sidecar,
 * not merely a secretRef saved on disk. Picker/readiness APIs consume the same
 * snapshot that execution gates use.
 */
export function buildCodevalancheDesktopRuntimeCredentialProviderStatuses(
  env: Record<string, string | undefined>,
  observed: { readonly qualifiedHarnessIds: readonly string[] } = { qualifiedHarnessIds: [] },
): CodevalancheDesktopRuntimeProviderStatus[] {
  const authorityCurrent = isCodevalancheDesktopSecretAuthorityCurrent(env)
  return Object.entries(CODEVALANCHE_DESKTOP_REMOTE_TEXT_CREDENTIAL_ENV_KEYS).map(
    ([providerId]) => {
      const loaded = authorityCurrent && hasCurrentCodevalancheDesktopProviderCredential(providerId as CodevalancheDesktopRuntimeCredentialProviderId, env)
      const harnessId = providerId === "openai" ? "codex" : providerId === "anthropic" ? "claude-code"
        : resolveCodevalancheApiKeyHarnessGateway(providerId)?.harnessId
      const externalAgent = loaded && Boolean(harnessId && observed.qualifiedHarnessIds.includes(harnessId))
      const message = loaded
        ? "API credential is loaded in the current Codevalanche runtime."
        : "The API credential is not loaded in the current Codevalanche runtime. Reconnect the provider or restart Codevalanche."
      return {
        providerId,
        status: loaded ? "ready" as const : "not_signed_in" as const,
        message,
        // Describes a credential that is loaded, not one this provider would
        // use if it had one. Settings derives "has account auth" from the mere
        // presence of this field, so emitting it unconditionally reported an
        // account for every provider that had never been connected.
        authMode: loaded ? "api_key" as const : null,
        // Key presence proves neither vendor acceptance nor an installed agent.
        // The inventory supplies independent qualified-executable evidence for
        // existing native API and gateway routes; credentials alone grant none.
        capabilities: { textChat: loaded, externalAgent },
        // Typed union alongside the legacy vocabulary. A stale authority epoch
        // is stated as `stale` (evidence exists but is no longer authoritative,
        // and stale is not authority), not as a generic sign-in problem.
        connection: !authorityCurrent
          ? buildCodevalancheProviderConnectionStale({
            providerId,
            detail: "Codevalanche credential authority is stale or revoked; reconnect the provider or restart Codevalanche.",
          })
          : loaded
            ? buildCodevalancheProviderConnectionRunnable({
              providerId,
              authMode: "api_key",
              capabilities: { textChat: true, externalAgent },
              detail: message,
            })
            : buildCodevalancheProviderConnectionNeedsAuth({
              providerId,
              authMode: "api_key",
              remediation: message,
            }),
      }
    },
  )
}
