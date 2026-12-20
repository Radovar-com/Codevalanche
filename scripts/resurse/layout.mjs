// Read-only size accounting on a staged copy. Only counts and sizes leave the fixture.
import { readFileSync, realpathSync } from 'node:fs'
import { inflateSync } from 'node:zlib'
import { join } from 'node:path'
import { strict as assert } from 'node:assert'
const base = String.raw`E:\work\fixtures\astra-resurse-15d`
const file = join(base, 'saves85/snapshot-before.json')
assert.equal(realpathSync(file).toLowerCase(), file.toLowerCase())
const {payload} = JSON.parse(readFileSync(file, 'utf8'))
assert.equal(payload.schema, 'codevalanche-runtime-state@2')
const bytes = Buffer.from(payload.data, 'base64')
const source = inflateSync(bytes, { maxOutputLength: 512 * 1024 * 1024 })
assert.equal(source.length, payload.rawBytes)
const logical = JSON.parse(source.toString('utf8'))
const summary = {raw: source.length, compressed: bytes.length, rows: logical.runs.length, control: 0,
  terminal: 0, plain: 0, fields: {}, plainFields: {}, other: {}, largestPair: 0, unicodeEscapes: 0}
const size = value => Buffer.byteLength(JSON.stringify(value))
for (const text of logical.runs) {
  const row = JSON.parse(text)
  const {projection, ...other} = row
  if (row.control) summary.control++
  if (row.summary.terminal) summary.terminal++
  if (/\\u[dD][89abcdefABCDEF][a-fA-F0-9]{2}/u.test(text)) summary.unicodeEscapes++
  const plain = row.summary.terminal && !row.control && !row.policyOpaque &&
    projection.outputs.length === 0 && !Object.keys(projection.scalars).length
  if (plain) summary.plain++
  for (const [k,v] of Object.entries(projection.state)) {
    if (!/^[a-zA-Z]{1,48}$/u.test(k)) continue
    summary.fields[k] = (summary.fields[k] ?? 0) + size(v)
    if (plain) summary.plainFields[k] = (summary.plainFields[k] ?? 0) + size(v)
  }
  for (const [k,v] of Object.entries({...other, outputs: projection.outputs, scalars: projection.scalars})) {
    summary.other[k] = (summary.other[k] ?? 0) + size(v)
  }
  summary.largestPair = Math.max(summary.largestPair, size([projection.state.evidence, projection.state.toolCalls]))
}
summary.ids = size(logical.ids)
console.log(JSON.stringify(summary, null, 2))
