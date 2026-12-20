import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const comparator = fileURLToPath(new URL('./compara-c0-rc.mjs', import.meta.url))
const phases = ['1-gol', '2-text', '3-golit']
const states = [
  ...['repaus','lucru'].flatMap(mode => phases.map(phase => ['chat', mode + '-' + phase])),
  ...['normal','ingust','maximizat'].flatMap(width => [
    ...phases.map(phase => ['coordonator-' + width, 'repaus-' + phase]),
    ...['repaus','lucru'].flatMap(mode => phases.map(phase => ['worker-' + width, mode + '-' + phase])),
    ['coordonator-langa-panou-' + width, 'repaus-0'],
  ]),
  ...phases.map(phase => ['coordonator-normal', 'lucru-' + phase]),
]
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z1V8AAAAASUVORK5CYII=', 'base64')
const control = { nume: 'Acțiune', x: 10, y: 10, w: 20, h: 20, dezactivat: false }

function run(base, candidate) {
  const root = mkdtempSync(path.join(tmpdir(), 'cv-c0-'))
  const dirs = [base, candidate].map((rows,index) => {
    const dir = path.join(root, String(index))
    mkdirSync(dir)
    const evidence = rows.map(([suprafata,stare], i) => {
      const file = path.join(dir,'frame-' + i + '.png')
      if (suprafata !== 'missing-png') writeFileSync(file, png)
      const typing = stare.endsWith('2-text')
      return {suprafata:suprafata === 'missing-png' ? 'chat' : suprafata, stare,
        zona:suprafata.startsWith('worker-') ? 'panou' : 'principal', captura:file,
        valoare:typing ? 'Text de proba C0' : '', focusInComposer:true, latimeFereastra:1200,
        send:typing ? [control] : [], stop:stare.startsWith('lucru-') && !typing ? [control] : [], permisiuni:[]}
    })
    writeFileSync(path.join(dir,'c0.jsonl'),evidence.map(row=>JSON.stringify(row)).join('\n'))
    return dir
  })
  const execution = spawnSync(process.execPath,[comparator,...dirs],{encoding:'utf8'})
  assert.equal(execution.error,undefined)
  return [execution.status,JSON.parse(execution.stdout)]
}

test('C0 respinge orice dovadă incompletă, inclusiv două intrări identice', () => {
  const malformed = [
    [[], []],
    [states.slice(0, -1), states.slice(0, -1)],
    [states, [...states, states[0]]],
    [states, [['missing-png',states[0][1]], ...states.slice(1)]],
  ]
  for (const [a,b] of malformed) {
    const [exit, report] = run(a,b)
    assert.equal(report.ok,false)
    assert.notEqual(exit,0)
  }
  const [exit, report] = run(states,states)
  assert.equal(exit,0)
  assert.equal(report.comparate,39)
  assert.equal(report.ok,true)
})
