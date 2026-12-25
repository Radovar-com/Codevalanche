/** Lists whose rows have an identity: a save changes rows, not the whole list. */
const ROW_IDENTITIES = ["origin", "providerId"] as const
/** One choice spelled over several fields: half of one is not a choice. */
const WHOLE_VALUES: ReadonlySet<string> = new Set(["defaultModelPreference", "modelFavorites"])

type SettingsRecord = Record<string, unknown>

function isRecord(value: unknown): value is SettingsRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function same(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => same(item, right[index]))
  }
  if (!isRecord(left) || !isRecord(right)) return false
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].every((key) => same(left[key], right[key]))
}

function rowsByIdentity(value: unknown): Map<string, SettingsRecord> | null {
  if (!Array.isArray(value)) return null
  for (const identity of ROW_IDENTITIES) {
    const rows = new Map<string, SettingsRecord>()
    for (const row of value) {
      const id = isRecord(row) ? row[identity] : null
      if (typeof id === "string") rows.set(id, row)
    }
    if (rows.size === value.length) return rows
  }
  return null
}

/**
 * `latest` with only what changed between `base` (the document a save started
 * from) and `mine` (what it saves). A value both changed takes `mine`.
 */
export function rebaseSettingsValue(base: unknown, mine: unknown, latest: unknown): unknown {
  if (same(base, mine)) return latest
  if (isRecord(base) && isRecord(mine) && isRecord(latest)) {
    const next: SettingsRecord = { ...latest }
    for (const key of new Set([...Object.keys(base), ...Object.keys(mine)])) {
      if (same(base[key], mine[key])) continue
      if (mine[key] === undefined) delete next[key]
      else next[key] = WHOLE_VALUES.has(key) ? mine[key] : rebaseSettingsValue(base[key], mine[key], latest[key])
    }
    return next
  }
  const [baseRows, mineRows, latestRows] = [base, mine, latest].map(rowsByIdentity)
  if (!baseRows || !mineRows || !latestRows) return mine
  const next = new Map(latestRows)
  for (const id of new Set([...baseRows.keys(), ...mineRows.keys()])) {
    const row = mineRows.get(id)
    if (same(baseRows.get(id), row)) continue
    if (row) next.set(id, rebaseSettingsValue(baseRows.get(id), row, latestRows.get(id)) as SettingsRecord)
    // A row that changed meanwhile is not the one this save removed.
    else if (same(baseRows.get(id), latestRows.get(id))) next.delete(id)
  }
  return [...next.values()]
}
