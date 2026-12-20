import type { CodevalancheDesktopSettingsClientResult } from "@/lib/desktop/settings/codevalancheDesktopSettingsClient"
import {
  deriveCodevalancheProviderConnectionStatusFromReadiness,
  readCodevalancheProviderConnectionPlan,
  type CodevalancheProviderConnectionStatus,
} from "../../../lib/ai/codevalancheProviderConnectionStatus.ts"
import { describeCodevalancheProviderPlanAbsent } from "../../../lib/ai/codevalancheProviderConnectionCopy.ts"
import { describeCodevalancheProviderReadiness } from "../../../lib/desktop/settings/index.ts"
import { isCodevalancheProviderDriverId } from "../../../lib/ai/providerIdentity.ts"
import { getCodevalancheDesktopAiProviderDefinition } from "../../../lib/desktop/codevalancheDesktopProviderCatalog.ts"
import { codevalancheProviderDisplayLabel } from "../../../lib/ui/codevalancheProviderDisplayLabel.ts"
import { listCodevalancheDesktopConnectionModelOptions } from "../../../lib/desktop/codevalancheDesktopModelPickerBridge.ts"
import { applyCodevalancheDesktopModelVisibilityChange, isCodevalancheDesktopModelHiddenFromSelector, type CodevalancheDesktopModelVisibilityChange } from "../../../lib/desktop/codevalancheDesktopModelVisibility.ts"
import type {
  CodevalancheDesktopProviderActivation,
  CodevalancheDesktopProviderReadiness,
  CodevalancheDesktopProviderReadinessStatus,
  CodevalancheDesktopSettings,
} from "@/lib/desktop/codevalancheDesktopSettings"
import {
  normalizeCodevalancheDesktopProviderOrder,
  projectCodevalancheDesktopEffectiveProviderState,
  resolveCodevalancheDesktopEffectiveProviderState,
} from "../../../lib/desktop/codevalancheDesktopSettings.ts"
import { translateCodevalancheSettings as settingsT } from "../../../lib/localization/codevalancheSettingsLocalization.ts"
import { normalizeCodevalancheModelFavorites, type CodevalancheModelFavoritesPreference, type CodevalancheModelFavoritesUpdate } from "../../../lib/desktop/settings/index.ts"

/**
 * The favorites Your AIs shows: `null` ("Loading favorites…") only while the
 * first read is still on its way. A finished read that is not ok (a profile
 * with no settings file yet) shows what it read, read-only, never "Loading"
 * forever (check 1.1.56, 11 Nov 2026). Whether it can be changed stays the
 * read's `writable`.
 */
export function codevalancheDesktopSettingsFavoritesShown(
  result: Pick<CodevalancheDesktopSettingsClientResult, "ok" | "settings"> | null | undefined,
  isLoading: boolean,
): CodevalancheModelFavoritesPreference | null {
  return result && (result.ok || !isLoading) ? normalizeCodevalancheModelFavorites(result.settings.modelFavorites) : null
}
import { applyCodevalancheConnectionModelSettingsChange, normalizeCodevalancheConnectionModelSettings, type CodevalancheConnectionModelSettingsChange } from "../../../lib/desktop/settings/index.ts"

export { listCodevalancheDesktopLocalConnectionRows } from "./codevalancheDesktopSettingsProviderFamilyModel.ts"

export type CodevalancheDesktopSettingsPanelTone = "success" | "warning" | "muted"

/**
 * Every settings section, as data.
 *
 * The union used to be spelled out by hand, so anything that had to CHECK a
 * section at runtime spelled it out a second time — and the copy in
 * CodevalancheStudioShell used to miss sections such as About, which silently
 * turned a request to open either one into a request to open General. Deriving
 * the type from the array makes a section impossible to add to one and not the
 * other.
 */
export const CODEVALANCHE_DESKTOP_SETTINGS_SECTIONS = [
  "general",
  "connections",
  "setupGuide",
  "providers",
  "localAi",
  "voice",
  "import",
  "power",
  "computerUse",
  "appearance",
  "companion",
  // "terminal" is gone (owner, 17 Oct 2026): its one setting, the integrated
  // shell, is a titled group on the Git page. A request for it still lands
  // there — see CODEVALANCHE_DESKTOP_SETTINGS_SECTION_ALIASES below.
  "sourceControl",
  "activityInbox",
  "profile",
  "shortcuts",
  "about",
  "feedback",
  "archive",
  // Appended, and appended in `codevalancheDesktopSettingsRestoreDefaults.ts`
  // at the SAME position: a test asserts the two lists are deepEqual, order
  // included, so adding a section here without deciding what "Restore defaults"
  // means for it is a red test rather than a dead button.
  "browser",
  "plugins",
  // Astra 85: read-only, so its Restore defaults entry is `none`.
  "limits",
  // Maintainer, 30 Oct 2026: each project's name, icon and folder rules.
  "projects",
  // Maintainer, 2 Nov 2026: recipes leave General for their own page.
  "recipes",
] as const

export type CodevalancheDesktopSettingsSection = (typeof CODEVALANCHE_DESKTOP_SETTINGS_SECTIONS)[number]

export function isCodevalancheDesktopSettingsSection(
  value: unknown,
): value is CodevalancheDesktopSettingsSection {
  return typeof value === "string"
    && (CODEVALANCHE_DESKTOP_SETTINGS_SECTIONS as readonly string[]).includes(value)
}

/**
 * Section ids that no longer exist as pages, and the page that now owns their
 * settings. A deep link, a parked request or a search result that still says
 * "terminal" must open the page with the shell setting on it — never General,
 * and never an empty page.
 */
const CODEVALANCHE_DESKTOP_SETTINGS_SECTION_ALIASES: Readonly<Record<string, CodevalancheDesktopSettingsSection>> =
  Object.freeze({ terminal: "sourceControl" })

/** Maps a retired section id to the page that replaced it; anything else passes through untouched. */
export function normalizeCodevalancheDesktopSettingsSectionRequest(value: unknown): unknown {
  return typeof value === "string" && Object.hasOwn(CODEVALANCHE_DESKTOP_SETTINGS_SECTION_ALIASES, value)
    ? CODEVALANCHE_DESKTOP_SETTINGS_SECTION_ALIASES[value]
    : value
}

export type CodevalancheDesktopCodexAuthAction =
  | "codex_login"
  | "codex_device_login"
  | "codex_switch_account"
  | "codex_logout"
  | "codex_refresh" | "codex_enable"
/** What a provider account action actually achieved; an ignored or failed action is never "completed". */
export type CodevalancheDesktopProviderConnectOutcome = "completed" | "pending" | "failed"

export type CodevalancheDesktopSettingsProviderRow = {
  readonly providerId: string
  readonly isReadOnly?: boolean
  readonly label: string
  readonly status: CodevalancheDesktopProviderReadinessStatus
  readonly statusLabel: string
  readonly tone: CodevalancheDesktopSettingsPanelTone
  readonly connectionKind: CodevalancheProviderConnectionStatus["kind"]
  readonly authenticated: boolean
  readonly categoryLabel: string
  readonly message: string
  readonly activation: CodevalancheDesktopProviderActivation
  readonly enabled: boolean
  readonly endpointValue: string
  readonly endpointPlaceholder: string
  readonly secretRefName: string
  readonly secretSetupLabel: string
  readonly pinnedModelId: string
  readonly pinnedModelLabel: string
  readonly canConfigureSecretRef: boolean
  readonly authModeLabel: string | null
  /**
   * The plan/tier the PROVIDER published for this account, or null when none was
   * observed. Never a guess: `planAbsentReason` says why it is null so the UI can
   * be honest instead of silent.
   */
  readonly planLabel: string | null
  readonly planAbsentReason: string | null
  /**
   * Every concrete model THIS connection offers, each carrying whether it is
   * currently shown in the model selector. Empty for a connection with no
   * static catalog (a live-discovered local endpoint) — Local AI's own
   * section owns that surface. See `CodevalancheDesktopProviderSettings.hiddenModelIds`.
   */
  readonly modelVisibilityOptions: readonly CodevalancheDesktopProviderModelVisibilityOption[]
}

type CodevalancheDesktopProviderModelVisibilityOption = {
  readonly id: string
  readonly label: string
  readonly visible: boolean
}

export type CodevalancheDesktopProviderSettingsPatch = {
  readonly activation?: CodevalancheDesktopProviderActivation
  readonly enabled?: boolean
  readonly baseUrlOverride?: string
  readonly secretName?: string
  readonly pinnedModelId?: string
  readonly hiddenModelIds?: readonly string[]
  readonly modelVisibilityChange?: CodevalancheDesktopModelVisibilityChange
  readonly modelSettingsChange?: CodevalancheConnectionModelSettingsChange
}

export type CodevalancheDesktopSettingsPanelModel = {
  readonly sourceLabel: string
  readonly writableLabel: string
  readonly canSave: boolean
  readonly readyCount: number
  readonly attentionCount: number
  readonly providerOrder: readonly string[]
  readonly providerRows: readonly CodevalancheDesktopSettingsProviderRow[]
}

export function buildCodevalancheDesktopSettingsPanelModel(
  result: CodevalancheDesktopSettingsClientResult,
): CodevalancheDesktopSettingsPanelModel {
  const inventoryProviders = result.runtimeInventory?.providers ?? []
  const inventoryRuntimeStatuses = inventoryProviders.flatMap((provider) => (
    provider.runtime ? [provider.runtime] : []
  ))
  const providerRows = result.providerReadiness.map((provider) => {
    // Inventory contributes raw runtime evidence only. Its cached Settings
    // projection may predate this response, so always bind that evidence to
    // the exact Settings object being rendered.
    const effectiveReadiness = result.runtimeInventory
      ? resolveCodevalancheDesktopEffectiveProviderState(
          result.settings,
          provider.providerId,
          inventoryRuntimeStatuses,
        ).readiness
      : provider
    return buildCodevalancheDesktopSettingsProviderRow(
      effectiveReadiness,
      result.settings,
      provider.modelOptions,
    )
  })
  const attentionCount = providerRows.filter((row) => row.tone === "warning").length

  return {
    sourceLabel: result.source === "file" ? settingsT("settings.navigation.savedOnThisDevice") : settingsT("settings.navigation.defaultSettings"),
    writableLabel: result.writable ? settingsT("settings.navigation.changesCanBeSaved") : settingsT("settings.navigation.readOnlyUntilSettingsStorageIsAvailable"),
    canSave: result.writable && result.ok,
    readyCount: providerRows.filter((row) => row.status === "ready").length,
    attentionCount,
    providerOrder: normalizeCodevalancheDesktopProviderOrder(result.settings.providerOrder),
    providerRows,
  }
}

export function buildCodevalancheDesktopSettingsWithProviderOrder(
  result: CodevalancheDesktopSettingsClientResult,
  providerOrder: readonly string[],
): CodevalancheDesktopSettingsClientResult["settings"] {
  return {
    ...result.settings,
    providerOrder: normalizeCodevalancheDesktopProviderOrder(providerOrder),
  }
}

export async function saveCodevalancheDesktopProviderOrder(
  base: CodevalancheDesktopSettingsClientResult,
  providerOrder: readonly string[],
  save: (settings: CodevalancheDesktopSettings, base: CodevalancheDesktopSettingsClientResult) => Promise<CodevalancheDesktopSettingsClientResult>,
): Promise<CodevalancheDesktopSettingsClientResult> {
  const result = await save(buildCodevalancheDesktopSettingsWithProviderOrder(base, providerOrder), base)
  // A concurrent onboarding/preferences save may change the document without
  // changing its provider order. Reapply only this field to the fresh snapshot,
  // once, with its revision. A competing reorder remains an explicit conflict.
  if (result.ok || result.error !== "settings_revision_conflict" || !result.writable || !result.revision
    || JSON.stringify(result.settings.providerOrder) !== JSON.stringify(base.settings.providerOrder)) return result
  return save(buildCodevalancheDesktopSettingsWithProviderOrder(result, providerOrder), result)
}

export async function saveCodevalancheDesktopModelFavorites(
  base: CodevalancheDesktopSettingsClientResult,
  update: CodevalancheModelFavoritesUpdate,
  save: (settings: CodevalancheDesktopSettings, base: CodevalancheDesktopSettingsClientResult) => Promise<CodevalancheDesktopSettingsClientResult>,
): Promise<CodevalancheDesktopSettingsClientResult> {
  const before = normalizeCodevalancheModelFavorites(base.settings.modelFavorites)
  const next = normalizeCodevalancheModelFavorites(typeof update === "function" ? update(before) : update)
  if (JSON.stringify(before) === JSON.stringify(next)) return base
  const result = await save({ ...base.settings, modelFavorites: next }, base)
  // Rebase this field only when nobody else changed it; a competing edit stays
  // a conflict. Other settings from the fresh document are never rolled back.
  if (result.ok || result.error !== "settings_revision_conflict" || !result.writable || !result.revision
    || JSON.stringify(normalizeCodevalancheModelFavorites(result.settings.modelFavorites)) !== JSON.stringify(before)) return result
  return save({ ...result.settings, modelFavorites: next }, result)
}

export function buildCodevalancheDesktopSettingsWithProviderPatch(
  result: CodevalancheDesktopSettingsClientResult,
  providerId: string,
  patch: CodevalancheDesktopProviderSettingsPatch,
): CodevalancheDesktopSettingsClientResult["settings"] {
  if (!isCodevalancheProviderDriverId(providerId)) return result.settings

  const providerExists = result.settings.providers.some((provider) => provider.providerId === providerId)
  const nextProvider = (provider: CodevalancheDesktopSettings["providers"][number]) => {
    if (provider.providerId !== providerId) return provider
    return normalizePatchedProvider(provider, patch)
  }

  const nextSettings = {
    ...result.settings,
    providers: providerExists
      ? result.settings.providers.map(nextProvider)
      : [
          ...result.settings.providers,
          normalizePatchedProvider({ providerId, enabled: patch.enabled === true }, patch),
        ],
  }
  return patch.modelVisibilityChange
    ? applyCodevalancheDesktopModelVisibilityChange(nextSettings, providerId, patch.modelVisibilityChange)
    : nextSettings
}

export function listCodevalancheDesktopUnsupportedSavedProviderRows(
  model: CodevalancheDesktopSettingsPanelModel,
): readonly CodevalancheDesktopSettingsProviderRow[] {
  return model.providerRows.filter((row) => row.isReadOnly === true)
}

function buildCodevalancheDesktopSettingsProviderRow(
  provider: CodevalancheDesktopProviderReadiness,
  settings: CodevalancheDesktopSettings,
  serverModelOptions: CodevalancheDesktopProviderReadiness["modelOptions"] = provider.modelOptions,
): CodevalancheDesktopSettingsProviderRow {
  const providerSettings = settings.providers.find((entry) => entry.providerId === provider.providerId)
  const endpointValue = providerSettings?.baseUrlOverride || ""
  const secretRefName = providerSettings?.secretRef?.secretName || ""
  const pinnedModelId = providerSettings?.pinnedModelId || ""
  // W7-MODELS: the server's list names the signed catalog's models too; the
  // browser has no catalog, so its own list is only the built-in fallback.
  const modelVisibilityOptions = (serverModelOptions ?? listCodevalancheDesktopConnectionModelOptions(provider.providerId)).map(
    (model) => ({ id: model.id, label: model.label, visible: !isCodevalancheDesktopModelHiddenFromSelector(settings, provider.providerId, model.id) }),
  )
  const isCodex = provider.providerId === "codex"
  const isClaudeCli = provider.providerId === "anthropic-cli"
  const hasAccountAuth = Boolean(provider.authMode) || provider.status === "ready"
  // Authentication is evidence about the account, not execution readiness.
  const accountSignedInButDisabled = (isCodex || isClaudeCli) && hasAccountAuth && provider.status === "disabled"
  // The typed union is the ONLY vocabulary this row renders from. A row that
  // arrives without one is adapted here rather than falling back to the legacy
  // label, so an unrecognized legacy status lands on the union's own fail-closed
  // arm ("Status unavailable") instead of the legacy map's cheerful "Unknown".
  // Reconciled, not trusted: the derive lets an attached union DENY beyond the
  // legacy status but never GRANT beyond it. Reading `provider.connection`
  // directly would let a forged `runnable` attached to a non-ready row render
  // "Ready" — the last consumer must not be the one link that skips the check.
  const connection = deriveCodevalancheProviderConnectionStatusFromReadiness({
    providerId: provider.providerId,
    status: provider.status,
    message: provider.message,
    authMode: provider.authMode ?? null,
    ...(provider.connection ? { connection: provider.connection } : {}),
  })
  const plan = readCodevalancheProviderConnectionPlan(connection)
  const effective = projectCodevalancheDesktopEffectiveProviderState(settings, provider)
  const authenticated = connection.kind === "runnable"
    || connection.kind === "needs-scope"
    || (accountSignedInButDisabled && provider.authMode === "chatgpt")

  return {
    providerId: provider.providerId,
    isReadOnly: !isCodevalancheProviderDriverId(provider.providerId),
    label: codevalancheProviderDisplayLabel(provider.providerId, provider.label),
    status: provider.status,
    statusLabel: accountSignedInButDisabled
      ? settingsT("settings.common.signedInDisabled")
      : getProviderConnectionStatusLabel(connection),
    tone: accountSignedInButDisabled
      ? "warning"
      : getProviderConnectionStatusTone(connection),
    connectionKind: connection.kind,
    authenticated,
    categoryLabel: isCodex
      ? "OpenAI account"
      : isClaudeCli
        ? settingsT("settings.navigation.claudeAccount")
        : provider.isLocal ? settingsT("settings.navigation.local") : provider.requiresSecret ? "API key" : settingsT("settings.navigation.remote"),
    message: describeCodevalancheProviderReadiness(provider),
    activation: effective.activation,
    enabled: effective.effectiveEnabled,
    endpointValue,
    endpointPlaceholder: isCodex
      ? settingsT("settings.navigation.includedWithCodevalanche")
      : isClaudeCli
      ? settingsT("settings.navigation.claudeCodeCliDefault")
      : provider.isLocal
      ? getCodevalancheDesktopAiProviderDefinition(provider.providerId)?.defaultBaseUrl
        ?? settingsT("settings.navigation.defaultLocalhostEndpoint")
      : settingsT("settings.navigation.defaultProviderEndpoint"),
    secretRefName,
    secretSetupLabel: provider.requiresSecret
      ? secretRefName
        ? `Secret ref: ${secretRefName}`
        : settingsT("settings.navigation.addOsCredentialSecretRef")
      : isCodex
        ? settingsT("settings.navigation.usesCodexLogin")
        : isClaudeCli
          ? settingsT("settings.navigation.usesClaudeCodeLogin")
          : settingsT("settings.navigation.noApiKeyNeeded"),
    pinnedModelId,
    pinnedModelLabel: pinnedModelId || "Auto model",
    canConfigureSecretRef: provider.requiresSecret,
    authModeLabel: getProviderAuthModeLabel(provider.authMode),
    planLabel: plan.state === "known" ? plan.value : null,
    planAbsentReason: plan.state === "absent" ? describeCodevalancheProviderPlanAbsent() : null,
    modelVisibilityOptions,
  }
}

function normalizePatchedProvider(
  provider: CodevalancheDesktopSettings["providers"][number],
  patch: CodevalancheDesktopProviderSettingsPatch,
): CodevalancheDesktopSettings["providers"][number] {
  if (patch.modelSettingsChange) return { ...provider,
    connectionModelSettings: normalizeCodevalancheConnectionModelSettings(applyCodevalancheConnectionModelSettingsChange(provider.connectionModelSettings,
      patch.modelSettingsChange, provider.hiddenModelIds), provider.providerId) }
  const baseUrlOverride = normalizeOptionalSettingText(patch.baseUrlOverride, provider.baseUrlOverride)
  const pinnedModelId = normalizeOptionalSettingText(patch.pinnedModelId, provider.pinnedModelId)
  const secretName = normalizeOptionalSettingText(patch.secretName, provider.secretRef?.secretName)
  // Same "patch omits it, fall back to what is already stored" contract as
  // every other field here: a save that only toggles `enabled` (or anything
  // else) must not silently clear the model-visibility choices the user made
  // earlier, since this function builds the returned provider object from
  // scratch rather than spreading the previous one.
  const hiddenModelIds = patch.hiddenModelIds !== undefined ? patch.hiddenModelIds : provider.hiddenModelIds
  const connectionModelSettings = provider.connectionModelSettings
  const providerDefinition = getCodevalancheDesktopAiProviderDefinition(provider.providerId)
  const activation = providerDefinition?.kind === "remote_subscription"
    ? patch.activation ?? (
      patch.enabled === undefined
        ? provider.activation
        : patch.enabled ? "enabled" : "disabled"
    )
    : provider.activation

  return {
    providerId: provider.providerId,
    ...(activation ? { activation } : {}),
    enabled: patch.enabled ?? provider.enabled,
    ...(secretName ? { secretRef: { secretName } } : {}),
    ...(baseUrlOverride ? { baseUrlOverride } : {}),
    ...(pinnedModelId ? { pinnedModelId } : {}),
    ...(provider.pinnedModelPreference !== undefined ? { pinnedModelPreference: provider.pinnedModelPreference } : {}),
    ...(connectionModelSettings !== undefined ? { connectionModelSettings } : {}),
    ...(hiddenModelIds !== undefined ? { hiddenModelIds } : {}),
  }
}

function normalizeOptionalSettingText(nextValue: string | undefined, fallback: string | undefined): string | undefined {
  if (nextValue === undefined) return fallback
  const trimmed = nextValue.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function assertNeverProviderConnectionStatus(value: never): never {
  throw new TypeError(`Unhandled provider connection status arm: ${JSON.stringify(value)}`)
}

/**
 * Exhaustive by construction: the switch has no default, so adding an arm to
 * the connection union fails compilation here (and throws at runtime for any
 * value smuggled past the types).
 */
function getProviderConnectionStatusLabel(connection: CodevalancheProviderConnectionStatus): string {
  switch (connection.kind) {
    case "checking":
      return connection.reason === "probe-in-flight" ? settingsT("common.checking") : settingsT("settings.navigation.statusUnknown")
    case "runnable":
      return settingsT("settings.navigation.ready")
    case "needs-auth":
      return connection.authMode === "api_key" ? settingsT("settings.navigation.needsKey") : settingsT("settings.navigation.notConnected")
    case "needs-scope":
      // Distinct from "Not connected": the account IS connected. What is missing
      // is permission, and the row must not send the user to re-login instead.
      return settingsT("settings.navigation.needsPermission")
    case "not-installed":
      return settingsT("settings.navigation.notInstalled")
    case "disabled":
      return connection.source === "mode" ? settingsT("settings.navigation.excluded") : settingsT("settings.navigation.disabled")
    case "unavailable":
      return settingsT("settings.providers.statusUnavailable")
    case "stale":
      return settingsT("settings.navigation.sessionStale")
    case "unknown-driver":
      return settingsT("settings.navigation.unknown")
  }
  return assertNeverProviderConnectionStatus(connection)
}

function getProviderConnectionStatusTone(
  connection: CodevalancheProviderConnectionStatus,
): CodevalancheDesktopSettingsPanelTone {
  switch (connection.kind) {
    case "runnable":
      return "success"
    case "disabled":
      return "muted"
    case "checking":
      // Unknown still needs the user's attention: it grants nothing.
      return "warning"
    case "needs-auth":
    case "needs-scope":
    case "not-installed":
    case "unavailable":
    case "stale":
    case "unknown-driver":
      return "warning"
  }
  return assertNeverProviderConnectionStatus(connection)
}

function getProviderAuthModeLabel(authMode: CodevalancheDesktopProviderReadiness["authMode"]): string | null {
  if (authMode === "chatgpt") return "ChatGPT"
  if (authMode === "api_key") return "API key"
  if (authMode === "unknown") return settingsT("settings.providers.connected")
  return null
}
