import { resolveProviderBrand } from "../../../../lib/ui/provider-brand-identity.ts"
import { isCodevalancheProviderDriverId } from "../../../../lib/ai/providerIdentity.ts"

export type CodevalancheProviderOfficialActionFamily =
  | "openai"
  | "anthropic"
  | "zai"
  | "moonshot"
  | "meta"
  | "openrouter"
  | "google"
  | "xai"
  | "deepseek"

export type CodevalancheProviderOfficialActionKind = "subscribe" | "sign_in_help" | "api_key_help"

type CodevalancheProviderSupportedAuthMode =
  | "account_and_api_key"
  | "zcode_and_api_key"
  | "api_key_only"

export type CodevalancheProviderOfficialActionDefinition = {
  readonly authMode: CodevalancheProviderSupportedAuthMode
  readonly subscribeLabel: "Subscribe"
  readonly subscribeUrl: string
  readonly subscribeDisclosure: string
  readonly signInHelpUrl: string | null
  readonly apiKeyHelpUrl: string
}

export function isCodevalancheProviderOfficialActionFamily(
  value: string,
): value is CodevalancheProviderOfficialActionFamily {
  return value === "openai"
    || value === "anthropic"
    || value === "zai"
    || value === "moonshot"
    || value === "meta"
    || value === "openrouter"
    || value === "google"
    || value === "xai"
    || value === "deepseek"
}

/** Navigation identity only; does not qualify a driver, account or executor. */
export function resolveCodevalancheProviderOfficialActionFamily(driverId: string): CodevalancheProviderOfficialActionFamily | null {
  // A gateway draws the neutral glyph, so its links are found by its own name.
  if (driverId === "openrouter") return driverId
  const brand = isCodevalancheProviderDriverId(driverId) ? resolveProviderBrand(driverId)?.id : null
  const family = brand === "gemini" ? "google" : brand === "grok" ? "xai" : brand
  return family && isCodevalancheProviderOfficialActionFamily(family) ? family : null
}

/**
 * Product-owned allowlist for provider navigation. These links do not confer
 * readiness and carry no pricing, quota, promotion, or affiliation claim.
 */
export const CODEVALANCHE_PROVIDER_OFFICIAL_ACTIONS = {
  openai: {
    authMode: "account_and_api_key",
    subscribeLabel: "Subscribe",
    subscribeUrl: "https://openai.com/chatgpt/pricing/",
    subscribeDisclosure: "Opens the official OpenAI site.",
    signInHelpUrl: null,
    apiKeyHelpUrl: "https://platform.openai.com/api-keys",
  },
  anthropic: {
    authMode: "account_and_api_key",
    subscribeLabel: "Subscribe",
    subscribeUrl: "https://claude.ai/upgrade",
    subscribeDisclosure: "Opens the official Anthropic site.",
    signInHelpUrl: null,
    apiKeyHelpUrl: "https://platform.claude.com/settings/keys",
  },
  zai: {
    authMode: "zcode_and_api_key",
    subscribeLabel: "Subscribe",
    subscribeUrl: "https://z.ai/subscribe",
    subscribeDisclosure: "Opens the official Z.ai site.",
    signInHelpUrl: "https://zcode.z.ai/en/docs/configuration",
    apiKeyHelpUrl: "https://z.ai/manage-apikey/apikey-list",
  },
  moonshot: {
    authMode: "api_key_only",
    subscribeLabel: "Subscribe",
    subscribeUrl: "https://platform.kimi.ai/console/api-keys",
    subscribeDisclosure: "Opens the official Kimi site.",
    signInHelpUrl: null,
    apiKeyHelpUrl: "https://platform.kimi.ai/console/api-keys",
  },
  meta: {
    authMode: "api_key_only",
    subscribeLabel: "Subscribe",
    subscribeUrl: "https://dev.meta.ai/",
    subscribeDisclosure: "Opens the official Meta developer site.",
    signInHelpUrl: null,
    apiKeyHelpUrl: "https://dev.meta.ai/docs/authentication",
  },
  openrouter: {
    authMode: "api_key_only",
    subscribeLabel: "Subscribe",
    subscribeUrl: "https://openrouter.ai/keys",
    subscribeDisclosure: "Opens the official OpenRouter site.",
    signInHelpUrl: null,
    apiKeyHelpUrl: "https://openrouter.ai/keys",
  },
  google: {
    authMode: "api_key_only",
    subscribeLabel: "Subscribe",
    subscribeUrl: "https://aistudio.google.com/apikey",
    subscribeDisclosure: "Opens the official Google AI Studio site.",
    signInHelpUrl: null,
    apiKeyHelpUrl: "https://aistudio.google.com/apikey",
  },
  xai: {
    authMode: "api_key_only",
    subscribeLabel: "Subscribe",
    subscribeUrl: "https://console.x.ai/",
    subscribeDisclosure: "Opens the official xAI site.",
    signInHelpUrl: null,
    apiKeyHelpUrl: "https://console.x.ai/team/default/api-keys",
  },
  deepseek: {
    authMode: "api_key_only",
    subscribeLabel: "Subscribe",
    subscribeUrl: "https://platform.deepseek.com/api_keys",
    subscribeDisclosure: "Opens the official DeepSeek site.",
    signInHelpUrl: null,
    apiKeyHelpUrl: "https://platform.deepseek.com/api_keys",
  },
} as const satisfies Record<CodevalancheProviderOfficialActionFamily, CodevalancheProviderOfficialActionDefinition>

type CodevalancheProviderExternalNavigationGlobal = {
  readonly codevalancheDesktop?: {
    readonly openExternal?: (url: string) => Promise<{
      readonly ok?: boolean
      readonly error?: string
    } | unknown>
  }
}

export async function openCodevalancheProviderOfficialAction(
  familyId: CodevalancheProviderOfficialActionFamily,
  action: CodevalancheProviderOfficialActionKind,
  globalLike: CodevalancheProviderExternalNavigationGlobal = globalThis as CodevalancheProviderExternalNavigationGlobal,
): Promise<{ readonly ok: boolean; readonly error: string | null }> {
  if (!isCodevalancheProviderOfficialActionFamily(familyId)) return { ok: false, error: "provider_official_action_unavailable" }
  const definition = CODEVALANCHE_PROVIDER_OFFICIAL_ACTIONS[familyId]
  const url = action === "subscribe" ? definition.subscribeUrl : action === "api_key_help" ? definition.apiKeyHelpUrl : action === "sign_in_help" ? definition.signInHelpUrl : null
  if (!url) return { ok: false, error: "provider_official_action_unavailable" }
  const openExternal = globalLike.codevalancheDesktop?.openExternal
  if (typeof openExternal !== "function") return { ok: false, error: "desktop_external_navigation_unavailable" }
  try {
    const result = await openExternal(url)
    if (result && typeof result === "object" && "ok" in result && result.ok === false) {
      return {
        ok: false,
        error: "error" in result && typeof result.error === "string"
          ? result.error
          : "provider_official_action_failed",
      }
    }
    return { ok: true, error: null }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "provider_official_action_failed",
    }
  }
}
