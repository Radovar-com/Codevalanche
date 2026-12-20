import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

export function checkStudioBundle(report, budget) {
  assert.ok(report.samples?.length >= 3 && report.longConversation, 'three cold-cache boots and a long conversation are required')
  for (const sample of [...report.samples, report.longConversation]) {
    assert.ok(sample.chunks?.length > 0 && sample.jsBytes > 0, 'a real production JS response inventory is required')
    assert.equal(sample.jsBytes, sample.chunks.reduce((sum, chunk) => sum + chunk.bytes, 0))
    assert.deepEqual(sample.errors, [])
    assert.ok(sample.usableMs > 0 && sample.typingMs > 0, 'the screen must be usable and typing verified')
    assert.ok(sample.jsBytes <= Math.floor(budget.initialJsBytes * 1.05),
      `/studio initial JS ${sample.jsBytes} bytes exceeds ${budget.initialJsBytes} + 5%`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(await fs.realpath(process.argv[1])).href) {
  const report = JSON.parse(await fs.readFile(process.argv[2], 'utf8'))
  const budget = JSON.parse(await fs.readFile(new URL('../tests/bundle/studio-budget.json', import.meta.url), 'utf8'))
  checkStudioBundle(report, budget)
  console.log(`/studio JS budget passed: ${Math.max(...report.samples.map(sample => sample.jsBytes), report.longConversation.jsBytes)} <= ${Math.floor(budget.initialJsBytes * 1.05)} bytes`)
}
