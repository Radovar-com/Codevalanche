import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { mutateDeclaration, planMutations } from "../../scripts/contracts/agent-action-mutation-plan.mjs"
import { runEventDetailOperation, renderEventDetail } from "../../scripts/contracts/render-event-detail.mjs"

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const http = "desktop/native/rust/codevalanche-agent-runtime/src/http/"

test("the emitted event detail and its query are linked to Rust", () => {
  for (const [file, field, drift] of [
    ["bindings.rs", "/events/detail", "/events/piece"],
    ["runs/query.rs", 'one("seq").filter(|n| *n > 0)', 'one("seq")'],
    ["runs/query.rs", 'all(pairs, "journalLogId")', 'all(pairs, "journal")'],
  ]) {
    const original = read(http + file)
    assert.ok(original.includes(field), field)
    assert.throws(() => runEventDetailOperation(name =>
      name === http + file ? original.replace(field, drift) : read(name)), /event detail/, field)
  }
  // Rust mutates the actual serializers. Here we exercise the independent
  // JSON input to the TS generator, including the previous offset and body controls.
  const owner = "contracts/agent-replies/runs.events.detail.json"
  const original = JSON.parse(read(owner))
  const output = read("lib/agent/codevalancheEventDetail.ts")
  assert.deepEqual(runEventDetailOperation(read), original)
  for (const [label, change] of [
    ["delivery", op => { op.method = "POST" }],
    ["offset", op => { op.querySchema.properties.offset.minimum = 1 }],
    ["journal identity", (_, d) => { d.ref.properties.journalLogId.type = "integer" }],
    ["chunk budget", op => { op.policy.limits.chunk.value -= 1 }],
    ["next byte", (_, d) => { d.nextByte = d.nextOffset; delete d.nextOffset }],
    ["completion", (_, d) => { d.complete = { const: true } }],
    ["encoding", (_, d) => { d.encoding.const = "utf8" }],
  ]) {
    const changed = structuredClone(original)
    change(changed, changed.response.properties.detail.properties)
    assert.notDeepEqual(changed, original, label)
    let candidate
    try {
      candidate = renderEventDetail(runEventDetailOperation(name =>
        name === owner ? JSON.stringify(changed) : read(name)))
    } catch (error) {
      assert.match(error.message, /event detail/iu, label)
      continue
    }
    assert.notEqual(candidate, output, label)
  }
})

test("every event detail mutation changes the TypeScript projection or is refused", t => {
  const operation = "runs.events.detail"
  const declaration = runEventDetailOperation(read)
  assert.deepEqual(declaration, JSON.parse(read(http + "event_detail.json")))
  const output = renderEventDetail(declaration)
  assert.equal(output, read("lib/agent/codevalancheEventDetail.ts"))
  const edits = planMutations(operation, declaration)
  const changed = [], refused = []
  for (const item of edits) {
    const mutation = mutateDeclaration(declaration, item)
    let result
    try {
      result = renderEventDetail(mutation)
    } catch (error) {
      assert.match(error.message, /Unsupported event detail/)
      refused.push(item.id)
      continue
    }
    assert.notEqual(result, output, item.id)
    changed.push(item.id)
  }
  t.diagnostic(JSON.stringify({ operation, total: edits.length, refused, changed }))
})
