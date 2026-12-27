import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { linkPilot } from "../../scripts/contracts/operation-inventory-pilot.mjs"

const runs = "desktop/native/rust/codevalanche-agent-runtime/src/http/runs/"
const client = "lib/agent/codevalancheAgentProtocolClient.ts"
const file = name => readFileSync(new URL("../../" + name, import.meta.url), "utf8").replaceAll("\r", "")
const service = file(runs + "service.rs")
const routes = file(runs + "action_routes.rs")

// Stop at the first row lookup. This exercises the same preflight as the
// inventory, without reading any unrelated operations or starting a runtime.
function preflight(source, registry = routes, ui = file(client)) {
  const sources = new Map([[runs + "service.rs", source], [runs + "action_routes.rs", registry], [client, ui]])
  const reached = Error("pilot row reached")
  try {
    linkPilot(name => {
      assert.ok(sources.has(name), name)
      return sources.get(name)
    }, { get() { throw reached } })
    assert.fail("pilot did not inspect its first row")
  } catch (error) {
    if (error !== reached) throw error
  }
}

function change(token, replacement) {
  assert.equal(service.split(token).length, 2, token)
  return service.replace(token, () => replacement)
}

test("native action dispatch follows the three live branches and accepts formatting", () => {
  preflight(service)
  for (const [from, to] of [
    ['let state_read = method == "GET" && tail.is_empty();', 'let state_read = method == "POST";'],
    ["state_contract::invalid_id()", "state_contract::other()"],
    ["state_contract::forbidden()", "state_contract::other()"],
    ["if !query::read_id(id) {", "let state_read = true; if !query::read_id(id) {"],
  ]) assert.throws(() => preflight(change(from, to)), /state read/u)
  const regroup = (module, member, list) => {
    let count = 0
    const changed = service.replace(/use\s+super::(action_routes|cancel)::\{([^}]+)\};/gu, (all, from, names) => {
      if (from !== module || !names.split(",").some(name => name.trim() === member)) return all
      count++
      return "use super::" + from + "::{" + list + "};"
    })
    assert.equal(count, 1)
    return changed
  }
  preflight(regroup("action_routes", "APPROVE", "QUESTION, APPROVE, CANCEL"))
  preflight(regroup("cancel", "cancel_press", "cancel_press, cancel_answer"))
  preflight(regroup("action_routes", "APPROVE", "\n  APPROVE, CANCEL, QUESTION,\n"))
  for (const names of ["QUESTION, APPROVE", "APPROVE, APPROVE, CANCEL", "QUESTION, APPROVE, OTHER",
    "QUESTION, APPROVE, CANCEL, OTHER", "QUESTION, APPROVE, OTHER as CANCEL"]) {
    assert.throws(() => preflight(regroup("action_routes", "APPROVE", names)), /operation key and imports/u)
  }
  assert.throws(() => preflight(regroup("cancel", "cancel_press", "cancel_press, other")), /operation key and imports/u)
  preflight(change("self.post_question(", "self.post_question( /* decision */\n"))
})

test("native action dispatch rejects swapped decision handlers despite unchanged definitions", () => {
  const swapped = service.replace(/self\.post_(approve|question)\(/gu, (_, name) =>
    name === "approve" ? "self.post_question(" : "self.post_approve(")
  assert.notEqual(swapped, service)
  assert.throws(() => preflight(swapped), /Native action dispatch/u)
})

for (const [label, token, replacement] of [
  ["a silent early exit before the action match", "let operation = (method, route.definition.path);",
    "return Ok(None); let operation = (method, route.definition.path);"],
  ["a duplicate witness in a comment", "self.post_question(", "/* self.post_question( */ self.post_question("],
  ["a direct bypass before the route", "let route = routes::route_for(&request.path)?;",
    'if request.path.ends_with("/approve") { return None; } let route = routes::route_for(&request.path)?;'],
  ["a shadowing POST arm", "_ if operation == CANCEL.key() =>",
    '("POST", _) => Ok(None), _ if operation == CANCEL.key() =>'],
  ["a bypass before decision parsing", "let body = if fallback {",
    "if operation == QUESTION.key() { return Ok(None); } let body = if fallback {"],
  ["a discarded method", "let operation = (method, route.definition.path);",
    'let operation = ("GET", route.definition.path);'],
  ["a changed decision body guard", "operation == QUESTION.key() ||", "operation == APPROVE.key() ||"],
  ["a commented decision call", "return self.post_approve(ctx, id, &body);",
    "/* return self.post_approve(ctx, id, &body); */ return Ok(None);"],
  ["a string in place of a call", "return self.post_question(ctx, id, &body);",
    'let _ = r#"return self.post_question(ctx, id, &body);"#; return Ok(None);'],
  ["a different Stop key", "_ if operation == CANCEL.key() =>", "_ if operation == QUESTION.key() =>"],
  ["a skipped Stop owner", "let outcome = self.runtime.cancel_at_press(", "return Ok(None); let outcome = self.runtime.cancel_at_press("],
  ["a dropped Stop timestamp", "press.pressed_at_ms,", "None,"],
  ["a different Stop receipt context", "cancel_answer(&press.context, id, outcome)", "cancel_answer(ctx, id, outcome)"],
  ["an unanswered POST", "self.post(ctx, id, tail, request, operation)", "Ok(None)"],
]) test("native action dispatch rejects " + label, () => {
  assert.throws(() => preflight(change(token, replacement)), /Native action dispatch/u)
})

test("native action dispatch remains mandatory after a client import change", () => {
  assert.throws(() => preflight(change("self.post_question(", "self.other("), routes, ""), /Native action dispatch/u)
})

test("native action dispatch requires the registry key used by the dispatcher", () => {
  const other = routes.replace("(self.method, self.native)", "(self.method, self.path)")
  assert.notEqual(other, routes)
  assert.throws(() => preflight(service, other), /Native action dispatch/u)
})

test("each pilot route needs an action contract in a non-test build", () => {
  assert.match(routes, /const _: fn\(\) -> ActionContract = super::\$owner::operation_contract;/u)
  for (const name of ["approve", "cancel", "question"]) {
    assert.match(file(runs + name + ".rs"), /fn operation_contract\(\) -> ActionContract \{/u, name)
  }
  const probe = file("scripts/contracts/check-route-build.mjs")
  assert.ok(probe.includes('probe("untyped-" + name'))
  assert.ok(probe.includes('probe("missing-policy-" + field'))
})
