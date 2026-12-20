/**
 * Astra's Linux audit of 1.1.85.3 (17 Dec 2026, finding 3): while Codex was
 * waiting for the person to approve a new file, the folded steps header read
 * "Created 1 file and asked for approval once" -- and the file was not on disk.
 * The header counted the file change by what it WOULD do, whatever its state.
 *
 * A file change says it was made only once the harness reported it done:
 * while it waits (or was still open when the run ended) it "wants to change"
 * the file; declined or failed, it "didn't change" it. Same rule for Codex
 * (`fileChange` item) and Claude Code (`Write`/`Edit` tool_use, result after
 * the permission prompt): the summary layer is the same on Windows and Linux.
 *
 * The steps come out of the REAL fold, from the REAL Codex producer and
 * Claude Code's own stream-json frames; the words from the REAL English and
 * Romanian bundles.
 */
import assert from "node:assert/strict"
import test, { mock } from "node:test"

import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

const { loadCodevalancheLocaleBundle } = await import("../../lib/localization/codevalancheLocaleBundleRegistry.ts")
const { createCodevalancheTranslator } = await import("../../lib/localization/codevalancheLocaleMessages.ts")
await loadCodevalancheLocaleBundle("ro")
const english = createCodevalancheTranslator("en")
const romanian = createCodevalancheTranslator("ro")
type Translator = typeof english
let reader: Translator = english

const realLocalization = await import("../../lib/localization/codevalancheStudioLocalization.ts")
mock.module(new URL("../../lib/localization/codevalancheStudioLocalization.ts", import.meta.url).href, {
  namedExports: {
    ...realLocalization,
    translateCodevalancheStudio: (key: string, values?: Readonly<Record<string, string | number>>) => reader.t(key as never, values as never),
    readCodevalancheStudioFormattingLocale: () => reader.formattingLocale,
  },
})

const { formatCodevalancheAgentRunStepsSummary } = await import("../../app/studio/_components/codevalancheAgentRunStepsSummary.ts")
const { describeCodevalancheAgentTurnActivityGroup } = await import("../../app/studio/_components/codevalancheAgentTurnActivityModel.ts")
const { createCodevalancheAgentRunStepFold } = await import("../../lib/agent/codevalancheAgentRunSteps.ts")
const { projectCodevalancheHarnessSemanticEvent } = await import("../../lib/desktop/codevalancheDesktopHarnessSemanticEvent.ts")
type CodevalancheAgentEvent = import("../../lib/agent/codevalancheAgentPlatformKernel.ts").CodevalancheAgentEvent

const ROOT = "/home/proba/proiect-test"

function journal() {
  let seq = 0
  const fold = createCodevalancheAgentRunStepFold()
  const push = (kind: CodevalancheAgentEvent["kind"], payload: unknown) => {
    seq += 1
    fold.accept({ v: 1, runId: "run_astra", seq, ts: new Date(Date.parse("2026-12-17T19:00:28.000Z") + seq * 1000).toISOString(), kind, payloadV: 1, payload } as CodevalancheAgentEvent)
  }
  const line = (content: unknown) => push("evidence.added", {
    toolCallId: "tc_external", capabilityId: "external_agent.run", providerId: "external-agent", kind: "stream_json", content: JSON.stringify(content),
  })
  const codex = (method: string, params: Record<string, unknown>) =>
    line(projectCodevalancheHarnessSemanticEvent({ harnessId: "codex", raw: { type: method, ...params } }))
  push("run.started", { actor: { id: "u", kind: "local_user" }, workspace: { id: "w1", rootRef: `local:${ROOT}` } })
  return { fold, push, line, codex, steps: () => fold.snapshot().steps }
}

const newFile = (status: string) => ({
  type: "fileChange", id: "call_add", status,
  changes: [{ path: `${ROOT}/astra-1729.txt`, kind: { type: "add" }, diff: "ASTRA-1729\n" }],
})
const askWrite = (push: ReturnType<typeof journal>["push"]) => push("approval.requested", {
  approvalId: "ap_w", scope: "fs.write", grant: "ask", boundary: "workspace", nativeRequest: { harnessId: "codex", method: "item/fileChange/requestApproval" },
})

function say(translator: Translator, run: () => string): string {
  const previous = reader
  reader = translator
  try { return run() } finally { reader = previous }
}
const summary = (steps: Parameters<typeof formatCodevalancheAgentRunStepsSummary>[0], translator: Translator = english) =>
  say(translator, () => formatCodevalancheAgentRunStepsSummary(steps, translator.formattingLocale))
const row = (steps: Parameters<typeof describeCodevalancheAgentTurnActivityGroup>[0], translator: Translator = english) =>
  say(translator, () => describeCodevalancheAgentTurnActivityGroup(steps))

test("Codex: a new file waiting for approval is not 'Created'; it is once Codex reports the change completed", () => {
  const run = journal()
  run.codex("item/started", { item: newFile("inProgress"), threadId: "t", turnId: "u" })
  askWrite(run.push)
  const waiting = run.steps()
  assert.deepEqual(waiting.map((step) => [step.kind, step.status]), [["file_edit", "running"], ["approval", "running"]])
  assert.equal(waiting[0]!.fileAction, "create")
  assert.equal(summary(waiting), "Wants to change 1 file and asked for approval once", "the audit's screenshot read 'Created 1 file and asked for approval once'")
  assert.equal(summary(waiting, romanian), "Vrea să modifice 1 fișier și a cerut aprobare o dată")
  assert.equal(row(waiting.filter((step) => step.kind === "file_edit")), "Wants to change astra-1729.txt")

  run.push("approval.granted", { approvalId: "ap_w", scope: "fs.write", grant: "once", boundary: "workspace" })
  run.codex("item/completed", { item: newFile("completed"), threadId: "t", turnId: "u" })
  const applied = run.steps()
  assert.equal(summary(applied), "Created 1 file and asked for approval once")
  assert.equal(row(applied.filter((step) => step.kind === "file_edit")), "Created astra-1729.txt")
})

test("Codex: a declined new file says it was not changed, never 'Created'", () => {
  const run = journal()
  run.codex("item/started", { item: newFile("inProgress"), threadId: "t", turnId: "u" })
  askWrite(run.push)
  run.push("approval.rejected", { approvalId: "ap_w", scope: "fs.write", grant: "ask", boundary: "workspace" })
  run.codex("item/completed", { item: newFile("declined"), threadId: "t", turnId: "u" })
  const declined = run.steps()
  assert.equal(summary(declined), "Didn't change 1 file and asked for approval once")
  assert.equal(summary(declined, romanian), "Nu a modificat 1 fișier și a cerut aprobare o dată")
  assert.equal(row(declined.filter((step) => step.kind === "file_edit")), "Didn't change astra-1729.txt")
})

test("a file change still waiting when the run is stopped is not counted as made", () => {
  const run = journal()
  run.codex("item/started", { item: newFile("inProgress"), threadId: "t", turnId: "u" })
  askWrite(run.push)
  run.push("run.cancelled", { reason: "user" })
  const stopped = run.steps()
  assert.equal(stopped[0]!.status, "stopped")
  assert.doesNotMatch(summary(stopped), /Created/u)
  assert.equal(summary(stopped), "Wants to change 1 file and asked for approval once")
})

test("Claude Code: a Write waiting for permission is not 'edited'; its result makes it 'Created'", () => {
  const run = journal()
  run.line({ type: "assistant", message: { id: "msg_w", content: [{ type: "tool_use", id: "tu_w", name: "Write", input: { file_path: `${ROOT}/astra-1729.txt`, content: "ASTRA-1729\n" } }] }, parent_tool_use_id: null })
  const waiting = run.steps()
  assert.equal(waiting[0]!.status, "running")
  assert.equal(summary(waiting), "Wants to change 1 file")
  run.line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu_w", content: `File created successfully at: ${ROOT}/astra-1729.txt` }] }, parent_tool_use_id: null })
  assert.equal(summary(run.steps()), "Created 1 file")
})

test("finished changes keep their words: edited, created and deleted files, in the order they happened", () => {
  const run = journal()
  run.codex("item/completed", { item: { type: "fileChange", id: "e", status: "completed", changes: [{ path: `${ROOT}/a.ts`, kind: { type: "update", move_path: null }, diff: "@@\n-a\n+b\n" }] }, threadId: "t", turnId: "u" })
  run.codex("item/completed", { item: newFile("completed"), threadId: "t", turnId: "u" })
  assert.equal(summary(run.steps()), "Edited 1 file and created 1 file")
})
