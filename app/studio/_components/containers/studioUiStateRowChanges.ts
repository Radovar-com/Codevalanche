import { codevalancheStudioTabId, type CodevalancheStudioProjectTab } from "../codevalancheStudioProjectTabsModel.ts"

/**
 * What one window changed in a preference before anybody could read what the
 * account has saved there, row by row: a project pinned, unpinned, archived or
 * brought back, a panel moved. Applied over the saved value once it is read, so
 * every row that was not touched stays and a row taken out on purpose goes.
 */
type PreferenceRow = readonly [id: string, value: unknown]
/** One row: its new value, or taken out when it has none. */
export type StudioUiStateRowChanges = { shape: PreferenceShape; rows: Array<[id: string, value?: unknown]> }

/**
 * `map` an object by id, `names` a list of ids, `pairs` a list of [id, value]
 * with the last used last, `order` an index of names, `tabs` the open and
 * closed tabs, `whole` anything else, which has no rows of its own.
 */
type PreferenceShape = "map" | "names" | "pairs" | "order" | "tabs" | "whole"

/** The one-frame projection is derived from the appearance: rows of two of them do not mix. */
const WHOLE_KEYS: ReadonlySet<string> = new Set(["codevalanche-appearance-first-paint-v1"])
const WHOLE_ROW = "value"
export const CLEARED_STUDIO_UI_STATE_VALUE: StudioUiStateRowChanges = { shape: "whole", rows: [[WHOLE_ROW]] }

/** `earlier` with what changed between two values of one preference; null when nothing did. */
export function collectStudioUiStateRowChanges(
  key: string, previous: string | null, next: string | null, earlier: StudioUiStateRowChanges | null,
): StudioUiStateRowChanges | null {
  if (previous === next) return earlier
  const after = readRows(key, next)
  const before = readRows(key, previous)
  const shape = after?.shape ?? before?.shape
  if (!shape || shape === "whole" || (before && after && before.shape !== after.shape) || (earlier && earlier.shape !== shape)) {
    return { shape: "whole", rows: [next === null ? [WHOLE_ROW] : [WHOLE_ROW, next]] }
  }
  const old = new Map(before?.rows)
  const changed = new Map<string, [string, unknown?]>(earlier?.rows.map((row) => [row[0], row]))
  const put = (row: [string, unknown?]) => { changed.delete(row[0]); changed.set(row[0], row) }
  for (const [id, value] of after?.rows ?? []) {
    if (!old.has(id) || JSON.stringify(old.get(id)) !== JSON.stringify(value)) put([id, value])
    old.delete(id)
  }
  for (const id of old.keys()) put([id])
  return changed.size > 0 ? { shape, rows: [...changed.values()] } : null
}

/** The saved value with these changes in it. A saved value of another shape is kept as it is. */
export function applyStudioUiStateRowChanges(key: string, saved: string | null, changes: StudioUiStateRowChanges): string | null {
  if (changes.shape === "whole") {
    const value = changes.rows[0]?.[1]
    return typeof value === "string" ? value : null
  }
  const base = readRows(key, saved)
  if (saved !== null && base?.shape !== changes.shape) return saved
  const rows = new Map(base?.rows)
  for (const row of changes.rows) {
    if (row.length < 2) rows.delete(row[0])
    else {
      // The last used one is the last one there.
      if (changes.shape === "pairs" || changes.shape === "order") rows.delete(row[0])
      rows.set(row[0], row[1])
    }
  }
  return saved === null && rows.size === 0 ? null : writeRows(changes.shape, [...rows], saved)
}

/**
 * Every row of a cache nobody noted the changes of, in its order, and then those only the document holds:
 * nobody can tell which of the two is newer, and a row that comes back is less than one that is gone. A row
 * both hold has the saved value. Without rows in the document the cache stays; a cache without any gives way.
 */
export function joinStudioUiStateRows(key: string, saved: string, cached: string): string {
  const old = readRows(key, saved)
  const own = readRows(key, cached)
  if (!old || old.shape === "whole") return cached
  if (!own || own.shape !== old.shape) return saved
  return writeRows(own.shape, [...new Map([...own.rows, ...old.rows])], saved)
}

/** What was kept of these changes by an earlier start; anything else is nothing. */
export function readStudioUiStateRowChanges(value: unknown): StudioUiStateRowChanges | null {
  const kept = value as Partial<StudioUiStateRowChanges> | null
  return kept && typeof kept === "object" && typeof kept.shape === "string" && Array.isArray(kept.rows)
    && kept.rows.every((row) => Array.isArray(row) && typeof row[0] === "string") ? kept as StudioUiStateRowChanges : null
}

function readRows(key: string, raw: string | null): { shape: PreferenceShape; rows: PreferenceRow[] } | null {
  if (raw === null) return null
  const whole = { shape: "whole" as const, rows: [] }
  if (WHOLE_KEYS.has(key)) return whole
  let value: unknown
  try { value = JSON.parse(raw) } catch { return whole }
  if (Array.isArray(value)) {
    if (key === "codevalanche-studio:pinned-projects:v1") return { shape: "names", rows: names(value) }
    return value.every((entry) => Array.isArray(entry) && typeof entry[0] === "string")
      ? { shape: "pairs", rows: value.map((entry) => [entry[0], entry[1]]) } : whole
  }
  if (!value || typeof value !== "object") return whole
  const record = value as Record<string, unknown>
  if (Array.isArray(record.order)) return { shape: "order", rows: names(record.order) }
  if (!Array.isArray(record.tabs)) return { shape: "map", rows: Object.entries(record) }
  const tabs = (list: unknown, part: string): PreferenceRow[] => (Array.isArray(list) ? list : [])
    .filter((tab) => tab !== null && typeof tab === "object")
    .map((tab) => [part + codevalancheStudioTabId(tab as CodevalancheStudioProjectTab), tab])
  return { shape: "tabs", rows: [...(record.home ? [["home", record.home] as const] : []), ...tabs(record.tabs, "tab:"), ...tabs(record.closed, "closed:")] }
}

const names = (list: readonly unknown[]): PreferenceRow[] => list.filter((id): id is string => typeof id === "string").map((id) => [id, true])

function writeRows(shape: PreferenceShape, rows: readonly PreferenceRow[], saved: string | null): string {
  const ids = () => rows.map(([id]) => id)
  if (shape === "names") return JSON.stringify(ids())
  if (shape === "pairs") return JSON.stringify(rows)
  if (shape === "order") return JSON.stringify({ schemaVersion: 2, ...JSON.parse(saved ?? "{}") as object, order: ids() })
  if (shape === "map") return JSON.stringify(Object.fromEntries(rows))
  const part = (prefix: string) => rows.filter(([id]) => id.startsWith(prefix)).map(([, tab]) => tab)
  return JSON.stringify({ tabs: part("tab:"), home: new Map(rows).get("home") ?? null, closed: part("closed:") })
}
