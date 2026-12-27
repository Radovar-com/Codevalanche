import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import {
  type CodevalancheChatModelOptionTier,
} from "./codevalancheChatModelPolicy.ts"
import {
  type CodevalancheModelChoice,
  type CodevalancheProviderInstanceId,
} from "../../../lib/ai/codevalancheProviderContracts.ts"
import {
  findCodevalancheHarness,
  type CodevalancheHarnessId,
} from "../../../lib/ai/codevalancheHarnessRegistry.ts"
import { resolveCodevalancheStudioFriendlyAccountLabel } from "./codevalancheStudioAccountPresentation.ts"
import {
  listExecutableCodevalancheHarnessesForAvailability,
  type CodevalancheHarnessAvailability,
} from "../../../lib/ai/codevalancheHarnessExecutability.ts"
import type { CodevalancheLocalEngineContextLimit, CodevalancheLocalEngineContextWindow } from "../../../lib/desktop/codevalancheDesktopLocalEngineContextWindowContract.ts"
import type { CodevalancheModelSource } from "../../../lib/desktop/codevalancheDesktopModelSource.ts"

/**
 * One managed account a subscription option can execute under, as the models
 * API publishes it (owner verdict 2026-08-18, point 1). Path-free renderer
 * projection: an opaque connection id, the renderer-safe profile id, and the
 * user's own alias.
 */
export type CodevalancheChatModelAccountConnection = {
  readonly connectionId: string
  readonly profileId: string
  readonly alias: string
  readonly isActive: boolean
}

export type CodevalancheChatModelOption = {
  id: string
  label: string
  provider?: "auto" | "gemini" | "openai" | "anthropic" | "creator-local" | "lmstudio" | "openai-compatible-local" | string
  tier?: CodevalancheChatModelOptionTier
  isDefault?: boolean
  isLocalOfflineCapable?: boolean
  isStaticPlaceholder?: boolean
  /** A local model the host started with its vision adapter (mmproj): it reads images. */
  seesImages?: boolean
  /** Source published for this model by the desktop catalog. */
  modelSource?: CodevalancheModelSource
  /** A declaration may be shown only for its owning configured UUIDs; never a capability grant. */
  configuredConnectionIds?: readonly string[]
  roleLabel?: string
  isLocalCodingEnabled?: boolean
  providerStatus?: "ready" | "missing_secret" | "not_signed_in" | "mode_excluded" | "disabled" | "degraded"
  /** Descriptive connection binding; server-owned policy revalidates it. */
  modelChoice?: CodevalancheModelChoice
  /**
   * Which harnesses can actually RUN this option on this machine, attached by
   * the host beside `connections` and for the same reason: the renderer cannot
   * look at the filesystem, and must not try. Absent means "the host has not
   * said", which offers nothing — see listCodevalancheStudioModelHarnessChoices.
   */
  harnessAvailability?: CodevalancheHarnessAvailability
  /** Host withdrew the option's previous exact binding; never re-offer it. */
  harnessBindingUnavailable?: boolean
  /**
   * The model's DECLARED maximum context and what THIS computer will actually
   * load, attached by the host (RC-5). Two different numbers: measured
   * 2026-09-02, `qwen3.8:27b` advertises 262,144 and loads 8,192 here. Absent
   * for local ids with no resolvable load plan; a cloud model carries only its own window (`modelWindowOnly`).
   */
  contextWindow?: {
    readonly maxTokens: number | null
    readonly modelWindowSource?: CodevalancheLocalEngineContextWindow["modelWindowSource"]
    readonly effectiveTokens: number | null
    readonly effectiveSource: CodevalancheLocalEngineContextWindow["effectiveSource"]
    /** Why the effective window is not the maximum. Null when nothing said. */
    readonly effectiveLimitedBy?: CodevalancheLocalEngineContextLimit | null
    /** W6 item 11: a cloud model's own window (no load plan on this PC); `maxTokens` is that window. */
    readonly modelWindowOnly?: true
  }
  /** Informative qualification badge for creator-local models; never gates. */
  localQualification?: {
    badge: "verified" | "experimental" | "unverified" | "incompatible_on_this_harness"
    label: string
    title: string
  }
  /**
   * Managed accounts behind this option's subscription driver; absent in the
   * single-account world. The option's `modelChoice` names the account the
   * NEXT run binds to — always one of these entries, unless the previously
   * chosen account disappeared, which the picker must show as unavailable
   * rather than silently substituting (no hidden fallback).
   */
  connections?: readonly CodevalancheChatModelAccountConnection[]
  /** Reasoning efforts declared by this exact harness/model binding. */
  reasoningEfforts?: readonly import("./codevalancheChatModelPolicy.ts").ChatModelIntelligenceLevel[]
  defaultReasoningEffort?: import("./codevalancheChatModelPolicy.ts").ChatModelIntelligenceLevel | null
  /** The names a connected agent gave its own levels. */
  reasoningEffortLabels?: Readonly<Record<string, string>>
  /**
   * Lot D · D2: an installed local model this computer's engine would refuse
   * to start, as the host answered it (the same rule Settings › Local Models
   * applies). Never offered as a choice; listed as unavailable with why.
   */
  localLaunch?: "not_admitted"
  /**
   * How the harness that runs this row signed in NATIVELY, as the host read it
   * from that harness's own auth evidence (Gemini CLI: Google account, its own
   * API key, or Vertex AI). Absent when the host did not say; the source label
   * then names the harness and never assumes an API key.
   */
  nativeSignIn?: "account" | "api-key" | "cloud"
  /**
   * Served only so a conversation that already stores this selection keeps
   * resolving and launching (the retired Codex "Default" row, #120 → native
   * only). Never offered, listed, favourited or chosen on anyone's behalf.
   */
  storedOnly?: true
}

/**
 * The account display/selection state of one option, derived from the option
 * alone so every surface reads the same truth: the selected account IS the
 * entry the option's `modelChoice.connectionId` names. No entry naming it
 * means the previously chosen account disappeared — `unavailable`, shown, and
 * never silently replaced (the run-time refusal stays the only authority).
 * Null when the option is not in the multi-account world.
 */
export function resolveCodevalancheStudioModelAccountState(
  option: Pick<CodevalancheChatModelOption, "connections" | "modelChoice"> | null | undefined,
): {
  readonly connections: readonly CodevalancheChatModelAccountConnection[]
  readonly selected: CodevalancheChatModelAccountConnection | null
  readonly unavailable: boolean
} | null {
  const connections = option?.connections
  if (!connections || connections.length === 0) return null
  const boundConnectionId = option?.modelChoice?.connectionId ?? null
  const selected = boundConnectionId === null
    ? null
    : connections.find((connection) => connection.connectionId === boundConnectionId) ?? null
  return {
    connections,
    selected,
    unavailable: boundConnectionId !== null && selected === null,
  }
}

/**
 * Apply the user's per-driver account choices to the served option list.
 *
 * Only options that live in the multi-account world (server-published
 * `connections`) are rebound, and only their `modelChoice.connectionId`
 * changes — the account is part of the selection, so the choice the drafts
 * copy carries the CHOSEN account, not always the active one. A chosen
 * account that vanished from `connections` stays bound BY NAME: execution
 * refuses it with a typed error instead of this layer silently substituting
 * the active account (no hidden fallback), and the picker shows it as
 * unavailable via resolveCodevalancheStudioModelAccountState.
 *
 * With no applicable selection the SAME array reference returns, so the
 * single-account world keeps object identity end to end.
 */
export function applyCodevalancheStudioModelAccountSelections(
  options: readonly CodevalancheChatModelOption[],
  selectionsByDriverId: Readonly<Record<string, string>>,
): readonly CodevalancheChatModelOption[] {
  let changed = false
  const next = options.map((option) => {
    if (!option.modelChoice || !option.connections || option.connections.length === 0) return option
    const chosenConnectionId = selectionsByDriverId[option.modelChoice.driverId]
    if (!chosenConnectionId || chosenConnectionId === option.modelChoice.connectionId) return option
    changed = true
    return {
      ...option,
      modelChoice: {
        ...option.modelChoice,
        connectionId: chosenConnectionId as CodevalancheProviderInstanceId,
      },
    }
  })
  return changed ? next : options
}

/**
 * Apply an explicitly CHOSEN harness to each option's binding, exactly the way
 * a chosen account is applied above.
 *
 * Only a harness the driver can actually be executed by is honoured, and only
 * one that can actually RUN here: the candidate set is the registry's admission
 * narrowed by the host's executability projection. A stale or impossible choice
 * leaves the option untouched rather than writing a binding the authority would
 * then refuse (AGENTS.md rule 4: refuse, never reroute) — and a stored choice
 * naming a harness the user has since uninstalled is exactly that.
 *
 * With no applicable selection the SAME array reference returns.
 */
export function applyCodevalancheStudioModelHarnessSelections(
  options: readonly CodevalancheChatModelOption[],
  selectionsByDriverId: Readonly<Record<string, string>>,
): readonly CodevalancheChatModelOption[] {
  let changed = false
  const next = options.map((option) => {
    if (!option.modelChoice) return option
    const chosen = selectionsByDriverId[option.modelChoice.driverId]
    const executable = listExecutableCodevalancheHarnessesForAvailability(option.harnessAvailability)
    // A newly chosen executable harness repairs an old binding the host has
    // withdrawn. It must be considered before stripping the old value; the
    // picker must offer a recovery path without ever submitting the stale one.
    if (chosen && chosen !== option.modelChoice.harnessId && executable.includes(chosen as never)) {
      changed = true
      return {
        ...option,
        modelChoice: { ...option.modelChoice, harnessId: chosen as CodevalancheModelChoice["harnessId"] },
      }
    }
    if (isCodevalancheStudioModelHarnessExecutable(option)) return option
    // Never preserve an active/default harness once the host withdrew it.
    // Keeping it in the option leaks through the plain row selection and the
    // submit projection even though the submenu correctly hides it.
    changed = true
    const { modelChoice: _deniedBinding, ...unbound } = option
    return { ...unbound, harnessBindingUnavailable: true }
  })
  return changed ? next : options
}

/**
 * Whether this option's CURRENT exact binding can run according to the host
 * projection. This gates defaults as well as newly clicked harness rows: a
 * withdrawn stored binding is not a safe fallback and must not reach submit.
 */
export function isCodevalancheStudioModelHarnessExecutable(
  option: Pick<CodevalancheChatModelOption, "modelChoice" | "harnessAvailability"> | null | undefined,
): boolean {
  const harnessId = option?.modelChoice?.harnessId
  return typeof harnessId === "string"
    && listExecutableCodevalancheHarnessesForAvailability(option?.harnessAvailability)
      .includes(harnessId as CodevalancheHarnessId)
}

/**
 * The connected accounts this option can be switched between, for rendering a
 * REAL choice — and nothing where there is none.
 *
 * Empty below two connections, deliberately. One connected account already IS
 * the binding, so a row for it would be a control that decides nothing, which
 * is exactly the clutter the 2026-09-02 picker simplification removed. The
 * choice that simplification also removed is the one this restores: a user
 * with a Work and a Personal Codex account had no surface left to say which
 * one the next run uses (WORKER2-TESTS-V2-20260903.md §8.1).
 *
 * The label is the friendly one every other account surface shows, so an
 * opaque `acc_01H…` alias reads as "Codex account" here too rather than as a
 * different identifier than the one Settings displays.
 */
export function listCodevalancheStudioModelAccountChoices(
  option: Pick<CodevalancheChatModelOption, "connections" | "modelChoice"> | null | undefined,
): readonly { readonly connectionId: string; readonly label: string; readonly isActive: boolean }[] {
  const state = resolveCodevalancheStudioModelAccountState(option)
  if (!state || state.connections.length < 2) return []
  const driverId = option?.modelChoice?.driverId ?? ""
  return state.connections.map((connection) => ({
    connectionId: connection.connectionId,
    label: resolveCodevalancheStudioFriendlyAccountLabel(driverId, connection.alias),
    isActive: connection.connectionId === state.selected?.connectionId,
  }))
}

/** The chosen account's name when the provider has two or more, else null (owner, 24 Nov 2026). */
export function resolveCodevalancheStudioModelChosenAccountLabel(
  option: Pick<CodevalancheChatModelOption, "connections" | "modelChoice"> | null | undefined,
): string | null {
  return listCodevalancheStudioModelAccountChoices(option).find(choice => choice.isActive)?.label ?? null
}

/**
 * The chosen account is gone from the served connections.
 *
 * Surfaced rather than repaired: the binding keeps naming the account the user
 * chose and execution refuses it with a typed error, so this is the picker's
 * way of saying "the account you picked is not there" instead of quietly
 * running the active one under the previous one's name.
 */
export function isCodevalancheStudioModelAccountUnavailable(
  option: Pick<CodevalancheChatModelOption, "connections" | "modelChoice"> | null | undefined,
): boolean {
  return resolveCodevalancheStudioModelAccountState(option)?.unavailable === true
}

/**
 * Models offered at a primary selection surface. A concrete binding with no
 * executable exact harness is not merely disabled at submit: it is omitted so
 * a single-variant group cannot lead the user into a known refusal. Options
 * without a harness binding remain outside this desktop-harness projection.
 */
export function listCodevalancheStudioSelectableModels(
  options: readonly CodevalancheChatModelOption[],
): readonly CodevalancheChatModelOption[] {
  return options.filter((option) => !isCodevalancheStudioRetiredPickerModel(option) && option.harnessBindingUnavailable !== true
    && option.storedOnly !== true
    // Lot D · D2: a local model this computer cannot start is not a choice.
    && option.localLaunch !== "not_admitted"
    && (!option.modelChoice || isCodevalancheStudioModelHarnessExecutable(option)))
}

// Official retirement notices: Codex Spark (2026-09-14), Claude Haiku 3.5 (2026-02-19).
// API availability of GPT-4o Mini and GPT-5 Mini is separate from Codex account access.
const RETIRED_PICKER_MODELS = new Set(["gpt-5.3-codex-spark", "claude-3-5-haiku-latest", "claude-3-5-haiku-20241022"])
export function isCodevalancheStudioRetiredPickerModel(option: Pick<CodevalancheChatModelOption, "id" | "modelChoice"> & { readonly storedOnly?: true }): boolean {
  if (option.storedOnly === true) return true
  const modelId = option.modelChoice?.modelId ?? option.id.replace(/^[^:]+:/u, "")
  return RETIRED_PICKER_MODELS.has(modelId)
}

/**
 * The harnesses this option can be switched to, for rendering a real choice.
 *
 * Every candidate shown can actually run on THIS machine. The list is the
 * registry's admission narrowed by the host's executability projection, which
 * also carries whether this is an installed build — so "development-only bytes
 * are not offered in a shipped app" is decided once, by the host, instead of
 * from a build-time NODE_ENV constant that knows nothing about what the user
 * has installed.
 *
 * NO PROJECTION MEANS NO CHOICES. A renderer that has not yet received the
 * host's answer shows nothing rather than offering a harness the host is about
 * to subtract. Even a one-item list still requires an explicit choice; Codevalanche
 * never writes a harness binding on the user's behalf.
 */
export function listCodevalancheStudioModelHarnessChoices(
  option:
    | Pick<CodevalancheChatModelOption, "id" | "modelChoice" | "harnessAvailability">
    | null
    | undefined,
): readonly { readonly harnessId: string; readonly label: string; readonly isActive: boolean }[] {
  const driverId = option?.modelChoice?.driverId
  if (!driverId) return []
  const candidates = listExecutableCodevalancheHarnessesForAvailability(option?.harnessAvailability)
  const active = option?.modelChoice?.harnessId ?? null
  return candidates.map((harnessId: CodevalancheHarnessId) => ({
    harnessId,
    label: executableHarnessLabel(harnessId) ?? harnessId,
    isActive: harnessId === active,
  }))
}

/**
 * The name of a harness the HOST found runnable on this computer (Q79, lot D ·
 * D2, 25 Sep 2026).
 *
 * The composer picker named Claude Code "Claude Code (requires its own
 * install)" on a local model while Claude Code 2.1.280 was installed: the
 * suffix is a fact about the installer (it carries no Claude bytes), and a
 * choice listed here is by construction one the host resolved and can run, so
 * on this row the suffix reads as "not installed", which is false. The chip's
 * own tooltip says what the inventory Settings reads found ("Installed
 * 2.1.280"). A development-only harness keeps its suffix: an installed build
 * still refuses it.
 */
function executableHarnessLabel(harnessId: string): string | null {
  const harness = findCodevalancheHarness(harnessId)
  if (!harness) return null
  if (harness.packagedAvailability === "development_only") return studioT("studio.notice.harness.developmentOnly", { harness: harness.label })
  return harness.label
}

/**
 * The picker reports an account choice through its EXISTING (modelId: string)
 * selection channel, so the panel between picker and container needs no new
 * prop. U+001F (unit separator) can appear in no qualified model id, making
 * the encoding collision-free; the container decodes at its single entry
 * point and everything downstream sees plain model ids only.
 */
const CODEVALANCHE_STUDIO_MODEL_ACCOUNT_SELECTION_SEPARATOR = "\u001f"

export function encodeCodevalancheStudioModelAccountSelection(
  modelId: string,
  accountConnectionId: string,
): string {
  return `${modelId}${CODEVALANCHE_STUDIO_MODEL_ACCOUNT_SELECTION_SEPARATOR}${accountConnectionId}`
}

export function encodeCodevalancheStudioModelHarnessSelection(
  modelId: string,
  harnessId: string,
  accountConnectionId?: string | null,
): string {
  const account = accountConnectionId ?? ""
  return [modelId, account, harnessId].join(CODEVALANCHE_STUDIO_MODEL_ACCOUNT_SELECTION_SEPARATOR)
}

export function decodeCodevalancheStudioModelAccountSelection(rawSelection: string): {
  readonly modelId: string
  readonly accountConnectionId: string | null
  readonly harnessId: string | null
} {
  const parts = rawSelection.split(CODEVALANCHE_STUDIO_MODEL_ACCOUNT_SELECTION_SEPARATOR)
  const modelId = parts[0] ?? rawSelection
  const account = (parts[1] ?? "").trim()
  const harness = (parts[2] ?? "").trim()
  return {
    modelId,
    accountConnectionId: account.length > 0 ? account : null,
    harnessId: harness.length > 0 ? harness : null,
  }
}

/**
 * Resolve one picker event into one atomic model/account/harness binding.
 *
 * React state updates land on the next render, while the active composer draft
 * must reflect the click immediately. Returning both next maps and the exact
 * projected modelChoice keeps that immediate patch on the same values that the
 * following render will use.
 */
export function resolveCodevalancheStudioModelBindingSelection(input: {
  readonly rawSelection: string
  readonly options: readonly CodevalancheChatModelOption[]
  readonly accountSelections: Readonly<Record<string, string>>
  readonly harnessSelections: Readonly<Record<string, string>>
}): {
  readonly modelId: string
  readonly accountSelections: Readonly<Record<string, string>>
  readonly harnessSelections: Readonly<Record<string, string>>
  readonly modelChoice: CodevalancheModelChoice | null
} {
  const { modelId, accountConnectionId, harnessId } =
    decodeCodevalancheStudioModelAccountSelection(input.rawSelection)
  const option = input.options.find((candidate) => candidate.id === modelId)
  const driverId = option?.modelChoice?.driverId ?? null

  let accountSelections = input.accountSelections
  if (driverId && accountConnectionId && option?.connections?.length) {
    accountSelections = { ...accountSelections, [driverId]: accountConnectionId }
  }

  let harnessSelections = input.harnessSelections
  if (
    driverId
    && harnessId
    // The wire can carry any harness id at all — a stale draft, a restored
    // session, a hand-edited value. It is admitted only if the HOST said this
    // option can run it, so an impossible binding is dropped here rather than
    // travelling on to be refused at execution time.
    && listExecutableCodevalancheHarnessesForAvailability(option?.harnessAvailability)
      .includes(harnessId as CodevalancheHarnessId)
  ) {
    harnessSelections = { ...harnessSelections, [driverId]: harnessId }
  }

  const adjusted = applyCodevalancheStudioModelHarnessSelections(
    applyCodevalancheStudioModelAccountSelections(input.options, accountSelections),
    harnessSelections,
  ).find((candidate) => candidate.id === modelId)

  return {
    modelId,
    accountSelections,
    harnessSelections,
    modelChoice: isCodevalancheStudioModelHarnessExecutable(adjusted) ? adjusted?.modelChoice ?? null : null,
  }
}

/**
 * The EFFECTIVE harness label of one option's selection: the explicit
 * `modelChoice.harnessId` when the choice names one. No inferred family
 * default is rendered.
 */
/**
 * A harness whose BYTES are not an installer input must say so wherever it is
 * named. The DeepSeek Harness runs from a per-machine checkout that is
 * deliberately never staged (registry: packagedAvailability development_only),
 * so an installed build refuses every run with deepseek_harness_unavailable.
 * Presenting the bare label there would advertise a capability the installer
 * does not carry.
 */
function harnessLabel(harnessId: string): string | null {
  const harness = findCodevalancheHarness(harnessId)
  if (!harness) return null
  if (harness.packagedAvailability === "development_only") return studioT("studio.notice.harness.developmentOnly", { harness: harness.label })
  // Codevalanche ships no bytes for this one; the user supplies the installation.
  if (harness.packagedAvailability === "external_install_required") {
    return studioT("studio.notice.harness.ownInstall", { harness: harness.label })
  }
  return harness.label
}

export function resolveCodevalancheStudioModelHarnessLabel(
  option: Pick<CodevalancheChatModelOption, "id" | "modelChoice"> | null | undefined,
): string | null {
  if (!option) return null
  const explicitHarnessId = option.modelChoice?.harnessId ?? null
  if (explicitHarnessId) return harnessLabel(explicitHarnessId)
  return null
}

/**
 * "8K effective on this PC" — the one context number a user needs BEFORE the
 * first run, and the one nothing displayed.
 *
 * RC-5 in one sentence: the catalog's declared maximum is a property of the
 * model, the effective window is a property of THIS computer, and showing only
 * the former told three installed models they had 262K/32K/32K when the engine
 * had loaded 8K for all three. The maximum is shown BESIDE the effective value
 * whenever the two disagree, because "8K" alone would look like a downgrade
 * with no explanation.
 *
 * Returns null when the host published nothing. A model with no resolvable
 * load plan shows its declared maximum and says so; a model with neither
 * number shows no line at all rather than a placeholder.
 */
export function resolveCodevalancheStudioModelContextWindowLabel(
  option: Pick<CodevalancheChatModelOption, "contextWindow"> | null | undefined,
): string | null {
  const window = option?.contextWindow
  if (!window) return null
  const effective = formatCodevalancheStudioContextTokens(window.effectiveTokens)
  const max = formatCodevalancheStudioContextTokens(window.maxTokens)
  if (effective && max && window.effectiveTokens !== window.maxTokens) {
    return studioT("studio.modelPicker.effectiveAndMax", { effective, max })
  }
  if (effective) return studioT("studio.modelPicker.effectiveOnPc", { effective })
  return max ? studioT("studio.modelPicker.maxTokens", { max }) : null
}

/**
 * The localization key for WHY the effective window is short of the maximum,
 * or null when there is nothing to explain.
 *
 * A KEY, NOT A SENTENCE. The two numbers above are formatted here because they
 * are numbers; the reason is prose, so it comes back as a key the caller
 * resolves through its own translator, with `en` and `ro` shipped.
 *
 * Null in the two cases where a reason would be noise: no measured window at
 * all (the picker shows the maximum alone), and a window that IS the maximum
 * (nothing was given up, so nothing needs explaining).
 */
export function resolveCodevalancheStudioModelContextWindowReasonKey(
  option: Pick<CodevalancheChatModelOption, "contextWindow"> | null | undefined,
): string | null {
  const window = option?.contextWindow
  if (!window?.effectiveTokens || !window.effectiveLimitedBy) return null
  if (window.maxTokens !== null && window.effectiveTokens >= window.maxTokens) return null
  switch (window.effectiveLimitedBy) {
    case "memory_budget":
      return "studio.core.contextLimitedByMemory"
    case "uncapped_safety_bound":
      return "studio.core.contextLimitedBySafetyMargin"
    case "header_silent_flat_reserve":
      return "studio.core.contextLimitedByUnknownCacheSize"
    case "model_ceiling":
      // The window IS the ceiling, so it can only reach here when the catalog's
      // declared maximum and the planner's ceiling disagree. Saying nothing
      // beats explaining a disagreement the user cannot act on.
      return null
    default:
      return null
  }
}

/** "8K", "262K", "1M". Exact counts stay in the accessible description. */
export function formatCodevalancheStudioContextTokens(tokens: number | null | undefined): string | null {
  if (!Number.isSafeInteger(tokens) || (tokens as number) <= 0) return null
  const value = tokens as number
  if (value >= 1_000_000) {
    const millions = value / 1_048_576
    return `${millions >= 10 || Number.isInteger(millions) ? Math.round(millions) : millions.toFixed(1)}M`
  }
  if (value >= 1_000) {
    const thousands = value / 1_024
    return `${Number.isInteger(thousands) ? thousands : Math.round(thousands)}K`
  }
  return String(value)
}
