// The row of one run in the history: the engine writes it for the list, the
// window writes it for the run it just followed. A person must read the same
// words in both, so both answer the cases of one file (`http_runs_history.rs`
// in Rust, this file here).
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentRuntimeContracts.ts"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()
const { sharedHistoryRunState } = await import("../_helpers/sharedRunStates.mts")
const { buildCodevalancheAgentStudioRunHistoryRow } = await import("../../lib/agent/codevalancheAgentStudioRunHistory.ts")

type Row = { item: Record<string, unknown> & { runId: string; status: string } }
type Shared = {
  cases: { name: string; events: CodevalancheAgentEvent[]; history: Row[] }[]
}
const shared = JSON.parse(readFileSync(
  new URL("../fixtures/fn3-agent-runtime/runs-history-extra-node.json", import.meta.url), "utf8")) as Shared
const plain = (value: unknown) => JSON.parse(JSON.stringify(value))

// The window never lets its own reading of a diff change the engine's lifecycle
// (`projectStudioStatus`): an open run keeps "running" while its changes wait.
const heldByLifecycle = new Set(["external_diff_ready", "external_diff_decided", "running_external_agent"])

for (const { name, events, history } of shared.cases) {
  test(`one history row, one reading: ${name}`, () => {
    for (const expected of history) {
      const own = events.filter(event => event.runId === expected.item.runId)
      const state = sharedHistoryRunState(name, expected.item.runId)
      const closed = own.some(event => event.kind === "run.cancel.requested"
        && (event.payload as { reason?: string }).reason === "stopped_when_codevalanche_closed")
      // The engine sends this with the state; the window does not read it from the journal.
      const row = plain(buildCodevalancheAgentStudioRunHistoryRow(own,
        closed ? { ...state, stopBoundary: { phase: "cancelled", whenClosed: true } } : state)) as Row
      if (row.item.status === expected.item.status) assert.deepEqual(row, expected)
      else {
        assert.ok(heldByLifecycle.has(expected.item.status), `${row.item.status} for ${expected.item.status}`)
        const words = state.status === "finished" ? { summary: row.item.summary } : {}
        assert.deepEqual(row, { ...expected, item: { ...expected.item, status: row.item.status, ...words } })
      }
    }
  })
}
