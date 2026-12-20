import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { judecaCampania, sumarFals, textPoarta } from './poarta.mjs'

// The publish gate decides from each run's own evidence (24 Nov 2026: the first 1.1.75 campaign was
// summarised exit=0 for 14 runs while 7 had failed).
const GATE = fileURLToPath(new URL('./poarta.mjs', import.meta.url))
const step = (nume, ok) => ({ type: 'pas', description: JSON.stringify({ nume, asteptat: 'x', ok, observat: ok ? '' : 'roșu', captura: 'x.png' }) })
const report = status => ({ stats: { startTime: '2026-11-24T19:04:56.277Z' }, suites: [{ specs: [{ title: 'Drum', tests: [{ results: [{ status, annotations: [step('A', status === 'passed')] }] }] }] }] })
const receipt = (exitCode, extra = {}) => ({ id: 'x', version: '1.1.75', sha256: 'd435132a4035', testRevision: '211078e59f16', ...(exitCode === undefined ? {} : { exitCode }), ...extra })

function campaign(t, runs) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'poarta-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [id, files] of Object.entries(runs)) {
    mkdirSync(path.join(root, id))
    if (files.receipt) writeFileSync(path.join(root, id, 'identitate.json'), '﻿' + JSON.stringify(files.receipt))
    if (files.report) writeFileSync(path.join(root, id, 'playwright.json'), JSON.stringify(files.report))
  }
  return root
}
const green = { receipt: receipt(0), report: report('passed') }
const red = { receipt: receipt(1), report: report('failed') }

test('every run green is the only green, and the gate exits 0', t => {
  const root = campaign(t, { 'r-a': green, 'r-b': green })
  assert.equal(judecaCampania(root).ok, true)
  assert.equal(spawnSync(process.execPath, [GATE, root]).status, 0)
})

test('one deliberately failing journey turns the gate red and blocks the install step', t => {
  const root = campaign(t, { 'r-a': green, 'r-b': red, 'r-c': green })
  const result = judecaCampania(root)
  assert.equal(result.ok, false)
  assert.deepEqual(result.red.map(run => run.id), ['r-b'])
  const cli = spawnSync(process.execPath, [GATE, root], { encoding: 'utf8' })
  assert.equal(cli.status, 1, 'the install step runs only after exit 0')
  assert.match(cli.stdout, /POARTA: ROȘU · 1 din 3/u)
  assert.match(cli.stdout, /ROȘU {2}r-b · testul a ieșit cu codul 1/u)
})

test('a summary that says exit=0 for a run whose own receipt says 1 is named a false summary (1.1.75)', t => {
  const root = campaign(t, { 'r75-d25': red, 'r75-d22': green })
  const banda = '19:06 r75-d25 exit=0\n19:09 r75-d22 exit=0\n19:59 GATA\n'
  const result = judecaCampania(root, banda)
  assert.equal(result.ok, false)
  assert.deepEqual(result.problems, ['SUMAR FALS · r75-d25: sumarul spune exit=0, chitanța rulării spune 1'])
  assert.match(textPoarta(result), /SUMAR FALS/u)
  assert.deepEqual(sumarFals('19:06 r75-d25 exit=1\n19:09 r75-d22 exit=0\n', result.runs), [])
  assert.deepEqual(sumarFals('19:06 r75-d99 exit=0\n', result.runs), ['r75-d99: sumarul îl numește, dar rularea nu are folder'])
})

test('a run can never be green without both its receipt and its report agreeing', t => {
  const root = campaign(t, {
    'fara-raport': { receipt: receipt(0) },
    'fara-chitanta': { report: report('passed') },
    neincheiata: { receipt: receipt(undefined), report: report('passed') },
    'chitanta-0-raport-rosu': { receipt: receipt(0), report: report('failed') },
    'raport-gol': { receipt: receipt(0), report: { suites: [] } },
  })
  const result = judecaCampania(root)
  assert.deepEqual(result.red.map(run => run.id).sort(), ['chitanta-0-raport-rosu', 'fara-chitanta', 'fara-raport', 'neincheiata', 'raport-gol'])
  const why = Object.fromEntries(result.runs.map(run => [run.id, run.problems.join(' · ')]))
  assert.match(why['fara-raport'], /fără raport/u)
  assert.match(why['fara-chitanta'], /fără chitanță/u)
  assert.match(why.neincheiata, /neîncheiată/u)
  assert.match(why['chitanta-0-raport-rosu'], /chitanța spune 0, raportul are drumuri care nu au trecut/u)
  assert.match(why['raport-gol'], /niciun drum/u)
})

test('an empty campaign, or runs on two executables or two test revisions, is not a campaign', t => {
  assert.equal(judecaCampania(campaign(t, {})).ok, false)
  const mixed = judecaCampania(campaign(t, { a: green, b: { receipt: receipt(0, { sha256: 'aaaaaaaaaaaa' }), report: report('passed') } }))
  assert.equal(mixed.ok, false)
  assert.match(mixed.problems.join(' '), /executabile diferite/u)
  const revisions = judecaCampania(campaign(t, { a: green, b: { receipt: receipt(0, { testRevision: 'bbbbbbbbbbbb' }), report: report('passed') } }))
  assert.match(revisions.problems.join(' '), /revizii de teste diferite/u)
})
