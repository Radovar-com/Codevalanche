import { CODEVALANCHE_PROVIDER_DRIVER_IDS, isCodevalancheProviderDriverId } from "../../../../lib/ai/providerIdentity.ts"
import { PROVIDER_BRANDS, resolveProviderBrand, type ProviderBrandDefinition } from "../../../../lib/ui/provider-brand-identity.ts"
import { translateCodevalancheSettings } from "../../../../lib/localization/codevalancheSettingsLocalization.ts"
import type { CodevalancheConfiguredConnection } from "../../../../lib/ai/codevalancheConfiguredConnections.ts"
import { moveCodevalancheProviderFamily, projectCodevalancheProviderOrder } from "./providerFamilyReorder.ts"

/** The neutral hosted family has no brand name of its own, so Settings prints it in the reader's language. */
function localizedOrderBrand(brand: ProviderBrandDefinition | null): ProviderBrandDefinition | null {
  return brand && brand.id === "compatible-cloud" && brand.label === PROVIDER_BRANDS["compatible-cloud"].label
    ? { ...brand, label: translateCodevalancheSettings("settings.aiConnections.compatibleCloudTitle") }
    : brand
}
export function aiConnectionOrderBrand(entry: Pick<CodevalancheConfiguredConnection, "driverId">) {
  return isCodevalancheProviderDriverId(entry.driverId) ? localizedOrderBrand(resolveProviderBrand(entry.driverId)) : null
}
/** A display projection over the shared preference; no instance order store. */
export function projectAiConnectionsOrder(entries: readonly CodevalancheConfiguredConnection[], providerOrder: readonly string[]) {
  const drivers = [...new Set([...providerOrder.filter(isCodevalancheProviderDriverId), ...CODEVALANCHE_PROVIDER_DRIVER_IDS])]
  const groups: { familyId: string; label: string; providerIds: string[] }[] = []
  for (const driver of drivers) {
    const brand = localizedOrderBrand(resolveProviderBrand(driver))
    if (!brand) continue
    let group = groups.find(candidate => candidate.familyId === brand.id)
    if (!group) { group = { familyId: brand.id, label: brand.label, providerIds: [] }; groups.push(group) }
    group.providerIds.push(driver)
  }
  const rank = new Map(groups.map((group, index) => [group.familyId, index]))
  const ordered = entries.map((entry, index) => ({ entry, index, brand: aiConnectionOrderBrand(entry)?.id }))
    .sort((a, b) => (rank.get(a.brand ?? "") ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.brand ?? "") ?? Number.MAX_SAFE_INTEGER) || a.index - b.index)
    .map(value => value.entry)
  const configuredBrands = new Set<string>()
  for (const entry of entries) { const brand = aiConnectionOrderBrand(entry); if (brand) configuredBrands.add(brand.id) }
  return { entries: ordered, groups, brandIds: groups.filter(group => configuredBrands.has(group.familyId)).map(group => group.familyId) }
}

/** Moving one displayed connection moves all peers of the same canonical brand. */
export function moveAiConnectionsProviderOrder(entries: readonly CodevalancheConfiguredConnection[], providerOrder: readonly string[], sourceBrand: string, targetBrand: string): readonly string[] | null {
  const projection = projectAiConnectionsOrder(entries, providerOrder)
  if (sourceBrand === targetBrand || !projection.brandIds.includes(sourceBrand) || !projection.brandIds.includes(targetBrand)) return null
  const target = projection.groups.findIndex(group => group.familyId === targetBrand)
  const moved = moveCodevalancheProviderFamily(projection.groups, sourceBrand, target)
  return moved === projection.groups ? null : projectCodevalancheProviderOrder(moved)
}

/**
 * The row that takes a removed connection's place in the list as the person
 * sees it: the one that moved up into its slot, or the one just above when it
 * was the last row. Null when it was not in the list before, or the list is
 * now empty. Both lists must be the displayed order (`projectAiConnectionsOrder`
 * entries), never the inventory's own order: that one is sorted by connection
 * id, so its neighbours have nothing to do with the rows beside each other on
 * screen.
 */
export function aiConnectionsNeighborAfterRemoval<Id extends string>(previousShown: readonly Id[], currentShown: readonly Id[], removedId: Id): Id | null {
  const index = previousShown.indexOf(removedId)
  if (index < 0) return null
  return currentShown[Math.min(index, currentShown.length - 1)] ?? null
}
