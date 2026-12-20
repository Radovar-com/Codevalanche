export function normalizeCodevalancheAgentProtocolIdPrefix(prefix: string): string {
  const normalized = prefix.trim().replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "")
  return /^[A-Za-z]/.test(normalized) ? normalized : "id"
}
