import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const cli = new URL('../compara-benzi.mjs', import.meta.url)
const compare = async pairs => (await import(cli.href)).compareTotPairs(pairs)
const sha256 = 'a'.repeat(64)
const tests = [
  { id: 'T001', status: 'passed' }, { id: 'T002', status: 'failed' },
  { id: 'T003', status: 'skipped' }, { id: 'T004', status: 'passed' },
]

function report(runId, parallel) {
  return {
    schema: 'CODEVALANCHE_PLAYLIST_REPORT_V1', runId, set: 'Tot', runnerStatus: 'finished',
    startedAt: '2026-11-07T05:00:00.000Z',
    finishedAt: parallel ? '2026-11-07T05:39:59.999Z' : '2026-11-07T06:45:00.000Z',
    total: 4, passed: 2, failed: 1, skipped: 1, awaitingData: 0, missing: 0,
    complete: false, invalid: false, exitCode: 1, tests: tests.map(row => ({ ...row })),
    ...(parallel
      ? { exeSha256: sha256, lanes: [1, 2, 3, 4].map(number => ({ number, total: 1, available: true, runId: runId + '-' + number })) }
      : { tools: { installedApp: { sha256, observed: true, runId } } }),
  }
}

const runs = () => [1, 2].map(n => ({ serial: report('serial-' + n, false), parallel: report('parallel-' + n, true) }))
const refuse = async (change, error) => {
  const pairs = runs()
  change(pairs)
  await assert.rejects(compare(pairs), error)
}

test('credits two independent pairs with the same terminal verdicts irrespective of row order', async () => {
  const pairs = runs()
  pairs[0].parallel.tests.reverse()
  pairs[1].parallel.lanes.reverse()
  const result = await compare(pairs)
  assert.equal(result.equivalent, true)
  assert.equal(result.exeSha256, sha256)
  assert.equal(result.total, 4)
  assert.deepEqual(result.pairs.map(pair => pair.parallelDurationMs), [2_399_999, 2_399_999])
  assert.match(result.missingProvenance.join(' '), /fixture/i)
})

test('requires two pairs, Tot without a narrowed selection, and a finished valid report', async () => {
  await assert.rejects(compare(runs().slice(0, 1)), /două perechi/)
  await refuse(pairs => { pairs[0].serial.set = 'P1' }, /Tot/)
  await refuse(pairs => { pairs[0].serial.selectionCode = 'T001' }, /Tot/)
  await refuse(pairs => { pairs[0].serial.runnerStatus = 'interrupted' }, /finalizat/)
  await refuse(pairs => { pairs[0].parallel.invalid = true }, /invalid/)
})

test('rejects unavailable, duplicate, missing or empty lanes and inconsistent lane totals', async () => {
  await refuse(pairs => { pairs[0].parallel.lanes.pop() }, /patru benzi/)
  await refuse(pairs => { pairs[0].parallel.lanes[1].available = false }, /banda 2/)
  await refuse(pairs => { pairs[0].parallel.lanes[1].number = 1 }, /benzi|banda/)
  await refuse(pairs => { pairs[0].parallel.lanes[1].total = 0 }, /banda 2/)
  await refuse(pairs => { pairs[0].parallel.lanes[1].total = 2 }, /total.*benzilor/i)
  await refuse(pairs => { pairs[0].serial.lanes = pairs[0].parallel.lanes }, /serial/i)
})

test('rejects missing, duplicate, nonterminal tests and inconsistent report counters', async () => {
  await refuse(pairs => { pairs[0].serial.tests.pop() }, /total|probe lipsă/i)
  await refuse(pairs => { pairs[0].serial.missing = 1 }, /probe lipsă/)
  await refuse(pairs => { pairs[0].serial.tests[1].status = 'missing' }, /terminal/)
  await refuse(pairs => { pairs[0].serial.tests[1].status = 'awaiting-data' }, /terminal/)
  await refuse(pairs => { pairs[0].serial.tests[1].id = 'T001' }, /duplicat/)
  await refuse(pairs => { pairs[0].serial.passed = 3 }, /contor/)
})

test('rejects equal counts when the codes or their verdicts differ', async () => {
  await refuse(pairs => { pairs[0].parallel.tests[0].id = 'T005' }, /T001/)
  await refuse(pairs => {
    const rows = pairs[0].parallel.tests
    rows[0].status = 'failed'
    rows[1].status = 'passed'
  }, /T001/)
})

test('rejects verdict drift between pairs even when both sides of the second pair agree', async () => {
  await refuse(pairs => {
    for (const report of [pairs[1].serial, pairs[1].parallel]) {
      report.tests[0].status = 'failed'
      report.tests[1].status = 'passed'
    }
  }, /față de referință.*T001/)
})

test('accepts all-passed V1 reports with complete and exitCode set consistently', async () => {
  const pairs = runs()
  for (const report of pairs.flatMap(pair => [pair.serial, pair.parallel])) {
    for (const row of report.tests) row.status = 'passed'
    Object.assign(report, { passed: 4, failed: 0, skipped: 0, complete: true, exitCode: 0 })
  }
  assert.equal((await compare(pairs)).equivalent, true)
})

test('requires the same SHA-256 for all four reports and observed serial identity', async () => {
  await refuse(pairs => { pairs[0].parallel.exeSha256 = 'b'.repeat(64) }, /SHA-256/)
  await refuse(pairs => { pairs[1].serial.tools.installedApp.observed = false }, /observat/)
  await refuse(pairs => {
    pairs[1].serial.tools.installedApp.sha256 = 'b'.repeat(64)
    pairs[1].parallel.exeSha256 = 'b'.repeat(64)
  }, /SHA-256/)
  await refuse(pairs => { pairs[1].parallel.exeSha256 = 'invalid' }, /SHA-256/)
})

test('rejects a reused serial, aggregate or child run across either pair', async () => {
  await refuse(pairs => { pairs[1].serial = pairs[0].serial }, /runId.*refolosit/)
  await refuse(pairs => { pairs[1].parallel = pairs[0].parallel }, /runId.*refolosit/)
  await refuse(pairs => { pairs[1].parallel.lanes[0].runId = pairs[0].parallel.lanes[0].runId }, /runId.*refolosit/)
  await refuse(pairs => { pairs[0].parallel.lanes[0].runId = pairs[0].serial.runId }, /runId.*refolosit/)
})

test('requires a valid elapsed time strictly below 40 minutes for both parallel runs', async () => {
  await refuse(pairs => { pairs[1].parallel.finishedAt = '2026-11-07T05:40:00.000Z' }, /40/)
  await refuse(pairs => { pairs[0].parallel.finishedAt = pairs[0].parallel.startedAt }, /durat/i)
  await refuse(pairs => { pairs[0].serial.startedAt = 'yesterday' }, /durat/i)
})

test('CLI reads four JSON files in pair order and refuses malformed input', t => {
  const parent = resolve(tmpdir())
  const dir = mkdtempSync(join(parent, 'compara-benzi-'))
  t.after(() => {
    assert.equal(dirname(resolve(dir)), parent)
    rmSync(dir, { recursive: true, force: true })
  })
  const files = runs().flatMap(pair => [pair.serial, pair.parallel]).map((input, index) => {
    const file = join(dir, 'report-' + index + '.json')
    writeFileSync(file, JSON.stringify(input))
    return file
  })
  const run = () => spawnSync(process.execPath, [fileURLToPath(cli), ...files], { encoding: 'utf8' })
  const ok = run()
  assert.equal(ok.status, 0, ok.stderr)
  assert.equal(JSON.parse(ok.stdout).equivalent, true)
  writeFileSync(files[3], '{private-not-json')
  const bad = run()
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /JSON/)
  assert.doesNotMatch(bad.stderr, /private-not-json/)
})
