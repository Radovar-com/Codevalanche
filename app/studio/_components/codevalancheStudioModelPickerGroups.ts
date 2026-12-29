import {
  resolveCodevalancheProviderDriverAlias,
  type CodevalancheProviderDriverId,
} from "../../../lib/ai/providerIdentity.ts"
import { classifyCodevalancheModelSelection } from "../../../lib/ai/codevalancheProviderContracts.ts"
import { isCodevalancheHarnessDefaultModelId } from "../../../lib/ai/codevalancheHarnessDefaultModel.ts"
import {
  resolveCodevalancheModelSource,
  resolveCodevalancheModelSourceCatalogKind,
} from "../../../lib/desktop/codevalancheDesktopModelSource.ts"
import {
  resolveCodevalancheStudioModelAccountState,
  type CodevalancheChatModelOption,
} from "./codevalancheStudioModelPickerCatalog.ts"
import { resolveCodevalancheStudioFriendlyAccountLabel } from "./codevalancheStudioAccountPresentation.ts"
import { formatCodevalancheStudioSubscriptionSource } from "../../../lib/localization/codevalancheStudioControlLocalization.ts"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"

export type CodevalancheStudioModelPickerGroup = {
  id: string
  label: string
  preferred: CodevalancheChatModelOption
  variants: CodevalancheChatModelOption[]
}

/**
 * Which kind of connection a source is. Subscriptions the user already pays
 * for, local runtimes with no per-token cost, and bring-your-own-key remotes —
 * the same three tiers the priority ladder below sorts by.
 */
export type CodevalancheStudioModelPickerSourceKind = "subscription" | "local" | "api-key" | "connected"

/**
 * ONE way to run a model: a connected account behind a subscription variant,
 * or an API-key / local variant as a whole.
 *
 * Owner design 2026-09-08: the picker shows ONE row per model, and the places
 * it can run are the row's sources. "GPT-5.5" used to be two rows (Codex
 * subscription, OpenAI API key) plus a chip per connected Codex account under
 * the first; now it is one row whose sources are [work account, personal
 * account, API key]. A model with a single source has nothing to choose, so
 * the row carries no chevron — but it still names its source (owner, 11 Oct
 * 2026: "for Claude or DeepSeek it is not clear whether it is subscription or
 * API"): every row of the OPEN picker says how the model is paid for. The
 * closed trigger names the model only (owner, 12 Oct 2026).
 *
 * Owner, 12 Oct 2026: a source is a distinct CONNECTION that can run. Two
 * models of one row bound to the same connection (Claude Code's own /model
 * alias `fable` beside `claude-fable-5-1`, both on the one subscription) are
 * one source, and a connection that cannot run (an API key never saved) is
 * none — "Fable 5.1" used to open onto two identical "Claude subscription"
 * rows.
 */
export type CodevalancheStudioModelPickerSource = {
  /** Stable within a group; safe to turn into a test id. */
  readonly id: string
  readonly kind: CodevalancheStudioModelPickerSourceKind
  readonly variant: CodevalancheChatModelOption
  /** The account this source binds to; null for API-key and local variants. */
  readonly connectionId: string | null
  /** Account alias/email for an account source; the source name otherwise. */
  readonly label: string
  /** The source name under an account label ("ChatGPT / Codex subscription"). */
  readonly detail: string | null
  /**
   * The short connection name the row's disclosure lists: "ChatGPT
   * subscription", "API key", a local runtime's name — plus the account when
   * one subscription has several ("ChatGPT subscription · Work").
   */
  readonly connectionLabel: string
  readonly isActive: boolean
}

/**
 * The kind of a source, read from the provider catalog's own `kind` — the one
 * declaration every surface already trusts — rather than restated per driver.
 * An unknown spelling keeps the historical "api-key" kind for ordering; its
 * LABEL never claims a key (see formatCodevalancheStudioModelSourceLabel).
 */
export function getCodevalancheStudioModelSourceKind(
  model: Pick<CodevalancheChatModelOption, "provider">,
): CodevalancheStudioModelPickerSourceKind {
  return resolveCodevalancheModelSourceCatalogKind(getCodevalancheStudioModelDriverId(model))
}

/**
 * What a source is called, per driver. Owner, 11 Oct 2026: the table and the
 * decision moved to `codevalancheDesktopModelSource.ts` so the models route
 * publishes the same source to the paired phone; this file keeps the words.
 */
export { CODEVALANCHE_MODEL_SOURCE_NAME_BY_DRIVER_ID } from "../../../lib/desktop/codevalancheDesktopModelSource.ts"

type ModelSourceLabelInput = Pick<CodevalancheChatModelOption, "provider" | "nativeSignIn" | "isLocalOfflineCapable" | "modelSource">

/**
 * THE source label — the one vocabulary for every row, the favorites, the
 * automation options and search: "Claude subscription", "API key · DeepSeek",
 * "Local", "Local · LM Studio", "Google account · Gemini". Never on a closed
 * model trigger (owner, 12 Oct 2026).
 */
export function formatCodevalancheStudioModelSourceLabel(
  model: ModelSourceLabelInput,
): string {
  // The decision is the lib's (shared with the phone through the models
  // route); only the words, in the UI locale, are decided here.
  const source = resolveCodevalancheModelSource(model)
  switch (source.kind) {
    case "connected":
      return studioT("studio.control.connectedProvider")
    case "google-account":
      return studioT("studio.modelSource.googleAccount", { provider: source.name })
    case "vertex-ai":
      return studioT("studio.modelSource.vertexAi")
    case "gemini-cli":
      return studioT("studio.modelSource.geminiCli")
    case "subscription":
      return formatCodevalancheStudioSubscriptionSource(source.name)
    case "local":
      return source.name ? studioT("studio.modelSource.localRuntime", { runtime: source.name }) : studioT("studio.modelSource.local")
    case "api-key":
      return studioT("studio.modelSource.apiKey", { provider: source.name })
  }
}

/**
 * The picker's question before it offers a model as a choice: can it run?
 * The component answers with the composer's readiness rule; this module cannot
 * import that rule (it reads the driver id from here). No answer: every model
 * counts as runnable, as before.
 */
export type CodevalancheStudioModelPickerRunnability = {
  readonly canRun?: (model: CodevalancheChatModelOption) => boolean
}

/**
 * What a model's source is read from: the connection it is BOUND to
 * (`modelChoice.driverId`, through the alias register), else its provider.
 * The provider is how the catalog filed the row; the binding is how it runs.
 */
function readCodevalancheStudioModelBindingIdentity(
  model: Pick<CodevalancheChatModelOption, "provider" | "nativeSignIn" | "modelChoice">,
): Pick<CodevalancheChatModelOption, "provider" | "nativeSignIn"> {
  const boundDriverId = resolveCodevalancheProviderDriverAlias(String(model.modelChoice?.driverId ?? ""))
  return { provider: boundDriverId ?? model.provider, nativeSignIn: model.nativeSignIn }
}

/**
 * Every source of one grouped model, in the group's priority order: one per
 * DISTINCT connection that can run (owner, 12 Oct 2026). Reads the catalog's
 * account state so the active source IS the option's bound account (never a
 * parallel bookkeeping of "which account is selected").
 *
 * A connection two models of the group share is listed once, through the
 * model a click on the row binds, else the selected one, else the priority-
 * first one — so the row's own binding is always one of its sources.
 */
export function listCodevalancheStudioModelPickerGroupSources(
  group: Pick<CodevalancheStudioModelPickerGroup, "variants"> & Partial<Pick<CodevalancheStudioModelPickerGroup, "preferred">>,
  selectedModelId: string,
  options: CodevalancheStudioModelPickerRunnability = {},
): CodevalancheStudioModelPickerSource[] {
  const slots: { rank: number; source: CodevalancheStudioModelPickerSource }[] = []
  const slotIndexByConnection = new Map<string, number>()
  const offer = (connectionKey: string, rank: number, source: CodevalancheStudioModelPickerSource) => {
    const index = slotIndexByConnection.get(connectionKey)
    if (index === undefined) {
      slotIndexByConnection.set(connectionKey, slots.length)
      slots.push({ rank, source })
    } else if (rank < slots[index]!.rank) {
      slots[index] = { rank, source }
    }
  }
  for (const variant of group.variants) {
    if (options.canRun && !options.canRun(variant)) continue
    const identity = readCodevalancheStudioModelBindingIdentity(variant)
    const kind = getCodevalancheStudioModelSourceKind(identity)
    // ONE vocabulary: the same words the row and the favorites print
    // ("Claude subscription", "API key · DeepSeek", "Local").
    const sourceLabel = formatCodevalancheStudioModelSourceLabel(identity)
    const connectionLabel = sourceLabel
    const driverKey = getCodevalancheStudioModelDriverId(identity) ?? String(identity.provider ?? "")
    const rank = variant.id === group.preferred?.id ? 0 : variant.id === selectedModelId ? 1 : 2
    const accountState = resolveCodevalancheStudioModelAccountState(variant)
    if (!accountState) {
      offer(`${driverKey}::${variant.modelChoice?.connectionId ?? ""}`, rank, {
        id: variant.id,
        kind,
        variant,
        connectionId: null,
        label: sourceLabel,
        detail: null,
        connectionLabel,
        isActive: variant.id === selectedModelId,
      })
      continue
    }
    const driverId = variant.modelChoice?.driverId ?? ""
    const severalAccounts = accountState.connections.length > 1
    for (const connection of accountState.connections) {
      const accountLabel = resolveCodevalancheStudioFriendlyAccountLabel(driverId, connection.alias)
      offer(`${driverKey}::${connection.connectionId}`, rank, {
        id: `${variant.id}::${connection.connectionId}`,
        kind,
        variant,
        connectionId: connection.connectionId,
        label: accountLabel,
        detail: sourceLabel,
        connectionLabel: severalAccounts ? `${connectionLabel} · ${accountLabel}` : connectionLabel,
        isActive: variant.id === selectedModelId
          && accountState.selected?.connectionId === connection.connectionId,
      })
    }
  }
  return slots.map((slot) => slot.source)
}

/**
 * The source a click on the group's ROW binds: the preferred variant, through
 * its bound account when it has one. Null when that account vanished — the
 * row's "Account unavailable" chip says so instead.
 */
export function findCodevalancheStudioModelPickerBoundSource(
  group: Pick<CodevalancheStudioModelPickerGroup, "preferred">,
  sources: readonly CodevalancheStudioModelPickerSource[],
): CodevalancheStudioModelPickerSource | null {
  const boundConnectionId = group.preferred.modelChoice?.connectionId ?? null
  return sources.find((source) => source.variant.id === group.preferred.id
    && (source.connectionId === null || source.connectionId === boundConnectionId)) ?? null
}

/**
 * The source line a row of the open picker prints for the model it currently
 * binds — on EVERY row, one source or several (owner, 11 Oct 2026): the bound
 * connection's label ("ChatGPT subscription · Work" when the subscription has
 * several accounts), else the model's own source name, which is also what a
 * row whose chosen account vanished says (its "Account unavailable" chip
 * carries that fact).
 */
export function resolveCodevalancheStudioModelPickerSourceLine(
  model: CodevalancheChatModelOption,
  bound: CodevalancheStudioModelPickerSource | null,
): string {
  return bound?.connectionLabel ?? formatCodevalancheStudioModelSourceLabel(readCodevalancheStudioModelBindingIdentity(model))
}

/**
 * The source line for a model's CURRENT binding: "ChatGPT subscription ·
 * maintainer@…" when the binding names one of several connected accounts, the plain
 * source name otherwise — the same words the rows and the favorites print.
 */
export function getCodevalancheStudioModelBindingSourceLabel(model: CodevalancheChatModelOption): string {
  const sourceLabel = formatCodevalancheStudioModelSourceLabel(readCodevalancheStudioModelBindingIdentity(model))
  const accountState = resolveCodevalancheStudioModelAccountState(model)
  if (!accountState?.selected) return sourceLabel
  const accountLabel = resolveCodevalancheStudioFriendlyAccountLabel(
    model.modelChoice?.driverId ?? "",
    accountState.selected.alias,
  )
  return `${sourceLabel} · ${accountLabel}`
}

/**
 * ONE row per MODEL, not per label spelling.
 *
 * The owner's picker read "6 Sol" and "6-Sol" as two rows (10 Oct 2026): the
 * OpenAI API key labels its model "GPT-6 Sol", the Codex subscription's live
 * `model/list` names the same model "GPT-6-Sol", and the old key — the label
 * with only whitespace folded — kept them apart. A model now joins a group
 * when EITHER its label (hyphens, underscores and spaces folded alike) OR its
 * cloud model id (`codex:gpt-6-sol` and `openai:gpt-6-sol` are both
 * `gpt-6-sol`; `claude:` and `anthropic:` likewise) matches. Local runtimes
 * keep the label key only: two runtimes may reuse a file name for different
 * weights, and nothing on the row would tell them apart.
 *
 * `preferred` — what a click on the row binds — is the selected variant, else
 * the variant the app's default names, else the priority-first one; among the
 * variants that can run when `canRun` answers and any does (owner, 12 Oct
 * 2026: a row never binds a connection it cannot run through when another of
 * its connections can, and a lone runnable one carries no chevron to reach).
 */
export function buildCodevalancheStudioModelPickerGroups(
  models: CodevalancheChatModelOption[],
  selectedModelId: string,
  defaultModelId?: string | null,
  options: CodevalancheStudioModelPickerRunnability = {},
): CodevalancheStudioModelPickerGroup[] {
  const groups: CodevalancheStudioModelPickerGroup[] = []
  const groupsByKey = new Map<string, CodevalancheStudioModelPickerGroup>()

  for (const model of models) {
    const label = model.label.trim() || model.id
    const keys = listCodevalancheStudioModelPickerGroupKeys(model, label)
    const existing = keys.map((key) => groupsByKey.get(key)).find((group) => group !== undefined)
    const group = existing ?? {
      id: keys[0]!.slice(keys[0]!.indexOf(":") + 1) || sanitizeCodevalancheModelPickerTestId(model.id),
      label,
      preferred: model,
      variants: [],
    }
    group.variants.push(model)
    if (!existing) groups.push(group)
    for (const key of keys) if (!groupsByKey.has(key)) groupsByKey.set(key, group)
  }

  for (const group of groups) {
    group.variants.sort((a, b) => {
      const priorityDelta =
        getCodevalancheStudioModelSourcePriority(a) - getCodevalancheStudioModelSourcePriority(b)
      if (priorityDelta !== 0) return priorityDelta
      return a.id.localeCompare(b.id)
    })
    const runnable = options.canRun ? group.variants.filter(options.canRun) : group.variants
    const candidates = runnable.length > 0 ? runnable : group.variants
    group.preferred = candidates.find((model) => model.id === selectedModelId)
      || candidates.find((model) => model.id === defaultModelId)
      || candidates[0]!
  }

  return groups
}

function listCodevalancheStudioModelPickerGroupKeys(model: CodevalancheChatModelOption, label: string): string[] {
  // A harness's "Default" row names no model: it is whatever THAT harness's
  // own settings choose, so it never joins another harness's row of the same
  // name (Claude's and Codex's Default rows used to collapse into one row).
  if (isCodevalancheHarnessDefaultModelId(model.id)) {
    return [`harness-default:${getCodevalancheStudioModelDriverId(model) ?? model.provider ?? ""}`]
  }
  // The same for a harness's own routing row ("Auto" in Gemini CLI's /model
  // menu, `gemini:auto`): the harness picks the model, so it is never another
  // harness's "Auto", nor Codevalanche's. The group id ("gemini-auto") stays
  // apart from the same harness's Default group id ("gemini").
  const qualified = classifyCodevalancheModelSelection(model.id)
  if (qualified.kind === "qualified" && qualified.modelId.trim().toLowerCase() === "auto") {
    return [`harness-auto:${qualified.driverId}-auto`]
  }
  const keys = [`label:${label.toLowerCase().replace(/[\s_-]+/g, " ").trim()}`]
  if (model.isStaticPlaceholder || getCodevalancheStudioModelSourceKind(model) === "local") return keys
  const selection = classifyCodevalancheModelSelection(model.id)
  if (selection.kind === "qualified") keys.push(`model:${selection.modelId.trim().toLowerCase()}`)
  return keys
}

/**
 * THE driver id behind a picker row.
 *
 * ONE resolution point for the whole picker: the source label below, the
 * ordering ladder further down and the provider MARK the picker draws all read
 * this function. It used to be two readers in this same file - a raw
 * `.trim().toLowerCase()` spelling for the label and the alias resolver for the
 * priority - so a persisted alias (`claude-cli`) sorted as Claude while
 * printing its raw spelling as its source name. A third reader added for the
 * mark would have let a row draw one vendor and announce another.
 */
export function getCodevalancheStudioModelDriverId(
  model: Pick<CodevalancheChatModelOption, "provider">,
): CodevalancheProviderDriverId | null {
  return resolveCodevalancheProviderDriverAlias(String(model.provider || ""))
}

/**
 * The model families an agent app can serve through itself (Antigravity runs
 * Gemini, Claude and GPT-OSS): the mark is the model maker's, the source line
 * under it still says which app runs it.
 */
const CODEVALANCHE_MODEL_FAMILY_BRAND_DRIVERS: readonly (readonly [RegExp, CodevalancheProviderDriverId])[] = [
  [/gemini|gemma/iu, "gemini"], [/claude|opus|sonnet|haiku/iu, "anthropic"], [/\bgpt|codex/iu, "openai"],
  [/grok/iu, "grok"], [/deepseek/iu, "deepseek"], [/glm/iu, "zai"], [/kimi/iu, "moonshot"], [/llama|muse/iu, "meta"],
]
const CODEVALANCHE_AGENT_HOSTED_DRIVERS: ReadonlySet<string> = new Set(["acp", "opencode", "pi"])

/**
 * The driver whose MARK a model row draws (owner, 21 Nov 2026: Antigravity's
 * Gemini models had no logo in the composer picker or the favorites). The
 * model's own driver, unless it runs through an agent app or a driver the
 * registry does not know: then the model maker's mark, from its name. Display
 * only; routing, limits and readiness keep `getCodevalancheStudioModelDriverId`.
 */
export function getCodevalancheStudioModelBrandDriverId(
  model: Pick<CodevalancheChatModelOption, "provider"> & { readonly id?: string; readonly label?: string },
): CodevalancheProviderDriverId | null {
  const driverId = getCodevalancheStudioModelDriverId(model)
  if (driverId && !CODEVALANCHE_AGENT_HOSTED_DRIVERS.has(driverId)) return driverId
  const name = `${model.label ?? ""} ${model.id ?? ""}`
  return CODEVALANCHE_MODEL_FAMILY_BRAND_DRIVERS.find(([pattern]) => pattern.test(name))?.[1] ?? driverId
}

/**
 * The mark for what the composer SHOWS when the chosen model is not one of the
 * listed rows (owner, 22 Nov 2026: "Gemini 3.8 Flash" through Antigravity drew
 * the generic bolt in the composer and the side chat, because the remembered
 * choice `acp:gemini-3.8-flash` names no listed variant). The listed model wins;
 * otherwise the remembered choice or id, read by the same family rule.
 */
export function getCodevalancheStudioShownModelBrandDriverId(input: {
  readonly selectedModel?: (Pick<CodevalancheChatModelOption, "provider"> & { readonly id?: string; readonly label?: string }) | null
  readonly choice?: { readonly driverId?: string | null; readonly modelId?: string | null } | null
  readonly modelId?: string | null
  readonly label?: string | null
}): CodevalancheProviderDriverId | null {
  if (input.selectedModel) return getCodevalancheStudioModelBrandDriverId(input.selectedModel)
  const id = input.choice?.modelId || input.modelId || ""
  const provider = input.choice?.driverId || (id.includes(":") ? id.slice(0, id.indexOf(":")) : "")
  if (!id && !input.label) return null
  return getCodevalancheStudioModelBrandDriverId({ provider, id, label: input.label ?? "" })
}

/** The model's source name; kept under its historical name for its readers. */
export function getCodevalancheStudioModelSourceLabel(
  model: ModelSourceLabelInput,
): string {
  return formatCodevalancheStudioModelSourceLabel(model)
}

export function canAdjustCodevalancheStudioModelIntelligence(input: {
  optionsModelId: string | null | undefined
  selectedModelId: string
}): boolean {
  return Boolean(input.optionsModelId && input.optionsModelId === input.selectedModelId)
}

export function sanitizeCodevalancheModelPickerTestId(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "model"
}

/**
 * The rank an unregistered provider spelling sorts at: LAST.
 *
 * Fail-closed for ordering means "sort behind everything that identified
 * itself", never "sort first". A spelling the identity registry does not know
 * cannot buy priority by being unknown.
 */
export const CODEVALANCHE_MODEL_SOURCE_PRIORITY_UNRANKED = 20

/**
 * THE provider ordering ladder. One table, two consumers: the Studio picker's
 * within-group variant sort (`buildCodevalancheStudioModelPickerGroups`) and the
 * desktop bridge's runtime-model sort
 * (`mergeCodevalancheStudioChatModelsWithDesktopRuntimeModels`).
 *
 * It used to be two hand-maintained provider-id equality ladders in two files
 * (the phrasing is deliberate: spelling the operator here would score as a hit
 * in the repo-wide equality census this collapse is meant to reduce), and they
 * had already DRIFTED: the desktop copy ranked `moonshot` at 8 while
 * the Studio copy had no moonshot arm at all, so the same provider sorted 8th
 * in one surface and last in the other. That is the whole defect class this
 * collapse removes — not a hypothetical.
 *
 * `Record<CodevalancheProviderDriverId, number>` is load-bearing: it is EXHAUSTIVE
 * by the compiler, so a driver id added to `CODEVALANCHE_PROVIDER_DRIVER_IDS`
 * tomorrow is a type error here until it is ranked. The old ladders answered a
 * new provider with a silent `20`, which is exactly how moonshot went missing.
 */
export const CODEVALANCHE_MODEL_SOURCE_PRIORITY_BY_DRIVER_ID: Record<CodevalancheProviderDriverId, number> = {
  acp: CODEVALANCHE_MODEL_SOURCE_PRIORITY_UNRANKED,
  opencode: CODEVALANCHE_MODEL_SOURCE_PRIORITY_UNRANKED,
  pi: CODEVALANCHE_MODEL_SOURCE_PRIORITY_UNRANKED,
  muse: CODEVALANCHE_MODEL_SOURCE_PRIORITY_UNRANKED,
  "openai-compatible-cloud": CODEVALANCHE_MODEL_SOURCE_PRIORITY_UNRANKED,
  // Subscriptions the user already pays for lead.
  codex: 0,
  "anthropic-cli": 0,
  // Local runtimes next: no per-token cost.
  "creator-local": 1,
  lmstudio: 1,
  "openai-compatible-local": 1,
  // Bring-your-own-key remotes, in the shipped order.
  openai: 3,
  anthropic: 4,
  gemini: 5,
  deepseek: 6,
  grok: 7,
  moonshot: 8,
  meta: 9,
  openrouter: 10,
  // Z.ai keeps the historical trailing rank both ladders gave it by omission.
  // Promoting it would REORDER the shipped picker, which is a product decision
  // and not something a de-duplication refactor is allowed to smuggle in.
  zai: CODEVALANCHE_MODEL_SOURCE_PRIORITY_UNRANKED,
  "zai-plan": CODEVALANCHE_MODEL_SOURCE_PRIORITY_UNRANKED,
}

/**
 * The ONE ordering question. Reads through the identity registry's alias
 * resolver, so a persisted spelling (`claude-cli`) and its canonical driver
 * (`anthropic-cli`) can never sort differently — the defect the alias
 * asymmetry in the capability kernel already paid for once.
 */
export function getCodevalancheStudioModelSourcePriority(model: CodevalancheChatModelOption): number {
  const driverId = getCodevalancheStudioModelDriverId(model)
  if (driverId === null) return CODEVALANCHE_MODEL_SOURCE_PRIORITY_UNRANKED
  // The `??` is NOT redundant with the exhaustive Record type. Tests load these
  // modules under `--experimental-strip-types`, where the type is erased and a
  // driver id missing from the table reads `undefined` — which would poison the
  // comparator with NaN and scramble the picker silently. Fail-closed to LAST,
  // and let the census pin below be what actually reports the missing rank.
  return CODEVALANCHE_MODEL_SOURCE_PRIORITY_BY_DRIVER_ID[driverId]
    ?? CODEVALANCHE_MODEL_SOURCE_PRIORITY_UNRANKED
}
