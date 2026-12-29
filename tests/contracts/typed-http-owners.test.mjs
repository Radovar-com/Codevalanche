import test from "node:test"
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { projectedReplies, replyFile } from "../../scripts/contracts/native-replies.mjs"
import { messageOperations } from "../../scripts/contracts/message-operations.mjs"
import { createRouteBuildProbe } from "../../scripts/contracts/check-route-build.mjs"

const files = path => readFileSync(path, "utf8").replaceAll("\r", "")
const httpRoot = "desktop/native/rust/codevalanche-agent-runtime/src/http/"
const runner = createRouteBuildProbe({ log: () => {} })
const { typed, routes, probe } = runner

test("each complete HTTP pair, GET reply and stream declaration participates in the typed route check", () => {
  const { operations } = messageOperations(files)
  const expected = Object.keys(operations)
  assert.equal(typed.length, 24)
  assert.deepEqual(typed.map(entry => entry.id).sort(), expected.sort())
  assert.equal(new Set(typed.map(entry => entry.modulePath)).size, typed.length)
  assert.deepEqual(probe("control", routes), { label: "control", status: 0, diagnostic: null })
  for (const entry of typed) {
    const file = httpRoot + entry.moduleParts.join("/") + ".rs"
    assert.ok(existsSync(file), entry.id + " owner file")
    const op = operations[entry.id]
    assert.ok(op.request || op.querySchema || op.policy.request || op.method === "GET", entry.id)
    assert.ok(op.response || op.sse || op.policy.response, entry.id)
    for (const section of ["errors", "limits", "deadlines"]) {
      assert.ok(Object.hasOwn(op.policy, section), entry.id + " " + section)
    }
  }
})

test("removing either the typed return or the checked declaration breaks the Studio projection", () => {
  assert.equal(typed.length, 24)
  for (const entry of typed) {
    const path = httpRoot + entry.moduleParts.join("/") + ".rs"
    if (projectedReplies.includes(entry.id)) {
      const label = "message-untyped-" + entry.id
      assert.deepEqual(probe(label, routes, null, null, null, "untyped", entry.id),
        { label, status: 1, diagnostic: "E0308" })
      const file = replyFile(entry.id)
      const untyped = JSON.parse(files(file))
      // Mutate the declared reply, including policy-only responses and SSE streams.
      if (Object.hasOwn(untyped, "response")) delete untyped.response
      else if (Object.hasOwn(untyped.policy, "response")) delete untyped.policy.response
      else delete untyped.sse
      assert.throws(() => messageOperations(path => path === file ? JSON.stringify(untyped) : files(path)),
        /Invalid native reply projection/u, entry.id)
      continue
    }
    for (const [from, to] of [
      ["crate::http::runs::message_contract::Message", "Value"],
      ["crate::http::runs::message_contract::declare!", "json!"],
    ]) {
      assert.throws(() => messageOperations(file => file === path ? files(file).replace(from, to) : files(file)),
        /Expected one native operation declaration/u, entry.id + " " + from)
    }
  }
  assert.deepEqual(probe("message-untyped", routes, null, null, null, "untyped"), {
    label: "message-untyped", status: 1, diagnostic: "E0308",
  })
})

test("the compiler probe includes duplicate routes written with alternate parameter delimiters", () => {
  assert.deepEqual(probe("message-duplicate", routes, null, null, null, "duplicate", "runs.events"), {
    label: "message-duplicate", status: 1, diagnostic: "E0080",
  })
})

test("the native guard rejects even a partially translated path placeholder", () => {
  assert.deepEqual(probe("message-placeholder", routes, null, null, null, "placeholder", "runs.events"), {
    label: "message-placeholder", status: 1, diagnostic: "E0080",
  })
})
