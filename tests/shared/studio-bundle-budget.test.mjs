import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { checkStudioBundle } from '../../scripts/check-studio-bundle.mjs'

const budget = JSON.parse(await readFile(new URL('../bundle/studio-budget.json', import.meta.url), 'utf8'))
const ceiling = 7_464_055
const start = (jsBytes = ceiling, extra = {}) => ({ usableMs: 900, typingMs: 1000, jsBytes, errors: [],
  chunks: [{ file: '/_next/static/chunks/main.js', bytes: jsBytes }], ...extra })
const report = (over = {}) => ({ samples: [start(), start(), start()], longConversation: start(), ...over })

test('the approved ceiling is 7,108,624 bytes plus five percent', () => {
  assert.equal(budget.initialJsBytes, 7_108_624)
  checkStudioBundle(report(), budget)
})

test('one byte over the ceiling fails, in any start or in the long conversation', () => {
  for (const over of [{ samples: [start(), start(), start(ceiling + 1)] }, { longConversation: start(ceiling + 1) }]) {
    assert.throws(() => checkStudioBundle(report(over), budget), /initial JS 7464056 bytes exceeds 7108624 \+ 5%/u)
  }
})

test('a report that measured nothing, or not enough, fails', () => {
  for (const over of [
    { samples: [] }, { samples: undefined }, { samples: [start(), start()] }, { longConversation: undefined },
    { longConversation: start(0, { chunks: [] }) }, { samples: [start(), start(), start(ceiling, { chunks: undefined })] },
    { longConversation: start(ceiling, { jsBytes: 1 }) },
    { longConversation: start(ceiling, { errors: ['Unexpected token'] }) },
    { longConversation: start(ceiling, { usableMs: null }) },
  ]) assert.throws(() => checkStudioBundle(report(over), budget), assert.AssertionError)
})
