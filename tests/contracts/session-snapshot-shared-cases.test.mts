import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import { normalizeCodevalancheSessionSnapshot } from "../../lib/codevalanche/recovery/sessionSnapshotContract.ts"

// The screen checks what it saves and the engine checks what it finds on disk.
// Rust answers the same cases in codevalanche-projects/tests/session_snapshot_shared_cases.rs.
const cases = JSON.parse(
  readFileSync(new URL("../fixtures/contracts/session-snapshot-shared-cases.json", import.meta.url), "utf8"),
) as { name: string; snapshot: unknown; expected: unknown }[]

for (const { name, snapshot, expected } of cases) {
  test(`session snapshot: ${name}`, () => {
    assert.deepEqual(normalizeCodevalancheSessionSnapshot(snapshot), expected)
  })
}
