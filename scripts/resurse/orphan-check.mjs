// Read-only December fixture. One missing (run, sequence) is enough to
// disallow retirement. No log output contains text, identifiers or paths.
import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { createReadStream, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { createGunzip } from 'node:zlib'
const label = process.argv[2]
assert.ok(['archive85','archiveAfter','savesAfter'].includes(label))
const folder = join('E:/work/fixtures/astra-resurse-15d', label, 'roaming/creator-desktop-test/live/agent-events-v2')
function file(name) {
  const resolved = join(folder, name)
  assert.ok(realpathSync(resolved).toLowerCase() === resolved.toLowerCase())
  return resolved
}
const keys = new Map()
const same = (a,b) => a.runId === b.runId && a.seq === b.seq
const key = row => JSON.stringify([row.runId, row.seq])
const digest = text => createHash('sha256').update(text).digest('hex')
const logical = row => digest(JSON.stringify(row, (_name, value) =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]))
    : value))
const lines = input => createInterface({input, crlfDelay: Infinity})
const live = lines(createReadStream(file('events.jsonl')))[Symbol.asyncIterator]()
const old = lines(createReadStream(file('events.jsonl.compacting-20261205T142118Z-c304215d')))
const counts = { rows: 0, sameLine: 0, sameValue: 0, reordered: 0, archiveRecords: 0, archives: 0,
  archiveMatches: 0, differentStarts: 0, startsFoundInArchives: 0, archivedStarts: 0, tailMatches: 0 }
for await (const text of old) {
  const current = await live.next()
  assert.ok(!current.done)
  counts.rows++
  if (current.value === text) { counts.sameLine++; continue }
  const a = JSON.parse(text), b = JSON.parse(current.value)
  if (!same(a,b)) counts.reordered++
  if (logical(a) === logical(b)) { counts.sameValue++; continue }
  if (a.kind === 'run.started') counts.differentStarts++
  keys.set(key(a), logical(a))
}
for await (const line of live) {
  const record = JSON.parse(line)
  const id = key(record)
  if (keys.has(id) && keys.get(id) === logical(record)) {
    counts.tailMatches++
    keys.delete(id)
  }
}
const ledger = JSON.parse(readFileSync(file('events.archive-ledger.json'),'utf8'))
for (const pass of ledger.passes) {
  assert.ok(/^[A-Za-z0-9_-]+$/u.test(pass.id))
  const stream = createReadStream(file('archive/' + pass.id + '.jsonl.gz'))
  const sha = createHash('sha256')
  stream.on('data', chunk => sha.update(chunk))
  let records = 0
  for await (const line of lines(stream.pipe(createGunzip()))) {
    const { event } = JSON.parse(line)
    counts.archiveRecords++
    records++
    if (event.kind === 'run.started') counts.archivedStarts++
    const id = key(event)
    if (keys.has(id) && keys.get(id) === logical(event)) {
      if (event.kind === 'run.started') counts.startsFoundInArchives++
      counts.archiveMatches++
      keys.delete(id)
    }
  }
  assert.ok(sha.digest('hex') === pass.archiveSha256)
  assert.equal(records, pass.records)
  counts.archives++
}
console.log(JSON.stringify({ ...counts, unmatched: keys.size, retain: keys.size > 0 || counts.reordered > 0 }))
