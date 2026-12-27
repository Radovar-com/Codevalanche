import assert from "node:assert/strict"
import test from "node:test"
import { replayTests, writerTests, verifyExportTests, verifyWriterTests } from "../../scripts/contracts/native-writer-gate.mjs"

for (const [label, tests, minimum, witness] of [
  ["writers", writerTests, 77, "http::runs::action_reply::mutations::rejects_mutations_in_live_action_writers"],
  ["replay", replayTests, 5, "pending_stop_request_replays_and_stays_distinct_from_confirmed_stop"],
]) {
  test("the native " + label + " gate rejects substitutions, duplicate and ignored results", () => {
    assert.ok(tests.length >= minimum)
    assert.ok(tests.includes(witness))
    const count = tests.length
    const rows = tests.map(name => "test " + name + " ... ok")
    const output = [
      "running " + count + " tests",
      ...rows.toReversed(),
      "test result: ok. " + count + " passed; 0 failed; 0 ignored; 0 measured; 200 filtered out; finished in 1.15s",
    ].join("\r\n")
    assert.equal(verifyWriterTests(output, tests), count)
    for (const invalid of [
      output.replace(witness, "unrelated::test"),
      output.replace(rows[0], rows[1]),
      output.replace(rows[0], ""),
      output.replace("... ok", "... ignored"),
      output.replace("0 ignored", "1 ignored"),
      output.replace(count + " passed", count - 1 + " passed"),
      output.replace("running " + count, "running 0"),
      output + output,
    ]) assert.throws(() => verifyWriterTests(invalid, tests), /native writer/u)
    assert.throws(() => verifyWriterTests(output.replace(rows[0], rows[1]), [tests[1], ...tests.slice(1)]), /native writer/u)
  })
}

test("the native writer export is bound to the named test and both compatibility cases", () => {
  const names = ["module::export", "module::legacy", "module::conflicts"]
  const output = [
    "running 3 tests", "test module::export ... ", "CV_CONVERSATION_SAMPLE {}", "CV_CONVERSATION_REPLIES {}", "ok",
    "test module::legacy ... ok", "test module::conflicts ... ok",
    "test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 200 filtered out; finished in 1.15s",
  ].join("\r\n")
  const check = log => verifyExportTests(log, names, "CV_CONVERSATION_REPLIES")
  assert.equal(check(output), 3)
  for (const invalid of [
    output.replace("module::export", "module::other"),
    output.replace("module::legacy", "module::conflicts"),
    output.replace("CV_CONVERSATION_SAMPLE", "CV_CONVERSATION_REPLIES"),
    output.replace("CV_CONVERSATION_REPLIES", "CV_OTHER"),
    output.replace("0 ignored", "1 ignored"),
    output.replace("test module::conflicts ... ok", ""),
  ]) assert.throws(() => check(invalid), /native writer/u)
})
