import type { CodevalancheAiBillingMode } from "../ai/textModelBillingTypes.ts"
import {
  CODEVALANCHE_PROVIDER_DRIVER_IDS,
  isCodevalancheProviderDriverId,
  type CodevalancheProviderDriverId,
} from "../ai/providerIdentity.ts"

export type CodevalancheDesktopAiProviderId = CodevalancheProviderDriverId

export type CodevalancheDesktopAiProviderKind =
  | "remote_api"
  | "remote_subscription"
  | "local_http"
  | "local_process"
  | "external_agent"

type CodevalancheDesktopAiProviderCapability =
  | "chat"
  | "streaming"
  | "json_mode"
  | "tool_use"
  | "vision"
  | "model_discovery"
  | "reasoning_effort"

type CodevalancheDesktopModelDiscoveryMode =
  | "static"
  | "openai_compatible_models"
  | "codevalanche_local_tags"
  | "gemini_models"
  | "agent_protocol"

type CodevalancheDesktopProviderEndpointPreset = {
  id: string
  label: string
  baseUrl: string
}

export type CodevalancheDesktopAiProviderDefinition = {
  id: CodevalancheDesktopAiProviderId
  label: string
  kind: CodevalancheDesktopAiProviderKind
  secretRequired: boolean
  apiKeyEnvironmentVariable: string | null
  defaultBaseUrl: string | null
  modelDiscovery: CodevalancheDesktopModelDiscoveryMode
  localGeneration?: true
  capabilities: CodevalancheDesktopAiProviderCapability[]
  endpointPresets: CodevalancheDesktopProviderEndpointPreset[]
  notes: string
}

/**
 * The declaration record — the catalog's authority. Exported so the
 * derivation pin in `tests/codevalanche-desktop-provider-catalog.test.mts` can
 * assert the shipped array is built from THIS record's own row objects;
 * consumers read through `getCodevalancheDesktopAiProviderDefinition` /
 * `listCodevalancheDesktopAiProviders`, which copy rows before returning them.
 */
export const CODEVALANCHE_DESKTOP_AI_PROVIDER_DEFINITIONS = {
  "openai-compatible-cloud": { id: "openai-compatible-cloud", label: "Compatible cloud API", kind: "remote_api", secretRequired: true,
    apiKeyEnvironmentVariable: null, defaultBaseUrl: null, modelDiscovery: "openai_compatible_models", capabilities: ["chat", "streaming", "model_discovery"], endpointPresets: [], notes: "" },
  muse: { id: "muse", label: "Muse Code", kind: "external_agent", secretRequired: false, apiKeyEnvironmentVariable: null,
    defaultBaseUrl: null, modelDiscovery: "agent_protocol", capabilities: ["chat", "streaming", "tool_use"], endpointPresets: [], notes: "" },
  opencode: { id: "opencode", label: "OpenCode", kind: "external_agent", secretRequired: false, apiKeyEnvironmentVariable: null,
    defaultBaseUrl: null, modelDiscovery: "agent_protocol", capabilities: ["chat", "streaming", "tool_use"], endpointPresets: [], notes: "" },
  pi: { id: "pi", label: "Pi", kind: "external_agent", secretRequired: false, apiKeyEnvironmentVariable: null,
    defaultBaseUrl: null, modelDiscovery: "agent_protocol", capabilities: ["chat", "streaming", "tool_use"], endpointPresets: [], notes: "" },
  acp: {
    id: "acp", label: "ACP", kind: "external_agent", secretRequired: false, apiKeyEnvironmentVariable: null,
    defaultBaseUrl: null, modelDiscovery: "agent_protocol", capabilities: ["chat", "streaming", "tool_use"], endpointPresets: [], notes: "",
  },
  openai: {
    id: "openai",
    label: "OpenAI",
    kind: "remote_api",
    secretRequired: true,
    apiKeyEnvironmentVariable: "OPENAI_API_KEY",
    defaultBaseUrl: "https://api.openai.com/v1",
    modelDiscovery: "openai_compatible_models",
    capabilities: ["chat", "streaming", "json_mode", "tool_use", "vision", "model_discovery", "reasoning_effort"],
    endpointPresets: [],
    notes: "Remote OpenAI API provider.",
  },
  codex: {
    id: "codex",
    label: "OpenAI Codex",
    kind: "remote_subscription",
    secretRequired: false,
    apiKeyEnvironmentVariable: null,
    defaultBaseUrl: null,
    modelDiscovery: "static",
    capabilities: ["chat", "streaming", "json_mode", "tool_use", "vision", "reasoning_effort"],
    endpointPresets: [],
    notes: "Uses the Codex runtime and managed login included with Codevalanche, including ChatGPT subscription auth when available.",
  },
  anthropic: {
    id: "anthropic",
    label: "Anthropic Claude",
    kind: "remote_api",
    secretRequired: true,
    apiKeyEnvironmentVariable: "ANTHROPIC_API_KEY",
    defaultBaseUrl: "https://api.anthropic.com",
    modelDiscovery: "static",
    capabilities: ["chat", "streaming", "tool_use"],
    endpointPresets: [],
    notes: "Remote Anthropic API provider.",
  },
  "anthropic-cli": {
    id: "anthropic-cli",
    label: "Claude Code",
    kind: "remote_subscription",
    secretRequired: false,
    apiKeyEnvironmentVariable: null,
    defaultBaseUrl: null,
    modelDiscovery: "static",
    capabilities: ["chat", "streaming", "tool_use", "reasoning_effort"],
    endpointPresets: [],
    notes: "Uses the local Claude Code CLI login session, including Claude subscription auth and model-specific effort controls when available.",
  },
  gemini: {
    id: "gemini",
    label: "Google Gemini",
    kind: "remote_api",
    secretRequired: true,
    apiKeyEnvironmentVariable: "GEMINI_API_KEY",
    defaultBaseUrl: "https://generativelanguage.googleapis.com",
    modelDiscovery: "gemini_models",
    capabilities: ["chat", "streaming", "json_mode", "vision", "model_discovery"],
    endpointPresets: [],
    notes: "Remote Google Gemini API provider.",
  },
  deepseek: {
    id: "deepseek",
    label: "DeepSeek",
    kind: "remote_api",
    secretRequired: true,
    apiKeyEnvironmentVariable: "DEEPSEEK_API_KEY",
    defaultBaseUrl: "https://api.deepseek.com/v1",
    modelDiscovery: "openai_compatible_models",
    capabilities: ["chat", "streaming", "json_mode", "model_discovery"],
    endpointPresets: [],
    notes: "Remote DeepSeek provider using an OpenAI-compatible shape.",
  },
  grok: {
    id: "grok",
    label: "Grok / xAI",
    kind: "remote_api",
    secretRequired: true,
    apiKeyEnvironmentVariable: "XAI_API_KEY",
    defaultBaseUrl: "https://api.x.ai/v1",
    modelDiscovery: "static",
    capabilities: ["chat", "streaming"],
    endpointPresets: [],
    notes: "Remote xAI provider using the native Responses API; chat and streaming only.",
  },
  zai: {
    id: "zai",
    label: "Z.ai",
    kind: "remote_api",
    secretRequired: true,
    apiKeyEnvironmentVariable: "ZAI_API_KEY",
    defaultBaseUrl: "https://api.z.ai/api/anthropic",
    modelDiscovery: "static",
    capabilities: ["chat", "json_mode", "reasoning_effort"],
    endpointPresets: [],
    notes: "Remote Z.ai API provider (Anthropic Messages shape). Pay per token with a ZAI_API_KEY. GLM-5.2 and GLM-5-Turbo models.",
  },
  moonshot: {
    id: "moonshot",
    label: "Moonshot Kimi",
    kind: "remote_api",
    secretRequired: true,
    apiKeyEnvironmentVariable: "MOONSHOT_API_KEY",
    defaultBaseUrl: "https://api.moonshot.ai/v1",
    modelDiscovery: "static",
    // Explicit positives only. V1 ships text chat and streaming; no JSON mode,
    // no tools, no vision, and no reasoning-effort control are attested.
    capabilities: ["chat", "streaming"],
    endpointPresets: [],
    notes: "Remote Moonshot API provider (OpenAI chat-completions shape). Pay per token with a MOONSHOT_API_KEY. Kimi K3 with a 1M-token context window; text chat and streaming only.",
  },
  meta: {
    id: "meta",
    label: "Meta Muse",
    kind: "remote_api",
    secretRequired: true,
    apiKeyEnvironmentVariable: "META_API_KEY",
    defaultBaseUrl: "https://api.meta.ai/v1",
    modelDiscovery: "static",
    // Explicit positives only. V1 ships text chat and streaming; no JSON
    // mode, no tools, no vision and no reasoning-effort control are
    // attested by dev.meta.ai for the chat route.
    capabilities: ["chat", "streaming"],
    endpointPresets: [],
    notes: "Remote Meta Model API provider (OpenAI chat-completions shape). Pay per token with a META_API_KEY. Muse Spark 1.3 with a 1M-token context window; text chat and streaming only. The Muse Code subscription is NOT usable here: Meta documents it as working only through the Muse Code CLI.",
  },
  openrouter: {
    id: "openrouter",
    label: "OpenRouter",
    kind: "remote_api",
    secretRequired: true,
    apiKeyEnvironmentVariable: "OPENROUTER_API_KEY",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    modelDiscovery: "static",
    capabilities: ["chat", "streaming"],
    endpointPresets: [],
    notes: "One OPENROUTER_API_KEY for models from many vendors, run through the bundled Codex over the Responses API. The rows name OpenRouter's own always-latest aliases; the ones marked free cost nothing per token and are rate limited.",
  },
  "zai-plan": {
    id: "zai-plan",
    label: "Z.ai Coding Plan",
    kind: "remote_subscription",
    secretRequired: false,
    apiKeyEnvironmentVariable: null,
    defaultBaseUrl: "https://api.z.ai/api/anthropic",
    modelDiscovery: "static",
    capabilities: ["chat", "reasoning_effort"],
    endpointPresets: [],
    notes: "Uses the Z.ai Coding Plan login (OAuth). Consumes the subscription quota; no per-token cost. GLM-5.2 and GLM-5-Turbo models. Default selection when connected.",
  },
  "creator-local": {
    id: "creator-local",
    label: "Codevalanche Local",
    kind: "local_http",
    secretRequired: false,
    apiKeyEnvironmentVariable: null,
    defaultBaseUrl: "http://127.0.0.1:11540",
    modelDiscovery: "codevalanche_local_tags",
    capabilities: ["chat", "streaming", "model_discovery"],
    endpointPresets: [
      {
        id: "codevalanche-local-default",
        label: "Codevalanche local default",
        baseUrl: "http://127.0.0.1:11540",
      },
    ],
    notes: "Codevalanche-managed local engine using Codevalanche userData for engine metadata and model files. No external AI app is installed silently.",
  },
  lmstudio: {
    id: "lmstudio",
    label: "LM Studio Local",
    kind: "local_http",
    secretRequired: false,
    apiKeyEnvironmentVariable: null,
    defaultBaseUrl: "http://127.0.0.1:1234/v1",
    modelDiscovery: "openai_compatible_models",
    localGeneration: true,
    capabilities: ["chat", "streaming", "json_mode", "model_discovery"],
    endpointPresets: [
      {
        id: "lmstudio-default",
        label: "LM Studio default",
        baseUrl: "http://127.0.0.1:1234/v1",
      },
    ],
    notes: "Local downloaded models served by LM Studio on this PC.",
  },
  "openai-compatible-local": {
    id: "openai-compatible-local",
    label: "Local OpenAI-Compatible",
    kind: "local_http",
    secretRequired: false,
    apiKeyEnvironmentVariable: null,
    defaultBaseUrl: "http://127.0.0.1:8080/v1",
    modelDiscovery: "openai_compatible_models",
    localGeneration: true,
    capabilities: ["chat", "streaming", "json_mode", "tool_use", "model_discovery"],
    endpointPresets: [
      {
        id: "localhost-8080",
        label: "Localhost 8080",
        baseUrl: "http://127.0.0.1:8080/v1",
      },
    ],
    notes: "Generic localhost server compatible with the OpenAI chat/models APIs.",
  },
} satisfies Record<CodevalancheProviderDriverId, CodevalancheDesktopAiProviderDefinition>

function copyCodevalancheDesktopAiProviderDefinition(
  definition: CodevalancheDesktopAiProviderDefinition,
): CodevalancheDesktopAiProviderDefinition {
  return {
    ...definition,
    capabilities: [...definition.capabilities],
    endpointPresets: definition.endpointPresets.map((preset) => ({ ...preset })),
  }
}

/**
 * Derives the shipped-rows array from a definition record, in driver-registry
 * order, DROPPING missing rows.
 *
 * The `.filter(...)` is not defensive noise: a driver id declared in
 * `CODEVALANCHE_PROVIDER_DRIVER_IDS` with no definition row used to leave a literal
 * `undefined` hole in this array, and because every lookup below rebuilt the
 * whole array first, that ONE missing row threw for EVERY provider — the
 * capability kernel reported `denied`/`resolver-error` for openai, gemini and
 * anthropic alike, and 28 desktop call sites (settings, model resolution,
 * endpoint policy, API adapters) crashed. Fail-closed must be SCOPED to what is
 * actually unknown; a missing row is a denial for that driver, not a
 * self-inflicted outage for the other thirteen.
 *
 * The hole is still loud, just no longer contagious: `tsc`'s
 * `satisfies Record<CodevalancheProviderDriverId, ...>` above rejects it at compile
 * time (invisible at runtime once types are stripped, which is why the runtime
 * defenses below exist), `tests/ai-provider-identity.test.mts` fails on the id
 * tuple, the capability kernel's completeness pin names the driver whose
 * declaration is missing from every real register, and the hole-dropping here
 * is pinned directly by `tests/codevalanche-desktop-provider-catalog.test.mts`
 * feeding this function the real record with one row deleted.
 */
export function deriveCodevalancheDesktopProviderRows(
  definitions: Partial<Record<CodevalancheProviderDriverId, CodevalancheDesktopAiProviderDefinition>>,
): CodevalancheDesktopAiProviderDefinition[] {
  const rows = CODEVALANCHE_PROVIDER_DRIVER_IDS
    .map((id): CodevalancheDesktopAiProviderDefinition | undefined => definitions[id])
    .filter(
      (definition): definition is CodevalancheDesktopAiProviderDefinition => definition !== undefined,
    )
  // The derivation witnesses its own output (non-enumerable, so no iteration,
  // JSON encoding, or deepEqual of the rows ever sees it). The round-3 review
  // proved why an ids-order pin alone is decorative: replacing the shipped
  // array's construction with a bare `CODEVALANCHE_PROVIDER_DRIVER_IDS.map(...)` —
  // the exact pre-round-3 hole-publishing construction — kept every id in
  // order and every suite green, because on a complete record the two
  // constructions are indistinguishable by value. They are not
  // indistinguishable by witness: only this function's output carries the
  // symbol, so the pin on `CODEVALANCHE_DESKTOP_AI_PROVIDERS` goes red the moment
  // the shipped array stops being this derivation's own output.
  Object.defineProperty(rows, CODEVALANCHE_DESKTOP_PROVIDER_ROWS_DERIVATION_WITNESS, {
    value: true,
    enumerable: false,
  })
  return rows
}

/**
 * Witness that an array is `deriveCodevalancheDesktopProviderRows` output. A
 * symbol, not a string key, so it cannot be conjured from a description:
 * forging it requires importing THIS binding and stamping a hand-built array
 * — deliberate receipt forgery, not a wave-through simplification.
 */
export const CODEVALANCHE_DESKTOP_PROVIDER_ROWS_DERIVATION_WITNESS: unique symbol = Symbol(
  "codevalanche-desktop-provider-rows-derivation",
)

/** The shipped rows, in driver-registry order. */
export const CODEVALANCHE_DESKTOP_AI_PROVIDERS: CodevalancheDesktopAiProviderDefinition[] =
  deriveCodevalancheDesktopProviderRows(CODEVALANCHE_DESKTOP_AI_PROVIDER_DEFINITIONS)

export function listCodevalancheDesktopAiProviders(): CodevalancheDesktopAiProviderDefinition[] {
  const providers: CodevalancheDesktopAiProviderDefinition[] = []
  for (const provider of CODEVALANCHE_DESKTOP_AI_PROVIDERS) {
    if (provider === undefined || provider === null) continue
    providers.push(copyCodevalancheDesktopAiProviderDefinition(provider))
  }
  return providers
}

/**
 * Single-row lookup. Reads the definition record directly rather than rebuilding
 * and scanning all 14 rows, so one driver's answer never depends on another
 * driver's row being present or well-formed. `isCodevalancheProviderDriverId` gates
 * the index, which also keeps `constructor`/`__proto__` off the record.
 */
export function getCodevalancheDesktopAiProviderDefinition(
  providerId: string,
): CodevalancheDesktopAiProviderDefinition | null {
  if (!isCodevalancheProviderDriverId(providerId)) return null
  const definition: CodevalancheDesktopAiProviderDefinition | undefined =
    CODEVALANCHE_DESKTOP_AI_PROVIDER_DEFINITIONS[providerId]
  return definition === undefined ? null : copyCodevalancheDesktopAiProviderDefinition(definition)
}

export function isCodevalancheDesktopLocalAiProvider(providerId: string): boolean {
  return getCodevalancheDesktopAiProviderDefinition(providerId)?.kind.startsWith("local_") ?? false
}

/**
 * Converts the provider's authenticated execution route into the universal
 * billing contract consumed by spend policy. Future Gemini/Grok subscription
 * entries inherit this behavior by declaring `remote_subscription`; no
 * vendor-specific exception is required.
 */
export function resolveCodevalancheDesktopAiProviderBillingMode(
  providerId: string,
): CodevalancheAiBillingMode | null {
  const kind = getCodevalancheDesktopAiProviderDefinition(providerId)?.kind
  if (!kind) return null
  return resolveCodevalancheDesktopAiProviderKindBillingMode(kind)
}

export function resolveCodevalancheDesktopAiProviderKindBillingMode(
  kind: CodevalancheDesktopAiProviderKind,
): CodevalancheAiBillingMode {
  if (kind === "remote_subscription") return "subscription"
  if (kind === "remote_api") return "metered_api"
  return "local"
}

export function redactCodevalancheDesktopSecret(secret: string | null | undefined): string | null {
  if (!secret) return null
  const trimmed = secret.trim()
  if (trimmed.length === 0) return null
  if (trimmed.length <= 8) return "********"
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`
}

export function normalizeCodevalancheDesktopBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim()
  if (!trimmed) return ""
  return trimmed.endsWith("/") ? trimmed.slice(0, -1) : trimmed
}
