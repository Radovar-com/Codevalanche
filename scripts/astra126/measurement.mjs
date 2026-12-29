export const TARGET_PATHS = Object.freeze([
  '/api/readiness', '/api/health', '/api/codevalanche/unread-notifications',
  '/api/codevalanche/activity-inbox', '/api/codevalanche-desktop/usage', '/api/ai-usage',
  '/api/codevalanche/models', '/api/codevalanche/profile', '/api/codevalanche-desktop/visual-frame',
  '/api/codevalanche-desktop/release-history', '/api/codevalanche-desktop/folders',
])
const round = value => Math.round(value * 1000) / 1000
const percentile = (values, p) => values.length ? values[Math.max(0, Math.ceil(values.length * p) - 1)] : null

export function summarizeReceipts(entries, { startedAt, endedAt }) {
  const latest = new Map()
  for (const [index, row] of entries.entries()) latest.set(row.requestId ?? `legacy:${index}`, row)
  const selected = [...latest.values()].filter(row => row.startedAt >= startedAt && row.startedAt < endedAt)
  const byKey = new Map(TARGET_PATHS.map(path => [`GET ${path}`, []]))
  for (const row of selected) {
    const key = `${row.method} ${row.path}`
    if (!byKey.has(key)) byKey.set(key, [])
    byKey.get(key).push(row)
  }
  const paths = [...byKey].map(([key, entries]) => {
    const [method, path] = key.split(' '), durations = entries.map(row => row.durationMs).filter(value => typeof value === 'number').sort((a, b) => a - b)
    const statuses = {}
    for (const row of entries) { const status = row.status ?? 'pending'; statuses[status] = (statuses[status] || 0) + 1 }
    return { method, path, count: entries.length, requestsPerMinute: round(entries.length * 60000 / (endedAt - startedAt)), statuses,
      durationTotalMs: round(durations.reduce((sum, value) => sum + value, 0)), p50Ms: percentile(durations, .5), p95Ms: percentile(durations, .95) }
  })
  return { totalNodeRequests: selected.length, paths, targets: paths.filter(row => TARGET_PATHS.includes(row.path)) }
}
