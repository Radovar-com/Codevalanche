import test from 'node:test'
import assert from 'node:assert/strict'
import { joinTrace } from './send-evidence.mjs'

const observation = { i: 0, marker: 'handed_to_kept_cli', totalMs: 260,
  clickToHandoffMs: 291, clickToTextMs: 800, steps: { 'plan.transport_read': 20, 'plan.tools_bridge_ready': 50 } }
const mark = (step, atMs, ms) => ({ step, atMs, ms })
const timing = { step: 'turn_start.timing', runId: 'one', time: new Date(5000), totalMs: 260, steps: [
  mark('plan.attachments_read', 40, 40), mark('git_baseline_scan_complete', 140, 100),
  mark('plan.transport_read', 160, 20), mark('plan.repository_checked', 170, 10),
  mark('plan.tools_bridge_ready', 220, 50), mark(observation.marker, 260, 40)] }
const write = { step: 'turn_start.input_written', runId: 'one', time: new Date(4991) }
test('measure the actual CLI write even if its acknowledgement arrived later', () => {
  const [row] = joinTrace([observation], [write, timing])
  assert.equal(row.clickToWriteMs, 282)
  assert.equal(row.writeToTextMs, 518)
  assert.equal(row.transportWallMs, 120)
  assert.equal(row.bridgeWallMs, 50)
  assert.equal(row.beforeInternalMs, 31)
  assert.equal(JSON.stringify(row).includes('runId'), false)
})
test('unrelated, missing, duplicate or unpaired writes cannot qualify', () => {
  for (const trace of [[timing], [timing, write, write], [timing, { ...write, runId:'two' }],
    [timing, write, timing], [timing, { ...write, time: new Date(8000) }]]) {
    assert.throws(() => joinTrace([observation], trace))
  }
})
