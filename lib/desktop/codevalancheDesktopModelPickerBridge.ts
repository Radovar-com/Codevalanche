/**
 * codevalancheDesktopModelPickerBridge.ts
 *
 * Pure helper functions that convert Codevalanche Desktop provider definitions
 * into model-picker-compatible structures.
 *
 * Rules:
 * - No live HTTP calls (no unmanaged local runtime network requests).
 * - No side effects.
 * - Remote providers are fail-closed unless they declare concrete executable models.
 * - Setup-only local-auto placeholders exist only for local providers.
 */

import { classifyCodevalancheModelSelection } from "../ai/codevalancheProviderContracts.ts"
import { CODEVALANCHE_HARNESS_DEFAULT_MODEL_ID, CODEVALANCHE_HARNESS_DEFAULT_MODEL_LABEL } from "../ai/codevalancheHarnessDefaultModel.ts"
import type { CodevalancheDesktopAiProviderDefinition } from "./codevalancheDesktopProviderCatalog.ts"
import { CODEVALANCHE_DESKTOP_AI_PROVIDERS } from "./codevalancheDesktopProviderCatalog.ts"
import { CODEVALANCHE_DESKTOP_CLAUDE_CLI_MODELS } from "./codevalancheDesktopClaudeCliModels.ts"
import { CODEVALANCHE_DESKTOP_CODEX_MODEL_CAPABILITIES } from "./codevalancheDesktopCodexModelContract.ts"
import { readCodevalancheCodexHarnessPinnedModelName } from "./codevalancheDesktopCodexHarnessModelNames.ts"
import {
  CODEVALANCHE_ALLOWED_GEMINI_MODEL_IDS,
  CODEVALANCHE_KNOWN_OPENAI_API_MODEL_IDS,
} from "../ai/codevalancheModelPolicy.ts"
import { CODEVALANCHE_ZAI_MODEL_CAPABILITIES } from "../ai/providers/zaiModelReasoningContract.ts"
// Browser-safe contracts only. Importing these ids from the provider RUNTIMES
// dragged their outbound HTTP client (node:dns, node:net) and pricing catalog
// (node:fs) into the Studio client bundle and broke the /studio build.
import {
  MOONSHOT_KIMI_K3_DISPLAY_NAME,
  MOONSHOT_KIMI_K3_MODEL_ID,
} from "../ai/providers/moonshotModelContract.ts"
import {
  META_MUSE_SPARK_DISPLAY_NAME,
  META_MUSE_SPARK_MODEL_ID,
} from "../ai/providers/metaModelContract.ts"
import {
  GROK_4_5_DISPLAY_NAME,
  GROK_4_5_MODEL_ID,
} from "../ai/providers/grokModelContract.ts"
import { DEEPSEEK_MODELS } from "../ai/providers/deepseekModelContract.ts"
import { overlayCodevalancheRemoteModelCatalogOptions } from "../ai/codevalancheRemoteModelCatalog.ts"

// ---------------------------------------------------------------------------
// Model-picker types (mirrors CodevalancheChatModelOption without React dependency)
// ---------------------------------------------------------------------------

export type DesktopLocalModelOption = {
  /** Namespaced model id, e.g. "creator-local:local-auto" */
  id: string
  /** Human-readable label shown in the picker */
  label: string
  /** Provider group identifier */
  providerId: string
  /** Whether the model requires a remote API key */
  requiresApiKey: boolean
  /** Whether this model can run offline / on local hardware */
  isLocalOfflineCapable: boolean
  /** Static placeholder – not yet discovered from a live endpoint */
  isStaticPlaceholder: boolean
}

export type DesktopProviderGroup = {
  providerId: string
  providerLabel: string
  /** "remote_api" | "remote_subscription" | "local_http" | "local_process" */
  kind: CodevalancheDesktopAiProviderDefinition["kind"]
  requiresApiKey: boolean
  isLocalOfflineCapable: boolean
  models: DesktopLocalModelOption[]
}

// ---------------------------------------------------------------------------
// Static placeholder suffix used for local-auto models
// ---------------------------------------------------------------------------

const LOCAL_AUTO_SUFFIX = "local-auto"

/**
 * Codex's own picker lists models only — it has no "Default" row — so neither
 * does this list (owner, 11 Oct 2026: only the harness's native options). A
 * conversation that already stores the retired `codex:` Default selection
 * still resolves and launches through the stored-only row below.
 */
export const CODEVALANCHE_DESKTOP_CODEX_MODELS: readonly DesktopLocalModelOption[] = [
  ...CODEVALANCHE_DESKTOP_CODEX_MODEL_CAPABILITIES.map((capability) => ({
    id: capability.qualifiedModelId,
    label: capability.label,
    providerId: "codex",
    requiresApiKey: false,
    isLocalOfflineCapable: false,
    isStaticPlaceholder: false,
  })),
]

/**
 * The retired Codex "Default (from the harness settings)" selection (#120),
 * served ONLY as a stored-only row: never offered or listed (the phone reads
 * `models` and never sees it), kept so a conversation that already holds it
 * resolves and launches with no `model`, exactly as before.
 */
export const CODEVALANCHE_DESKTOP_CODEX_STORED_ONLY_MODELS: readonly DesktopLocalModelOption[] = [
  {
    id: `codex:${CODEVALANCHE_HARNESS_DEFAULT_MODEL_ID}`,
    label: CODEVALANCHE_HARNESS_DEFAULT_MODEL_LABEL,
    providerId: "codex",
    requiresApiKey: false,
    isLocalOfflineCapable: false,
    isStaticPlaceholder: false,
  },
]

const CONCRETE_REMOTE_MODEL_LABELS: Readonly<Record<string, string>> = {
  "openai:gpt-4o-mini": "GPT-4o Mini",
  "openai:gpt-5-mini": "GPT-5 Mini",
  "openai:gpt-5.4": "GPT-5.4",
  "openai:gpt-5.5": "GPT-5.5",
  "openai:gpt-6.1-sol": "GPT-6.1 Sol",
  "openai:gpt-6-astra": "GPT-6 Astra",
  "openai:gpt-6-sol": "GPT-6 Sol",
  "openai:gpt-6-luna": "GPT-6 Luna",
  "gemini:gemini-2.5-flash-lite": "Gemini 2.5 Flash Lite",
  "gemini:gemini-2.5-flash": "Gemini 2.5 Flash",
  "gemini:gemini-3.5-flash": "Gemini 3.5 Flash",
  "gemini:gemini-3.1-pro": "Gemini 3.1 Pro",
  "anthropic:claude-3-5-haiku-latest": "Claude 3.5 Haiku",
  "anthropic:claude-opus-5-6": "Claude Opus 5.6",
  "anthropic:claude-opus-5-5": "Claude Opus 5.5",
  "anthropic:claude-sonnet-5-6": "Claude Sonnet 5.6",
  "anthropic:claude-sonnet-5-5": "Claude Sonnet 5.5",
  "anthropic:claude-fable-5-1": "Claude Fable 5.1",
  "anthropic:claude-haiku-4-5-20251001": "Claude Haiku 4.5",
  "anthropic:claude-haiku-5-5": "Claude Haiku 5.5",
}

/**
 * The picker label for a concrete remote model with no curated display name.
 *
 * Migrated onto the shared classifier. The previous reading relied on
 * `indexOf(":")` returning -1 for an unqualified id so that `slice(0)`
 * happened to return the whole string; an id whose prefix names no driver was
 * still chopped. The suffix stays byte-exact so a curated label is the only
 * thing that ever changes a model's spelling.
 *
 * A model that runs in the Codex harness (every OpenAI API-key row) is called
 * what Codex calls it, ahead of the curated label (owner, 12 Oct 2026; see
 * codevalancheDesktopCodexHarnessModelNames.ts). The curated label stays for
 * a model Codex does not name.
 */
function buildConcreteRemoteModelLabel(modelId: string): string {
  const curated = readCodevalancheCodexHarnessPinnedModelName(modelId) ?? CONCRETE_REMOTE_MODEL_LABELS[modelId]
  if (curated) return curated
  const selection = classifyCodevalancheModelSelection(modelId)
  return selection.kind === "qualified" ? selection.modelId : modelId
}

function buildConcreteRemoteApiModels(input: {
  providerId: string
  modelIds: readonly string[]
}): DesktopLocalModelOption[] {
  return input.modelIds.map((modelId) => ({
    id: modelId,
    label: buildConcreteRemoteModelLabel(modelId),
    providerId: input.providerId,
    requiresApiKey: true,
    isLocalOfflineCapable: false,
    isStaticPlaceholder: false,
  }))
}

export const CODEVALANCHE_DESKTOP_OPENAI_MODELS: readonly DesktopLocalModelOption[] =
  buildConcreteRemoteApiModels({
    providerId: "openai",
    modelIds: CODEVALANCHE_KNOWN_OPENAI_API_MODEL_IDS,
  })

/**
 * Owner, 11 Oct 2026 ("Gemini gets Auto if that is what Gemini calls it"):
 * Gemini CLI's own /model menu leads with "Auto" (value `auto`, its
 * `GEMINI_MODEL_ALIAS_AUTO`), and `auto` is also what the CLI runs when no
 * model is configured (`loadCliConfig`: `defaultModel = "auto"`, 0.63.0). The
 * row launches verbatim as `--model auto`; Gemini CLI routes it itself. Not in
 * CODEVALANCHE_ALLOWED_GEMINI_MODEL_IDS: that list is the Gemini API's, and
 * `auto` is a Gemini CLI word, not an API model.
 */
export const CODEVALANCHE_DESKTOP_GEMINI_AUTO_MODEL_ID = "gemini:auto"

export const CODEVALANCHE_DESKTOP_GEMINI_MODELS: readonly DesktopLocalModelOption[] = [
  {
    id: CODEVALANCHE_DESKTOP_GEMINI_AUTO_MODEL_ID,
    label: "Auto",
    providerId: "gemini",
    requiresApiKey: true,
    isLocalOfflineCapable: false,
    isStaticPlaceholder: false,
  },
  ...buildConcreteRemoteApiModels({
    providerId: "gemini",
    modelIds: CODEVALANCHE_ALLOWED_GEMINI_MODEL_IDS,
  }),
]

/**
 * Concrete current Anthropic API ids from the official vendor snapshot.
 * Kept distinct from subscription model availability and Claude Code aliases.
 */
export const CODEVALANCHE_DESKTOP_ANTHROPIC_MODELS: readonly DesktopLocalModelOption[] =
  buildConcreteRemoteApiModels({
    providerId: "anthropic",
    modelIds: [
      "anthropic:claude-opus-5-6",
      "anthropic:claude-opus-5-5",
      "anthropic:claude-sonnet-5-6",
      "anthropic:claude-sonnet-5-5",
      "anthropic:claude-fable-5-1",
      "anthropic:claude-haiku-4-5-20251001",
      "anthropic:claude-haiku-5-5",
    ],
  })

/**
 * Z.ai API-key models (pay per token). Requires ZAI_API_KEY.
 * GLM-5.2 is the flagship coding model (1M context, reasoning_effort).
 */
export const CODEVALANCHE_DESKTOP_ZAI_MODELS: readonly DesktopLocalModelOption[] =
  CODEVALANCHE_ZAI_MODEL_CAPABILITIES.map((capability) => ({
    id: `zai:${capability.modelId}`,
    label: capability.label,
    providerId: "zai",
    requiresApiKey: true,
    isLocalOfflineCapable: false,
    isStaticPlaceholder: false,
  }))

/**
 * Z.ai Coding Plan models (subscription / OAuth). No per-token cost.
 * Executed only through the installed ZCode protocol and its OAuth credential.
 */
export const CODEVALANCHE_DESKTOP_ZAI_PLAN_MODELS: readonly DesktopLocalModelOption[] =
  CODEVALANCHE_ZAI_MODEL_CAPABILITIES.map((capability) => ({
    id: `zai-plan:${capability.modelId}`,
    label: `${capability.label} (Coding Plan)`,
    providerId: "zai-plan",
    requiresApiKey: false,
    isLocalOfflineCapable: false,
    isStaticPlaceholder: false,
  }))

/**
 * Moonshot API-key models (pay per token). Requires MOONSHOT_API_KEY.
 * One concrete attested route: Kimi K3, text chat and streaming only.
 */
export const CODEVALANCHE_DESKTOP_MOONSHOT_MODELS: readonly DesktopLocalModelOption[] = [
  {
    id: MOONSHOT_KIMI_K3_MODEL_ID,
    label: MOONSHOT_KIMI_K3_DISPLAY_NAME,
    providerId: "moonshot",
    requiresApiKey: true,
    isLocalOfflineCapable: false,
    isStaticPlaceholder: false,
  },
]

/**
 * Meta API-key models (pay per token). Requires META_API_KEY.
 * One concrete attested route: Muse Spark 1.3, text chat and streaming only.
 *
 * The `-contributor` model ids Meta also publishes are deliberately absent:
 * they trade a ~92% discount for permission to train on the prompts and
 * outputs, which is the owner's decision to make and not a default the picker
 * may take on a user's behalf.
 */
export const CODEVALANCHE_DESKTOP_META_MODELS: readonly DesktopLocalModelOption[] = [
  {
    id: META_MUSE_SPARK_MODEL_ID,
    label: META_MUSE_SPARK_DISPLAY_NAME,
    providerId: "meta",
    requiresApiKey: true,
    isLocalOfflineCapable: false,
    isStaticPlaceholder: false,
  },
]

/**
 * DeepSeek API-key models (pay per token). Requires DEEPSEEK_API_KEY.
 *
 * Two concrete attested routes, taken from the browser-safe contract the
 * runtime itself resolves against, so the picker cannot offer an id
 * `resolveDeepSeekModel` refuses. Both run thinking mode by default, so either
 * can spend its whole shared budget on hidden reasoning; the runtime turns that
 * into a typed refusal rather than a blank answer, which is why it is safe to
 * offer here.
 *
 * The list follows the vendor catalog rather than restating it: when
 * `deepseek-chat` / `deepseek-reasoner` were replaced by `deepseek-flash` and
 * `deepseek-v4-pro` (2026-09-11) this group changed with the contract and
 * nothing here needed editing. The retired ids resolve but are not offered.
 *
 * This group was empty until `AUDIT-DEAD-CODE-20260902.md` group 11 was closed.
 * The sentence it carried — "no generic text runtime" — had been false since
 * `deepseekChatCompletionsRuntime.ts` landed and was registered in
 * `lib/ai/providers/registry.ts`.
 */
export const CODEVALANCHE_DESKTOP_DEEPSEEK_MODELS: readonly DesktopLocalModelOption[] =
  DEEPSEEK_MODELS.map((model) => ({
    id: model.modelId,
    label: model.displayName,
    providerId: "deepseek",
    requiresApiKey: true,
    isLocalOfflineCapable: false,
    isStaticPlaceholder: false,
  }))

/**
 * xAI API-key models (pay per token). Requires XAI_API_KEY.
 * One concrete attested route: Grok 4.5 over the native Responses API,
 * text chat and streaming only.
 */
export const CODEVALANCHE_DESKTOP_GROK_MODELS: readonly DesktopLocalModelOption[] = [
  {
    id: GROK_4_5_MODEL_ID,
    label: GROK_4_5_DISPLAY_NAME,
    providerId: "grok",
    requiresApiKey: true,
    isLocalOfflineCapable: false,
    isStaticPlaceholder: false,
  },
]

/**
 * Returns the static local-auto placeholder model id for a given provider.
 * e.g. "creator-local" → "creator-local:local-auto"
 */
export function buildLocalAutoModelId(providerId: string): string {
  return `${providerId}:${LOCAL_AUTO_SUFFIX}`
}

/**
 * Returns true when a model id is a static local-auto placeholder.
 */
export function isLocalAutoModelId(modelId: string): boolean {
  return modelId.endsWith(`:${LOCAL_AUTO_SUFFIX}`)
}

// ---------------------------------------------------------------------------
// Bridge: provider definition → provider group with static models
// ---------------------------------------------------------------------------

/**
 * Converts a single Codevalanche Desktop provider definition into a provider group.
 * Complete remote runtimes receive explicit concrete models, incomplete remote
 * runtimes receive no runnable models, and local providers receive a setup-only
 * local-auto placeholder until discovery supplies concrete models.
 *
 * No network calls are made. Local providers get `isLocalOfflineCapable = true`
 * and `requiresApiKey = false`.
 */
export function providerDefinitionToPickerGroup(
  definition: CodevalancheDesktopAiProviderDefinition,
): DesktopProviderGroup {
  const isLocal = definition.kind === "local_http" || definition.kind === "local_process"
  const isCodex = definition.id === "codex"
  const isClaudeCli = definition.id === "anthropic-cli"

  // W7-MODELS: the signed model catalog (codevalancheRemoteModelCatalog.ts)
  // relabels a built-in row and appends a model only it names. Remote groups
  // only: a local engine lists what is installed on this computer.
  const buildGroup = (models: readonly DesktopLocalModelOption[]): DesktopProviderGroup => ({
    providerId: definition.id,
    providerLabel: definition.label,
    kind: definition.kind,
    requiresApiKey: definition.secretRequired,
    isLocalOfflineCapable: isLocal,
    models: isLocal ? [...models] : overlayCodevalancheRemoteModelCatalogOptions(definition.id, models, (entry) => ({
      id: entry.id,
      label: entry.label,
      providerId: definition.id,
      requiresApiKey: definition.secretRequired,
      isLocalOfflineCapable: false,
      isStaticPlaceholder: false,
    })),
  })

  if (definition.id === "openai") {
    return buildGroup(CODEVALANCHE_DESKTOP_OPENAI_MODELS)
  }

  if (definition.id === "anthropic") {
    return buildGroup(CODEVALANCHE_DESKTOP_ANTHROPIC_MODELS)
  }

  if (definition.id === "gemini") {
    return buildGroup(CODEVALANCHE_DESKTOP_GEMINI_MODELS)
  }

  if (definition.id === "deepseek") {
    return buildGroup(CODEVALANCHE_DESKTOP_DEEPSEEK_MODELS)
  }

  if (definition.id === "grok") {
    return buildGroup(CODEVALANCHE_DESKTOP_GROK_MODELS)
  }

  if (isCodex) {
    return buildGroup(CODEVALANCHE_DESKTOP_CODEX_MODELS)
  }

  if (isClaudeCli) {
    return buildGroup(CODEVALANCHE_DESKTOP_CLAUDE_CLI_MODELS)
  }

  if (definition.id === "zai") {
    return buildGroup(CODEVALANCHE_DESKTOP_ZAI_MODELS)
  }

  if (definition.id === "zai-plan") {
    return buildGroup(CODEVALANCHE_DESKTOP_ZAI_PLAN_MODELS)
  }

  if (definition.id === "moonshot") {
    return buildGroup(CODEVALANCHE_DESKTOP_MOONSHOT_MODELS)
  }

  if (definition.id === "meta") {
    return buildGroup(CODEVALANCHE_DESKTOP_META_MODELS)
  }

  // Only local providers may have a local-auto setup placeholder. A future
  // remote catalog entry must opt into an explicit executable model list.
  if (!isLocal) {
    // No overlay here either: a remote provider without an executable list
    // stays fail-closed, whatever a catalog names for it.
    return { ...buildGroup([]), models: [] }
  }

  const staticModel: DesktopLocalModelOption = {
    id: buildLocalAutoModelId(definition.id),
    label: `${definition.label} - Auto`,
    providerId: definition.id,
    requiresApiKey: definition.secretRequired,
    isLocalOfflineCapable: isLocal,
    isStaticPlaceholder: true,
  }

  return buildGroup([staticModel])
}

/**
 * Converts all Codevalanche Desktop provider definitions into an array of
 * DesktopProviderGroup, ordered remote providers first then local.
 *
 * This is the main entry point for the model-picker discovery path.
 * It does NOT make live HTTP calls.
 */
export function buildDesktopProviderGroups(
  definitions: CodevalancheDesktopAiProviderDefinition[] = CODEVALANCHE_DESKTOP_AI_PROVIDERS,
): DesktopProviderGroup[] {
  const groups = definitions.map(providerDefinitionToPickerGroup)

  // Remote providers first, then local (preserves existing API-key provider ordering)
  return [
    ...groups.filter((g) => !g.isLocalOfflineCapable),
    ...groups.filter((g) => g.isLocalOfflineCapable),
  ]
}

/**
 * Returns only the local (offline-capable) provider groups.
 */
export function getLocalDesktopProviderGroups(
  definitions?: CodevalancheDesktopAiProviderDefinition[],
): DesktopProviderGroup[] {
  return buildDesktopProviderGroups(definitions).filter((g) => g.isLocalOfflineCapable)
}

/**
 * Returns only the remote (API-key-required) provider groups.
 */
export function getRemoteDesktopProviderGroups(
  definitions?: CodevalancheDesktopAiProviderDefinition[],
): DesktopProviderGroup[] {
  return buildDesktopProviderGroups(definitions).filter((g) => !g.isLocalOfflineCapable)
}

/**
 * Flattens all provider groups into a single list of DesktopLocalModelOption.
 * Useful for feeding into an existing model picker that expects a flat list.
 */
export function flattenDesktopModelOptions(
  definitions?: CodevalancheDesktopAiProviderDefinition[],
): DesktopLocalModelOption[] {
  return buildDesktopProviderGroups(definitions).flatMap((g) => g.models)
}

/**
 * The concrete, selectable models ONE provider offers, as {id, label} pairs —
 * never a placeholder ("Auto" local-setup rows carry no real model behind
 * them, so there is nothing a "show in model selector" toggle could mean for
 * one).
 *
 * This is the single source both sides of the model-visibility feature read
 * from: the Settings connection row renders a checkbox per entry here, and
 * `convertCodevalancheDesktopProvidersToModelPickerOptions` (the picker's own
 * admission pipeline) filters its output by the SAME ids, so a checkbox can
 * never name a model the picker would not otherwise have shown.
 */
export function listCodevalancheDesktopConnectionModelOptions(
  providerId: string,
): readonly { readonly id: string; readonly label: string }[] {
  const definition = CODEVALANCHE_DESKTOP_AI_PROVIDERS.find((entry) => entry.id === providerId)
  if (!definition) return []
  return providerDefinitionToPickerGroup(definition).models
    .filter((model) => !model.isStaticPlaceholder)
    .map((model) => ({ id: model.id, label: model.label }))
}

/**
 * Returns the three required static local placeholder model options:
 *   - creator-local:local-auto
 *   - lmstudio:local-auto
 *   - openai-compatible-local:local-auto
 *
 * These are always present and never require an API key.
 */
export function getStaticLocalPlaceholderModels(): DesktopLocalModelOption[] {
  const localProviderIds = ["creator-local", "lmstudio", "openai-compatible-local"] as const

  return localProviderIds.map((providerId) => {
    const definition = CODEVALANCHE_DESKTOP_AI_PROVIDERS.find((p) => p.id === providerId)
    if (!definition) {
      throw new Error(`[codevalancheDesktopModelPickerBridge] Missing provider definition for: ${providerId}`)
    }
    return providerDefinitionToPickerGroup(definition).models[0]!
  })
}

// ---------------------------------------------------------------------------
// The DEFAULT harness binding — F-9
// ---------------------------------------------------------------------------

/**
 * Which harness a model row is BOUND to when nobody has said otherwise.
 *
 * ## What was broken
 *
 * `resolveDefaultCodevalancheHarnessForDriver` returns the first harness the
 * registry declares for a driver — `claude-code` for every
 * Codevalanche-served local model. Wave 3 closed half of F-9 by publishing
 * `harnessAvailability` per row, so a caller can SEE that Codex is executable
 * for those models and completes a full agentic turn on them. The binding was
 * still the registry's first match on every response: a user who chose Codex
 * got Claude Code back on the next mount, and a caller that reads
 * `modelChoice` alone — the mobile bridge, an automation, a CLI — never saw a
 * second option at all.
 *
 * ## The rule, in order
 *
 *   1. the harness the user last ran this driver with, IF it can still run here
 *   2. otherwise the registry's default, IF it can run here
 *   3. otherwise the first harness that can
 *   4. otherwise the registry's default, unchanged
 *
 * Step 4 is what makes this safe to add everywhere: with no availability
 * projection and no memory — a fresh profile, a caller that publishes neither —
 * the answer is byte-for-byte the one this build already gives. And because
 * every step reads the SAME availability list the response publishes, this can
 * only ever REORDER what the registry and the host's executability verdict
 * already admit; it can never bind a harness the projection refused.
 */
export function resolveCodevalancheDesktopDefaultHarnessBinding(input: {
  /** `resolveDefaultCodevalancheHarnessForDriver`'s answer for this driver. */
  readonly registryDefault: string | null | undefined
  /** The per-row availability the host publishes, or null when it published none. */
  readonly availability?: readonly {
    readonly harnessId: string
    readonly executable: boolean
  }[] | null
  /** The harness this driver was last actually RUN with, if any. */
  readonly lastChosenHarnessId?: string | null
}): string | null {
  const registryDefault = (input.registryDefault || "").trim() || null
  const availability = Array.isArray(input.availability) ? input.availability : null
  if (!availability || availability.length === 0) return registryDefault
  const executable = availability.filter((entry) => entry?.executable === true)
  if (executable.length === 0) return registryDefault

  const remembered = (input.lastChosenHarnessId || "").trim().toLowerCase()
  const rememberedEntry = remembered
    ? executable.find((entry) => entry.harnessId.toLowerCase() === remembered)
    : undefined
  if (rememberedEntry) return rememberedEntry.harnessId

  const defaultEntry = registryDefault
    ? executable.find((entry) => entry.harnessId === registryDefault)
    : undefined
  if (defaultEntry) return defaultEntry.harnessId

  return executable[0]!.harnessId
}
