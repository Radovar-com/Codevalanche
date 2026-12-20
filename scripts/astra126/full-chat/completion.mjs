import assert from 'node:assert/strict'
export function serverErrorRecords(text) {
  const errors = []
  for (const line of text.split('\n')) {
    try { const row = JSON.parse(line); if (row.level === 'warn' || row.level === 40 || row.level === 'error' || row.level === 50 || row.level === 'fatal' || row.level === 60) errors.push({ scope: row.scope ?? null, msg: row.msg ?? null, error: row.error?.message ?? null }) } catch { if (/\b(?:[A-Za-z]*Error|UnhandledPromiseRejection|uncaughtException|unhandled rejection)\b/iu.test(line)) errors.push({ scope: 'unstructured', msg: line.slice(0, 300), error: null }) }
  }
  return errors
}
export function assertCompletedChat({ expected, runIds, runs, entries, stats, serverErrors, receipts = [], measuredStartAt = 0 }) {
  assert.equal(runIds.length, expected, 'each prompt must create a real server run')
  assert.equal(runs.length, expected)
  assert.equal(stats.refused, 0, 'the signed shell refused an ordinary lifecycle operation')
  assert.equal(stats.operations, expected)
  assert.equal(stats.settled, expected, 'native operations must settle before verification reads')
  assert.equal(stats.released, expected)
  assert.equal(stats.liveChildren, 0)
  assert.deepEqual(serverErrors, [], 'the full server log contains errors')
  const latest = new Map()
  for (const [index, row] of receipts.entries()) latest.set(row.requestId ?? index, row)
  for (const row of latest.values()) {
    assert.ok(!(row.status >= 400) || (row.path === '/api/codevalanche/auth/session' && row.status === 401 && row.startedAt < measuredStartAt), `HTTP failure: ${row.method} ${row.path} ${row.status}`)
    if (row.method === 'POST' && /\/agent\/runs\/[^/]+\/(?:input|run\/stream)$/u.test(row.path)) { assert.equal(row.status, 200); assert.equal(row.completed, true, 'critical run HTTP request did not complete') }
  }
  const statuses = {}
  for (const [index, runId] of runIds.entries()) {
    const run = runs.find(value => value.runId === runId)
    assert.equal(run?.ok, true, 'run state read failed')
    assert.equal(run.state?.status, 'finished', 'run is not finalized')
    assert.equal(typeof run.state.finishedAt, 'string')
    const entry = entries.find(value => value.id === `message:desktop-run-assistant:${runId}`)
    assert.ok(entry, 'the API did not return the persisted assistant row')
    assert.equal(entry.relatedId, runId)
    assert.equal(entry.kind, 'agent')
    const n = index + 1
    const expectedAnswer = `ASTRA126-ANSWER-${n}\n\nPreserve the input contract and verify the result.\n\n\x60\x60\x60typescript\nconst result = ${n}\n\x60\x60\x60`
    assert.equal(entry.body, expectedAnswer, 'persisted assistant text differs from the deterministic model output')
    assert.ok(entries.some(value => value.kind === 'user' && value.body === `ASTRA126-PROMPT-${n}: Explain the next implementation step and give a short TypeScript example.`), 'persisted user prompt is missing')
    assert.notEqual(entry.status, 'blocked')
    statuses[entry.status] = (statuses[entry.status] || 0) + 1
  }
  return { finalizedRuns: expected, persistedMessages: expected, releasedOperations: stats.released, serverErrorCount: 0, persistedEntryStatuses: statuses }
}
