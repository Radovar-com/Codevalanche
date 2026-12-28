import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { verifyCases } from "../../scripts/contracts/check-agent-actions.mjs"
import { tauriRegistry } from "../../scripts/contracts/operation-inventory-tauri.mjs"
import { desktopMutationPlan, desktopRoutes, verifyDesktopMutations } from "../../scripts/contracts/desktop-host-mutation-plan.mjs"
import { checkDesktopCells, desktopRouteEdits, replaceOne } from "../../scripts/contracts/desktop-host-mutations.mjs"

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r\n", "\n")
const operations = tauriRegistry(read)
const plan = desktopMutationPlan(operations)
const names = ["create_workspace_folder", "pick_workspace_folder", "pty_write"]

test("DesktopHost checks both cells of every eligible Studio command independently of Rust probes", () => {
  const commands = operations.filter(row => row.transport === "tauri" && row.explicitUi && row.signature)
  assert.ok(commands.length >= 101)
  assert.equal(plan.sync.size, commands.length * 2)
  for (const { id } of commands) {
    for (const side of ["args", "result"]) assert.ok(plan.sync.has(id + ":type/" + side + "/type"))
  }
  let macros = 0
  for (const route of desktopRoutes) {
    const id = "tauri:" + route
    const operation = commands.find(row => row.id === id)
    assert.ok(operation && !operation.private)
    if (operation.methodName) macros++
    const edits = desktopRouteEdits(read, operation)
    assert.deepEqual(edits.map(edit => edit[3]), ["native", "adapter"])
    for (const [file, original, changed, group] of edits) {
      assert.ok(plan[group].has(id + ":" + group + "-route"))
      assert.equal(file.endsWith(".rs"), group === "native")
      assert.equal(changed.replace("_changed", ""), original)
      assert.notEqual(replaceOne(read(file), original, changed), read(file))
    }
  }
  assert.equal(macros, 20)
  assert.equal(desktopRoutes.length - macros, 19)
  const direct = commands.find(row => row.id === "tauri:window_close")
  const [native, adapter] = desktopRouteEdits(read, direct)
  for (const [file, token] of [native, adapter]) {
    const altered = key => key === file ? read(key) + "\n" + token : read(key)
    assert.throws(() => desktopRouteEdits(altered, direct), /missing or repeated/u)
  }
  assert.throws(() => desktopRouteEdits(read, { id: "tauri:unknown" }), /unplanned route/u)
  for (const name of names) {
    const id = "tauri:" + name
    assert.ok(plan.native.has(id + ":native-route"))
    assert.ok(plan.adapter.has(id + ":adapter-route"))
    assert.ok(plan.callers.has(id + ":outgoing"))
    assert.ok(plan.callers.has(id + ":incoming"))
    assert.ok(plan.limitWitnesses.has(id + ":regenerated"))
    for (const mode of ["valid", "malformed", "edge", "over"]) assert.ok(plan.controls.has(id + ":" + mode))
  }
  assert.ok(plan.native.has("owner:workspace:limit") && plan.native.has("owner:pty:limit"))
  const all = Object.values(plan).flatMap(group => [...group.keys()])
  assert.equal(new Set(all).size, all.length)
  const target = commands.find(row => row.id === "tauri:pick_workspace_folder")
  assert.ok(target)
  assert.throws(() => desktopMutationPlan(operations.filter(row => row !== target)), /inventory|missing witness/u)
  assert.throws(() => desktopMutationPlan([...operations, target]), /duplicate/u)
  assert.throws(() => desktopMutationPlan(operations.map(row => row === target ? { ...row, signature: null } : row)), /missing Studio signature/u)
})

test("synchronization identifies the exact DesktopHost row and side without running edited TypeScript", () => {
  const source = read("lib/generated/contracts/desktop-host/index.ts")
  const observed = []
  checkDesktopCells(source, names, (group, id, actual) => observed.push([group, id, actual]))
  const expected = names.flatMap(name => ["args", "result"].map(side =>
    ["sync", "tauri:" + name + ":type/" + side + "/type", "artifact:" + name + ":" + side]))
  assert.deepEqual(observed, expected)
  assert.throws(() => checkDesktopCells(source, [], () => {}), /invalid row selection/u)
  assert.throws(() => checkDesktopCells(source, ["missing"], () => {}), /missing command/u)
  assert.throws(() => replaceOne("xy", "x", "x"), /anchor/u)
  assert.throws(() => replaceOne("xx", "x", "y"), /anchor/u)
  assert.throws(() => replaceOne("xx", "q", "r"), /anchor/u)
})

// Synthetic reports exercise the verifier only. They are never supplied to
// the gate as evidence of a source mutation or of a renderer invocation.
function completeFixture() {
  const groups = {}
  for (const [group, reasons] of Object.entries(plan)) {
    const cases = [...reasons].map(([id, expected]) => ({ id, expected, actual: expected, detected: true }))
    groups[group] = { ok: true, total: cases.length, detected: cases.length, invalid: 0, missed: 0, cases }
  }
  return { ok: true, check: "desktop-host-mutations", groups }
}

test("DesktopHost rejects absent, duplicated, exchanged and falsely credited mutations even at the same total", () => {
  const verify = report => verifyDesktopMutations(operations, report, verifyCases)
  assert.deepEqual(verify(completeFixture()), {
    sync: plan.sync.size, native: 41, adapter: 39, controls: 12, limitWitnesses: 3, callers: 6,
  })
  for (const group of Object.keys(plan)) {
    const absent = completeFixture()
    delete absent.groups[group]
    assert.throws(() => verify(absent), /mutation groups/u)
    const repeated = completeFixture()
    repeated.groups[group].cases[0] = repeated.groups[group].cases[1]
    assert.throws(() => verify(repeated), /different cases/u)
    const fake = completeFixture()
    fake.groups[group].cases[0].actual = fake.groups[group].cases[0].expected = "irrelevant exception"
    assert.throws(() => verify(fake), /wrong detection/u)
    const missed = completeFixture()
    missed.groups[group].missed++
    assert.throws(() => verify(missed), /detected/u)
  }
  const swapped = completeFixture()
  swapped.groups.native.cases[0] = swapped.groups.sync.cases[0]
  assert.throws(() => verify(swapped), /different cases/u)
  const sampled = completeFixture()
  sampled.groups.sync.cases = sampled.groups.sync.cases.slice(0, 6)
  sampled.groups.sync.total = sampled.groups.sync.detected = 6
  assert.throws(() => verify(sampled), /detected/u)
})
