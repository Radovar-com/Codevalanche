import test from 'node:test'
import assert from 'node:assert/strict'
import { motivDinTipar } from '../../scripts/i18n/fara-text-netradus.mjs'

const internal = text => motivDinTipar('ui:app/screen.tsx:' + text)?.nume === 'cod-intern'

test('a code for the program is told apart from words for a person', () => {
  for (const code of ['a', 'run_failed', 'run:failed', 'a__b', 'a_:b', 'a_', 'x9_{id}…', 'a:{count}:b_c', 'needs_sign_in']) {
    assert.equal(internal(code), true, code)
  }
  for (const words of ['', '_a', '9a', 'Run', 'run failed', 'run-failed', 'a{id}', 'a…', 'a_B', 'a_b!']) {
    assert.equal(internal(words), false, words)
  }
})

test('a long text that only looks like a code is refused at once', () => {
  // Every way of splitting it used to be tried: 40 signs already took minutes.
  assert.equal(internal('a' + '_a'.repeat(20_000) + '!'), false)
})
