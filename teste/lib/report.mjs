import { summarizeResults } from './playlist.mjs'

const SECRET_KEY = /^(?:.*(?:password|passwd|secret|token|credential|cookie|authorization|api[-_]?key|client[-_]?key|email).*)$/iu
const MASK = '[ascuns]'
export function redactEvidence(value, depth = 0) {
  if (depth > 20) return '[conținut prea adânc]'
  if (typeof value === 'string') return value
    .replace(/\bBearer\s+[^\s"'<>;,]+/giu, `Bearer ${MASK}`)
    .replace(/\b(?:sk-|sk-ant-|AIza)[A-Za-z0-9_-]{8,}/gu, MASK)
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu, MASK)
    .replace(/((?:access[-_]?token|refresh[-_]?token|id[-_]?token|api[-_]?key|password|secret|token|authorization|cookie)\s*[=:]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s&;,<>]+)/giu, `$1${MASK}`)
    .slice(0, 64_000)
  if (Array.isArray(value)) return value.slice(0, 2_000).map(item => redactEvidence(item, depth + 1))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).slice(0, 500).map(([key, item]) => [key, SECRET_KEY.test(key) ? MASK : redactEvidence(item, depth + 1)]))
  return value
}

export function relativeEvidencePath(value) {
  if (typeof value !== 'string' || !value || /[\u0000-\u001f:]/u.test(value) || /^[\\/]/u.test(value)) throw new Error('Cale de dovadă invalidă.')
  const parts = value.replaceAll('\\', '/').split('/')
  if (parts.some(part => !part || part === '.' || part === '..')) throw new Error('Dovada ar ieși din raport.')
  return parts.join('/')
}

const STATUS_LABEL = {
  passed: 'Trecut', failed: 'Picat', 'awaiting-data': 'Așteaptă date', skipped: 'Neexecutat', missing: 'Lipsă', interrupted: 'Întrerupt', timedOut: 'Timp depășit',
}

/** @param {{id:string,status:string,expectedStatus:string,annotations?:Array<{type:string,description?:string}>}} input */
export function classifyTestResult({ id, status, expectedStatus, annotations = [] }) {
  const waiting = status === 'skipped' && ['T002', 'T011'].includes(id) ? annotations.find(row => row.type === 'awaiting-data' || row.description?.includes('awaiting-data')) : undefined
  return {
    status: waiting ? 'awaiting-data' : status === 'passed' && expectedStatus === 'passed' ? 'passed' : status === 'skipped' ? 'skipped' : 'failed',
    observed: waiting?.description
      ?? (status === 'skipped' ? annotations.find(row => row.type === 'skip')?.description : undefined)
      ?? annotations.find(row => row.type === 'observed')?.description,
  }
}

export function buildRunReport({ rows, results, set, runId, startedAt, finishedAt = new Date().toISOString(), runnerStatus = 'finished', evidenceWarnings = [], tools = {}, playwrightReportAvailable = true, quarantine = [] }) {
  const safeResults = results.map(result => ({
    id: result.id,
    status: result.status,
    durationMs: Number.isFinite(result.durationMs) ? result.durationMs : 0,
    observed: redactEvidence(result.observed ?? (result.status === 'passed' ? 'Rezultatul așteptat a fost confirmat.' : result.status === 'awaiting-data' ? 'Lipsesc datele dedicate testului.' : 'Verificarea nu a confirmat rezultatul așteptat.')),
    evidence: (result.evidence ?? []).map(item => ({ name: redactEvidence(item.name), path: relativeEvidencePath(item.path) })),
    evidenceWarnings: redactEvidence(result.evidenceWarnings ?? []),
  }))
  const summary = summarizeResults(rows, safeResults, set)
  const byId = new Map(quarantine.map(({ id, ...entry }) => [id, entry]))
  let quarantined = 0
  for (const row of summary.tests) {
    if (!byId.has(row.id)) continue
    row.quarantine = redactEvidence(byId.get(row.id))
    quarantined++
  }
  return {
    schema: 'CODEVALANCHE_PLAYLIST_REPORT_V1', runId, set, startedAt, finishedAt, runnerStatus, tools: redactEvidence(tools), playwrightReportAvailable,
    ...summary,
    quarantined,
    complete: summary.complete && runnerStatus === 'finished',
    exitCode: summary.exitCode === 0 && runnerStatus === 'finished' ? 0 : 1,
    evidenceWarnings: redactEvidence(evidenceWarnings),
  }
}

function html(value) { return String(value ?? '').replace(/[&<>"']/gu, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]) }

export function renderRomanianReport(report) {
  const counts = `${report.passed} din ${report.total} trecute`
  return `<!doctype html><html lang="ro"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Testele Codevalanche — ${html(counts)}</title><style>
body{font:16px/1.5 system-ui,sans-serif;max-width:1200px;margin:40px auto;padding:0 24px;color:#242424;background:#faf9f6}h1{font-size:2rem;margin-bottom:8px}.summary{padding:20px;background:#fff;border:1px solid #d8d5cd;border-radius:8px}table{border-collapse:collapse;width:100%;margin:24px 0;background:white}td,th{text-align:left;vertical-align:top;padding:14px;border-bottom:1px solid #ddd}th{background:#eeece6}a{color:#255c8b}.status{white-space:nowrap;font-weight:600}.muted{color:#655f55}ul{padding-left:18px}.warning{color:#795000}small{font-size:.85rem}code{font-size:.9rem}
</style></head><body><h1>${html(counts)}</h1><div class="summary"><strong>${report.complete ? 'Rularea este completă.' : 'Rularea este incompletă.'}</strong><p>${report.failed} picate · ${report.awaitingData} așteaptă date · ${report.skipped} neexecutate · ${report.missing} lipsă</p><p>Carantină: ${report.quarantined ?? 0}</p><p>Set: ${html(report.set)}${report.selectionCode ? ` · Test: ${html(report.selectionCode)}` : ""} · Rulare: <code>${html(report.runId)}</code></p>${report.lanes ? `<p>Benzi: ${report.lanes.length} · Durată: ${Math.round((Date.parse(report.finishedAt) - Date.parse(report.startedAt)) / 1000)} s</p>${report.lanes.map(lane => lane.available ? `<p><a href="banda-${lane.number}/raport.html">Raport banda ${lane.number}</a></p>` : `<p>Banda ${lane.number}: raport indisponibil</p>`).join('')}` : report.playwrightReportAvailable ? '<a href="playwright/index.html">Deschide raportul Playwright, pașii și urmele</a>' : '<p>Raportul standard Playwright nu este disponibil încă. Dovezile salvate sunt enumerate mai jos.</p>'}</div>
${report.evidenceWarnings.length ? `<p class="warning">${report.evidenceWarnings.map(html).join('<br>')}</p>` : ''}
<table><thead><tr><th>Test</th><th>Rezultat</th><th>Ce s-a văzut și ce era așteptat</th><th>Dovezi</th></tr></thead><tbody>${report.tests.map(row => `<tr><td><strong>${html(row.id)}</strong><br><small>${html(row.action)}</small></td><td class="status">${html(STATUS_LABEL[row.status] ?? 'Incomplet')}${row.quarantine ? `<p class="warning">Carantină până la ${html(row.quarantine.expiresAt)}<br>${html(row.quarantine.reason)}</p>` : ''}</td><td>${html(row.observed ?? 'Proba nu a fost executată.')}<br><span class="muted">Așteptat: ${html(row.expected)}</span>${row.evidenceWarnings?.length ? `<p class="warning">${row.evidenceWarnings.map(html).join('<br>')}</p>` : ''}</td><td><ul>${(row.evidence ?? []).map(item => `<li><a href="${html(relativeEvidencePath(item.path))}">${html(item.name)}</a></li>`).join('')}</ul></td></tr>`).join('')}</tbody></table><p class="muted">Rezultatul unei probe în așteptarea datelor nu este nici succes, nici eșec. Dovezile indisponibile sunt indicate separat.</p></body></html>`
}
