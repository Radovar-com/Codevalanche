import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { median } from './boot-evidence-contract.mjs'

const root = path.resolve(process.argv[2] ?? 'audit/ASTRA-134')
const read = async file => JSON.parse(await fs.readFile(path.join(root, file), 'utf8'))
const write = (file, body) => fs.writeFile(path.join(root, file), body)
const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;')
const before = await read('before/report.json')
const after = await read('after/report.json')
function measures(report) {
  const restores = report.cases.filter(row => row.name === 'restore')
  assert.equal(restores.length, 10, 'Exactly ten process-cold and browser-cold restores required')
  assert.equal(report.passed, true, 'All semantic frame and final content checks must pass')
  assert.ok(report.cases.every(row => row.expected.readOnly || row.typingVerified === true), 'Editable composers must accept actual keyboard input')
  return { fcpMs: restores.map(row => row.fcpMs), surfaceMs: restores.map(row => row.firstExactSurfaceMs),
    medianFcpMs: median(restores.map(row => row.fcpMs)), medianSurfaceMs: median(restores.map(row => row.firstExactSurfaceMs)),
    maxAllCasesFcpMs: Math.max(...report.cases.map(row => row.fcpMs)),
    frames: report.cases.reduce((sum, row) => sum + row.frames.length, 0), cases: report.cases.length }
}
assert.equal(new Set(after.cases.map(row => row.name)).size, 8, 'The complete Astra129 scenario matrix is required')
const comparison = { before: measures(before), after: measures(after), browser: { before: before.browser, after: after.browser },
  limitations: after.limitations,
  acceptance: { medianSurfaceLimitMs: 2029, firstPaintLimitMs: 200 },
}
comparison.passed = comparison.after.medianSurfaceMs <= 2029 && comparison.after.maxAllCasesFcpMs <= 200
assert.equal(before.browser, after.browser, 'Comparison must use the same browser')
await write('comparison.json', JSON.stringify(comparison, null, 2) + '\n')
for (const phase of ['before', 'after', 'profile-before', 'profile-after', 'flag-off']) {
  let report
  try { report = await read(`${phase}/report.json`) } catch { continue }
  for (const row of report.cases) {
    const directory = `${phase}/${row.name}-${row.index}`
    const base = row.network.find(entry => entry.type === 'Document')?.start
    const network = row.network.map(entry => ({ ...entry, startMs: (entry.start - base) * 1000,
      endMs: entry.end === undefined ? null : (entry.end - base) * 1000 }))
    const extent = Math.max(row.firstExactSurfaceMs, ...network.map(entry => entry.endMs ?? entry.startMs))
    await write(`${directory}/network.html`, `<!doctype html><meta charset="utf-8"><title>Studio network waterfall</title><style>body{font:13px system-ui;margin:20px}td{padding:4px;border-bottom:1px solid #ddd}td:first-child{max-width:650px;overflow-wrap:anywhere}.track{position:relative;width:600px;height:18px;background:#f4f4f4}.bar{position:absolute;height:14px;background:#197e91}th{text-align:left}</style><h1>${escape(phase)} · ${escape(row.name)}-${row.index}</h1><p>CDP Network events, ms relative to first document request. Bodies, cookies and headers are omitted. FCP ${row.fcpMs} ms; correct interactive conversation ${row.firstExactSurfaceMs} ms.</p><table><tr><th>Request</th><th>Start / end ms</th><th>Status</th><th>Waterfall (0–${Math.ceil(extent)} ms)</th></tr>${network.map(entry => `<tr><td>${escape(entry.method)} ${escape(entry.url)}</td><td>${entry.startMs.toFixed(1)} / ${entry.endMs?.toFixed(1) ?? 'pending'}</td><td>${escape(entry.status ?? entry.error ?? '')}</td><td><div class="track"><div class="bar" style="left:${entry.startMs / extent * 100}%;width:${Math.max(0.15, ((entry.endMs ?? extent) - entry.startMs) / extent * 100)}%"></div></div></td></tr>`).join('')}</table>`)
    if (!phase.startsWith('profile-')) continue
    const profile = await read(`${directory}/browser.cpuprofile`)
    const nodes = new Map(profile.nodes.map(node => [node.id, node.callFrame]))
    const self = new Map()
    for (let index = 0; index < profile.samples.length; index++) {
      const frame = nodes.get(profile.samples[index])
      const key = JSON.stringify([frame.functionName, frame.url, frame.lineNumber])
      self.set(key, (self.get(key) ?? 0) + profile.timeDeltas[index] / 1000)
    }
    await write(`${directory}/profile-summary.json`, JSON.stringify({ elapsedMs: (profile.endTime - profile.startTime) / 1000,
      self: [...self].sort((a, b) => b[1] - a[1]).map(([key, selfMs]) => ({ frame: JSON.parse(key), selfMs })),
      meaning: 'Browser sampled self time, including observer overhead; idle is waiting, not CPU. Profiling runs are excluded from the ten-run performance medians.' }, null, 2) + '\n')
  }
}
await write('index.html', `<!doctype html><meta charset="utf-8"><title>Astra134 Studio boot</title><style>body{font:16px system-ui;max-width:1200px;margin:32px auto}td,th{padding:10px;text-align:left;border-bottom:1px solid #ccc}</style><h1>Astra134 · Studio boot</h1><p>Ten cold processes and browser contexts per version; the same frozen server and browser. OS file caches uncontrolled. Chromium evidence does not qualify installed Windows/macOS WebViews.</p><p>Median usable conversation: ${comparison.before.medianSurfaceMs.toFixed(1)} → ${comparison.after.medianSurfaceMs.toFixed(1)} ms. FCP: ${comparison.before.medianFcpMs.toFixed(1)} → ${comparison.after.medianFcpMs.toFixed(1)} ms.</p><p><a href="comparison.json">Raw comparison and acceptance thresholds</a> · <a href="../ASTRA-134.md">Audit</a></p>${['before', 'after'].map(phase => { const report = phase === 'before' ? before : after; return `<h2>${phase}</h2><table><tr><th>Scenario</th><th>FCP ms</th><th>Usable ms</th><th>Evidence</th></tr>${report.cases.map(row => `<tr><td>${escape(row.name)}-${row.index}</td><td>${row.fcpMs}</td><td>${row.firstExactSurfaceMs.toFixed(1)}</td><td><a href="${phase}/${row.name}-${row.index}/filmstrip.html">Actual frames</a> · <a href="${phase}/${row.name}-${row.index}/network.html">Waterfall</a></td></tr>`).join('')}</table>` }).join('')}`)
console.log(JSON.stringify(comparison, null, 2))
if (!comparison.passed) process.exitCode = 1
