import {
  resolveCodevalancheProviderDriverAlias,
  type CodevalancheProviderDriverId,
} from "../ai/providerIdentity.ts"
import { CODEVALANCHE_DESKTOP_AI_PROVIDER_DEFINITIONS } from "./codevalancheDesktopProviderCatalog.ts"

/**
 * HOW A MODEL ROW IS PAID FOR, WITHOUT THE WORDS (owner, 11 Oct 2026: every
 * model row carries a quiet source line). Owner, 12 Oct 2026: only the rows of
 * an OPEN model list say it; a closed model trigger names the model alone, on
 * the desktop and on the phone.
 *
 * The desktop picker prints this decision in the UI locale
 * (`formatCodevalancheStudioModelSourceLabel`); the models route publishes it
 * as data so the paired phone prints the same line without deriving it from a
 * driver id. One decision, two renderers: neither restates the other.
 *
 * Locale-free and credential-free: it reads the row's provider, native auth
 * type, and local catalog source.
 */
type CodevalancheModelSourceKind =
  | "subscription"
  | "api-key"
  | "local"
  | "google-account"
  | "vertex-ai"
  | "gemini-cli"
  /** No known driver: the desktop says "Connected provider". */
  | "connected"

export type CodevalancheModelSource = {
  readonly kind: CodevalancheModelSourceKind
  /** The provider or runtime the line names; "" where the line names none ("Local", "Vertex AI"). */
  readonly name: string
}

/**
 * What a source is called, per driver: the product a subscription is bought
 * as, the vendor an API key comes from, the runtime a local model is served
 * by. EXHAUSTIVE by the compiler (`Record<CodevalancheProviderDriverId, …>`),
 * so a provider added tomorrow is a type error here until it is named — the
 * old switch answered Kimi, Meta and the Z.ai plan with their raw driver ids
 * ("moonshot", "meta", "zai-plan").
 */
export const CODEVALANCHE_MODEL_SOURCE_NAME_BY_DRIVER_ID: Record<CodevalancheProviderDriverId, string> = {
  acp: "ACP",
  opencode: "OpenCode",
  pi: "Pi",
  muse: "Muse Code",
  codex: "ChatGPT",
  "anthropic-cli": "Claude",
  "zai-plan": "Z.ai",
  openai: "OpenAI",
  anthropic: "Anthropic",
  gemini: "Gemini",
  deepseek: "DeepSeek",
  grok: "Grok",
  zai: "Z.ai",
  moonshot: "Kimi",
  meta: "Meta",
  openrouter: "OpenRouter",
  // Codevalanche's own engine is simply "Local"; another runtime is named.
  "creator-local": "",
  lmstudio: "LM Studio",
  "openai-compatible-local": "OpenAI-compatible",
  "openai-compatible-cloud": "OpenAI-compatible",
}

/**
 * The kind of a source, read from the provider catalog's own `kind` — the one
 * declaration every surface already trusts — rather than restated per driver.
 * An unknown spelling keeps the historical "api-key" kind for ordering; its
 * LABEL never claims a key (see `resolveCodevalancheModelSource`).
 */
export function resolveCodevalancheModelSourceCatalogKind(
  driverId: CodevalancheProviderDriverId | null,
): "subscription" | "local" | "api-key" | "connected" {
  const kind: string | undefined = driverId ? CODEVALANCHE_DESKTOP_AI_PROVIDER_DEFINITIONS[driverId]?.kind : undefined
  if (kind === "remote_subscription") return "subscription"
  if (kind === "local_http" || kind === "local_process") return "local"
  if (kind === "external_agent") return "connected"
  return "api-key"
}

/** THE source of a model row: what the desktop's source line says, as data. */
export function resolveCodevalancheModelSource(model: {
  readonly provider?: unknown
  readonly nativeSignIn?: unknown
  readonly isLocalOfflineCapable?: boolean
  readonly modelSource?: CodevalancheModelSource
}): CodevalancheModelSource {
  const driverId = resolveCodevalancheProviderDriverAlias(String(model.provider || ""))
  if (driverId === null) {
    // The native catalog can advertise a local runtime before it has a Studio driver.
    const source = model.modelSource
    if (model.isLocalOfflineCapable === true && source?.kind === "local" && typeof source.name === "string") {
      return { kind: "local", name: source.name }
    }
    return { kind: "connected", name: "" }
  }
  const name = CODEVALANCHE_MODEL_SOURCE_NAME_BY_DRIVER_ID[driverId] ?? ""
  if (driverId === "gemini") {
    // Gemini CLI decides its own credential (~/.gemini settings): the line
    // follows what the host read there, and says only "Gemini CLI" without it.
    switch (model.nativeSignIn) {
      case "account":
        return { kind: "google-account", name }
      case "api-key":
        return { kind: "api-key", name }
      case "cloud":
        return { kind: "vertex-ai", name: "" }
      default:
        return { kind: "gemini-cli", name: "" }
    }
  }
  switch (resolveCodevalancheModelSourceCatalogKind(driverId)) {
    case "connected":
      return { kind: "connected", name }
    case "subscription":
      return { kind: "subscription", name }
    case "local":
      return { kind: "local", name }
    default:
      return { kind: "api-key", name: name || String(model.provider) }
  }
}
