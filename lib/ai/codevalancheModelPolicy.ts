import { resolveCodevalancheModelProviderDriverId } from "./providerIdentity.ts"
import { resolveTextModelProviderId } from "./textModelProviderIds.ts"
// Browser-safe identity module. `deepseekModelContract.ts` imports NOTHING, so
// naming the DeepSeek ids here cannot drag transport, pricing or credentials
// into a Studio Client Component the way importing the runtime would.
import {
  DEEPSEEK_FLASH_MODEL_ID,
  DEEPSEEK_LEGACY_MODEL_IDS,
  DEEPSEEK_V4_PRO_MODEL_ID,
} from "./providers/deepseekModelContract.ts"
// Same reasoning as the DeepSeek import above: `zaiModelReasoningContract.ts`
// is the browser-safe id/capability contract, not the transport.
import { CODEVALANCHE_ZAI_MODEL_CAPABILITIES } from "./providers/zaiModelReasoningContract.ts"

const CODEVALANCHE_AUTO_MODEL_ID = "auto"
const CODEVALANCHE_FLASH_LITE_GEMINI_MODEL_ID = "gemini:gemini-2.5-flash-lite"
const CODEVALANCHE_FLASH_GEMINI_MODEL_ID = "gemini:gemini-2.5-flash"
const CODEVALANCHE_FAST_OPENAI_MODEL_ID = "openai:gpt-4o-mini"
const CODEVALANCHE_CODING_OPENAI_MODEL_ID = "openai:gpt-5-mini"
const CODEVALANCHE_ADVANCED_OPENAI_MODEL_ID = "openai:gpt-5.4"

export const CODEVALANCHE_DEFAULT_MODEL_ID = CODEVALANCHE_FLASH_GEMINI_MODEL_ID
const CODEVALANCHE_DEFAULT_GEMINI_MODEL_ID = "gemini:gemini-3.1-pro"
const CODEVALANCHE_FAST_GEMINI_MODEL_ID = "gemini:gemini-3.5-flash"

export const CODEVALANCHE_ALLOWED_OPENAI_MODEL_IDS = [
  CODEVALANCHE_FAST_OPENAI_MODEL_ID,
  CODEVALANCHE_CODING_OPENAI_MODEL_ID,
  CODEVALANCHE_ADVANCED_OPENAI_MODEL_ID,
  "openai:gpt-5.5",
  "openai:gpt-6-astra",
  "openai:gpt-6-sol",
  "openai:gpt-6-luna",
] as const

export const CODEVALANCHE_OPENAI_GPT_61_SOL_MODEL_ID = "openai:gpt-6.1-sol"
/** Public API metadata is bookmarkable; it does not widen text-model authority. */
export const CODEVALANCHE_KNOWN_OPENAI_API_MODEL_IDS = [
  ...CODEVALANCHE_ALLOWED_OPENAI_MODEL_IDS,
  CODEVALANCHE_OPENAI_GPT_61_SOL_MODEL_ID,
] as const

export const CODEVALANCHE_ALLOWED_GEMINI_MODEL_IDS = [
  CODEVALANCHE_FLASH_LITE_GEMINI_MODEL_ID,
  CODEVALANCHE_FLASH_GEMINI_MODEL_ID,
  CODEVALANCHE_FAST_GEMINI_MODEL_ID,
  CODEVALANCHE_DEFAULT_GEMINI_MODEL_ID,
] as const

/**
 * DeepSeek BYOK. Spelled with the SAME ids the browser-safe DeepSeek contract
 * defines, so the allow-list, the picker and the wire cannot drift: an id this
 * list carries that `resolveDeepSeekModel` does not serve would be an allowed
 * model with no route.
 *
 * `AUDIT-DEAD-CODE-20260902.md` group 11: the runtime shipped complete and
 * registered while this list said the provider did not exist, which is what
 * made a finished BYOK route unreachable from every product surface.
 */
const CODEVALANCHE_ALLOWED_DEEPSEEK_MODEL_IDS = [
  DEEPSEEK_FLASH_MODEL_ID,
  DEEPSEEK_V4_PRO_MODEL_ID,
  // The retired ids, which are not offered anywhere but are still named by
  // conversations saved before 2026-09-11. `resolveDeepSeekModel` resolves
  // them to Flash, so the invariant above holds: every id on this list has a
  // route. Dropping them would refuse a saved conversation at dispatch.
  ...DEEPSEEK_LEGACY_MODEL_IDS,
] as const

/**
 * Z.ai BYOK. Spelled from the SAME capability contract the runtime and the
 * desktop picker bridge already build their model ids from
 * (`CODEVALANCHE_ZAI_MODEL_CAPABILITIES` in `zaiModelReasoningContract.ts`),
 * qualified with the `zai:` prefix `zaiTextModelRuntime.ts` strips before
 * dispatch.
 *
 * This list was empty until now: `CODEVALANCHE_ALLOWED_MODEL_IDS` carried
 * OpenAI, Gemini and DeepSeek but never named a single `zai:` id, so
 * `isAllowedCodevalancheModelId` refused every GLM model even with a
 * connected ZAI_API_KEY — the exact defect `AUDIT-DEAD-CODE-20260902.md`
 * group 11 already named and fixed once for DeepSeek: a complete, registered
 * runtime a policy allow-list forgot to admit.
 */
export const CODEVALANCHE_ALLOWED_ZAI_MODEL_IDS = CODEVALANCHE_ZAI_MODEL_CAPABILITIES.map(
  (capability) => `zai:${capability.modelId}`,
) as readonly string[]

export const CODEVALANCHE_ALLOWED_MODEL_IDS = [
  ...CODEVALANCHE_ALLOWED_OPENAI_MODEL_IDS,
  ...CODEVALANCHE_ALLOWED_GEMINI_MODEL_IDS,
  ...CODEVALANCHE_ALLOWED_DEEPSEEK_MODEL_IDS,
  ...CODEVALANCHE_ALLOWED_ZAI_MODEL_IDS,
] as const

const CODEVALANCHE_ALLOWED_MODEL_ID_SET = new Set<string>(CODEVALANCHE_ALLOWED_MODEL_IDS)

export function normalizeConfiguredTextModelId(modelId: string): string {
  const trimmed = modelId.trim()
  const normalizedBareModelId = trimmed.toLowerCase()
  if (normalizedBareModelId === CODEVALANCHE_AUTO_MODEL_ID) {
    return CODEVALANCHE_AUTO_MODEL_ID
  }
  // A fully-qualified id (one carrying a `provider:` prefix) is the caller's
  // explicit provider choice. Normalize only the provider prefix; preserve
  // the trimmed opaque model suffix exactly because local runtimes may treat
  // model ids as case-sensitive. This is the
  // observable-routing invariant (AGENTS.md rule 10: "No silent model fallback").
  // Previously the function special-cased each known prefix and then had a
  // catch-all `gemini:${trimmed}` that silently rewrote ANY unrecognized
  // qualified id — including catalog providers (codex, anthropic-cli,
  // deepseek, grok) and unknown prefixes (acme:…, fakellm:…) —
  // to Gemini, hiding the misroute. A qualified suffix is now never rewritten;
  // unknown prefixes stay observable so the desktop policy / runtime resolver
  // can reject them explicitly rather than burying them behind Gemini.
  //
  // The recognized families below are listed explicitly for documentation and
  // to keep this branch's intent readable; the general rule is "has a colon".
  const providerSeparatorIndex = trimmed.indexOf(":")
  if (providerSeparatorIndex >= 0) {
    const providerId = trimmed.slice(0, providerSeparatorIndex).trim().toLowerCase()
    const opaqueModelId = trimmed.slice(providerSeparatorIndex + 1).trim()
    return `${providerId}:${opaqueModelId}`
  }
  // Bare ids map through the provider seam's own grammar
  // (resolveTextModelProviderId): gpt-/chatgpt-/o1/o3/o4 → openai,
  // claude- → anthropic, gemini- → gemini, glm- → zai. Keeping one grammar
  // prevents private substring shortcuts from drifting — the historical
  // `startsWith("o")` shortcut captured "opus"/"ollama-…"/"openai" as OpenAI
  // ids, a silent cross-provider capture (PR-0003).
  try {
    const bareProviderId = resolveTextModelProviderId(normalizedBareModelId)
    return `${bareProviderId}:${normalizedBareModelId}`
  } catch {
    // Unknown bare ids stay observable; they never default to any provider.
    // The strict provider seam or exact catalog rejects unrecognized values.
    return normalizedBareModelId
  }
}

export function isAllowedCodevalancheModelId(modelId: string): boolean {
  return CODEVALANCHE_ALLOWED_MODEL_ID_SET.has(normalizeConfiguredTextModelId(modelId))
}

function readCodevalancheModelEnvironment(): NodeJS.ProcessEnv {
  if (typeof process !== "undefined") return process.env
  throw new CodevalancheModelEnvironmentUnavailableError()
}

/** Browser selection comes from the PC catalog, never the viewer environment. */
class CodevalancheModelEnvironmentUnavailableError extends Error {
  readonly code = "model_environment_unavailable" as const
  constructor() {
    super("The PC model environment is unavailable; read the PC model catalog.")
    this.name = "CodevalancheModelEnvironmentUnavailableError"
  }
}

export function resolveDefaultCodevalancheSelectionId(env: NodeJS.ProcessEnv = readCodevalancheModelEnvironment()): string {
  return resolveCodevalancheModelRoutingMode(env) === "auto"
    ? CODEVALANCHE_AUTO_MODEL_ID
    : resolveDefaultCodevalancheModelId(env)
}

export function resolveCodevalancheModelRoutingMode(env: NodeJS.ProcessEnv = readCodevalancheModelEnvironment()): "auto" | "manual" {
  const configured = env.CODEVALANCHE_AI_ROUTING_MODE?.trim().toLowerCase()
  if (configured === "manual") return "manual"
  if (configured === "auto") return "auto"
  return "auto"
}

/**
 * Typed refusal for a configured default model id that does not identify a
 * provider in Codevalanche's catalog. Callers surface it; they never substitute
 * another provider for an explicit-but-broken configuration (PR-0007).
 */
export class CodevalancheConfiguredDefaultModelError extends Error {
  readonly code = "configured_default_model_unroutable" as const
  readonly configuredValue: string
  readonly normalizedModelId: string
  readonly sourceEnvKey: string

  constructor(input: { configuredValue: string; normalizedModelId: string; sourceEnvKey: string }) {
    super(
      `Configured default model "${input.configuredValue}" (${input.sourceEnvKey}) does not identify a provider in Codevalanche's catalog. ` +
        "Fix or remove the configured value; Codevalanche refuses to substitute another provider.",
    )
    this.name = "CodevalancheConfiguredDefaultModelError"
    this.configuredValue = input.configuredValue
    this.normalizedModelId = input.normalizedModelId
    this.sourceEnvKey = input.sourceEnvKey
  }
}

export function resolveDefaultCodevalancheModelId(env: NodeJS.ProcessEnv = readCodevalancheModelEnvironment()): string {
  const configuredValues: ReadonlyArray<readonly [string, string | undefined]> = [
    ["AI_DEFAULT_MODEL", env.AI_DEFAULT_MODEL],
    ["OPENAI_MODEL", env.OPENAI_MODEL],
    ["GEMINI_MODEL", env.GEMINI_MODEL],
  ]

  for (const [sourceEnvKey, configured] of configuredValues) {
    if (typeof configured !== "string" || configured.trim().length === 0) continue
    const normalized = normalizeConfiguredTextModelId(configured)
    if (normalized === CODEVALANCHE_AUTO_MODEL_ID) {
      return CODEVALANCHE_DEFAULT_MODEL_ID
    }
    // The highest-priority configured value is the operator's explicit choice:
    // honor it whenever it identifies a catalog provider, and refuse loudly
    // when it does not. Skipping to a lower-priority variable (or the platform
    // default) silently substitutes another provider — the PR-0007 defect.
    if (resolveCodevalancheModelProviderDriverId(normalized) !== null) {
      return normalized
    }
    throw new CodevalancheConfiguredDefaultModelError({
      configuredValue: configured.trim(),
      normalizedModelId: normalized,
      sourceEnvKey,
    })
  }

  return CODEVALANCHE_DEFAULT_MODEL_ID
}

export function resolveCodevalancheAutoModelId(input: {
  env?: NodeJS.ProcessEnv
  hasAttachments?: boolean
  mode?: "write" | "evaluate" | "plan"
  tier?: 1 | 2 | 3
} = {}): string {
  const env = input.env ?? readCodevalancheModelEnvironment()
  if (input.hasAttachments) {
    return readConfiguredConcreteModelId(env.CODEVALANCHE_AI_AUTO_ATTACHMENT_MODEL) ?? CODEVALANCHE_FLASH_GEMINI_MODEL_ID
  }
  if (input.tier === 1) {
    return readConfiguredConcreteModelId(env.CODEVALANCHE_AI_AUTO_TIER_1_MODEL) ?? CODEVALANCHE_FLASH_LITE_GEMINI_MODEL_ID
  }
  if (input.tier === 2) {
    return readConfiguredConcreteModelId(env.CODEVALANCHE_AI_AUTO_TIER_2_MODEL) ?? CODEVALANCHE_FLASH_GEMINI_MODEL_ID
  }
  if (input.tier === 3) {
    return readConfiguredConcreteModelId(env.CODEVALANCHE_AI_AUTO_TIER_3_MODEL) ?? CODEVALANCHE_FLASH_GEMINI_MODEL_ID
  }
  if (input.mode === "plan" || input.mode === "evaluate") {
    return readConfiguredConcreteModelId(env.CODEVALANCHE_AI_AUTO_READ_MODEL) ?? CODEVALANCHE_FLASH_LITE_GEMINI_MODEL_ID
  }
  return readConfiguredConcreteModelId(env.CODEVALANCHE_AI_AUTO_WRITE_MODEL) ?? CODEVALANCHE_FLASH_GEMINI_MODEL_ID
}

function readConfiguredConcreteModelId(value: string | undefined) {
  if (typeof value !== "string" || value.trim().length === 0) {
    return null
  }
  const normalized = normalizeConfiguredTextModelId(value)
  return normalized === CODEVALANCHE_AUTO_MODEL_ID ? null : normalized
}
