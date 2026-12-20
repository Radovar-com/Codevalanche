import assert from 'node:assert/strict'
import test from 'node:test'
import { buildRunReport, renderRomanianReport, redactEvidence, relativeEvidencePath, classifyTestResult } from '../lib/report.mjs'

const rows = [
  { id: 'T001', priority: 'P1', action: 'Pornește aplicația.', expected: 'Acasă este utilizabilă.' },
  { id: 'T002', priority: 'P1', action: 'Se conectează.', expected: 'Contul este conectat.' },
  { id: 'T011', priority: 'P1', action: 'Salvează cheia.', expected: 'Conexiunea este păstrată.' },
]

test('only the two declared credential prerequisites are awaiting-data; expected failures cannot pass', () => {
  const annotations = [{ type: 'awaiting-data', description: 'Așteaptă datele dedicate.' }]
  assert.equal(classifyTestResult({ id: 'T002', status: 'skipped', expectedStatus: 'skipped', annotations }).status, 'awaiting-data')
  assert.equal(classifyTestResult({ id: 'T004', status: 'failed', expectedStatus: 'passed', annotations }).status, 'failed')
  for (const status of ['failed', 'timedOut', 'interrupted']) assert.equal(classifyTestResult({ id: 'T002', status, expectedStatus: 'passed', annotations }).status, 'failed')
  assert.equal(classifyTestResult({ id: 'T001', status: 'passed', expectedStatus: 'failed' }).status, 'failed')
})

test('waiting for test credentials is incomplete, distinct from failed and passed', () => {
  const report = buildRunReport({ rows, set: 'P1', runId: 'contract-report', results: [
    { id: 'T001', status: 'passed' },
    { id: 'T002', status: 'awaiting-data', observed: 'Lipsește contul dedicat testelor.' },
    { id: 'T011', status: 'awaiting-data', observed: 'Lipsește cheia dedicată testelor.' },
  ] })
  assert.equal(report.passed, 1)
  assert.equal(report.failed, 0)
  assert.equal(report.awaitingData, 2)
  assert.equal(report.missing, 0)
  assert.equal(report.exitCode, 1)
  assert.equal(report.complete, false)
})

test('a skipped probe keeps its concrete prerequisite instead of a generic failure message', () => {
  const reason = 'Așteaptă o conexiune Gemini dedicată.'
  const result = classifyTestResult({ id: 'T045', status: 'skipped', expectedStatus: 'passed', annotations: [{ type: 'skip', description: reason }] })
  assert.equal(result.status, 'skipped')
  assert.equal(result.observed, reason)
})

test('a skip reason takes precedence over the generic journey failure annotation', () => {
  const result = classifyTestResult({ id: 'T045', status: 'skipped', expectedStatus: 'passed', annotations: [
    { type: 'observed', description: 'Verificarea nu a confirmat rezultatul așteptat.' },
    { type: 'skip', description: 'Așteaptă conexiunea dedicată Gemini.' },
  ] })
  assert.equal(result.status, 'skipped')
  assert.equal(result.observed, 'Așteaptă conexiunea dedicată Gemini.')
})

test('quarantine is visible with its expiry and leaves the actual verdict and release gate intact', () => {
  const expiry = '2026-11-08T03:00:00Z'
  const report = buildRunReport({
    rows: rows.slice(0, 1), set: 'P1', runId: 'quarantine',
    results: [{ id: 'T001', status: 'failed' }],
    quarantine: [{ id: 'T001', expiresAt: expiry, reason: 'Intermitent <probe> fixture@example.invalid',
      evidence: { passed: 'run-one/T001', failed: 'run-two/T001' } }],
  })
  assert.equal(report.failed, 1)
  assert.equal(report.passed, 0)
  assert.equal(report.exitCode, 1)
  assert.equal(report.quarantined, 1)
  assert.equal(report.tests[0].quarantine.expiresAt, expiry)
  assert.equal(report.tests[0].quarantine.evidence.failed, 'run-two/T001')
  const html = renderRomanianReport(report)
  assert.match(html, /Carantină: 1/u)
  assert.match(html, /Picat/u)
  assert.match(html, /Intermitent &lt;probe&gt; \[ascuns\]/u)
  assert.doesNotMatch(JSON.stringify(report), /fixture@example\.invalid/u)
})

test('missing and duplicate results cannot authorize release', () => {
  const missing = buildRunReport({ rows, set: 'P1', runId: 'missing', results: [{ id: 'T001', status: 'passed' }] })
  assert.equal(missing.missing, 2)
  assert.equal(missing.failed, 0)
  assert.equal(missing.exitCode, 1)
  const duplicate = buildRunReport({ rows: rows.slice(0, 1), set: 'P1', runId: 'duplicate', results: [
    { id: 'T001', status: 'passed' }, { id: 'T001', status: 'passed' },
  ] })
  assert.equal(duplicate.exitCode, 1)
  assert.equal(duplicate.invalid, true)
})

test('only a complete passing selection exits zero; capture warnings stay visible', () => {
  const report = buildRunReport({ rows: rows.slice(0, 1), set: 'P1', runId: 'complete', results: [
    { id: 'T001', status: 'passed', evidenceWarnings: ['Captura finală nu mai este disponibilă după închidere.'] },
  ] })
  assert.equal(report.exitCode, 0)
  assert.equal(report.complete, true)
  assert.equal(report.tests[0].evidenceWarnings.length, 1)
})

test('Romanian summary escapes page content and never includes raw errors or credentials', () => {
  const report = buildRunReport({ rows: rows.slice(0, 1), set: 'P1', runId: 'html', results: [
    { id: 'T001', status: 'failed', observed: '<script>alert(1)</script>', error: 'raw_internal_error_471' },
  ] })
  const html = renderRomanianReport(report)
  assert.match(html, /0 din 1 trecute/u)
  assert.match(html, /&lt;script&gt;/u)
  assert.doesNotMatch(html, /<script>alert|raw_internal_error_471/u)
  assert.match(html, /playwright\/index\.html/u)
})

test('evidence redaction removes nested secrets, auth headers, contact addresses and URL query secrets', () => {
  const masked = redactEvidence({
    accessToken: 'synthetic-token', authorization: 'Bearer synthetic-bearer',
    nested: { apiKey: 'synthetic-key', line: 'contact fixture@example.invalid; token=synthetic-value', safe: 42 },
    url: 'http://127.0.0.1:1234/path?token=synthetic-value&item=safe',
  })
  const text = JSON.stringify(masked)
  for (const value of ['synthetic-token', 'synthetic-bearer', 'synthetic-key', 'fixture@example.invalid', 'synthetic-value']) assert.equal(text.includes(value), false)
  assert.equal(masked.nested.safe, 42)
})

test('evidence paths cannot escape the staging folder or become executable report links', () => {
  assert.equal(relativeEvidencePath('dovezi/T001/final.png'), 'dovezi/T001/final.png')
  for (const value of ['../outside', 'C:/secret/key', '//host/share', 'javascript:alert(1)', 'dovezi/../../secret', 'dovezi/T001/a\u0000.png']) {
    assert.throws(() => relativeEvidencePath(value), undefined, value)
  }
})
