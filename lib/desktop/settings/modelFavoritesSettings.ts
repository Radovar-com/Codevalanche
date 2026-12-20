import { CODEVALANCHE_HARNESS_IDS, type CodevalancheHarnessId } from "../../ai/codevalancheHarnessRegistry.ts"

/** UI shortcuts only. These references never own an execution binding. */
export type CodevalancheModelFavorite = {
  readonly id: string
  readonly modelId: string
  readonly harnessId?: CodevalancheHarnessId
  /** Optional connection/account discriminator when a provider has multiple subscriptions or API keys. */
  readonly accountId?: string
}
export type CodevalancheModelFavoritesPreference = {
  readonly version: 1
  readonly items: readonly CodevalancheModelFavorite[]
}
export type CodevalancheModelFavoritesUpdate = CodevalancheModelFavoritesPreference
  | ((current: CodevalancheModelFavoritesPreference) => CodevalancheModelFavoritesPreference)
export const CODEVALANCHE_MODEL_FAVORITES_MAX = 6
export function createDefaultCodevalancheModelFavorites(): CodevalancheModelFavoritesPreference {
  return { version: 1, items: [] }
}
function isIdentity(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512
    // No control (C0, DEL, C1), format (bidi overrides, zero-width) or lone surrogate code point.
    && value === value.trim() && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)
}
export function codevalancheModelFavoriteKey(item: Pick<CodevalancheModelFavorite, "modelId" | "harnessId" | "accountId">): string {
  return item.accountId !== undefined
    ? JSON.stringify([item.modelId, item.harnessId ?? null, item.accountId])
    : JSON.stringify([item.modelId, item.harnessId ?? null])
}
/** Tolerant pilot migration strips effort/Fast/runtime fields while keeping the optional account a favorite runs on (accountId; a pilot-era connectionId is still stripped). */
export function normalizeCodevalancheModelFavorites(value: unknown): CodevalancheModelFavoritesPreference {
  if (!value || typeof value !== "object" || Array.isArray(value)) return createDefaultCodevalancheModelFavorites()
  const raw = value as Record<string, unknown>
  if (raw.version !== 1 || !Array.isArray(raw.items)) return createDefaultCodevalancheModelFavorites()
  const ids = new Set<string>(), targets = new Set<string>()
  const items: CodevalancheModelFavorite[] = []
  for (const entry of raw.items) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue
    const item = entry as Record<string, unknown>
    if (!isIdentity(item.id) || !isIdentity(item.modelId)) continue
    if (item.harnessId !== undefined && !CODEVALANCHE_HARNESS_IDS.includes(item.harnessId as CodevalancheHarnessId)) continue
    if (item.accountId !== undefined && !isIdentity(item.accountId)) continue
    const safe: CodevalancheModelFavorite = { id: item.id, modelId: item.modelId,
      ...(item.harnessId !== undefined ? { harnessId: item.harnessId as CodevalancheHarnessId } : {}),
      ...(item.accountId !== undefined ? { accountId: item.accountId } : {}) }
    const key = codevalancheModelFavoriteKey(safe)
    if (ids.has(safe.id) || targets.has(key)) continue
    ids.add(safe.id); targets.add(key); items.push(safe)
    if (items.length === CODEVALANCHE_MODEL_FAVORITES_MAX) break
  }
  return { version: 1, items }
}
export function isValidCodevalancheModelFavorites(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const raw = value as Record<string, unknown>
  if (raw.version !== 1 || !Array.isArray(raw.items) || raw.items.length > CODEVALANCHE_MODEL_FAVORITES_MAX) return false
  return normalizeCodevalancheModelFavorites(value).items.length === raw.items.length
}
export function commitCodevalancheModelFavorite(
  current: CodevalancheModelFavoritesPreference,
  target: Pick<CodevalancheModelFavorite, "modelId" | "harnessId" | "accountId">,
  slotId: string,
  replace: boolean,
  /** The model picker's star puts a new favorite first; Settings' "+" appends. */
  prepend = false,
): CodevalancheModelFavoritesPreference {
  const item = normalizeCodevalancheModelFavorites({ version: 1, items: [{ id: slotId, ...target }] }).items[0]
  if (!item || current.items.some(entry => entry.id !== slotId && codevalancheModelFavoriteKey(entry) === codevalancheModelFavoriteKey(item))) return current
  const index = current.items.findIndex(entry => entry.id === slotId)
  if (replace) {
    if (index < 0 || codevalancheModelFavoriteKey(current.items[index]!) === codevalancheModelFavoriteKey(item)) return current
    return { version: 1, items: current.items.map(entry => entry.id === slotId ? item : entry) }
  }
  if (index >= 0 || current.items.length >= CODEVALANCHE_MODEL_FAVORITES_MAX) return current
  return { version: 1, items: prepend ? [item, ...current.items] : [...current.items, item] }
}
export function moveCodevalancheModelFavorite(current: CodevalancheModelFavoritesPreference, id: string, targetIndex: number): CodevalancheModelFavoritesPreference {
  const index = current.items.findIndex(item => item.id === id)
  if (index < 0 || targetIndex < 0 || targetIndex >= current.items.length || targetIndex === index) return current
  const items = [...current.items], [item] = items.splice(index, 1)
  items.splice(targetIndex, 0, item!)
  return { version: 1, items }
}
export function removeCodevalancheModelFavorite(current: CodevalancheModelFavoritesPreference, id: string): CodevalancheModelFavoritesPreference {
  return current.items.some(item => item.id === id) ? { version: 1, items: current.items.filter(item => item.id !== id) } : current
}
/** Undo inserts only the removed slot into the current field; newer edits survive. */
export function restoreCodevalancheModelFavorite(current: CodevalancheModelFavoritesPreference, item: CodevalancheModelFavorite, index: number): CodevalancheModelFavoritesPreference {
  const appended = commitCodevalancheModelFavorite(current, item, item.id, false)
  return appended === current ? current : moveCodevalancheModelFavorite(appended, item.id, Math.min(index, appended.items.length - 1))
}
