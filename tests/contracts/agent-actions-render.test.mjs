import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { actionOwners } from "./agent-action-native-output.mjs"
import { nativeActionDocument, renderAgentActions } from "../../scripts/contracts/render-agent-actions.mjs"

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r\n", "\n")
const document = JSON.parse(read("contracts/agent-actions.json"))
const current = read("lib/generated/contracts/agent-actions/index.ts")
const messages = JSON.parse(read("desktop/native/rust/codevalanche-agent-runtime/src/http/message_contract.json"))

test("generate the three actions from confirmed Rust values independently of JSON key order", () => {
  const log = body => [
    "running 1 test", "test http::runs::action_routes::tests::export_agent_action_contracts ...",
    "CV_AGENT_ACTIONS_WIRE " + JSON.stringify({ actionOwners, ...body, messages: {} }), "ok",
    "test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 1 filtered out; finished in 0.02s",
  ].join("\r\n")
  const reverse = value => Array.isArray(value) ? value.map(reverse)
    : value && typeof value === "object"
      ? Object.fromEntries(Object.entries(value).reverse().map(([key, inner]) => [key, reverse(inner)]))
      : value
  const reordered = log(reverse(document)).replaceAll('":', '" : ')
  assert.deepEqual(nativeActionDocument(reordered), document)
  assert.equal(renderAgentActions(nativeActionDocument(reordered)), current)
  const group = reordered.replace("running 1 test", "running 2 tests")
    .replace("test result: ok. 1 passed", "test other::check ... ok\r\ntest result: ok. 2 passed")
  assert.equal(renderAgentActions(nativeActionDocument(group)), current)
  assert.throws(() => nativeActionDocument(group.replace("2 passed", "1 passed")))
  assert.throws(() => nativeActionDocument(group.replace("test other::check", "test http::runs::action_routes::tests::export_agent_action_contracts")))
  const changed = structuredClone(document)
  changed.operations["runs.cancel"].policy.deadlines.clientAttempt.value++
  assert.notEqual(renderAgentActions(nativeActionDocument(log(changed))), current)
  const invalid = structuredClone(document)
  delete invalid.operations["runs.question"].policy.schemas.response
  for (const bad of [log({ ...document, actionOwners: undefined }),
    log({ ...document, actionOwners: actionOwners.slice(1) }), log(invalid), log({}), reordered + reordered, reordered.replace("1 passed", "0 passed"),
    reordered.replace("export_agent_action_contracts", "other"), reordered.replace("0 ignored", "1 ignored"),
    reordered.replace("\r\nok\r\n", "\r\nFAILED\r\n")]) assert.throws(() => nativeActionDocument(bad))
})

test("the emitted client follows the complete action export and does not change the message wire", () => {
  const before = structuredClone(document)
  assert.equal(renderAgentActions(document), current)
  assert.deepEqual(document, before)
  const ids = ["runs.approve", "runs.cancel", "runs.question"]
  assert.deepEqual(Object.keys(document.operations).sort(), ids)
  for (const id of ids) {
    const { policy, ...wire } = document.operations[id]
    assert.deepEqual(wire, messages.operations[id], id)
    assert.equal(policy.deadlines.engine.unit, "ms")
    assert.equal(policy.deadlines.clientAttempt.unit, "ms")
    assert.ok(policy.deadlines.clientAttempt.value > 0)
    assert.ok(policy.errors.length > 0)
  }
  assert.doesNotMatch(current, /\bfetch\s*\(|\.json\(\)\s+as\b/u)
})

for (const id of Object.keys(document.operations)) {
  test(id + " cannot silently omit a reader or normalize an unknown validation rule", () => {
    for (const branch of ["request", "response"]) {
      const removed = structuredClone(document)
      delete removed.operations[id].policy.schemas[branch]
      assert.throws(() => renderAgentActions(removed), error => error.message.includes(id + ".policy.schemas"))
      const unknown = structuredClone(document)
      unknown.operations[id].policy.schemas[branch].unsupportedRule = true
      assert.throws(() => renderAgentActions(unknown), error => error.message.includes(id + "." + branch + ".unsupportedRule"))
    }
    const changed = structuredClone(document)
    changed.operations[id].policy.deadlines.clientAttempt.value += 1
    assert.notEqual(renderAgentActions(changed), current)
    const missing = structuredClone(document)
    delete missing.operations[id]
    assert.throws(() => renderAgentActions(missing), /contract: operations/u)
  })
}

test("the form validator and the exported scalar limit must agree", () => {
  for (const change of ["missing", "unit", "length", "limit"]) {
    const changed = structuredClone(document)
    const policy = changed.operations["runs.question"].policy
    const content = policy.schemas.request.properties.elicitation.properties.content
    const text = content.additionalProperties.anyOf.find(field => field.type === "string")
    assert.ok(text)
    if (change === "missing") delete text.maxLength
    if (change === "unit") text.unit = "utf16"
    if (change === "length") text.maxLength += 1
    if (change === "limit") policy.limits.elicitationInput.value += 1
    assert.throws(() => renderAgentActions(changed), /contract: elicitationInput/u)
  }
})
