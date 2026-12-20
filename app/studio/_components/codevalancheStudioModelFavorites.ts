import type { CodevalancheModelFavorite, CodevalancheModelFavoritesPreference } from "../../../lib/desktop/settings/modelFavoritesSettings.ts"
import type { CodevalancheProviderConnectionEntry } from "../../../lib/ai/codevalancheProviderConnections.ts"
import { findCodevalancheHarness } from "../../../lib/ai/codevalancheHarnessRegistry.ts"
import {
  encodeCodevalancheStudioModelAccountSelection,
  encodeCodevalancheStudioModelHarnessSelection,
  isCodevalancheStudioModelAccountUnavailable,
  isCodevalancheStudioRetiredPickerModel,
  listCodevalancheStudioModelHarnessChoices,
  resolveCodevalancheStudioModelBindingSelection,
  type CodevalancheChatModelOption,
} from "./codevalancheStudioModelPickerCatalog.ts"
import { resolveCodevalancheStudioComposerModelReadiness, type CodevalancheStudioComposerModelReadiness } from "./codevalancheStudioComposerModelReadiness.ts"
import { getCodevalancheStudioModelBindingSourceLabel, getCodevalancheStudioModelSourceLabel } from "./codevalancheStudioModelPickerGroups.ts"

/** Preference metadata retains each native source; visible execution rows win duplicates. */
export function listCodevalancheStudioFavoriteCatalogOptions(input: {
  models?: readonly CodevalancheChatModelOption[]
  catalogModels?: readonly CodevalancheChatModelOption[]
} | null | undefined): CodevalancheChatModelOption[] {
  const seen = new Set<string>()
  return [...(input?.models ?? []), ...(input?.catalogModels ?? [])].filter(option => {
    if (option.isStaticPlaceholder || seen.has(option.id)) return false
    seen.add(option.id)
    return true
  })
}

export function resolveCodevalancheStudioModelFavorite(input: {
  favorite: CodevalancheModelFavorite
  options: readonly CodevalancheChatModelOption[]
  originalOptions?: readonly CodevalancheChatModelOption[]
  accountSelections?: Readonly<Record<string, string>>
  connections?: readonly CodevalancheProviderConnectionEntry[] | null
}): { option: CodevalancheChatModelOption | null; selection: string | null; reason?: CodevalancheStudioComposerModelReadiness["reason"] } {
  const { favorite } = input
  let option = input.options.find(model => model.id === favorite.modelId) ?? null
  if (!option) {
    const metadata = input.originalOptions?.find(model => model.id === favorite.modelId) ?? null
    return { option: metadata, selection: null, ...(metadata ? { reason: resolveCodevalancheStudioComposerModelReadiness({ option: metadata, connections: input.connections }).reason } : {}) }
  }
  let selection = favorite.modelId
  // A favorite saved for one account (two subscriptions or keys at the same
  // provider) runs on that account: the click binds it through the picker's
  // existing account channel. The account gone means unavailable, never the
  // other account in its place.
  const accountId = favorite.accountId ?? null
  if (accountId) {
    if (!option.modelChoice || !option.connections?.some(connection => connection.connectionId === accountId)) return { option, selection: null }
    selection = encodeCodevalancheStudioModelAccountSelection(favorite.modelId, accountId)
    option = { ...option, modelChoice: { ...option.modelChoice, connectionId: accountId as NonNullable<CodevalancheChatModelOption["modelChoice"]>["connectionId"] } }
  }
  if (favorite.harnessId) {
    const original = (input.originalOptions ?? input.options).find(model => model.id === favorite.modelId)
    if (!original?.modelChoice || !original.harnessAvailability?.some(entry => entry.harnessId === favorite.harnessId && entry.executable)) return { option, selection: null }
    selection = encodeCodevalancheStudioModelHarnessSelection(favorite.modelId, favorite.harnessId, accountId)
    const accountSelections = accountId && original.modelChoice.driverId ? { ...input.accountSelections, [original.modelChoice.driverId]: accountId } : input.accountSelections ?? {}
    const binding = resolveCodevalancheStudioModelBindingSelection({ rawSelection: selection, options: input.originalOptions ?? input.options, accountSelections, harnessSelections: {} })
    if (binding.modelChoice?.harnessId !== favorite.harnessId) return { option: original, selection: null }
    option = { ...original, modelChoice: binding.modelChoice, harnessBindingUnavailable: false }
  }
  // A vanished remembered account is shown unavailable, never substituted. A
  // usage-limit flag is not a gate: the native catalog keeps such rows selectable.
  if (!option || isCodevalancheStudioRetiredPickerModel(option) || isCodevalancheStudioModelAccountUnavailable(option)) return { option, selection: null }
  const readiness = resolveCodevalancheStudioComposerModelReadiness({ option, connections: input.connections })
  return readiness.runnable ? { option, selection } : { option, selection: null, reason: readiness.reason }
}

/** The explicit harness a favorite names, in the catalog's own words. */
export function describeCodevalancheStudioFavoriteHarness(favorite: CodevalancheModelFavorite, option: CodevalancheChatModelOption | null): string | null {
  if (!favorite.harnessId) return null
  // A harness that stopped running (or a model gone from the catalog) offers no
  // choice; its registry name still reads as a name, never as "gemini-cli".
  return listCodevalancheStudioModelHarnessChoices(option).find(choice => choice.harnessId === favorite.harnessId)?.label
    ?? findCodevalancheHarness(favorite.harnessId)?.label ?? favorite.harnessId
}

/**
 * One check at most: the favorite naming the chat's exact harness wins, and
 * the harness-free favorite of the same model stands in for every other one.
 */
function resolveCodevalancheStudioActiveFavoriteSlot(
  rows: readonly { favorite: CodevalancheModelFavorite; option: CodevalancheChatModelOption | null }[],
  selected: CodevalancheChatModelOption | null,
): string | null {
  if (!selected) return null
  // A favorite saved for another account than the chat's is not this chat's.
  const same = rows.filter(row => row.option?.id === selected.id
    && (!row.favorite.accountId || row.favorite.accountId === selected.modelChoice?.connectionId))
  const exactAccount = (row: (typeof same)[number]) => Boolean(row.favorite.accountId)
  const exactHarness = (row: (typeof same)[number]) => Boolean(row.favorite.harnessId && row.favorite.harnessId === selected.modelChoice?.harnessId)
  return (same.find(row => exactAccount(row) && exactHarness(row))
    ?? same.find(row => exactAccount(row) && !row.favorite.harnessId)
    ?? same.find(exactHarness)
    ?? same.find(row => !row.favorite.harnessId))?.favorite.id ?? null
}

/** The composer's favorite rows: native resolution, minimal copy and the single check. */
export function projectCodevalancheStudioFavoriteRows(input: {
  favorites: CodevalancheModelFavoritesPreference | null | undefined
  options: readonly CodevalancheChatModelOption[]
  originalOptions?: readonly CodevalancheChatModelOption[]
  accountSelections?: Readonly<Record<string, string>>
  connections?: readonly CodevalancheProviderConnectionEntry[] | null
  selected: CodevalancheChatModelOption | null
}) {
  const rows = (input.favorites?.items ?? []).map(favorite => ({ favorite, ...resolveCodevalancheStudioModelFavorite({ favorite, options: input.options,
    originalOptions: input.originalOptions ?? input.options, accountSelections: input.accountSelections, connections: input.connections }) }))
  const activeSlot = resolveCodevalancheStudioActiveFavoriteSlot(rows, input.selected)
  return rows.map(row => ({ ...row, label: row.option?.label ?? row.favorite.modelId, active: row.favorite.id === activeSlot,
    detail: [row.option ? describeCodevalancheStudioFavoriteSource(row.option) : null, describeCodevalancheStudioFavoriteHarness(row.favorite, row.option)].filter(Boolean).join(" · ") || null }))
}

/**
 * The favorite's source, in the picker's own words and ALWAYS (owner, 11 Oct
 * 2026): "Claude subscription", "API key · DeepSeek", "Local". The account is
 * named only where the subscription has several, exactly as on the row.
 */
export function describeCodevalancheStudioFavoriteSource(option: CodevalancheChatModelOption): string | null {
  return (option.connections?.length ?? 0) > 1
    ? getCodevalancheStudioModelBindingSourceLabel(option)
    : getCodevalancheStudioModelSourceLabel(option)
}
