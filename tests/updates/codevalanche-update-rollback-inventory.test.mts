// P31 T3 (execuție 36): the inventory of declared update / return combinations is complete and every
// check it names still exists, so a combination cannot silently lose its verification.
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import { CODEVALANCHE_UPDATE_ROLLBACK_INVENTORY as INVENTORY } from "../../scripts/codevalanche-update-rollback-inventory.mjs"
import { CODEVALANCHE_ROLLBACK_SCENARIOS } from "../../scripts/codevalanche-tauri-install-rollback-scenarios.mjs"

const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8").replace(/\r\n/gu, "\n")

test("the combinations the owner declared are all in the inventory", () => {
  const ids = INVENTORY.map((entry) => entry.id)
  for (const id of ["update-success", "new-fails-to-start", "guest-after-update", "account-after-update", "update-interrupted", "double-update"]) {
    assert.ok(ids.includes(id), `missing combination ${id}`)
  }
  assert.equal(new Set(ids).size, ids.length)
})

test("every combination has a check in the mandatory gate and says what happens to the data", () => {
  for (const entry of INVENTORY) {
    assert.ok(entry.data, `${entry.id}: what happens to the data`)
    assert.ok(entry.checks.some((check) => check.kind === "gate"), `${entry.id}: no check runs in the mandatory gate`)
  }
})

test("every named check still exists in its file", () => {
  const missing = []
  for (const entry of INVENTORY) for (const check of entry.checks) {
    if (!existsSync(path.join(process.cwd(), check.file)) || !read(check.file).includes(check.match)) missing.push(`${entry.id}: ${check.file} :: ${check.match}`)
  }
  assert.deepEqual(missing, [])
})

test("every rehearsal scenario of the real installers is placed in a combination", () => {
  const named = INVENTORY.flatMap((entry) => entry.checks.map((check) => check.match)).join("\n")
  const unplaced = Object.keys(CODEVALANCHE_ROLLBACK_SCENARIOS).filter((id) => !named.includes(`${id}: {`))
  // F1, F2, F4, F5 and C2 are the same "update interrupted" combination as F3 / C1 at other fault points.
  assert.deepEqual(unplaced.filter((id) => !["F1", "F2", "F4", "F5", "C2"].includes(id)), [])
})
