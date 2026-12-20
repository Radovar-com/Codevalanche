import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import test from 'node:test'
import config from '../../desktop/studio-static/next.config.mjs'

const require = createRequire(import.meta.url)
const entry = require.resolve('pdfjs-dist')
const rules = isServer => config.webpack({ resolve: { alias: {} }, module: { rules: [] } }, { isServer }).module.rules

test('only the browser copy of PDF.js uses a fixed browser environment', () => {
  const match = rules(false).filter(rule => rule.test?.test(entry))
  assert.equal(match.length, 1)
  assert.equal(match[0].test.test(require.resolve('pdfjs-dist/build/pdf.worker.min.mjs')), false)
  assert.equal(match[0].test.test(entry.replace('pdfjs-dist', 'other-pdfjs-dist')), false)
  for (const target of [true, undefined]) assert.ok(!rules(target).some(rule => rule.test?.test(entry)))
  const loader = require(match[0].loader)
  const source = readFileSync(entry, 'utf8')
  const browser = loader(source)
  assert.match(browser, /const isNodeJS = false;/u)
  assert.ok(browser.includes('DOMCanvasFactory'))
  assert.throws(() => loader(source.replace('const isNodeJS', 'let isNodeJS')), /Review PDF/u)
  assert.throws(() => loader(source + source), /Review PDF/u)
})
