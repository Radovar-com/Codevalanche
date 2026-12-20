import assert from 'node:assert/strict'
import test from 'node:test'
import { FISIERE, regresii, ruleaza, verdict } from './regresie-dictare.mjs'

// The voice regression probe: a missing file is red, and "worse than before" is what a voice patch must not be.
const r = (file, fel, trecute = fel === 'trecut' ? 5 : 0, picate = fel === 'picat' ? 1 : 0) => ({ file, fel, trecute, picate })

test('a listed file that does not exist is red, never skipped', () => {
  const results = ruleaza({ files: ['teste/voce/nu-exista.test.mts'], run: () => { throw Error('must not run') } })
  assert.deepEqual(results, [r('teste/voce/nu-exista.test.mts', 'lipsa')])
  assert.equal(verdict(results).ok, false)
  assert.equal(verdict([]).ok, false)
})

test('a file is green only when it ran, passed, and had tests', () => {
  const run = out => () => out
  const file = FISIERE[0]
  assert.equal(ruleaza({ files: [file], run: run({ status: 0, stdout: 'ℹ pass 31\nℹ fail 0\n' }) })[0].fel, 'trecut')
  assert.equal(ruleaza({ files: [file], run: run({ status: 1, stdout: 'ℹ pass 30\nℹ fail 1\n' }) })[0].fel, 'picat')
  assert.equal(ruleaza({ files: [file], run: run({ status: 0, stdout: 'ℹ pass 0\nℹ fail 0\n' }) })[0].fel, 'fara-teste')
  assert.equal(ruleaza({ files: [file], run: run({ status: null, stdout: '' }) })[0].fel, 'picat')
})

test('compared with before: only what got worse counts, and old reds stay named', () => {
  const before = [r('a', 'trecut', 31), r('b', 'picat'), r('c', 'trecut', 6)]
  assert.deepEqual(regresii(before, before), { ok: true, worse: [], redBefore: [r('b', 'picat')] })
  const broke = regresii(before, [r('a', 'picat'), r('b', 'picat'), r('c', 'trecut', 6)])
  assert.equal(broke.ok, false)
  assert.equal(broke.worse[0].file, 'a')
  assert.equal(regresii(before, [r('a', 'trecut', 29), r('b', 'picat'), r('c', 'trecut', 6)]).ok, false, 'fewer tests passing is worse')
  assert.equal(regresii(before, [r('a', 'trecut', 31), r('b', 'trecut'), r('c', 'trecut', 6)]).ok, true, 'an old red turning green is fine')
  assert.equal(regresii(before, [r('a', 'trecut', 31), r('b', 'picat')]).ok, false, 'a file dropped from the list is worse')
})
