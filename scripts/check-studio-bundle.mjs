import assert from 'node:assert/strict'

const limit = budget => Math.floor(budget.initialJsBytes * 1.05)

export function checkStudioBundle(report, budget) {
  assert.ok(report.samples?.length >= 3 && report.longConversation, 'three cold-cache boots and a long conversation are required')
  for (const sample of [...report.samples, report.longConversation]) {
    assert.ok(sample.chunks?.length > 0 && sample.jsBytes > 0, 'a real production JS response inventory is required')
    assert.equal(sample.jsBytes, sample.chunks.reduce((sum, chunk) => sum + chunk.bytes, 0))
    assert.deepEqual(sample.errors, [])
    assert.ok(sample.usableMs > 0 && sample.typingMs > 0, 'the screen must be usable and typing verified')
    assert.ok(sample.jsBytes <= limit(budget), `/studio initial JS ${sample.jsBytes} bytes exceeds ${budget.initialJsBytes} + 5%`)
  }
}

export function studioBundleSummary(report, budget) {
  const largest = Math.max(...report.samples.map(sample => sample.jsBytes), report.longConversation.jsBytes)
  return `/studio JS budget passed: ${largest} <= ${limit(budget)} bytes`
}
