import test from 'node:test'
import assert from 'node:assert/strict'
import { measureTurn, summarize } from './turn-metrics.ts'

const clock = { click: 1_000, text: 1_800, delay: 2, skew: 1 }
function row(kept = true, totalMs = 350) {
  return { time: new Date(1_100 + totalMs).toISOString(), totalMs, outcome: kept ? 'kept_cli' : 'started',
    steps: [{ step: 'plan.transport_read', ms: 50 }, { step: 'plan.tools_bridge_ready', ms: 21 },
      { step: 'acquire.models_read', ms: 40 }, { step: 'plan.transport_read', ms: 10 },
      { step: kept ? 'handed_to_kept_cli' : 'process_started', ms: totalMs - 121 }] }
}
test('real click, internal clock and first reply stay separate, including the slow tail', () => {
  const turn = measureTurn(row(), 30_000, clock)
  assert.equal(turn.clickToHandoffMs, 450)
  assert.equal(turn.clickToTextMs, 800)
  assert.equal(turn.outsideMs, 100)
  assert.equal(turn.totalMs, 350)
  const grouped = summarize([turn, measureTurn(row(false, 600), 30_000, clock),
    measureTurn(row(true, 450), 30_000, clock)])
  assert.equal(grouped.kept?.n, 2)
  assert.equal(grouped.kept?.median, 400)
  assert.equal(grouped.kept?.max, 450)
  assert.equal(grouped.kept?.clickToHandoffMs.median, 500)
  assert.equal(grouped.kept?.sumOfMedians, 121)
  assert.equal(grouped.started?.median, 600)
  assert.equal(summarize([turn]).started, null)
})
test('unverified markers, negative durations and impossible clicks fail closed', () => {
  assert.throws(() => measureTurn({ ...row(), outcome: 'started' }, 0, clock))
  assert.throws(() => measureTurn({ ...row(), totalMs: -1 }, 0, clock))
  assert.throws(() => measureTurn(row(), 0, { ...clock, text: 800 }))
})
