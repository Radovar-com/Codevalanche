// Carbon model picker (Neon, Nov 2026; ported 24 Nov 2026): the open picker is
// a rail of tabs (Favorites, then one tab per provider family) beside one list.
// A provider tab lists its accounts, each with its own models; Favorites lists
// the starred rows across providers. Pure projection: every word a person reads
// comes from the locale bundles, every id from the catalog.
import type { CodevalancheConfiguredConnection, CodevalancheConfiguredConnectionInventory } from "../../../lib/ai/codevalancheConfiguredConnections.ts"
import type { CodevalancheHarnessId } from "../../../lib/ai/codevalancheHarnessRegistry.ts"
import { classifyCodevalancheModelSelection, type CodevalancheRunModelChoice } from "../../../lib/ai/codevalancheProviderContracts.ts"
import type { CodevalancheProviderDriverId } from "../../../lib/ai/providerIdentity.ts"
import type { CodevalancheModelFavoritesPreference } from "../../../lib/desktop/settings/modelFavoritesSettings.ts"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { resolveExternalAgentMark, resolveProviderBrand } from "../../../lib/ui/provider-brand-identity.ts"
import { PLAYLIST_TEST_IDS } from "../../../components/ui/test-ids.ts"
import { resolveCodevalancheStudioFriendlyAccountLabel } from "./codevalancheStudioAccountPresentation.ts"
import {
  encodeCodevalancheStudioModelAccountSelection,
  encodeCodevalancheStudioModelHarnessSelection,
  isCodevalancheStudioModelAccountUnavailable,
  listCodevalancheStudioModelHarnessChoices,
  resolveCodevalancheStudioModelAccountState,
  resolveCodevalancheStudioModelContextWindowLabel,
  type CodevalancheChatModelOption,
} from "./codevalancheStudioModelPickerCatalog.ts"
import {
  getCodevalancheStudioModelBrandDriverId,
  getCodevalancheStudioModelDriverId,
  getCodevalancheStudioModelSourceKind,
  getCodevalancheStudioModelSourceLabel,
  sanitizeCodevalancheModelPickerTestId,
} from "./codevalancheStudioModelPickerGroups.ts"
import { matchesCodevalancheModelSearch } from "./codevalancheStudioModelSearch.ts"
import {
  listAgentChatConfiguredPickerRows,
  matchesAgentChatConfiguredPickerChoice,
  type AgentChatConfiguredPickerRow,
} from "./containers/agentChatNativeDefaultSelection.ts"
import type { CodevalancheStudioComposerModelReadiness } from "./codevalancheStudioComposerModelReadiness.ts"
import type { CodevalancheProviderCatalogRow } from "./codevalancheStudioProviderCatalogRows.ts"
import type { CodevalancheModelFavoriteToggleTarget } from "./useCodevalancheModelFavoritesToggle.ts"

export type CarbonPickerAuthKind = "subscription" | "api" | "local" | "agent"

export type CarbonPickerModelRow = {
  readonly key: string
  readonly modelId: string
  readonly label: string
  /** The mark the row shows: the brand that serves it (Gemini for Antigravity). */
  readonly brandDriverId: CodevalancheProviderDriverId | null
  readonly familyId: string
  readonly accountSectionKey: string
  readonly accountName: string
  readonly authKind: CarbonPickerAuthKind
  readonly connectionId: string | null
  readonly isActive: boolean
  readonly isDefault: boolean
  readonly isAutomatic: boolean
  readonly isAccountUnavailable: boolean
  readonly limitReached: boolean
  readonly contextWindowLabel: string | null
  readonly option: CodevalancheChatModelOption | null
  readonly configuredRow: AgentChatConfiguredPickerRow | null
  readonly selectionPayload: string | null
  readonly favoriteTarget: CodevalancheModelFavoriteToggleTarget | null
  readonly favoriteSlotId: string | null
  readonly favoriteOrderIndex: number
  readonly testId: string
}

export type CarbonPickerUnavailableRow = {
  readonly key: string
  readonly model: CodevalancheChatModelOption
  readonly familyId: string
  readonly reason: NonNullable<CodevalancheStudioComposerModelReadiness["reason"]>
}

export type CarbonPickerAccountSection = {
  readonly key: string
  readonly familyId: string
  readonly connectionId: string | null
  readonly accountName: string
  readonly accountDetail: string | null
  readonly authKind: CarbonPickerAuthKind
  readonly limitReached: boolean
  readonly limitResetText: string | null
  readonly rows: readonly CarbonPickerModelRow[]
}

export type CarbonPickerProviderTab = {
  readonly familyId: string
  readonly label: string
  readonly iconDriverId: CodevalancheProviderDriverId | null
  /** A dedicated agent with its own published mark (Antigravity, Kimi...): the rail draws that mark. */
  readonly iconAgentId?: string
  readonly sections: readonly CarbonPickerAccountSection[]
  readonly unavailableRows: readonly CarbonPickerUnavailableRow[]
  readonly catalogNotices: readonly CodevalancheProviderCatalogRow[]
  readonly hasActiveModel: boolean
  readonly hasLimitReached: boolean
}

export type CarbonPickerProjection = {
  readonly providerTabs: readonly CarbonPickerProviderTab[]
  readonly allRows: readonly CarbonPickerModelRow[]
  readonly favoriteRows: readonly CarbonPickerModelRow[]
  /** The row the chat runs on when it is not a favorite: shown above Favorites. */
  readonly currentNonFavoriteRow: CarbonPickerModelRow | null
  readonly activeFamilyId: string | null
}

/** One tab per brand: a Claude subscription and an Anthropic key share the Claude tab; every local engine shares one. */
export function resolveCarbonPickerFamily(driverId: CodevalancheProviderDriverId | null): {
  readonly familyId: string
  readonly label: string
  readonly iconDriverId: CodevalancheProviderDriverId | null
} {
  const brand = driverId ? resolveProviderBrand(driverId) : null
  if (!driverId || !brand) return { familyId: "other", label: studioT("studio.modelPicker.carbon.family.other"), iconDriverId: null }
  if (brand.local) return { familyId: "local", label: studioT("studio.modelPicker.carbon.family.local"), iconDriverId: "creator-local" as CodevalancheProviderDriverId }
  return { familyId: brand.id, label: brand.label, iconDriverId: driverId }
}

export function describeCarbonPickerAuthKind(kind: CarbonPickerAuthKind): string {
  return studioT(`studio.modelPicker.carbon.auth.${kind}`)
}

/** The model's own name in the open picker; a verbose vendor prefix goes, "GPT-" stays. */
/**
 * An account and how it is paid for, said once: "ChatGPT subscription" already
 * says subscription, so the kind is not repeated after it (captures, 25 Nov 2026).
 * Both words come from the same locale, so the check holds in every language.
 */
export function carbonAccountWithAuth(accountName: string, authLabel: string): string {
  if (!authLabel || accountName.toLocaleLowerCase().includes(authLabel.toLocaleLowerCase())) return accountName
  return `${accountName} · ${authLabel}`
}

/**
 * Codex lists its models by id ("gpt-6.1-sol"): shown as their names are written,
 * "GPT-6.1-Sol" (Maintainer, 7 Dec 2026). Only an all-lowercase GPT id is touched; a
 * name the provider already wrote stays exactly as written. Display only.
 */
function prettifyLowercaseGptId(label: string): string {
  if (!/^gpt-[0-9]/u.test(label) || label !== label.toLowerCase()) return label
  return label.split("-").map((part, index) => index === 0 ? "GPT" : /^[a-z]/u.test(part) ? part[0]!.toUpperCase() + part.slice(1) : part).join("-")
}

export function formatCarbonPickerModelName(label: string): string {
  const trimmed = prettifyLowercaseGptId(label.trim())
  return trimmed
    .replace(/^OpenAI\s+(?=GPT)/iu, "")
    .replace(/^Google\s+(?=Gemini)/iu, "")
    .replace(/^Anthropic\s+(?=Claude)/iu, "")
    .trim() || label
}

function authKindOfDriver(driverId: CodevalancheProviderDriverId | null): CarbonPickerAuthKind {
  const kind = getCodevalancheStudioModelSourceKind({ provider: driverId ?? undefined })
  return kind === "subscription" ? "subscription" : kind === "local" ? "local" : kind === "connected" ? "agent" : "api"
}

function authKindOfConfigured(entry: CodevalancheConfiguredConnection): CarbonPickerAuthKind {
  return entry.kind === "api_key" ? "api" : entry.kind === "local" ? "local" : entry.kind === "external_agent" ? "agent" : "subscription"
}

type CarbonPickerFamily = { readonly familyId: string; readonly label: string; readonly iconDriverId: CodevalancheProviderDriverId | null; readonly iconAgentId?: string }
type MutableSection = Omit<CarbonPickerAccountSection, "rows"> & { rows: CarbonPickerModelRow[]; seen: Set<string>; driverId: CodevalancheProviderDriverId | null; family?: CarbonPickerFamily }
type RowDraft = Omit<CarbonPickerModelRow, "favoriteSlotId" | "favoriteOrderIndex"> & { readonly primary: boolean }

export function buildCodevalancheStudioCarbonPickerProjection(input: {
  readonly modelOptions: readonly CodevalancheChatModelOption[]
  readonly unavailableModelRows: readonly { readonly model: CodevalancheChatModelOption; readonly reason: NonNullable<CodevalancheStudioComposerModelReadiness["reason"]> }[]
  readonly configuredConnectionInventory?: CodevalancheConfiguredConnectionInventory | null
  readonly selectedModel: CodevalancheChatModelOption | null
  readonly selectedModelId: string
  readonly selectedRunModelChoice?: CodevalancheRunModelChoice
  readonly defaultModelId?: string | null
  readonly modelFavorites?: CodevalancheModelFavoritesPreference | null
  readonly providerLimitFlags?: Readonly<Record<string, { severity: "reached"; resetText: string | null }>>
  readonly providerCatalogRows?: readonly CodevalancheProviderCatalogRow[]
  readonly canSelectRunModelChoice: boolean
  readonly automaticLabel: string
}): CarbonPickerProjection {
  const configuredById = new Map<string, CodevalancheConfiguredConnection>((input.configuredConnectionInventory?.entries ?? []).map(entry => [String(entry.connectionId), entry] as const))
  const order: string[] = []
  const sections = new Map<string, MutableSection>()
  const drafts: RowDraft[] = []
  const limitOf = (driverId: CodevalancheProviderDriverId | null, id?: string | null) =>
    driverId ? input.providerLimitFlags?.[id && (driverId === "codex" || driverId === "anthropic-cli") ? driverId + "@" + id : driverId] ?? null : null
  const section = (key: string, init: Omit<MutableSection, "rows" | "seen" | "key">) => {
    let found = sections.get(key)
    if (!found) { found = { key, ...init, rows: [], seen: new Set() }; sections.set(key, found); order.push(key) }
    return found
  }
  const push = (into: MutableSection, row: RowDraft) => { into.rows.push(row as unknown as CarbonPickerModelRow); drafts.push(row) }

  // 1. The connections the person configured for an agent CLI (native accounts, ACP).
  const configuredRows = input.canSelectRunModelChoice ? listAgentChatConfiguredPickerRows(input.configuredConnectionInventory) : []
  for (const row of configuredRows) {
    const entry = configuredById.get(row.connectionId)
    const driverId = getCodevalancheStudioModelDriverId({ provider: row.choice.driverId })
    const limit = limitOf(driverId, row.connectionId)
    const accountName = row.label.trim() || getCodevalancheStudioModelSourceLabel({ provider: driverId ?? undefined })
    // A dedicated agent with its own mark gets its own tab drawn with that mark, never the
    // shared "compatible endpoint" plug (Maintainer, 7 Dec 2026: Antigravity showed a plug).
    const agentId = entry?.kind === "external_agent" ? entry.externalAgent?.agentId : undefined
    const agentMark = resolveExternalAgentMark(agentId)
    const family: CarbonPickerFamily = agentId && agentMark && "mark" in agentMark
      ? { familyId: `agent:${agentMark.mark}`, label: accountName, iconDriverId: driverId, iconAgentId: agentId }
      : resolveCarbonPickerFamily(driverId)
    const into = section(`configured::${row.connectionId}`, { familyId: family.familyId, driverId, family, connectionId: row.connectionId, accountName,
      accountDetail: null, authKind: entry ? authKindOfConfigured(entry) : authKindOfDriver(driverId), limitReached: Boolean(limit), limitResetText: limit?.resetText ?? null })
    const dedupe = row.automatic ? "__automatic__" : row.modelId ?? row.modelLabel
    if (into.seen.has(dedupe)) continue
    into.seen.add(dedupe)
    push(into, {
      key: `${into.key}::${dedupe}`, modelId: row.modelId ?? `${row.choice.driverId}:automatic`,
      label: row.automatic ? input.automaticLabel : formatCarbonPickerModelName(row.modelLabel),
      brandDriverId: getCodevalancheStudioModelBrandDriverId({ provider: row.choice.driverId, id: row.modelId ?? undefined, label: row.modelLabel }),
      familyId: family.familyId, accountSectionKey: into.key, accountName, authKind: into.authKind,
      connectionId: row.connectionId,
      isActive: matchesAgentChatConfiguredPickerChoice(input.selectedRunModelChoice, row.choice, input.configuredConnectionInventory),
      isDefault: false, isAutomatic: row.automatic, isAccountUnavailable: false, limitReached: Boolean(limit), contextWindowLabel: null,
      option: null, configuredRow: row, selectionPayload: null,
      favoriteTarget: row.modelId && !row.automatic ? { modelId: row.modelId } : null,
      // The id every journey and probe already finds a configured model by.
      testId: PLAYLIST_TEST_IDS.configuredModel(row.choice.harnessId ?? "unknown", row.connectionId, row.modelId ?? "native"),
      primary: true,
    })
  }

  // 2. Catalog models: an account section per account, else one per key or local engine.
  for (const option of input.modelOptions) {
    const driverId = getCodevalancheStudioModelDriverId(option)
    const brandDriverId = getCodevalancheStudioModelBrandDriverId(option)
    const family = resolveCarbonPickerFamily(driverId)
    const authKind = authKindOfDriver(driverId)
    const limit = limitOf(driverId, option.modelChoice?.connectionId)
    const accounts = resolveCodevalancheStudioModelAccountState(option)
    const contextWindowLabel = resolveCodevalancheStudioModelContextWindowLabel(option)
    const label = formatCarbonPickerModelName(option.label)
    const modelTestId = `codevalanche-model-picker-option-${sanitizeCodevalancheModelPickerTestId(option.id)}`
    const common = { modelId: option.id, brandDriverId, familyId: family.familyId, authKind, isAutomatic: false, limitReached: Boolean(limit), contextWindowLabel, option, configuredRow: null }

    if (accounts && (accounts.connections.length > 1 || accounts.unavailable)) {
      const primaryId = accounts.selected?.connectionId ?? accounts.connections[0]!.connectionId
      for (const connection of accounts.connections) {
        const accountLimit = limitOf(driverId, connection.connectionId)
        const friendly = resolveCodevalancheStudioFriendlyAccountLabel(option.modelChoice?.driverId ?? driverId ?? "", connection.alias)
        const accountName = configuredById.get(connection.connectionId)?.label?.trim() || friendly
        const into = section(`account::${driverId ?? "unknown"}::${connection.connectionId}`, { familyId: family.familyId, driverId,
          connectionId: connection.connectionId, accountName,
          accountDetail: connection.alias && connection.alias !== accountName && !/^acct?_/iu.test(connection.alias) ? connection.alias : null,
          authKind, limitReached: Boolean(accountLimit), limitResetText: accountLimit?.resetText ?? null })
        if (into.seen.has(option.id)) continue
        into.seen.add(option.id)
        const primary = connection.connectionId === primaryId
        const bound = primary && !accounts.unavailable
        push(into, { ...common, key: `${into.key}::${option.id}`, label, accountSectionKey: into.key, accountName, connectionId: connection.connectionId,
          limitReached: Boolean(accountLimit),
          isActive: option.id === input.selectedModelId && bound && !input.selectedRunModelChoice,
          isDefault: Boolean(input.defaultModelId && option.id === input.defaultModelId && bound),
          isAccountUnavailable: primary && accounts.unavailable,
          selectionPayload: encodeCodevalancheStudioModelAccountSelection(option.id, connection.connectionId),
          favoriteTarget: { modelId: option.id, accountId: connection.connectionId },
          // Keep one stable model ID for the unavailable notice as well.
          testId: primary ? modelTestId : `${modelTestId}-${sanitizeCodevalancheModelPickerTestId(connection.connectionId)}`,
          primary: bound })
      }
      continue
    }

    const connectionId = option.modelChoice?.connectionId ?? null
    const accountName = (connectionId ? configuredById.get(connectionId)?.label?.trim() : "") || getCodevalancheStudioModelSourceLabel(option)
    const into = section(`driver::${driverId ?? "unknown"}::${connectionId ?? "default"}`, { familyId: family.familyId, driverId, connectionId,
      accountName, accountDetail: null, authKind, limitReached: Boolean(limit), limitResetText: limit?.resetText ?? null })
    const harnesses = listCodevalancheStudioModelHarnessChoices(option)
    if (harnesses.length > 1) {
      // A local model two harnesses can run: one row per harness, named "Model · Harness".
      for (const choice of harnesses) {
        const dedupe = `${option.id}::${choice.harnessId}`
        if (into.seen.has(dedupe)) continue
        into.seen.add(dedupe)
        push(into, { ...common, key: `${into.key}::${dedupe}`, label: `${label} · ${choice.label}`, accountSectionKey: into.key, accountName, connectionId,
          isActive: option.id === input.selectedModelId && choice.isActive && !input.selectedRunModelChoice,
          isDefault: Boolean(input.defaultModelId && option.id === input.defaultModelId && choice.isActive),
          isAccountUnavailable: isCodevalancheStudioModelAccountUnavailable(option),
          selectionPayload: encodeCodevalancheStudioModelHarnessSelection(option.id, choice.harnessId, connectionId),
          favoriteTarget: { modelId: option.id, harnessId: choice.harnessId as CodevalancheHarnessId },
          testId: `${modelTestId}-${sanitizeCodevalancheModelPickerTestId(choice.harnessId)}`,
          primary: choice.isActive })
      }
      continue
    }
    if (into.seen.has(option.id)) continue
    into.seen.add(option.id)
    push(into, { ...common, key: `${into.key}::${option.id}`, label, accountSectionKey: into.key, accountName, connectionId,
      isActive: option.id === input.selectedModelId && !input.selectedRunModelChoice,
      isDefault: Boolean(input.defaultModelId && option.id === input.defaultModelId),
      isAccountUnavailable: isCodevalancheStudioModelAccountUnavailable(option),
      selectionPayload: option.id, favoriteTarget: { modelId: option.id }, testId: modelTestId, primary: true })
  }

  // 3. Favorites, in the person's order. A favorite that names an account or a
  // harness sits on exactly that row; an older favorite without one sits on the
  // model's bound row only, so two accounts never show it twice.
  const slotOfRow = new Map<string, { readonly id: string; readonly index: number }>()
  ;(input.modelFavorites?.items ?? []).forEach((favorite, index) => {
    const candidates = drafts.filter(row => row.favoriteTarget && row.modelId === favorite.modelId && !slotOfRow.has(row.key)
      && (favorite.harnessId === undefined || row.favoriteTarget.harnessId === favorite.harnessId))
    const row = favorite.accountId !== undefined
      ? candidates.find(candidate => candidate.connectionId === favorite.accountId)
      : candidates.find(candidate => candidate.favoriteTarget!.accountId === undefined && candidate.favoriteTarget!.harnessId === favorite.harnessId)
        ?? candidates.find(candidate => candidate.primary)
    if (row) slotOfRow.set(row.key, { id: favorite.id, index })
  })
  const finish = (row: CarbonPickerModelRow): CarbonPickerModelRow => {
    const { primary: _primary, ...rest } = row as unknown as RowDraft
    const slot = slotOfRow.get(row.key)
    return { ...rest, favoriteSlotId: slot?.id ?? null, favoriteOrderIndex: slot?.index ?? Number.MAX_SAFE_INTEGER }
  }

  // Same account name twice in one tab (two keys both called "OpenAI"): number them.
  const counts = new Map<string, number>()
  for (const key of order) { const s = sections.get(key)!; const id = `${s.familyId}::${s.accountName.toLowerCase()}::${s.authKind}`; counts.set(id, (counts.get(id) ?? 0) + 1) }
  const seenNames = new Map<string, number>()
  const finished: CarbonPickerAccountSection[] = order.map(key => {
    const s = sections.get(key)!
    const id = `${s.familyId}::${s.accountName.toLowerCase()}::${s.authKind}`
    const ordinal = (counts.get(id) ?? 0) > 1 ? (seenNames.get(id) ?? 0) + 1 : 0
    if (ordinal) seenNames.set(id, ordinal)
    const accountName = ordinal ? `${s.accountName} #${ordinal}` : s.accountName
    const rows = s.rows.map(row => finish({ ...row, accountName }))
      .map((row, index) => ({ row, index }))
      .sort((a, b) => (a.row.favoriteOrderIndex - b.row.favoriteOrderIndex) || (a.index - b.index))
      .map(entry => entry.row)
    return { key: s.key, familyId: s.familyId, connectionId: s.connectionId, accountName, accountDetail: s.accountDetail,
      authKind: s.authKind, limitReached: s.limitReached, limitResetText: s.limitResetText, rows }
  })

  const tabOrder: string[] = []
  const tabs = new Map<string, { familyId: string; label: string; iconDriverId: CodevalancheProviderDriverId | null; iconAgentId?: string; sections: CarbonPickerAccountSection[]; unavailableRows: CarbonPickerUnavailableRow[]; catalogNotices: CodevalancheProviderCatalogRow[] }>()
  const tab = (driverId: CodevalancheProviderDriverId | null, ownFamily?: CarbonPickerFamily) => {
    const family = ownFamily ?? resolveCarbonPickerFamily(driverId)
    let found = tabs.get(family.familyId)
    if (!found) { found = { ...family, sections: [], unavailableRows: [], catalogNotices: [] }; tabs.set(family.familyId, found); tabOrder.push(family.familyId) }
    return found
  }
  for (const s of finished) { const source = sections.get(s.key)!; tab(source.driverId, source.family).sections.push(s) }
  for (const unavailable of input.unavailableModelRows) {
    const into = tab(getCodevalancheStudioModelDriverId(unavailable.model))
    into.unavailableRows.push({ key: `unavailable::${unavailable.model.id}`, model: unavailable.model, familyId: into.familyId, reason: unavailable.reason })
  }
  for (const notice of input.providerCatalogRows ?? []) {
    tabs.get(resolveCarbonPickerFamily(getCodevalancheStudioModelDriverId({ provider: notice.providerId })).familyId)?.catalogNotices.push(notice)
  }
  const providerTabs: CarbonPickerProviderTab[] = tabOrder.map(familyId => {
    const t = tabs.get(familyId)!
    return { ...t, hasActiveModel: t.sections.some(s => s.rows.some(row => row.isActive)), hasLimitReached: t.sections.some(s => s.limitReached) }
  })

  const allRows = finished.flatMap(s => s.rows)
  const favoriteRows = allRows.filter(row => row.favoriteSlotId !== null).sort((a, b) => a.favoriteOrderIndex - b.favoriteOrderIndex)
  const activeRow = allRows.find(row => row.isActive) ?? null
  const currentNonFavoriteRow = activeRow && activeRow.favoriteSlotId === null ? activeRow : null
  return { providerTabs, allRows, favoriteRows, currentNonFavoriteRow, activeFamilyId: activeRow?.familyId ?? resolveCarbonSelectedFamily(input, providerTabs) }
}

/**
 * The chosen model's family when no row matches the chat's choice exactly (d17/d18
 * on 1.1.75.1): a model a configured account serves is listed on that account's
 * row, and a new chat may name it without that row's exact choice, or under its
 * driver's other spelling. The family still comes from the model itself.
 */
function resolveCarbonSelectedFamily(input: { readonly selectedModel: CodevalancheChatModelOption | null; readonly selectedModelId: string; readonly selectedRunModelChoice?: CodevalancheRunModelChoice },
  providerTabs: readonly CarbonPickerProviderTab[]): string | null {
  const named = classifyCodevalancheModelSelection(input.selectedModelId)
  const driverId = (input.selectedModel ? getCodevalancheStudioModelDriverId(input.selectedModel) : null)
    ?? (named.kind === "qualified" ? named.driverId : null)
    ?? (input.selectedRunModelChoice ? getCodevalancheStudioModelDriverId({ provider: input.selectedRunModelChoice.driverId }) : null)
  if (!driverId) return null
  const familyId = resolveCarbonPickerFamily(driverId).familyId
  return providerTabs.some(tab => tab.familyId === familyId) ? familyId : null
}

/** Search across every tab: a word may name the model, its account or how it is paid for. */
export function filterCodevalancheStudioCarbonSearchRows(allRows: readonly CarbonPickerModelRow[], query: string): readonly CarbonPickerModelRow[] {
  if (!query.trim()) return allRows
  return allRows.filter(row => matchesCodevalancheModelSearch([
    row.label, row.modelId, row.accountName, row.familyId, describeCarbonPickerAuthKind(row.authKind),
    ...(row.option ? [String(row.option.provider ?? ""), String(row.option.roleLabel ?? ""), getCodevalancheStudioModelSourceLabel(row.option)] : []),
  ], query))
}
