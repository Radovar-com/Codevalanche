/**
 * Ș6 FINAL-8b (28 Nov 2026): a renderer preference kept as one JSON object of
 * rows (project icons, folders, archived projects and their chats) is read by
 * each build through its own rules, which leave out a row they do not know: an
 * icon renamed in a newer Lucide, a row of a newer build. A write that started
 * from that reading wrote every other project's row over with nothing.
 *
 * The rows a write starts from: the stored object exactly as it is, so a write
 * changes only its own row and every row this build cannot read stays. A value
 * that is not a JSON object is copied to `<key>:unreadable-<ms>` first, never
 * written over unseen.
 */
export type CodevalancheRendererRowsStorage = Pick<Storage, "getItem" | "setItem">

export function codevalancheRendererRowsForWrite(storage: CodevalancheRendererRowsStorage, key: string, now = Date.now()): Record<string, unknown> {
  let raw: string | null = null
  try { raw = storage.getItem(key) } catch { raw = null }
  if (raw === null) return {}
  const rows = storedObject(raw)
  if (rows) return rows
  keepCopy(storage, `${key}:unreadable-${now}`, raw)
  return {}
}

function storedObject(raw: string): Record<string, unknown> | null {
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return null }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? { ...(parsed as Record<string, unknown>) } : null
}

/** Best effort: `false` when this window could not keep the copy. */
export function keepCopy(storage: CodevalancheRendererRowsStorage, key: string, raw: string): boolean {
  try { storage.setItem(key, raw); return true } catch { return false }
}
