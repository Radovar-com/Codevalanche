import assert from 'node:assert/strict'
import test from 'node:test'
import { markdown, verdict, journeys } from './rezultat.mjs'

// The journeys report gives each journey one distinct verdict (24 Nov 2026, testing strategy step 1).
const step = (nume, ok, observat = '') => ({ type: 'pas', description: JSON.stringify({ nume, asteptat: 'x', ok, observat, captura: `${nume}.png` }) })
const run = (status, annotations, error) => ({ status, annotations, ...(error ? { error: { message: error } } : {}) })
const report = (...specs) => ({ stats: { startTime: '2026-11-24T14:36:49.781Z' }, suites: [{ specs: specs.map(([title, results]) => ({ title, tests: [{ results }] })) }] })

test('an empty run is not green', () => {
  const { text, ok } = markdown({ suites: [] }, '1.1.74.17')
  assert.equal(ok, false)
  assert.match(text, /NICIUN DRUM NU A RULAT/u)
  assert.doesNotMatch(text, /Toate cele 0/u)
})

test('every step green and the final check red reads as a final-check failure (drum-14 on 1.1.74.17)', () => {
  const steps = ['Pornești', 'Deschizi', 'Runda 1', 'Runda 2', 'Runda 3', 'Runda 4', 'Runda 5'].map(n => step(n, true))
  const r = report(['Mesajul trimis', [run('failed', steps, 'Error: fiecare mesaj trimis după tura Coordonatorului pleacă')]])
  const [v] = journeys(r).map(verdict)
  assert.equal(v.verdict, 'PICAT LA VERIFICAREA FINALĂ')
  assert.match(v.detail, /fiecare mesaj/u)
  assert.equal(markdown(r, 'x').ok, false)
})

test('the first red step is named, not a later one', () => {
  const r = report(['Drum', [run('failed', [step('A', true), step('B', false, 'căsuța a rămas plină'), step('C', false, 'urmare')])]])
  const [v] = journeys(r).map(verdict)
  assert.equal(v.verdict, 'PICAT LA PASUL 2')
  assert.match(v.detail, /^B: căsuța a rămas plină/u)
  assert.match(markdown(r, 'x').text, /\| B \| x \| PICAT: căsuța a rămas plină \|/u)
})

test('a pass on retry is its own verdict and does not count as a pass', () => {
  const r = report(['Drum', [run('failed', [step('A', false, 'x')]), run('passed', [step('A', true)])]])
  const [v] = journeys(r).map(verdict)
  assert.equal(v.verdict, 'TRECUT DOAR LA REÎNCERCARE')
  assert.equal(markdown(r, 'x').ok, false)
})

test('a timeout before the first step says nothing about the product', () => {
  const r = report(['Drum', [run('timedOut', [], 'Test timeout of 1200000ms exceeded.')]])
  assert.equal(journeys(r).map(verdict)[0].verdict, 'EXPIRAT ÎNAINTE DE PRIMUL PAS')
})

test('all journeys passed at the first attempt is the only green', () => {
  const r = report(['A', [run('passed', [step('a', true)])]], ['B', [run('passed', [step('b', true)])]])
  const { text, ok } = markdown(r, 'x')
  assert.equal(ok, true)
  assert.match(text, /Toate cele 2 drumuri au trecut/u)
})

test('a pipe in an observation does not break the table', () => {
  const r = report(['Drum', [run('failed', [step('A', false, 'a | b')])]])
  assert.match(markdown(r, 'x').text, /PICAT: a \\\| b/u)
})

test('a candidate report identifies the tested executable layout', () => {
  const r = report(['Pagina', [run('passed', [step('Verifică', true)])]])
  assert.match(markdown(r, '1', true).text, /executabilul candidatului/u)
  assert.doesNotMatch(markdown(r, '1', true).text, /aplicația instalată/u)
})
