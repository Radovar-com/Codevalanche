// Join after the run. Never write prompts, account metadata, paths or run ids.
import { strict as assert } from 'node:assert'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function joinTrace(turns, events) {
  const starts = events.filter(e => e.step === 'turn_start.timing')
  const writes = events.filter(e => e.step === 'turn_start.input_written')
  assert.equal(starts.length, turns.length)
  assert.equal(new Set(starts.map(e => e.runId)).size, turns.length)
  assert.equal(writes.length, turns.length)
  return turns.map((row, i) => {
    const start = starts[i]
    assert.equal(row.i, i)
    assert.equal(row.totalMs, start.totalMs)
    assert.equal(row.marker, start.steps.at(-1).step)
    const matching = writes.filter(e => e.runId && e.runId === start.runId)
    assert.equal(matching.length, 1)
    const mark = key => {
      const rows = start.steps.filter(s => s.step === key)
      assert.equal(rows.length, 1)
      return rows[0]
    }
    const elapsed = (a,b) => mark(b).atMs - mark(a).atMs
    for (const key of ['plan.transport_read', 'plan.tools_bridge_ready']) assert.equal(mark(key).ms, row.steps[key])
    const ackAfterWriteMs = +new Date(start.time) - new Date(matching[0].time)
    const clickToWriteMs = row.clickToHandoffMs - ackAfterWriteMs
    const writeToTextMs = row.clickToTextMs - clickToWriteMs
    assert.ok(clickToWriteMs >= 0 && writeToTextMs >= 0)
    return {
      i, marker: row.marker, interval: row.interval, clickToWriteMs, internalMs: row.totalMs,
      clickToTextMs: row.clickToTextMs, beforeInternalMs: row.clickToHandoffMs - row.totalMs,
      ackAfterWriteMs, writeToTextMs,
      transportWallMs: elapsed('plan.attachments_read','plan.transport_read'),
      bridgeWallMs: elapsed('plan.repository_checked','plan.tools_bridge_ready'),
      modelsMs: row.steps['acquire.models_read'],
    }
  })
}

function stats(rows) {
  if (!rows.length) return null
  const result = { n: rows.length }
  for (const key of Object.keys(rows[0]).filter(k => k.endsWith('Ms'))) {
    const v = rows.map(r => r[key]).sort((a,b) => a-b)
    assert.ok(v.every(Number.isFinite))
    result[key] = { median:(v[Math.floor((v.length-1)/2)]+v[Math.floor(v.length/2)])/2,
      min:v[0], max:v.at(-1) }
  }
  return result
}
if (import.meta.main) {
  const root = process.argv[2]
  const read = file => readFileSync(join(root,file),'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line))
  const turns = read('turns.jsonl')
  assert.equal(turns.length, 16)
  const rows = joinTrace(turns, read('roaming/creator-desktop-test/live/logs/run-trace.log'))
  const groups = {}
  for (const [label, selected] of [['short',rows.slice(1,11)],['spaced',rows.slice(11)],['pooled',rows.slice(1)]]) {
    const kept = selected.filter(r=>r.marker==='handed_to_kept_cli')
    const started = selected.filter(r=>r.marker==='process_started')
    assert.equal(kept.length+started.length,selected.length)
    groups[label]={ kept:stats(kept), started:stats(started) }
  }
  writeFileSync(join(root,'input-evidence.json'),JSON.stringify({ groups, rows },null,2))
  console.log(JSON.stringify(groups))
}
