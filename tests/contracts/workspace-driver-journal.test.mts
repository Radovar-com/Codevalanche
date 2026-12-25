import { CODEVALANCHE_TEST_ISOLATED_ROOT } from "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import {
  readCodevalancheWorkspaceAgentLoopDriverObservation,
  removeCodevalancheWorkspaceAgentLoopDriverActiveMarker,
} from "../../lib/codevalanche/workspace/workspaceAgentLoopDriverLiveness.ts"
import {
  isTerminalCodevalancheWorkspaceAgentLoopDriverEvent,
  listCodevalancheWorkspaceAgentLoopActiveDriverRunIds,
  readContainedCodevalancheWorkspaceAgentLoopDriverRecords,
} from "../../lib/codevalanche/workspace/workspaceAgentLoopDriverPaths.ts"

// The native Projects readiness test consumes the same V2 metadata and V1 records.
test("a gap cannot certify completion, and retiring the marker preserves the journal", t => {
  const { metadata, progress, terminal } = JSON.parse(readFileSync(
    new URL("../fixtures/fn1-projects/driver-journal.json", import.meta.url), "utf8",
  ))
  t.mock.method(Date, "now", () => Date.parse(metadata.heartbeatAt))
  const workspaceRoot = mkdtempSync(join(realpathSync(CODEVALANCHE_TEST_ISOLATED_ROOT), "journal-"))
  const driverRunId = metadata.driverRunId
  const drivers = join(workspaceRoot, ".creator", "agent-loop-drivers")
  const rootDir = join(drivers, driverRunId)
  const marker = join(drivers, "active-runs", driverRunId)
  const journal = join(rootDir, "stream.jsonl")
  mkdirSync(rootDir, { recursive: true })
  mkdirSync(join(drivers, "active-runs"))
  writeFileSync(marker, "")
  writeFileSync(join(rootDir, "driver.json"), JSON.stringify(metadata))
  const observe = () => readCodevalancheWorkspaceAgentLoopDriverObservation({ rootDir })
  const read = () => readContainedCodevalancheWorkspaceAgentLoopDriverRecords({ workspaceRoot, driverRunId })
  assert.deepEqual(observe(), { metadata, liveness: "live" })
  assert.deepEqual(listCodevalancheWorkspaceAgentLoopActiveDriverRunIds(workspaceRoot), [driverRunId])
  assert.deepEqual(read(), { integrity: "valid", records: [] })

  const lines = (last: unknown) => JSON.stringify(progress) + "\n" + JSON.stringify(last) + "\n"
  writeFileSync(journal, lines({ ...terminal, seq: 3 }))
  assert.deepEqual(read(), { integrity: "corrupt", records: [] })
  assert.ok(existsSync(marker))

  writeFileSync(journal, lines(terminal))
  const result = read()
  assert.equal(result.integrity, "valid")
  assert.deepEqual(result.records, [progress, terminal])
  assert.deepEqual(result.records.map(row => isTerminalCodevalancheWorkspaceAgentLoopDriverEvent(row.event)), [false, true])
  removeCodevalancheWorkspaceAgentLoopDriverActiveMarker(rootDir)
  assert.equal(existsSync(marker), false)
  assert.deepEqual(listCodevalancheWorkspaceAgentLoopActiveDriverRunIds(workspaceRoot), [])
  assert.equal(readFileSync(journal, "utf8"), lines(terminal))
  assert.deepEqual(observe(), { metadata, liveness: "live" })
})
