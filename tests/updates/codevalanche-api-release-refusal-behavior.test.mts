import assert from "node:assert/strict"
import test from "node:test"
import { refusedAnyhow } from "../../scripts/api-release-refusal.mjs"

test("a missing HTML route does not count as a product refusal", () => {
  assert.notEqual(refusedAnyhow({ status: 404, text: "<html>Not found</html>" }), true)
})
test("a real JSON missing-run response remains a product refusal", () => {
  assert.equal(refusedAnyhow({ status: 404, json: { ok: false, error: "run_missing" }, text: "{}" }), true)
})
test("known refusal status and a successful response remain distinguishable", () => {
  assert.equal(refusedAnyhow({ status: 409, text: "conflict" }), true)
  assert.notEqual(refusedAnyhow({ status: 200, json: { ok: true }, text: "{}" }), true)
})
