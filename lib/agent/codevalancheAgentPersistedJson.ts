export function stableCodevalancheAgentApiJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableCodevalancheAgentApiJson).join(",")}]`
  if (!value || typeof value !== "object") return JSON.stringify(value) ?? "null"
  return `{${Object.entries(value as Record<string, unknown>)
    // Code-unit order, NOT localeCompare. ICU collation returns 0 for distinct
    // keys ("a" vs a zero-width-space variant, NFC vs NFD), and Array#sort is
    // stable, so a tie left the two in INSERTION order: the same document sent
    // with different key order canonicalized differently and an exact durable
    // retry was refused as tool_request_conflict. Collation also varies with
    // the host's ICU build, which the durable admission hash below must never
    // depend on. `<` is a total order over UTF-16 code units and is the same
    // on every machine.
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, nested]) => `${JSON.stringify(key)}:${stableCodevalancheAgentApiJson(nested)}`)
    .join(",")}}`
}

export function canonicalizeCodevalancheAgentPersistedJson(value: unknown): string {
  const persisted = JSON.stringify(value)
  if (persisted === undefined) return "undefined"
  return stableCodevalancheAgentApiJson(JSON.parse(persisted))
}

