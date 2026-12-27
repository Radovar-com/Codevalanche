import test from "node:test"
import assert from "node:assert/strict"
import { verifyNativeBatch, verifyShellExport } from "../../scripts/contracts/native-writer-gate.mjs"

const result = count => "test result: ok. " + count + " passed; 0 failed; 0 ignored; 0 measured; 123 filtered out; finished in 0.02s"

test("serial native exports stay bound to the exact writer and record count", () => {
  const cases = { "ui::one": { CV_CONFIGURATION: 2 }, "ui::two": { CV_CONFIGURATION: 1 }, old: {} }
  const log = [
    "running 3 tests", "test old ... ok", "test ui::one ... ",
    "CV_CONFIGURATION 1", "CV_CONFIGURATION 2", "ok",
    "test ui::two ... CV_CONFIGURATION 3", "ok", result(3),
  ].join("\r\n")
  assert.equal(verifyNativeBatch(log, cases), 3)
  for (const [from, to] of [
    ["test ui::two", "test ui::one"], ["test old", "test missing"],
    ["old ... ok", "old ... ignored"], ["0 ignored", "1 ignored"],
    ["CV_CONFIGURATION 1", "CV_OTHER 1"], ["CV_CONFIGURATION 1", ""],
    ["CV_CONFIGURATION 1", "CV_CONFIGURATION 1\nCV_CONFIGURATION 1"],
    ["CV_CONFIGURATION 2", "CV_CONFIGURATION"], ["test old", "CV_CONFIGURATION 0\ntest old"],
    ["CV_CONFIGURATION 2\r\nok\r\ntest ui::two ... ", "ok\ntest ui::two ... CV_CONFIGURATION 2\n"],
    ["CV_CONFIGURATION 3", "CV_CONFIGURATION 3\nbad"], ["0 failed", "1 failed"],
  ]) assert.throws(() => verifyNativeBatch(log.replace(from, to), cases), Error, from)
})

test("one native writer requires the singular libtest receipt and an exact export", () => {
  const log = ["running 1 test", "test reply ... CV_EXPORT {}", "ok", result(1)].join("\n")
  const plan = { reply: { CV_EXPORT: 1 } }
  assert.equal(verifyNativeBatch(log, plan), 1)
  assert.throws(() => verifyNativeBatch(log.replace("1 test", "1 tests"), plan))
  assert.throws(() => verifyNativeBatch(log.replace("CV_EXPORT {}", ""), plan))
  assert.equal(verifyNativeBatch(log.replace("CV_EXPORT", "CV_F30_PR"), { reply: { CV_F30_PR: 1 } }), 1)
  assert.throws(() => verifyNativeBatch(log, { reply: {} }))
  assert.throws(() => verifyNativeBatch(log, { reply: { CV_EXPORT: 2 } }))
})

test("the shell export and terminal mutation report must come from their own tests", () => {
  const shape = { routes: { verify: ["Saved"] }, shapes: { Saved: { ok: true } } }
  const names = ["commands::authorities::pty::wire_tests::pty_wire_mutations",
    "commands::shell_reply::tests::shell_reply_export_matches_writers"]
  const log = ["running 2 tests", "test " + names[0] + " ... PTY member mutations rejected: 429",
    "ok", "test " + names[1] + " ... SHELL_REPLIES=" + JSON.stringify(shape), "ok", result(2)].join("\r\n")
  assert.equal(verifyShellExport(log, names, shape), 2)
  for (const [from, to] of [["429", "428"], ["429", "4290"], ["SHELL_REPLIES=", ""],
    ["verify", "hide"], [names[0], names[1]], ["ok\r\ntest", "ignored\r\ntest"]]) {
    assert.throws(() => verifyShellExport(log.replace(from, to), names, shape))
  }
  assert.throws(() => verifyShellExport(log, names, { ...shape, routes: {} }))
})
