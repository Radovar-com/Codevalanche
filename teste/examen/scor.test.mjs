import assert from 'node:assert/strict'
import { test } from 'node:test'
import { foaie, scor, sarciniDin } from './scor.mjs'

const nota = (description, status = 'passed') => ({ title: `${description.id} ${description.categorie}: ${description.titlu} (Claude)`, tests: [{ results: [{ status, annotations: [{ type: 'examen', description: JSON.stringify(description) }] }] }] })
const bun = { martor: 'ecran', ce: 'răspunsul e pe ecran', ok: true, vazut: '' }
const raport = specs => ({ suites: [{ specs: [], suites: [{ specs }] }] })

test('o sarcină e luată doar dacă toate verificările ei sunt bune', () => {
  const rows = sarciniDin(raport([
    nota({ id: 'E01', categorie: 'trimite', titlu: 'a', agent: 'Claude', ok: true, oprit: null, verificari: [bun] }),
    nota({ id: 'E02', categorie: 'trimite', titlu: 'b', agent: 'Claude', ok: false, oprit: null, verificari: [bun, { martor: 'proiect', ce: 'testul trece', ok: false, vazut: 'ieșire 1' }] }, 'failed'),
    nota({ id: 'E07', categorie: 'stop', titlu: 'c', agent: 'Claude', ok: false, oprit: null, verificari: [{ martor: 'ecran', ce: 'în repaus', ok: false, vazut: 'Stop vizibil' }] }, 'failed'),
  ]))
  const s = scor(rows)
  assert.deepEqual([s.luate, s.din], [1, 3])
  assert.deepEqual(s.peCategorii.trimite, { luate: 1, din: 2 })
  assert.deepEqual(s.peCategorii.stop, { luate: 0, din: 1 })
  assert.deepEqual(s.picatePeEcran, ['E07'])
  assert.deepEqual(s.picatePeProiect, ['E02'])
})

test('sarcina nerulată nu e un test: vine din nota sarcinilor rulate, nu intră la numitor și apare pe foaie', () => {
  const rulata = nota({ id: 'E01', categorie: 'trimite', titlu: 'a', agent: 'Claude', ok: true, oprit: null, verificari: [bun] })
  const nerulate = { type: 'examen-nerulate', description: JSON.stringify([{ id: 'E25', categorie: 'pr', titlu: 'PR adevărat', agent: 'Claude', nerulat: 'cere EXAMEN_GITHUB=1', verificari: [] }]) }
  rulata.tests[0].results[0].annotations.push(nerulate)
  // Aceeași notă lăsată de două sarcini rulate nu dublează rândul.
  const aDoua = nota({ id: 'E02', categorie: 'trimite', titlu: 'b', agent: 'Claude', ok: true, oprit: null, verificari: [bun] })
  aDoua.tests[0].results[0].annotations.push(nerulate)
  const rows = sarciniDin(raport([rulata, aDoua]))
  assert.deepEqual(rows.map(row => row.id), ['E01', 'E02', 'E25'])
  const s = scor(rows)
  assert.deepEqual([s.luate, s.din, s.nerulate], [2, 2, 1])
  assert.match(foaie(rows, '1.1.76'), /\| E25 \| PR adevărat \| nerulată \| cere EXAMEN_GITHUB=1 \|/u)
  assert.match(foaie(rows, '1.1.76'), /\*\*2 din 2 sarcini luate\.\*\* 1 nerulate/u)
})

test('o sarcină împiedicată pe drum e picată, cu motivul scris', () => {
  const rows = sarciniDin(raport([nota({ id: 'E12', categorie: 'coada', titlu: 'd', agent: 'Claude', ok: false, oprit: 'locator.click: Timeout', verificari: [bun] }, 'failed')]))
  assert.deepEqual(scor(rows).impiedicate, ['E12'])
  assert.match(foaie(rows, '1.1.76'), /PICATĂ.*s-a împiedicat: locator\.click: Timeout/u)
})

test('un test care nu lasă nicio notă e numărat picat, nu ignorat', () => {
  const rows = sarciniDin(raport([{ title: 'E03 trimite: fără notă (Claude)', tests: [{ results: [{ status: 'timedOut', annotations: [] }] }] }]))
  assert.deepEqual([scor(rows).luate, scor(rows).din], [0, 1])
})
