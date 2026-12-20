export function addCodevalancheAgentTimestampDuration(timestamp: string, durationMs: number): string | null {
  const parsed = Date.parse(timestamp)
  if (!Number.isFinite(parsed)) return null
  const result = new Date(parsed + durationMs)
  return Number.isFinite(result.getTime()) ? result.toISOString() : null
}
