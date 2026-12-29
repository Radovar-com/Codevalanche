import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import {
  fetchCodevalancheAgentRunSteps as steps,
  fetchCodevalancheAgentSubagentTranscript as transcript,
  fetchCodevalancheAgentSubagentSummaries as summaries,
} from "../../lib/agent/codevalancheAgentRunStepsClient.ts"
import { sendSubagentControl } from "../../lib/agent/codevalancheSubagentControlClient.ts"
import { CODEVALANCHE_AGENT_SUBAGENT_TRANSCRIPT_LIMITS as limits } from "../../lib/agent/codevalancheAgentSubagentTranscripts.ts"
import { CODEVALANCHE_AGENT_RUN_ANSWER_MARK_CHARS, CODEVALANCHE_AGENT_RUN_STEPS_FORMAT, CODEVALANCHE_AGENT_RUN_STEP_LIMITS as stepsLimits } from "../../lib/agent/codevalancheAgentRunStepModel.ts"
import * as wire from "../../lib/generated/contracts/wire-constants/wire-constants.ts"

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8")
const runId = "r"
const snapshot = { format: "codevalanche.agent_run_steps.v1", runId, steps: [] }
const agent = { childId: "a", status: "working", format: "codevalanche.agent_subagent_transcript.v1" }
const answer = body => async () => Response.json({ ok: true, runId, ...body })

test("step snapshots must belong to the requested run, including the inner projection", async () => {
  for (const patch of [{ runId: "other" }, { steps: { ...snapshot, runId: "other" } }, { runId: null }, { steps: { ...snapshot, runId: 7 } },
    { steps: { ...snapshot, steps: [{}] } }, { error: "refused" }]) {
    assert.equal((await steps(runId, answer({ steps: snapshot, ...patch }))).ok, false)
  }
  assert.equal((await steps(runId, answer({ steps: snapshot }))).ok, true)
  assert.equal((await steps(runId, async () => Response.json({ ok: true, steps: snapshot }))).ok, true)
  assert.equal((await steps(runId, async () => new Response("{"))).ok, false)
  assert.deepEqual(await steps(runId, async () => Response.json({ error: "run_not_found" }, { status: 404 })),
    { ok: false, kind: "refused", error: "run_not_found" })
})

test("partial reads preserve unrelated steps and children without claiming completion", async () => {
  const valid = id => ({ id, kind: "command", status: "done" })
  const broken = { ...snapshot, settled: true, steps: [valid("a"), null, valid("b")] }
  const page = await steps(runId, answer({ steps: broken }))
  assert.equal(page.ok, false)
  assert.equal(page.partial.settled, false)
  assert.deepEqual(page.partial.steps.map(row => row.id), ["a", "b"])
  assert.equal((await steps(runId, answer({ steps: { ...broken, runId: "other" } }))).partial, undefined)
  const next = { ...agent, childId: "b" }
  const tail = { ...agent, childId: "c" }
  const children = await summaries(runId, answer({ subagents: [agent, null, next, tail, next] }))
  assert.equal(children.ok, false)
  assert.deepEqual(children.partial.map(child => child.childId), ["a", "c"])
})

test("one transcript cannot stand for another child", async () => {
  const valid = { transcript: agent }
  assert.equal((await transcript(runId, "a", answer(valid))).ok, true)
  assert.equal((await transcript(runId, "b", answer(valid))).ok, false)
  assert.equal((await transcript(runId, "a", answer({ ...valid, runId: "s" }))).ok, false)
  const id = "😀".repeat(100)
  assert.equal((await transcript(runId, id, answer({ transcript: { ...agent, childId: id } }))).ok, true)
  const never = async () => assert.fail("out-of-range child id was sent")
  for (const invalid of ["", " ", id + "x", "\ud800"]) assert.equal((await transcript(runId, invalid, never)).ok, false)
})

test("a broken list of agents never proves the absence of children", async () => {
  for (const subagents of [[{}], [agent, null], [agent, agent], null,
    Array.from({ length: 33 }, (_, i) => ({ ...agent, childId: String(i) }))]) {
    assert.equal((await summaries(runId, answer({ subagents }))).ok, false)
  }
  assert.deepEqual(await summaries(runId, answer({ subagents: [] })), { ok: true, subagents: [] })
  const subagents = Array.from({ length: 32 }, (_, i) => ({ ...agent, childId: String(i) }))
  assert.equal((await summaries(runId, answer({ subagents }))).subagents.length, 32)
  assert.equal((await summaries(runId, answer({ subagents, runId: "other" }))).ok, false)
})

test("controls refuse out-of-range scalars and identifiers before transport, status still decides delivery", async t => {
  const calls = []
  t.mock.method(globalThis, "fetch", async (path, init) => {
    calls.push([path, init.method, JSON.parse(init.body)])
    return Response.json({ ok: true }, { status: calls.length < 3 ? 200 : 409 })
  })
  const child = "😀".repeat(256)
  const stop = { action: "stop" }
  const msg = { action: "message", messageId: "a".repeat(200), message: "😀".repeat(100000) }
  for (const [id, body] of [["", stop], [child + "x", stop], [child, { ...msg, message: "" }],
    [child, { ...msg, message: msg.message + "x" }], [child, { ...msg, messageId: msg.messageId + "_" }],
    [child, { ...msg, messageId: "b/" }], [child, { ...msg, message: "\ud800" }]]) {
    assert.equal(await sendSubagentControl(runId, id, body), false)
  }
  assert.equal(calls.length, 0)
  assert.equal(await sendSubagentControl(runId, child, stop), true)
  assert.equal(await sendSubagentControl(runId, child, msg), true)
  assert.equal(await sendSubagentControl(runId, child, stop), false)
  assert.deepEqual(calls[1], ["/api/codevalanche-desktop/agent/runs/r/subagents", "POST", { childId: child, ...msg }])
})

test("23 native values reach their screen readers and are selected from the right Rust files", async () => {
  const native = read("desktop/native/rust/codevalanche-agent-runtime/src/steps/mod.rs")
  assert.match(native, /pub\(crate\) const LIMITS: Limits = Limits \{\s+steps: STEP_MAX_ROWS,/u)
  const manifest = JSON.parse(read("lib/generated/contracts/wire-constants/manifest.json"))
  const { readRustConstant } = await import("../../scripts/contracts/wire-constant-readers.mjs")
  const expected = [
    ["steps/mod", "STEP_MAX_ROWS", "STEP_MAX_ROWS", stepsLimits.steps],
    ["steps/mod", "STEP_OUTPUT_LINES", "STEP_OUTPUT_LINES", stepsLimits.outputLines],
    ["steps/mod", "STEP_LINE_CHARS", "STEP_LINE_CHARS", stepsLimits.lineChars],
    ["steps/mod", "STEP_LABEL_CHARS", "STEP_LABEL_CHARS", stepsLimits.labelChars],
    ["steps/mod", "STEP_SNAPSHOT_OUTPUT_CHARS", "STEP_SNAPSHOT_OUTPUT_CHARS", stepsLimits.snapshotOutputChars],
    ["steps/mod", "STEP_NARRATION_ITEMS", "STEP_NARRATION_ITEMS", stepsLimits.narrationItems],
    ["steps/mod", "STEP_NARRATION_CHARS", "STEP_NARRATION_CHARS", stepsLimits.narrationChars],
    ["steps/mod", "STEP_SNAPSHOT_NARRATION_CHARS", "STEP_SNAPSHOT_NARRATION_CHARS", stepsLimits.snapshotNarrationChars],
    ["steps/mod", "STEP_SUBAGENT_TEXT_CHARS", "STEP_SUBAGENT_TEXT_CHARS", stepsLimits.subagentTextChars],
    ["steps/mod", "STEP_REVIEW_RATIONALE_CHARS", "STEP_REVIEW_RATIONALE_CHARS", stepsLimits.reviewRationaleChars],
    ["steps/state", "FORMAT", "RUN_STEPS_FORMAT", CODEVALANCHE_AGENT_RUN_STEPS_FORMAT],
    ["steps/state", "ANSWER_MARK_CHARS", "RUN_ANSWER_MARK_CHARS", CODEVALANCHE_AGENT_RUN_ANSWER_MARK_CHARS],
    ["steps/transcripts", "FORMAT", "SUBAGENT_TRANSCRIPT_FORMAT", agent.format],
    ["steps/transcripts", "CHILDREN", "TRANSCRIPT_CHILDREN", limits.children],
    ...["label", "prompt", "report", "progress", "model"].map(field =>
      ["steps/transcripts", field.toUpperCase() + "_CHARS", "TRANSCRIPT_" + field.toUpperCase() + "_CHARS", limits[field + "Chars"]]),
    ["steps/route", "SUBAGENT_ID_UTF16", "SUBAGENT_ID_UTF16", 200],
    ["actors/subagent", "CHILD_ID_SCALARS", "CONTROL_CHILD_ID_SCALARS", 256],
    ["actors/subagent", "MESSAGE_SCALARS", "CONTROL_MESSAGE_SCALARS", 100000],
    ["actors/subagent", "MESSAGE_ID_BYTES", "CONTROL_MESSAGE_ID_BYTES", 200],
  ]
  for (const [file, name, key, value] of expected) {
    const owner = "desktop/native/rust/codevalanche-agent-runtime/src/" + file + ".rs"
    assert.equal(manifest.constants.find(row => row.ts === key)?.owner, owner + ":" + name)
    assert.equal(wire[key], value, key)
    assert.equal(readRustConstant(read(owner), name).value, value, key)
  }
})
