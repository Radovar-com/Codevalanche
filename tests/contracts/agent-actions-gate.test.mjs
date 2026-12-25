import test from "node:test"
import assert from "node:assert/strict"
import { verifyBoundary, verifyCases, verifyConsumerTests, verifyNative, verifyParity } from "../../scripts/contracts/check-agent-actions.mjs"
import { nativeOutput } from "./agent-action-native-output.mjs"

const keys = ["runs.approve", "runs.question", "runs.cancel"]
const operations = Object.fromEntries(keys.map(key => [key, { request: { fields: [key] } }]))
const source = JSON.stringify({ operations })

test("the native export needs four named tests and a matching declaration", () => {
  const valid = nativeOutput({ operations })
  const [header, owner, marker, ok, approve, cancel, question, passed] = valid.split("\n")
  assert.deepEqual(verifyNative(valid, source), { operations })
  assert.deepEqual(verifyNative(valid.replace("...\n", "... \n").replaceAll("\n", "\r\n"), source), { operations })
  for (const wrong of [
    marker, passed, valid.replace(marker, ""), valid.replace(passed, ""),
    valid.replace(marker, marker + "\n" + marker), valid + passed,
    valid.replace("4 passed", "0 passed"), valid.replace("0 ignored", "1 ignored"),
    valid.replace("0 failed", "1 failed"), valid.replace("0 measured", "1 measured"),
    valid.replace("runs.cancel", "runs.delete"), valid.replace("fields", "names"),
    valid.replace(header, "running 5 tests"), valid.replace(owner, owner + "_other"),
    valid.replace("\n" + ok + "\n", "\nFAILED\n"), valid.replace(approve, cancel),
    valid.replace(cancel, approve), valid.replace(question, question.replace(" ... ok", " ... ignored")),
    valid.replace(approve, approve.replace("::tests::", "::other::")),
    ...[approve, cancel, question].map(row => valid.replace(row, "")),
    [header, approve.slice(0, -3), marker, ok, owner + " ok", cancel, question, passed].join("\n"),
  ]) {
    assert.throws(() => verifyNative(wrong, source))
  }
})

test("empty, ambiguous and partial operation links fail the boundary check", () => {
  const inventory = { ok: true, check: "operation-inventory", operations: keys,
    summary: { linkedActions: keys, globalCandidates: 3, pilotDistinct: 3 } }
  const boundary = { ok: true, scope: "pilot", sourceFiles: 24, compilerIssues: [],
    pilot: { operations, problems: [] }, global: { jsonAssumptions: { sites: 1 } } }
  assert.equal(verifyBoundary(inventory, boundary).globalAssumptions, 1)
  for (const change of [{ ok: false }, { sourceFiles: 0 }, { compilerIssues: [42] },
    { pilot: { operations, problems: ["raw"] } }, { pilot: { operations: {}, problems: [] } }]) {
    assert.throws(() => verifyBoundary(inventory, { ...boundary, ...change }))
  }
  for (const linkedActions of [[], keys.slice(0, 2), [keys[0], keys[0], keys[2]]]) {
    assert.throws(() => verifyBoundary({ ...inventory, summary: { ...inventory.summary, linkedActions } }, boundary))
  }
})

test("a successful process cannot substitute for the expected mutation or its exact reason", () => {
  const ids = ["first", "second"]
  const reasons = new Map(ids.map(id => [id, "drift:" + id]))
  const cases = ids.map(id => ({ id, expected: reasons.get(id), actual: reasons.get(id), detected: true }))
  const report = { ok: true, total: 2, detected: 2, missed: 0, invalid: 0, cases }
  assert.equal(verifyCases(report, ids, reasons), 2)
  for (const change of [{ invalid: 1 }, { missed: 1 }, { total: 1 }, { detected: 1 },
    { cases: [cases[0], cases[0]] }, { cases: [cases[0], { ...cases[1], detected: false }] },
    { cases: [cases[0], { ...cases[1], expected: "compile", actual: "compile" }] }]) {
    assert.throws(() => verifyCases({ ...report, ...change }, ids, reasons))
  }
  assert.throws(() => verifyCases(report, [], reasons))
})

test("parity requires real comparisons of fixed and generated inputs and no skipped tests", () => {
  const record = { ok: true, total: 3, compared: 3, fixed: 1, generated: 2, mismatches: [],
    families: { names: { fixed: 1, generated: 2 } } }
  const end = "# pass 2\n# fail 0\n# skipped 0\n# cancelled 0\n# todo 0\n"
  const line = raw => "# CV_AGENT_ACTION_PARITY " + JSON.stringify(raw) + "\n"
  assert.equal(verifyParity(line(record) + end), 3)
  for (const change of [{ ok: false }, { mismatches: [1] }, { families: {} }, { compared: 2 },
    { families: { names: { fixed: 0, generated: 3 } } }]) {
    assert.throws(() => verifyParity(line({ ...record, ...change }) + end))
  }
  assert.throws(() => verifyParity(line(record) + end.replace("skipped 0", "skipped 1")))
  assert.throws(() => verifyParity(line(record) + line(record) + end))
})

test("an export without its three native policy witnesses is not a successful gate", () => {
  const lone = [
    "running 1 test",
    "test http::runs::action_routes::tests::export_agent_action_contracts ...",
    "CV_AGENT_ACTIONS_WIRE " + source,
    "ok",
    "test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 847 filtered out; finished in 0.01s",
  ].join("\n")
  assert.throws(() => verifyNative(lone, source), /native test inventory/u)
})

test("consumer checks require each case exactly once and a complete successful TAP run", () => {
  const cases = ["decision", "form"]
  const tap = ["TAP version 13", "ok 1 - decision", "ok 2 - form", "1..2", "# tests 2", "# suites 0",
    "# pass 2", "# fail 0", "# cancelled 0", "# skipped 0", "# todo 0"].join("\n")
  assert.equal(verifyConsumerTests(tap, cases), 2)
  assert.equal(verifyConsumerTests(tap.replaceAll("\n", "\r\n"), cases), 2)
  for (const change of [tap.replace("form", "decision"), tap.replace("decision", "other"),
    tap.replace("ok 2", "not ok 2"), tap.replace("ok 2", "ok 1"), tap.replace("1..2", "1..1"),
    tap.replace("skipped 0", "skipped 1"), tap.replace("todo 0", "todo 1"), tap.replace("# tests 2", ""),
    tap + "\n# pass 2", tap + "\nBail out!"]) {
    assert.throws(() => verifyConsumerTests(change, cases))
  }
})

test("parity checks reject the loss of a family or its independent comparison", () => {
  const names = ["approve", "question"]
  const record = { ok: true, total: 4, compared: 4, fixed: 2, generated: 2, independent: 1, mismatches: [],
    families: { approve: { fixed: 1, generated: 1 }, question: { fixed: 1, generated: 1 } } }
  const result = raw => "# CV_AGENT_ACTION_PARITY " + JSON.stringify(raw) +
    "\n# pass 2\n# fail 0\n# skipped 0\n# cancelled 0\n# todo 0\n"
  assert.equal(verifyParity(result(record), names), 4)
  assert.throws(() => verifyParity(result({ ...record, independent: 0 }), names))
  assert.throws(() => verifyParity(result({ ...record, families: { approve: { fixed: 2, generated: 2 } } }), names))
})
