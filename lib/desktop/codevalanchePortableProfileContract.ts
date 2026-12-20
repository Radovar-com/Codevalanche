/** Both entry points emit one path-free receipt. A refused operation is a valid response. */
export function readPortableProfileReceipt(value: unknown): { format: 1; ok: boolean } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (Object.keys(record).length !== 2 || !Object.hasOwn(record, "format") || !Object.hasOwn(record, "ok")) return null
  if (record.format !== 1 || typeof record.ok !== "boolean") return null
  return { format: 1, ok: record.ok }
}
