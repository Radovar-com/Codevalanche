export type CodevalancheProviderReorderFamily = {
  readonly familyId: string
  readonly providerIds: readonly string[]
}

export function moveCodevalancheProviderFamily<T extends CodevalancheProviderReorderFamily>(
  families: readonly T[],
  familyId: string,
  requestedIndex: number,
): readonly T[] {
  const currentIndex = families.findIndex((family) => family.familyId === familyId)
  if (currentIndex < 0 || families.length < 2) return families
  const targetIndex = Math.max(0, Math.min(families.length - 1, requestedIndex))
  if (currentIndex === targetIndex) return families
  const reordered = [...families]
  const [moved] = reordered.splice(currentIndex, 1)
  if (!moved) return families
  reordered.splice(targetIndex, 0, moved)
  return reordered
}

export function projectCodevalancheProviderOrder(
  families: readonly CodevalancheProviderReorderFamily[],
): string[] {
  return families.flatMap((family) => [...family.providerIds])
}
