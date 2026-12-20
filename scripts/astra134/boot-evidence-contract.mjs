import assert from 'node:assert/strict'

export function median(values) {
  assert.ok(values.length && values.every(Number.isFinite), 'Every measurement must exist and be finite')
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

export function compareFcp(before, after) {
  const restores = report => report.cases.filter(row => row.name === 'restore').map(row => row.fcpMs)
  const previous = restores(before); const current = restores(after)
  assert.ok(previous.length >= 3 && current.length >= 3, 'At least three restores required')
  const beforeMedianMs = median(previous); const afterMedianMs = median(current)
  return { beforeMedianMs, afterMedianMs, deltaMs: afterMedianMs - beforeMedianMs, passed: afterMedianMs <= beforeMedianMs }
}

// Installed-app startup, read from the boot timeline the shell writes into main.log.
// Each milestone is the first `boot.<event>` line after `boot.main.start`; a stage
// is the time between two consecutive milestones, so the stages add up to the total.
export const BOOT_STAGES = [
  ['fereastra', 'main.start', 'main.first-paint'],
  ['motor', 'main.first-paint', 'native.fn3-runtime'],
  ['server', 'native.fn3-runtime', 'proxy.ready'],
  ['pagina', 'proxy.ready', 'studio.did-finish-load'],
  ['sesiune', 'studio.did-finish-load', 'session.restored'],
  ['gata', 'session.restored', 'studio.interactive'],
]
// The `+<ms>ms` prefix is the shell's boot clock. It is read instead of `details.elapsedMs`
// because an event's own details may carry an `elapsedMs` of their own (the journal
// verification puts its duration there), which replaces the timeline's value.
const BOOT_LINE = /^\S+ \+([0-9.]+)ms \[[a-z]+\] \[[^\]]+\] boot\.([A-Za-z0-9_.-]+) (\{.*\})\s*$/

// The shell's own private memory, sampled 10/30/60/120/300/600/1800 s after boot.
const MEMORY_LINE = /^\S+ \+[0-9.]+ms \[[a-z]+\] \[[^\]]+\] process_memory (\{.*\})\s*$/

export function parseBootTimeline(text) {
  const boots = []
  let current = null
  for (const line of String(text).split(/\r?\n/)) {
    const memory = MEMORY_LINE.exec(line)
    if (memory) {
      try {
        const sample = JSON.parse(memory[1])
        if (current && Number.isFinite(sample.afterBootS) && Number.isFinite(sample.privateMb) && !Object.hasOwn(current.memory, sample.afterBootS)) current.memory[sample.afterBootS] = sample.privateMb
      } catch { /* a torn line is not a sample */ }
      continue
    }
    const match = BOOT_LINE.exec(line)
    if (!match) continue
    let details
    try { details = JSON.parse(match[3]) } catch { continue }
    const atMs = Number(match[1])
    if (details.schema !== 'codevalanche.desktop.boot-timeline@1' || !Number.isFinite(atMs)) continue
    const event = match[2]
    if (event === 'main.start') {
      current = { version: details.appVersion ?? null, startedUtc: details.utc ?? null, events: {}, journal: null, verification: null, memory: {} }
      boots.push(current)
    }
    if (!current || Object.hasOwn(current.events, event)) continue
    current.events[event] = atMs
    if (event === 'native.journal-verification') {
      current.verification = { outcome: details.outcome ?? null, endedAtMs: Math.round(atMs),
        durationMs: Number.isFinite(details.elapsedMs) && details.elapsedMs !== atMs ? details.elapsedMs : null }
    }
    if (event === 'native.fn3-journal-open') {
      current.journal = { totalMs: details.totalMs ?? null, restoreMs: details.restoreMs ?? null, rawBytes: details.rawBytes ?? null }
    }
  }
  return boots
}

export function bootStages(boot) {
  const total = boot.events['studio.interactive']
  if (!Number.isFinite(total)) return null
  const stages = {}
  for (const [name, from, to] of BOOT_STAGES) {
    const start = boot.events[from]; const end = boot.events[to]
    stages[name] = Number.isFinite(start) && Number.isFinite(end) ? Math.round(end - start) : null
  }
  return { version: boot.version, startedUtc: boot.startedUtc, totalMs: Math.round(total), stages,
    journalMs: boot.journal?.totalMs ?? null, journalRawBytes: boot.journal?.rawBytes ?? null,
    verificationEndedAtMs: boot.verification?.endedAtMs ?? null, memoryMb: { ...(boot.memory ?? {}) } }
}

export function summarizeBoots(boots, { version = null, last = 10 } = {}) {
  const complete = boots.map(bootStages).filter(row => row && (!version || String(row.version).startsWith(version)))
  const rows = complete.slice(-last)
  if (!rows.length) return { runs: 0, rows }
  const mid = values => { const list = values.filter(Number.isFinite); return list.length ? median(list) : null }
  const stages = Object.fromEntries(BOOT_STAGES.map(([name]) => [name, mid(rows.map(row => row.stages[name]))]))
  return { runs: rows.length, versions: [...new Set(rows.map(row => row.version))], totalMs: mid(rows.map(row => row.totalMs)),
    stages, journalMs: mid(rows.map(row => row.journalMs)), rows }
}

// A slow version fails when its median total, or the median of any stage, is above the frozen budget.
export function checkBootBudget(summary, budget) {
  assert.ok(summary.runs >= (budget.minRuns ?? 3), `At least ${budget.minRuns ?? 3} complete starts are needed, found ${summary.runs}`)
  const over = []
  if (Number.isFinite(budget.totalMs) && summary.totalMs > budget.totalMs) over.push({ name: 'total', ms: summary.totalMs, budgetMs: budget.totalMs })
  for (const [name, limit] of Object.entries(budget.stages ?? {})) {
    const value = summary.stages[name]
    if (Number.isFinite(limit) && Number.isFinite(value) && value > limit) over.push({ name, ms: value, budgetMs: limit })
  }
  return { passed: over.length === 0, over }
}

/**
 * The release gate on startup (Maintainer, 28 Nov 2026): a version fails when ANY of
 * the last `runs` launch attempts of the requested version include a boot that
 * took longer than `maxBootMs` to the working screen, when
 * their median is over `medianBootMs`, or when the shell's private memory
 * `memory.atS` seconds after boot is over `memory.maxPrivateMb` on any boot or
 * over `memory.medianPrivateMb` at the median. Too few complete boots fail too:
 * a gate that saw nothing passed nothing.
 */
export function judgeBootBudget(boots, budget, { version } = {}) {
  const attempts = boots.slice(-budget.runs)
  const candidate = version ?? attempts.at(-1)?.version ?? null
  const rows = attempts.filter(boot => candidate && boot.version === candidate).map(bootStages).filter(Boolean)
  const totals = rows.map(row => row.totalMs)
  const atS = budget.memory?.atS
  const memory = atS === undefined ? [] : rows.map(row => row.memoryMb?.[atS]).filter(Number.isFinite)
  const result = { version: candidate, runs: rows.length, maxMs: totals.length ? Math.max(...totals) : null, medianMs: totals.length ? median(totals) : null,
    memoryAtS: atS ?? null, memoryMaxMb: memory.length ? Math.max(...memory) : null, memoryMedianMb: memory.length ? median(memory) : null, over: [] }
  if (rows.length < budget.runs) result.over.push(`porniri complete: ${rows.length} din ${budget.runs}`)
  const slow = rows.filter(row => row.totalMs > budget.maxBootMs)
  if (slow.length) result.over.push(`${slow.length} porniri peste ${budget.maxBootMs} ms (cea mai lentă ${result.maxMs} ms)`)
  if (result.medianMs !== null && result.medianMs > budget.medianBootMs) result.over.push(`mediana ${result.medianMs} ms peste ${budget.medianBootMs} ms`)
  if (atS !== undefined) {
    if (memory.length < rows.length) result.over.push(`memoria la ${atS} s lipsește la ${rows.length - memory.length} porniri`)
    if (result.memoryMaxMb !== null && result.memoryMaxMb > budget.memory.maxPrivateMb) result.over.push(`memoria la ${atS} s: ${result.memoryMaxMb} MB peste ${budget.memory.maxPrivateMb} MB`)
    if (result.memoryMedianMb !== null && result.memoryMedianMb > budget.memory.medianPrivateMb) result.over.push(`mediana memoriei la ${atS} s: ${result.memoryMedianMb} MB peste ${budget.memory.medianPrivateMb} MB`)
  }
  result.passed = result.over.length === 0
  return result
}
