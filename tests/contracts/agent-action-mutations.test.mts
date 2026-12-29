import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import ts from "typescript"
import { checkMutations, editProjection } from "../../scripts/contracts/agent-action-mutations.mjs"
import { mutateDeclaration, planMutations } from "../../scripts/contracts/agent-action-mutation-plan.mjs"
import { nativeOutput } from "./agent-action-native-output.mjs"

const id = "runs.question"
test("the production renderer agrees with the checked-in action module for all pilot operations", async () => {
  const { renderAgentActions } = await import("../../scripts/contracts/render-agent-actions.mjs")
  const contract = JSON.parse(readFileSync(new URL("../../contracts/agent-actions.json", import.meta.url), "utf8"))
  const generated = readFileSync(new URL("../../lib/generated/contracts/agent-actions/index.ts", import.meta.url), "utf8")
  const pristine = structuredClone(contract)
  assert.equal(renderAgentActions(contract), generated.replace(/\r\n/g, "\n"))
  assert.deepEqual(contract, pristine)
  for (const name of ["runs.approve", "runs.question", "runs.cancel"]) {
    const plan = planMutations(name, contract.operations[name])
    assert.ok(plan.some(entry => entry.kind === "type"))
    assert.ok(plan.some(entry => entry.kind === "field"))
    assert.ok(plan.some(entry => entry.kind === "code"))
    for (const group of ["limits", "deadlines"]) {
      const entries = Object.keys(contract.operations[name].policy[group])
      assert.ok(entries.length > 0)
      for (const key of entries) {
        for (const part of ["value", "unit"]) {
          assert.equal(plan.filter(item => JSON.stringify(item.parts) === JSON.stringify(["policy", group, key, part])).length, 1)
        }
      }
    }
  }
})

test("every elicitation list and every position is required, independent of the mutation count", async () => {
  const { renderAgentActions } = await import("../../scripts/contracts/render-agent-actions.mjs")
  const { verifyNative } = await import("../../scripts/contracts/check-agent-actions.mjs")
  const source = readFileSync(new URL("../../contracts/agent-actions.json", import.meta.url), "utf8")
  const document = JSON.parse(source)
  const operation = document.operations[id]
  const current = renderAgentActions(document)
  const plan = planMutations(id, operation)
  // Simulated export records exercise the comparator, not the native compiler.
  const record = nativeOutput
  assert.deepEqual(verifyNative(record(document), source), document)
  for (const key of ["elicitationFormats", "elicitationEmailPattern", "elicitationDatePattern", "elicitationDateTimePattern"]) {
    const values: string[] = operation.policy.values[key]
    assert.ok(Array.isArray(values) && values.length > 0, key)
    const group = plan.filter(item => item.parts[0] === "policy" && item.parts[1] === "values" && item.parts[2] === key)
    const suffix = "/policy/values/" + key
    assert.deepEqual(group.map(item => item.id), [
      id + ":field" + suffix,
      ...values.map((_, index) => id + ":value" + suffix + "/" + index),
    ])
    for (const value of [undefined, [], [""], ["  "], [1], [values[0], values[0]]]) {
      const bad = structuredClone(document)
      const lists = bad.operations[id].policy.values
      if (value === undefined) delete lists[key]
      else lists[key] = value
      assert.throws(() => renderAgentActions(bad), (error: Error) => error.message.includes(key))
    }
    for (const [index, before] of values.entries()) {
      const item = group[index + 1]
      assert.equal(item.before, before)
      assert.equal(item.rename, false)
      assert.ok(!values.includes(item.after))
      const changed = structuredClone(document)
      changed.operations[id] = mutateDeclaration(operation, item)
      const expected = structuredClone(document)
      expected.operations[id].policy.values[key][index] = item.after
      assert.deepEqual(changed, expected)
      assert.notEqual(renderAgentActions(changed), current)
      const pointer = "/operations/" + id + suffix + "/" + index
      assert.throws(() => verifyNative(record(changed), source), {
        message: "native declaration differs from contracts/agent-actions.json at " + pointer,
      })
    }
  }
  assert.equal(renderAgentActions(document), current)
})

test("each question pattern changes behavior, including escaped and anchored expressions", () => {
  const values = {
    elicitationEmailPattern: ["^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$", "^(?:probe|other0)$"],
    elicitationDatePattern: ["^\\d{4}-\\d{2}-\\d{2}$"],
    elicitationDateTimePattern: ["^probe$", "^other0$"],
  }
  const plan = planMutations(id, { policy: { values } }).filter(item => item.kind === "value")
  assert.equal(plan.length, Object.values(values).flat().length)
  for (const item of plan) {
    const peers = values[item.parts[2] as keyof typeof values]
    assert.ok(!peers.includes(item.after))
    assert.notEqual(new RegExp(item.before, "u").test("probe"), new RegExp(item.after, "u").test("probe"))
  }
})

const sample = {
  request: {
    properties: {
      "a/~": { anyOf: [{ type: "string", maxLength: 4 }, { type: "null" }] },
      flag: { type: ["boolean", "null"] },
      mode: { enum: ["one", "one_changed"] },
      x: {},
      x_changed: { type: "integer", maximum: Number.MAX_SAFE_INTEGER },
    },
    required: ["flag"],
    additionalProperties: false,
  },
  response: { properties: { nested: { properties: { flag: { const: true } } } } },
}

test("every named field and each of its leaves has a distinct mutation", () => {
  const cases = planMutations(id, sample)
  const paths = cases.map(entry => entry.id.slice(id.length + 1)).sort()
  assert.deepEqual(paths, [
    "field/request/properties/a~1~0",
    "field/request/properties/flag",
    "field/request/properties/mode",
    "field/request/properties/x",
    "field/request/properties/x_changed",
    "field/response/properties/nested",
    "field/response/properties/nested/properties/flag",
    "type/request/properties/a~1~0/anyOf/0/type",
    "type/request/properties/a~1~0/anyOf/1/type",
    "type/request/properties/flag/type/0",
    "type/request/properties/flag/type/1",
    "type/request/properties/x_changed/type",
    "limit/request/properties/a~1~0/anyOf/0/maxLength",
    "limit/request/properties/x_changed/maximum",
    "value/request/properties/mode/enum/0",
    "value/request/properties/mode/enum/1",
    "value/request/properties/x",
    "value/request/required/0",
    "value/request/additionalProperties",
    "value/response/properties/nested/properties/flag/const",
  ].sort())
})

test("one edit per clone, with reversible edits and no collisions or unsafe integers", () => {
  const original = JSON.stringify(sample)
  for (const entry of planMutations(id, sample)) {
    const changed = mutateDeclaration(sample, entry)
    assert.notDeepEqual(changed, sample)
    if (typeof entry.after === "number") assert.ok(Number.isSafeInteger(entry.after))
    const inverse = { ...entry, before: entry.after, after: entry.before, parts: [...entry.parts] }
    if (entry.rename) inverse.parts[inverse.parts.length - 1] = entry.after
    assert.deepEqual(mutateDeclaration(changed, inverse), sample)
    assert.equal(JSON.stringify(sample), original)
    if (entry.before === "one") assert.notEqual(entry.after, "one_changed")
  }
})

test("missing, stale, unrepresentable or ineffective targets fail closed", () => {
  for (const value of [undefined, null, [], {}, 0]) assert.throws(() => planMutations(id, value))
  assert.throws(() => planMutations(id, { maximum: Number.MAX_SAFE_INTEGER + 1 }))
  const [field] = planMutations(id, { properties: { first: {}, last: {} } })
  assert.throws(() => mutateDeclaration({ properties: {} }, field), /target changed/)
  assert.throws(() => mutateDeclaration({ properties: { first: {}, last: {} } }, { ...field, after: "last" }), /collision/)
  const [leaf] = planMutations(id, { type: "integer" })
  assert.throws(() => mutateDeclaration({ type: "integer" }, { ...leaf, after: leaf.before }), /Unchanged/)
})

function fixture() {
  const operation = {
    method: "POST", path: "/fixture", action: "fixture",
    request: { properties: { choice: { type: "string" } } },
    response: { properties: { accepted: { type: "boolean" } } },
    policy: {
      schemas: {
        request: { properties: { choice: { type: "string" } } },
        response: { properties: { accepted: { type: "boolean" } } },
      },
      errors: ["invalid", "expired"],
      limits: { count: { value: 3, unit: "items" } },
      deadlines: { clientAttempt: { value: 3, unit: "ms" }, engine: { value: null, unit: "ms" } },
      values: { options: ["a", "b"] },
    },
  }
  return { operations: {
    "runs.approve": structuredClone(operation),
    "runs.cancel": structuredClone(operation),
    "runs.question": structuredClone(operation),
  } }
}

type Document = ReturnType<typeof fixture>
const render = (doc: Document) => "export const operationContracts = " + JSON.stringify(doc.operations) + " as const\n"
const data = fixture()
const raw = JSON.stringify(data)
const saved = render(data)
const read = (file: string) => {
  if (file === "contracts/agent-actions.json") return raw
  if (file === "lib/generated/contracts/agent-actions/index.ts") return saved
  throw new Error("Unexpected read")
}
const run = (renderer = render, reader = read, edit = editProjection) => checkMutations({ ts, read: reader, render: renderer, edit })

test("all actions include error codes, values, names, bounds, units and nullable deadlines", () => {
  const report = run()
  assert.equal(report.ok, true)
  assert.equal(report.total, report.cases.length)
  assert.equal(report.detected, report.total)
  assert.equal(report.invalid + report.missed, 0)
  const ids = new Set(report.cases.map(item => item.id))
  assert.equal(ids.size, report.total)
  for (const operation of Object.keys(data.operations)) {
    for (const path of [
      "code/policy/errors/0", "code/policy/errors/1",
      "value/policy/values/options/0", "value/policy/values/options/1",
      "limit/policy/limits/count/value", "unit/policy/limits/count/unit",
      "deadline/policy/deadlines/clientAttempt/value", "unit/policy/deadlines/clientAttempt/unit",
      "deadline/policy/deadlines/engine/value", "unit/policy/deadlines/engine/unit",
      "field/policy/limits/count", "field/policy/deadlines/engine", "field/policy/values/options",
      "field/policy/schemas/request/properties/choice", "type/policy/schemas/response/properties/accepted/type",
    ]) assert.ok(ids.has(operation + ":" + path), operation + path)
  }
  assert.ok(report.cases.every(item => item.detected && item.expected === item.actual))
})

test("missing and stale inputs, duplicate keys and parse failures cannot count as detections", () => {
  for (const reader of [
    () => { throw Object.assign(new Error(), { code: "ENOENT" }) },
    (file: string) => file.endsWith(".json") ? raw : saved + "// stale",
    (file: string) => file.endsWith(".json") ? `{"operations":{},${raw.slice(raw.indexOf("{") + 1)}` : saved,
    (file: string) => file.endsWith(".json") ? "{" : saved,
    (file: string) => file.endsWith(".json") ? raw.replace("runs.approve", "other") : saved,
    (file: string) => file.endsWith(".json") ? raw.replace('["invalid","expired"]', "[]") : saved,
    (file: string) => file.endsWith(".json") ? raw.replace('"engine"', '"unknown"') : saved,
  ]) {
    const report = run(render, reader)
    assert.equal(report.ok, false)
    assert.ok(report.invalid > 0)
    assert.equal(report.detected, 0)
  }
})

test("constant, comment-only and wrong-location renderers do not prove parity", () => {
  for (const renderer of [
    () => saved,
    (doc: Document) => saved + (render(doc) === saved ? "" : "// changed hash\n"),
  ]) {
    const report = run(renderer)
    assert.equal(report.ok, false)
    assert.ok(report.invalid > 0)
    assert.match(report.stage ?? "", /^source control:/)
    assert.equal(report.detected, 0)
  }
  const report = run(doc => {
    if (render(doc) === saved) return saved
    const wrong = fixture()
    wrong.operations["runs.cancel"].method = "WRONG"
    return render(wrong)
  })
  assert.equal(report.ok, false)
  assert.ok(report.invalid > 0)
  assert.equal(report.detected, 0)
})

test("one swallowed mutation blocks the whole result", () => {
  const report = run(render, read, (compiler, text, baseline, item) =>
    item.id === "runs.question:code/policy/errors/0" ? text : editProjection(compiler, text, baseline, item))
  assert.equal(report.ok, false)
  assert.equal(report.missed, 1)
  assert.equal(report.detected, report.total - 1)
  assert.deepEqual(report.cases.filter(item => !item.detected).map(item => item.id), ["runs.question:code/policy/errors/0"])
})

test("the changed artifact must disagree at exactly the intended token", () => {
  const unrelated = run(render, read, () => saved + "// changed hash\n")
  assert.ok(unrelated.total > 0)
  assert.equal(unrelated.missed, unrelated.total)
  assert.equal(unrelated.detected, 0)
  for (const edit of [
    () => { throw Object.assign(new Error(), { code: "ENOENT" }) },
    () => saved.replace("fixture", "different"),
    () => "export const operationContracts = {",
  ]) {
    const report = run(render, read, edit)
    assert.ok(report.total > 0)
    assert.equal(report.invalid, report.total)
    assert.equal(report.detected, 0)
  }
})

test("a renderer exception, broken output or input side effect is invalid", () => {
  for (const renderer of [
    (doc: Document) => {
      if (render(doc) !== saved) throw Object.assign(new Error(), { code: "ENOENT" })
      return saved
    },
    (doc: Document) => render(doc) === saved ? saved : "export const operationContracts = {",
    (doc: Document) => {
      const printed = render(doc)
      if (printed !== saved) doc.operations[id].method = "POST_CHANGED"
      return printed
    },
  ]) {
    const result = run(renderer)
    assert.equal(result.ok, false)
    assert.ok(result.invalid > 0)
    assert.equal(result.detected, 0)
  }
})

test("baseline must still match after each mutation and on the final read", () => {
  let edited = false, calls = 0
  const unstable = run(doc => edited && ++calls === 2 ? saved + " " : render(doc), read, (...args) => {
    edited = true
    return editProjection(...args)
  })
  assert.equal(unstable.ok, false)
  assert.match(unstable.stage ?? "", /^restore:/)
  let reads = 0
  const changed = run(render, file => ++reads === 4 ? saved + " " : read(file))
  assert.equal(changed.ok, false)
  assert.equal(changed.stage, "restore inputs")
})
