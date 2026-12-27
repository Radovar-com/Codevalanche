import { classifyCodevalancheModelSelection } from "../../../lib/ai/codevalancheProviderContracts.ts"
import { CODEVALANCHE_ZAI_MODEL_CAPABILITIES } from "../../../lib/ai/providers/zaiModelReasoningContract.ts"
import {
  translateCodevalancheStudio as studioT,
  type CodevalancheStudioLocaleKey,
} from "../../../lib/localization/codevalancheStudioLocalization.ts"

/** Opaque effort identifier declared by the selected native harness. */
export type ChatModelIntelligenceLevel = string

export type CodevalancheChatModelPolicyTier = "auto" | "fast" | "quality" | "preview" | "stable" | "advanced"
export type CodevalancheChatModelDesktopTier = "local" | "tier1" | "tier2" | "tier3"
export type CodevalancheChatModelOptionTier = CodevalancheChatModelPolicyTier | CodevalancheChatModelDesktopTier

export type CodevalancheChatModelPolicyOption = {
  id: string
  tier?: CodevalancheChatModelPolicyTier
  reasoningEfforts?: readonly ChatModelIntelligenceLevel[]
  defaultReasoningEffort?: ChatModelIntelligenceLevel | null
  /** The names a connected agent gave its own levels. */
  reasoningEffortLabels?: Readonly<Record<string, string>>
  /** The harness that runs this option (its exact binding); its levels and their names are that harness's. */
  harnessId?: string | null
}

type CodevalancheChatModelOptionLike = {
  id: string
  tier?: CodevalancheChatModelOptionTier | string | null
  reasoningEfforts?: readonly ChatModelIntelligenceLevel[]
  defaultReasoningEffort?: ChatModelIntelligenceLevel | null
  reasoningEffortLabels?: Readonly<Record<string, string>>
  harnessId?: string | null
  modelChoice?: { readonly harnessId?: string | null } | null
}

export const CODEVALANCHE_CHAT_MODEL_AUTO_ID = "auto"

/**
 * Each harness names its own effort levels, and the composer says exactly
 * those names (owner, 11 Oct 2026: "no other values, no other names"). There is
 * deliberately no table shared across harnesses: the same wire id is a
 * different word in each one (`xhigh` is Claude's "Extra" and Codex's "Extra
 * High"), so a vocabulary belongs to the harness that runs the model, never to
 * a raw value alone, and never to the model's vendor.
 *
 * The entries are bundle keys whose English is the harness's own word; only
 * the display text is looked up, at call time, so the reader's language
 * applies on every render (live defect #18, 10 Oct 2026). The wire ids stay
 * what the harness declares.
 */
type EffortVocabulary = Readonly<Record<string, CodevalancheStudioLocaleKey>>

/**
 * Claude's own words: the `effort_options` Claude ships (Claude 2.31226.1.0:
 * Low, Medium, High, "Extra" for xhigh, Max) and the "Ultracode" stop Claude's
 * effort menu adds after Max for Claude Code's `--effort ultracode`.
 */
const CLAUDE_EFFORT_VOCABULARY: EffortVocabulary = {
  low: "studio.control.effort.low",
  medium: "studio.control.effort.medium",
  high: "studio.control.effort.high",
  xhigh: "studio.control.effort.extra",
  max: "studio.control.effort.max",
  ultracode: "studio.control.effort.ultracode",
}

/**
 * Codex's own words (`composer.mode.local.reasoning.*.label`, Codex
 * 26.1007.2314.0): None, Minimal, Light, Medium, High, Extra High, Max, Ultra,
 * Persistent. Codex's `model/list` carries only a description per level, never a name.
 */
const CODEX_EFFORT_VOCABULARY: EffortVocabulary = {
  none: "studio.control.effort.none",
  minimal: "studio.control.effort.minimal",
  low: "studio.control.effort.light",
  medium: "studio.control.effort.medium",
  high: "studio.control.effort.high",
  xhigh: "studio.control.effort.extraHigh",
  max: "studio.control.effort.max",
  ultra: "studio.control.effort.ultra",
  persistent: "studio.control.effort.persistent",
}

/**
 * The levels the Codex app's model controls offer by default. Codex
 * 26.1007.2314.0 (app.asar, settings registry): `enabledReasoningEfforts`,
 * key `enabled-reasoning-efforts`, "Reasoning effort levels available in model
 * controls", default `[low, medium, high, xhigh, ultra, persistent]`; its model
 * controls keep a declared level only when that set (plus `persistent`) has it,
 * so Max stays off until the person turns it on in Codex. The Codex CLI TUI
 * likewise keeps Max and Ultra under "Advanced Reasoning".
 *
 * Ultra also passes `includeUltraReasoningEffort` in the app, which it reads
 * from its own Statsig gate `multiAgentMode` (1186680773): an account-side flag
 * outside the app-server protocol, so Codevalanche cannot read it. The
 * app-server's `model/list` declares `ultra` only on models that take it, and
 * that declaration is what this offer follows.
 *
 * Integrator decision (11 Oct 2026, the owner's "light, medium, high, ultra
 * high, ultra" for GPT 6 Astra): a Codex row offers the app-server's declared
 * levels intersected with this set. A level outside it (an older
 * conversation's Max) is still honoured where it was stored, never offered.
 */
export const CODEX_APP_DEFAULT_ENABLED_REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "ultra", "persistent"] as const
const CODEX_APP_OFFERED_EFFORTS: ReadonlySet<string> = new Set(CODEX_APP_DEFAULT_ENABLED_REASONING_EFFORTS)

/**
 * The vocabulary of the HARNESS that runs the model, never of its vendor
 * (owner, 11 Oct 2026: every rule applies to every harness). Claude Code says
 * Claude's words on every Claude Code route (subscription, API key, the
 * DeepSeek / Z.ai / Moonshot gateways, a local model); Codex says the Codex
 * app's on every Codex route (ChatGPT, API key, the Grok / Meta gateways, a
 * local model). ZCode names each GLM model's levels itself (below). Any other
 * harness has no vocabulary here: its own declared token is shown as it is.
 */
function readEffortVocabulary(harnessId: string | null): EffortVocabulary | null {
  switch (harnessId) {
    case "claude-code":
      return CLAUDE_EFFORT_VOCABULARY
    case "codex":
      return CODEX_EFFORT_VOCABULARY
    default:
      return null
  }
}

/** Spellings of the common levels a harness may declare outside its own vocabulary. */
const SHARED_EFFORT_SPELLINGS: Readonly<Record<string, CodevalancheStudioLocaleKey>> = {
  none: "studio.control.effort.none", nothink: "studio.control.effort.noThinking", minimal: "studio.control.effort.minimal",
  low: "studio.control.effort.low", light: "studio.control.effort.light", medium: "studio.control.effort.medium",
  high: "studio.control.effort.high", xhigh: "studio.control.effort.veryHigh", extrahigh: "studio.control.effort.veryHigh",
  max: "studio.control.effort.max", ultra: "studio.control.effort.ultra", persistent: "studio.control.effort.persistent",
}

/** The names zcode's own settings give each GLM model's levels (zcodeSubscriptionContract.ts). */
function readZaiEffortLabel(bareModelId: string, level: ChatModelIntelligenceLevel): string | null {
  if (bareModelId === "glm-5.2") {
    if (level === "low") return studioT("studio.control.effort.noThinking")
    if (level === "high") return studioT("studio.control.effort.high")
    if (level === "extra_high") return studioT("studio.control.effort.max")
  }
  if (bareModelId === "glm-5-turbo") {
    if (level === "low") return studioT("studio.control.effort.off")
    if (level === "high") return studioT("studio.control.effort.on")
  }
  return null
}

/**
 * A legacy option that names no harness keeps its driver's routing
 * (`CodevalancheModelChoice.harnessId`: "absent on legacy choices, which keep
 * today's driver-derived routing"). These are the drivers whose route is one
 * harness in `resolveDefaultCodevalancheHarnessForDriver` (pinned against it in
 * tests/codevalanche-reasoning-harness-vocabulary.test.mts); a gateway or
 * local option always carries its own binding and is never guessed here.
 */
const LEGACY_DRIVER_HARNESS: Readonly<Record<string, string>> = {
  "anthropic-cli": "claude-code",
  anthropic: "claude-code",
  codex: "codex",
  openai: "codex",
  "zai-plan": "zcode",
}

/** The model and the harness that runs it: the option's own binding, else its legacy driver route. */
function readChatModelLabelFamily(model: CodevalancheChatModelOptionLike | null | undefined): {
  driverId: string | null
  harnessId: string | null
  bareModelId: string
} {
  const selection = classifyCodevalancheModelSelection(model?.id ?? "")
  if (selection.kind !== "qualified") return { driverId: null, harnessId: null, bareModelId: "" }
  const bound = model?.harnessId?.trim() || model?.modelChoice?.harnessId?.trim() || null
  return {
    driverId: selection.driverId,
    harnessId: bound ?? (Object.hasOwn(LEGACY_DRIVER_HARNESS, selection.driverId) ? LEGACY_DRIVER_HARNESS[selection.driverId]! : null),
    bareModelId: selection.modelId.toLowerCase(),
  }
}

/** Test seam: the legacy driver routes the vocabulary falls back to. */
export const CODEVALANCHE_CHAT_MODEL_LEGACY_DRIVER_HARNESS = LEGACY_DRIVER_HARNESS

export function getChatModelIntelligenceLabel(
  model: CodevalancheChatModelOptionLike | null | undefined,
  level: ChatModelIntelligenceLevel,
): string {
  const { harnessId, bareModelId } = readChatModelLabelFamily(model)
  // A connected agent names its levels itself. OpenCode gives only the token.
  const own = model?.reasoningEffortLabels && Object.hasOwn(model.reasoningEffortLabels, level) ? model.reasoningEffortLabels[level] : undefined
  if (own && own !== level) return own
  if (harnessId === "zcode") {
    const zai = readZaiEffortLabel(bareModelId, level)
    if (zai !== null) return zai
  }
  const vocabulary = readEffortVocabulary(harnessId)
  const labelKey = vocabulary && Object.hasOwn(vocabulary, level) ? vocabulary[level] : undefined
  // A level the harness's vocabulary does not name (a newer CLI's token) is
  // shown as the harness declared it, never under another harness's word.
  if (labelKey) return studioT(labelKey)
  // A token no vocabulary names is never shown as it came; a few spellings of
  // the shared levels read as a word no harness owns ("Very high", never another harness's "Extra"), anything else as a neutral one.
  const spelled = SHARED_EFFORT_SPELLINGS[level.toLowerCase().replace(/[\s_-]+/g, "")]
  return spelled || !own ? studioT(spelled ?? "studio.control.effort.other") : own
}

export function getChatModelReasoningControlLabel(
  model: CodevalancheChatModelOptionLike | null | undefined,
): "Effort" | "Reasoning" {
  const family = readChatModelLabelFamily(model)
  return family.harnessId === "zcode" && family.bareModelId === "glm-5-turbo" ? "Reasoning" : "Effort"
}

export function normalizeChatModelPolicyTier(
  tier: CodevalancheChatModelOptionLike["tier"],
): CodevalancheChatModelPolicyTier | undefined {
  switch (tier) {
    case "auto":
    case "fast":
    case "quality":
    case "preview":
    case "stable":
    case "advanced":
      return tier
    case "local":
    case "tier1":
      return "fast"
    case "tier2":
      return "quality"
    case "tier3":
      return "advanced"
    default:
      return undefined
  }
}

export function toCodevalancheChatModelPolicyOption(
  model: CodevalancheChatModelOptionLike | null | undefined,
): CodevalancheChatModelPolicyOption | null {
  if (!model) return null
  const harnessId = model.harnessId?.trim() || model.modelChoice?.harnessId?.trim() || null
  return {
    id: model.id,
    tier: normalizeChatModelPolicyTier(model.tier),
    reasoningEfforts: model.reasoningEfforts,
    defaultReasoningEffort: model.defaultReasoningEffort,
    ...(model.reasoningEffortLabels ? { reasoningEffortLabels: model.reasoningEffortLabels } : {}),
    ...(harnessId ? { harnessId } : {}),
  }
}

/** A connected agent's announced levels, as a model option carries them. */
export function readCodevalancheReferenceEfforts(reference: {
  readonly reasoningEfforts?: readonly { readonly id: string; readonly label: string }[]
  readonly defaultReasoningEffort?: string
}) {
  if (!reference.reasoningEfforts?.length) return {}
  return {
    reasoningEfforts: reference.reasoningEfforts.map(level => level.id),
    reasoningEffortLabels: Object.fromEntries(reference.reasoningEfforts.map(level => [level.id, level.label])),
    ...(reference.defaultReasoningEffort ? { defaultReasoningEffort: reference.defaultReasoningEffort } : {}),
  }
}

export function getChatModelIntelligence(
  model: CodevalancheChatModelPolicyOption | null | undefined,
): ChatModelIntelligenceLevel | null {
  return getChatModelDefaultIntelligence(model)
}

const codexOfferedLevelsByDeclaration = new WeakMap<readonly ChatModelIntelligenceLevel[], readonly ChatModelIntelligenceLevel[]>()

/**
 * The levels the effort control offers (slider, `/effort`, a model switch):
 * the declared ones, except that a Codex row offers only what the Codex app's
 * own model controls offer (CODEX_APP_DEFAULT_ENABLED_REASONING_EFFORTS).
 */
export function getChatModelAvailableIntelligence(
  model: CodevalancheChatModelPolicyOption | null | undefined,
): readonly ChatModelIntelligenceLevel[] {
  const declared = getChatModelDeclaredIntelligence(model)
  // The Codex app's offer is Codex's, on every route Codex runs (ChatGPT, API
  // key, a gateway, a local model), and never another harness's.
  if (declared.length === 0 || readChatModelLabelFamily(model).harnessId !== "codex") return declared
  let offered = codexOfferedLevelsByDeclaration.get(declared)
  if (!offered) {
    const kept = declared.filter((level) => CODEX_APP_OFFERED_EFFORTS.has(level))
    offered = kept.length === declared.length ? declared : kept
    codexOfferedLevelsByDeclaration.set(declared, offered)
  }
  return offered
}

/**
 * Every level the model's harness declares and accepts: what a stored choice
 * is honoured against, offered or not.
 */
export function getChatModelDeclaredIntelligence(
  model: CodevalancheChatModelPolicyOption | null | undefined,
): readonly ChatModelIntelligenceLevel[] {
  if (!model) return []
  // An option that carries its own efforts wins: live discovery knows more than
  // a pinned contract, and must be able to narrow or widen what a model offers.
  if (model.reasoningEfforts && model.reasoningEfforts.length > 0) return model.reasoningEfforts
  // Otherwise fall back to what the model id declares.
  //
  // This module was already id-aware in one direction and not the other:
  // `getChatModelIntelligenceLabel` special-cases `glm-5.2` and `glm-5-turbo` by
  // bare model id to render "No thinking" / "Max", while this function read only
  // the option's own field. So Codevalanche knew what to CALL Z.ai's reasoning levels
  // and not that Z.ai had any — the picker offered no reasoning control for a
  // provider whose contract declares three levels.
  //
  // The efforts are read from the same contract the labels imply, rather than
  // re-listed here, so the two can never drift apart again.
  return readZaiDeclaredReasoningEfforts(model)
}

function readZaiDeclaredReasoningEfforts(
  model: CodevalancheChatModelPolicyOption,
): readonly ChatModelIntelligenceLevel[] {
  const { driverId, harnessId, bareModelId } = readChatModelLabelFamily(model)
  // These are ZCode's levels (the zcode settings Codevalanche writes), so only
  // a model ZCode runs has them. A Z.ai model through Claude Code (the `zai`
  // gateway) is Claude Code's: Claude Code declares no level for a gateway
  // model and its gateway launch passes no `--effort` (claudeCliExternalAgentProvider
  // `buildArgs`: `reasoningEffort` only on the subscription route), so it
  // offers none rather than ZCode's words for a value nothing would send.
  if ((driverId !== "zai" && driverId !== "zai-plan") || harnessId !== "zcode") return []
  const capability = CODEVALANCHE_ZAI_MODEL_CAPABILITIES.find(
    (entry) => entry.modelId.toLowerCase() === bareModelId,
  )
  return (capability?.supportedReasoningEfforts ?? []) as readonly ChatModelIntelligenceLevel[]
}

export function getChatModelIntelligenceSet(
  model: CodevalancheChatModelPolicyOption | null | undefined,
): ReadonlySet<ChatModelIntelligenceLevel> {
  return new Set(getChatModelAvailableIntelligence(model))
}

export function getChatModelHasReasoningControls(
  model: CodevalancheChatModelPolicyOption | null | undefined,
): boolean {
  return getChatModelAvailableIntelligence(model).length > 0
}

export function getChatModelRequestReasoningEffort(
  model: CodevalancheChatModelPolicyOption | null | undefined,
  requested: ChatModelIntelligenceLevel | null | undefined,
): ChatModelIntelligenceLevel | undefined {
  return coerceChatModelIntelligence(model, requested) ?? undefined
}

export function getChatModelDefaultIntelligence(
  model: CodevalancheChatModelPolicyOption | null | undefined,
): ChatModelIntelligenceLevel | null {
  if (!model) return null
  return model.defaultReasoningEffort ?? null
}

/**
 * The level to show and send: the person's own choice when this model declares
 * it, otherwise null -- "Default", the harness's own default (and the person's
 * own CLI setting), with no parameter sent. A model's declared default (Codex
 * "medium") is never applied as if the person had chosen it (owner, 9-10 Oct
 * 2026: the effort is sent only when the person picked a level). A declared
 * level the control no longer offers (a Codex Max stored before the Codex
 * app's offer was followed) is still the conversation's own and is kept.
 */
export function coerceChatModelIntelligence(
  model: CodevalancheChatModelPolicyOption | null | undefined,
  requested: ChatModelIntelligenceLevel | null | undefined,
): ChatModelIntelligenceLevel | null {
  return requested && getChatModelDeclaredIntelligence(model).includes(requested) ? requested : null
}

/** A level carried to another model only where that model offers it. */
export function coerceChatModelOfferedIntelligence(
  model: CodevalancheChatModelPolicyOption | null | undefined,
  requested: ChatModelIntelligenceLevel | null | undefined,
): ChatModelIntelligenceLevel | null {
  return requested && getChatModelAvailableIntelligence(model).includes(requested) ? requested : null
}
