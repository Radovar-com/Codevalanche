import assert from "node:assert/strict"
import { Ajv } from "ajv"

type NativeCase = { case: string; path: string; method: string; status: number; response: object }
type Sample = { case: string; status: number; valid: boolean; body: unknown }

// The producer is stricter than the legacy readers. Feed the actual Rust
// writes, including the faults, to an independent JSON Schema implementation.
export function verifyConversationHttp(log: string): NativeCase[] {
  const lines = log.split(/\r?\n/u)
  const records = (prefix: string) => lines.filter(line => line.startsWith(prefix))
    .map(line => JSON.parse(line.slice(prefix.length)))
  const exports = records("CV_CONVERSATION_REPLIES ")
  assert.equal(exports.length, 1, "Expected exactly one native conversation export")
  assert.match(log, /^test result: ok\. [1-9]\d* passed; 0 failed;/mu)
  assert.doesNotMatch(log, /^test result: FAILED/mu)
  const { cases, mutations }: { cases: NativeCase[]; mutations: number } = exports[0]
  const samples: Sample[] = records("CV_CONVERSATION_SAMPLE ")
  const ajv = new Ajv()
  const byName = new Map<string, { status: number; accepts: ReturnType<typeof ajv.compile> }>()
  for (const item of cases) {
    assert.match(item.case, /^[a-z][a-z_]*$/u)
    assert.ok(!byName.has(item.case), item.case)
    assert.match(item.method, /^(GET|PATCH|POST|DELETE)$/u)
    assert.ok(item.path && Number.isInteger(item.status))
    byName.set(item.case, { status: item.status, accepts: ajv.compile(item.response) })
  }
  assert.equal(new Set(cases.map(item => item.method + " " + item.path)).size, 13)
  const seen = new Set<string>()
  let rejected = 0
  let pending = 0
  let current = ""
  for (const row of samples) {
    const target = byName.get(row.case)
    assert.ok(target, row.case)
    assert.equal(target.status === row.status && target.accepts(row.body), row.valid, row.case)
    if (pending) assert.equal(row.case, current)
    if (!row.valid) {
      rejected++
      pending++
      current = row.case
      continue
    }
    assert.ok(row.body && typeof row.body === "object")
    assert.equal(pending, 1 + Object.keys(row.body).length * 3, row.case)
    pending = 0
    seen.add(row.case)
  }
  assert.equal(pending, 0)
  assert.equal(seen.size, cases.length)
  assert.equal(rejected, mutations)
  return cases
}
