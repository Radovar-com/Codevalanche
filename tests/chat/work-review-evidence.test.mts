import assert from "node:assert/strict"
import test from "node:test"
import type { TurnProof } from "../../app/studio/_components/agentTurnJournalClient.ts"
import { appendWorkRequest, reviewCommands, workChecks } from "../../app/studio/_components/workChecks.ts"
import { checkVersion } from "../../app/studio/_components/workProof.ts"
import {
  CODEVALANCHE_AGENT_RUN_STEPS_FORMAT,
  type CodevalancheAgentRunStep,
  type CodevalancheAgentRunStepsSnapshot,
} from "../../lib/agent/codevalancheAgentRunStepModel.ts"

const proof: TurnProof = { current: true, createdAtMs: 100, modifiedMs: 120, updatedAtMs: 300, removed: [], disabled: [] }
const command: CodevalancheAgentRunStep = {
  id: "check", kind: "command", label: "node --test example.test.mjs", status: "done",
  startedAt: new Date(200).toISOString(), exitCode: 0, output: null, outputHidden: false,
  durationMs: 5, fileAction: null, toolName: null,
}
function run(...steps: CodevalancheAgentRunStep[]): CodevalancheAgentRunStepsSnapshot {
  return {
    format: CODEVALANCHE_AGENT_RUN_STEPS_FORMAT, runId: "turn", settled: true,
    steps, totalStepCount: steps.length, omittedStepCount: 0, narration: [], omittedNarrationCount: 0,
  }
}

test("review uses the original step position and rejects changes after the selected command", () => {
  const edit = { ...command, id: "edit", kind: "file_edit" } as const
  const read = { ...command, id: "read", kind: "file_read" } as const
  const snapshot = run(edit, command, read)
  const selected = reviewCommands("turn", snapshot)?.at(-1)
  assert.ok(selected)
  assert.equal(selected.position, 1)
  const started = Date.parse(selected.step.startedAt!)
  assert.equal(checkVersion(snapshot, proof, selected.position, started), "current")
  assert.equal(checkVersion(run(command, edit), proof, 0, started), "changed")
  for (const kind of ["command", "tool", "subagent", "computer_use"] as const) {
    assert.equal(checkVersion(run(command, { ...command, id: "later", kind }), proof, 0, started), "unconfirmed", kind)
  }
})

test("only checks started within the recorded turn and after the last edit match the version", () => {
  const version = (started: number, patch: Partial<TurnProof> = {}) =>
    checkVersion(run(command), { ...proof, ...patch }, 0, started)
  assert.equal(version(200, { current: false }), "changed")
  assert.equal(version(200, { current: null }), "unconfirmed")
  assert.equal(version(200, { modifiedMs: null }), "unconfirmed")
  assert.equal(version(200, { modifiedMs: 200 }), "changed")
  assert.equal(version(200, { modifiedMs: 201 }), "changed")
  assert.equal(version(99, { modifiedMs: 90 }), "unconfirmed")
  assert.equal(version(100, { modifiedMs: 90 }), "current")
  assert.equal(version(300), "current")
  assert.equal(version(301), "unconfirmed")
  assert.equal(version(Number.NaN), "unconfirmed")
})

test("a move preserves review evidence while focused, missing or disabled checks invalidate it", () => {
  const location = { name: "example", path: "after.test.mjs", line: 12 }
  const moved = { ...location, kind: "moved", fromPath: "before.test.mjs", fromLine: 3 } as const
  const version = (patch: Partial<TurnProof>) => checkVersion(run(command), { ...proof, ...patch }, 0, 200)
  assert.equal(version({ details: [moved], omitted: 0 }), "current")
  assert.equal(version({ details: [moved], omitted: 1 }), "unconfirmed")
  assert.equal(version({ removed: [location.path] }), "unconfirmed")
  assert.equal(version({ disabled: [location.path] }), "unconfirmed")
  for (const kind of ["focused", "removed", "disabled"] as const) {
    assert.equal(version({ details: [moved, { ...location, kind }] }), "unconfirmed", kind)
  }
})

test("a reviewed command and an incomplete step history cannot establish a clean result", () => {
  const snapshot = run({ ...command, review: { reviewer: "codex_auto_review", status: "denied", rationale: null } })
  assert.deepEqual(workChecks("turn", snapshot), { incomplete: false, checks: [{ runner: "node --test", outcome: "inconclusive" }] })
  assert.equal(workChecks("turn", { ...run(command), totalStepCount: 2 })?.incomplete, true)
})

test("project requests preserve existing drafts, avoid duplicates and leave unavailable editors alone", () => {
  const request = "Check this change"
  const draft = "Keep this draft"
  const expected = draft + "\n\n" + request
  const editor = { value: draft, isConnected: true, disabled: false, readOnly: false, maxLength: expected.length }
  const changes: string[] = []
  const append = (patch: Partial<typeof editor>) =>
    appendWorkRequest({ ...editor, ...patch } as HTMLTextAreaElement, value => changes.push(value), request)
  assert.equal(append({}), true)
  assert.equal(append({ value: expected, maxLength: -1 }), true)
  for (const patch of [{ isConnected: false }, { disabled: true }, { readOnly: true }, { maxLength: expected.length - 1 }]) {
    assert.equal(append(patch), false)
  }
  assert.deepEqual(changes, [expected])
})
