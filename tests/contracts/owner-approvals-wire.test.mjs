import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { ownerApprovalsOperation, ownerApprovalsOutputs } from "../../scripts/contracts/generate-owner-approvals.mjs"
import { planMutations, mutateDeclaration } from "../../scripts/contracts/agent-action-mutation-plan.mjs"

const files = new Map()
const read = file => {
  if (!files.has(file)) files.set(file, readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", ""))
  return files.get(file)
}

test("every owner approvals declaration mutation breaks both the Rust reference copy and the generated client", t => {
  const operation = ownerApprovalsOperation(read)
  const expected = ownerApprovalsOutputs(operation)
  for (const [file, text] of expected) assert.equal(read(file), text)
  const items = planMutations("projects.approvals", operation)
  const counts = {}
  for (const item of items) {
    counts[item.kind] = (counts[item.kind] ?? 0) + 1
    const outputs = ownerApprovalsOutputs(mutateDeclaration(operation, item))
    for (const [file, text] of expected) assert.notEqual(outputs.get(file), text, item.id)
  }
  assert.equal(counts.deadline, 2)
  assert.equal(counts.code, operation.policy.errors.length)
  assert.equal(counts.limit, Object.keys(operation.policy.limits).length)
  t.diagnostic(JSON.stringify({ cases: items.length, counts }))
})

test("owner approvals projection rejects changed route, dispatch, fields, states, units, errors or transport time", t => {
  const shell = "desktop/src-tauri/src/"
  const routes = shell + "native_route_extensions/missions.rs"
  const native = shell + "native_route_extensions/missions_owner_approvals.rs"
  const missions = "desktop/native/rust/codevalanche-missions/src/"
  const cases = [
    [routes, '"projects/approvals" => Kind::Approvals', '"projects/files" => Kind::Approvals'],
    [routes, '(Kind::Approvals, "GET")', '(Kind::Approvals, "POST")'],
    [routes, 'owner_approvals::READ.action', '"workspace.edit"'],
    [routes, 'missions.approvals_extras(&workspace)', 'missions.approvals_extras(&foreign)'],
    [routes, 'answer(200, body)', 'answer(202, body)'],
    [routes, '"missions_unavailable"', '"missions_busy"'],
    [native, '"openActions": actions', '"openActions": []'],
    [native, '"action": "workspace.read"', '"action": "workspace.edit"'],
    [native, '"unit": "items"', '"unit": "bytes"'],
    [native, '"unit": "ms"', '"unit": "s"'],
    [native, '"origin": ["coordinator", "title"]', '"origin": ["source", "title"]'],
    [shell + "native_composition/missions_approvals.rs", '"actionId": row.action_id', '"actionId": row.agent_id'],
    [shell + "native_composition/missions_approvals.rs", '=> "harness_command"', '=> "command"'],
    [missions + "approvals.rs", "state IN ('pending', 'unknown') ORDER BY", "state IN ('failed', 'unknown') ORDER BY"],
    [missions + "questions.rs", '"ownerQuestions": open', '"other": open'],
    [missions + "questions.rs", 'if recommended >= options.len()', 'if recommended > options.len()'],
    [missions + "questions.rs", 'if text.chars().count() > max', 'if text.len() > max'],
    [missions + "verify.rs", '"command": command, "cwd": cwd, "timeoutSec": timeout, "proposedProtectedPaths": protected', '"command": other, "cwd": cwd'],
    [missions + "plan.rs", '"parts": parts, "chosen": chosen', '"parts": [], "chosen": chosen'],
    [missions + "routines.rs", 'title.chars().count() > 120', 'title.chars().count() > 80'],
    [missions + "routines.rs", '1..=7', '1..=6'],
    [missions + "error.rs", /"missions_store_failed"/gu, '"storage_error"'],
    ["lib/client-runtime/studioRequest.ts", "15_000", "14_000"],
  ]
  for (const [file, before, after] of cases) {
    const changed = read(file).replace(before, after)
    assert.notEqual(changed, read(file), String(before))
    assert.throws(() => ownerApprovalsOperation(path => path === file ? changed : read(path)), /Owner approvals mismatch:/u, String(before))
  }
  t.diagnostic(JSON.stringify({ cases: cases.length }))
})
