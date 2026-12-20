import { readFile, readdir } from 'node:fs/promises'

export const TARGET_PATHS = Object.freeze([
  '/api/readiness', '/api/health', '/api/codevalanche/unread-notifications',
  '/api/codevalanche/activity-inbox', '/api/codevalanche-desktop/usage', '/api/ai-usage',
  '/api/codevalanche/models', '/api/codevalanche/profile', '/api/codevalanche-desktop/visual-frame',
  '/api/codevalanche-desktop/release-history', '/api/codevalanche-desktop/folders',
])
const round = value => Math.round(value * 1000) / 1000
const percentile = (values, p) => values.length ? values[Math.max(0, Math.ceil(values.length * p) - 1)] : null

/** Test-only passive HTTP observer. It retains no body, query, headers or identity. */
export function observeHttpReceipt(request, response, { emit, emitStart, now = () => performance.now(), wallNow = Date.now }) {
  let pathname
  try { pathname = new URL(request.url, 'http://measurement.invalid').pathname } catch { return }
  if (!pathname.startsWith('/api/')) return
  const startedAt = wallNow(), start = now()
  emitStart?.({ method: request.method, path: pathname, startedAt, durationMs: null, status: null, completed: false })
  let done = false
  const finish = completed => {
    if (done) return
    done = true
    emit({ method: request.method, path: pathname, startedAt, durationMs: round(Math.max(0, now() - start)), status: response.statusCode, completed })
  }
  response.once('finish', () => finish(true))
  response.once('close', () => finish(false))
}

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

/** /proc samples include the Node root and its descendants; Chromium/model fixtures are excluded. */
export async function sampleResources(rootPid, clockTicks) {
  const table = new Map()
  for (const name of await readdir('/proc')) {
    if (!/^\d+$/.test(name)) continue
    try {
      const raw = await readFile(`/proc/${name}/stat`, 'utf8'), fields = raw.slice(raw.lastIndexOf(')') + 2).split(' ')
      const command = (await readFile(`/proc/${name}/comm`, 'utf8')).trim()
      table.set(Number(name), { pid: Number(name), parent: Number(fields[1]), identity: `${name}:${fields[19]}`, command,
        cpuMs: (Number(fields[11]) + Number(fields[12])) * 1000 / clockTicks })
    } catch {}
  }
  const processes = []
  for (const row of table.values()) {
    let ancestor = row.pid
    const seen = new Set()
    while (table.has(ancestor) && !seen.has(ancestor) && ancestor !== rootPid) { seen.add(ancestor); ancestor = table.get(ancestor).parent }
    if (ancestor !== rootPid) continue
    try {
      const status = await readFile(`/proc/${row.pid}/status`, 'utf8')
      let pssBytes = null
      try { pssBytes = Number((await readFile(`/proc/${row.pid}/smaps_rollup`, 'utf8')).match(/^Pss:\s+(\d+)/m)?.[1] || 0) * 1024 } catch {}
      const role = row.pid === rootPid ? 'node' : row.command.startsWith('codevalanche-') ? 'helper' : 'other-child'
      processes.push({ ...row, role, rssBytes: Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1] || 0) * 1024, pssBytes })
    } catch {}
  }
  return { at: Date.now(), processes }
}

export function summarizeResources(samples) {
  const durationMs = samples.at(-1).at - samples[0].at
  const result = {}
  for (const role of ['node', 'helper', 'other-child']) {
    const baseline = new Map(samples[0].processes.filter(row => row.role === role).map(row => [row.identity, row.cpuMs]))
    const maximum = new Map(), rss = [], pss = []
    for (const sample of samples) {
      const rows = sample.processes.filter(row => row.role === role)
      rss.push(rows.reduce((sum, row) => sum + row.rssBytes, 0))
      pss.push(rows.reduce((sum, row) => sum + (row.pssBytes || 0), 0))
      for (const row of rows) maximum.set(row.identity, Math.max(maximum.get(row.identity) || 0, row.cpuMs))
    }
    const cpuMs = [...maximum].reduce((sum, [key, value]) => sum + Math.max(0, value - (baseline.get(key) || 0)), 0)
    result[role] = { cpuMs: round(cpuMs), cpuPercentOneCore: round(cpuMs * 100 / durationMs),
      rssMeanBytes: round(rss.reduce((sum, value) => sum + value, 0) / rss.length), rssMaxBytes: Math.max(...rss),
      pssMeanBytes: round(pss.reduce((sum, value) => sum + value, 0) / pss.length), pssMaxBytes: Math.max(...pss), observedProcesses: maximum.size }
  }
  return result
}
