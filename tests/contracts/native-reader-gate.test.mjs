import assert from "node:assert/strict"
import test from "node:test"
import { sampleCases } from "../../scripts/contracts/native-sample-cases.mjs"
import { verifySamples } from "./native-readers/verify.mjs"

const sample = { id: "fixture", index: 0, member: 0, status: 400, key: "", bodyText: '{"error":"invalid"}' }
const entries = [
  { ...sample, fault: "original" },
  { ...sample, fault: "rename", key: "error", bodyText: '{"other":"invalid"}' },
  { ...sample, fault: "omit", key: "error", bodyText: "{}" },
  { ...sample, fault: "type", key: "error", bodyText: '{"error":12}' },
  { ...sample, fault: "status", status: 503 },
]
const item = { id: "fixture", count: 1, mutations: 4, maximumAccepted: 0, ok: [], invalid: [] }

test("reader evidence requires every native sample, member mode and status", async () => {
  assert.equal(sampleCases.length, 14)
  assert.equal(new Set(sampleCases.map(c => c.test)).size, sampleCases.length)
  assert.equal(new Set(sampleCases.map(c => c.id)).size, sampleCases.length)
  const verify = values => verifySamples(item, values, async () => "refusal")
  assert.equal((await verify(entries)).mutations, 4)
  for (const change of [
    rows => rows.pop(),
    rows => { rows[2] = rows[1] },
    rows => { rows[2].key = "different" },
    rows => { rows[3].bodyText = sample.bodyText },
    rows => { rows[3].status = 500 },
    rows => { rows[4].status = sample.status },
    rows => { rows[4].bodyText = "{}" },
    rows => { rows[0].index = 1 },
  ]) {
    const changed = structuredClone(entries)
    change(changed)
    await assert.rejects(verify(changed))
  }
})

test("a refusal cannot become an acknowledgement through a field or status mutation", async () => {
  for (const entry of entries) {
    await assert.rejects(verifySamples(item, entries, async (_, row) =>
      row.fault === entry.fault ? "ok" : "refusal"))
  }
  await assert.rejects(verifySamples({ ...item, ok: [0], maximumAccepted: 4 }, entries, async () => "ok"))
  await assert.rejects(verifySamples({ ...item, ok: [0] }, entries, async (_, row) =>
    row.fault === "status" ? "invalid" : "ok"))
})
