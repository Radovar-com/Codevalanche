import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { strict as assert } from 'node:assert'

const dir = process.argv[2]
const read = file => readFileSync(join(dir, file), 'utf8').trim()
const records = file => read(file).split(/\r?\n/).map(line => JSON.parse(line))
const rows = records('raw.jsonl')
const run = records('run.jsonl')
const names = existsSync(join(dir, 'names.json')) ? JSON.parse(read('names.json')) : {}
const log = readFileSync(process.argv[3], 'utf8').split(/\r?\n/)
  .filter(line => Date.parse(line.slice(0, 24)) >= run[0].started)
const events = name => log.filter(line => line.includes('] ' + name + ' {')).map(line => JSON.parse(line.slice(line.indexOf('{'))))
const journal = events('boot.native.fn3-journal-open')[0]
assert.equal(journal?.path, 'snapshot')
assert.equal(events('boot.native.journal-verification')[0]?.outcome, 'ok')
assert.ok(run.length >= 3 && run.slice(1, 3).every(r => r.view[0] === 'visible' && r.view[1] && r.workspace))
assert.ok(run[1].at <= 120000 && run[2].at >= 420000)
const windows = []
const threads = {}
const cpu = rows.filter(r => r.at >= 120 && r.at <= 420)
assert.equal(cpu.length, 61)
for (let i = 1; i < cpu.length; i++) {
  const b = cpu[i], a = cpu[i-1]
  const dt = b.s - a.s
  assert.ok(b.at === a.at + 5 && Math.abs(dt - 5) < 0.5)
  const main = (b.cpuMs - a.cpuMs) / 10 / dt
  let tree = main
  for (const [id, [, ms, start]] of Object.entries(b.children)) {
    const old = a.children[id]
    tree += (ms - (old?.[2] === start ? old[1] : 0)) / 10 / dt
  }
  for (const [id, [name, ms, kernel]] of Object.entries(b.threads)) {
    const old = a.threads[id]
    const group = threads[name || names[id] || 'unnamed'] ??= { ms: 0, kernel: 0 }
    group.ms += Math.max(0, ms - (old?.[1] ?? 0))
    group.kernel += Math.max(0, kernel - (old?.[2] ?? 0))
  }
  windows.push({ at: b.at, dt, main, tree, ops: (b.other - a.other)/dt, reads: (b.read - a.read)/dt })
}
const duration = cpu.at(-1).s - cpu[0].s
const stats = key => ({
  mean: windows.reduce((n, w) => n + w[key] * w.dt, 0) / duration,
  max: Math.max(...windows.map(w => w[key])),
})
const routes = records('routes.jsonl')
const endpoints = ['auth/session', 'android-device', 'models', 'usage', 'providers/inventory', 'agent/live/stream']
const first = Object.fromEntries(endpoints.map(key => [key, routes.find(row => row.route.endsWith('/' + key)) ?? null]))
const summary = {
  elapsed: rows.at(-1).s,
  observations: run.slice(1),
  duration, main: stats('main'), tree: stats('tree'), ops: stats('ops'), reads: stats('reads'),
  threads: Object.entries(threads).filter(([,v]) => v.ms).sort((a,b) => b[1].ms - a[1].ms),
  memory: rows.filter(r => [10,60,300].includes(r.at)).map(({at,s,privateMb}) => ({at,s,privateMb})),
  logMemory: events('process_memory'), journal, first,
  live: routes.filter(r => r.route.endsWith('/agent/live/stream')),
  liveGrowth: events('proxy_answer_memory').filter(r => r.path.endsWith('/agent/live/stream')),
  downloads: routes.filter(r => r.method === 'POST' && r.route.endsWith('/update/download')).length,
  idleCalls: routes.filter(r => r.at >= 120000 && r.at < 420000).reduce((n,r) => {
    n[r.route] = (n[r.route] ?? 0) + 1
    return n
  }, {}),
}
writeFileSync(join(dir, 'windows.json'), JSON.stringify(windows, null, 2))
writeFileSync(join(dir, 'summary.json'), JSON.stringify(summary, null, 2))
console.log(JSON.stringify({duration, main:summary.main, tree:summary.tree, ops:summary.ops, memory:summary.memory, threads:summary.threads.slice(0,7)}))
