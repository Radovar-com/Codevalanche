/**
 * 13 Oct 2026 (lane A; owner, from the 0.2.9312 vs Codex comparison: #22 "we
 * are not like Codex", #24 the subagent at its real place, #30 the question,
 * its options and the answer kept in the finished turn).
 *
 * The steps fold now says where the answer's words sat between the steps
 * (`answerMarks`) and keeps a question's options and answer; the activity
 * model lays a turn out in the order it happened -- words, "Ran 3 commands",
 * words -- without inventing or dropping a step or a character. Everything
 * runs the REAL fold, wire parser and model, for an English reader.
 */
import assert from "node:assert/strict"
import test, { mock } from "node:test"

import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

const { createCodevalancheTranslator } = await import("../../lib/localization/codevalancheLocaleMessages.ts")
const english = createCodevalancheTranslator("en")
const realLocalization = await import("../../lib/localization/codevalancheStudioLocalization.ts")
mock.module(new URL("../../lib/localization/codevalancheStudioLocalization.ts", import.meta.url).href, {
  namedExports: {
    ...realLocalization,
    translateCodevalancheStudio: (key: string, values?: Readonly<Record<string, string | number>>) => english.t(key as never, values as never),
    readCodevalancheStudioFormattingLocale: () => english.formattingLocale,
  },
})

const { foldCodevalancheAgentRunSteps, parseCodevalancheAgentRunStepsSnapshot } = await import("../../lib/agent/codevalancheAgentRunSteps.ts")
const {
  buildCodevalancheAgentTurnActivityTimeline,
  describeCodevalancheAgentTurnActivityGroup,
  hasCodevalancheAgentTurnActivity,
} = await import("../../app/studio/_components/codevalancheAgentTurnActivityModel.ts")
const { buildResponseGalleryClaudeToolRunEvents, RESPONSE_GALLERY_TOOL_RUN_ANSWER, RESPONSE_GALLERY_TOOL_RUN_NARRATION } = await import("../_fixtures/response-gallery/responseGalleryToolRun.ts")
type CodevalancheAgentEvent = import("../../lib/agent/codevalancheAgentPlatformKernel.ts").CodevalancheAgentEvent
type Snapshot = import("../../lib/agent/codevalancheAgentRunSteps.ts").CodevalancheAgentRunStepsSnapshot
type Item = import("../../app/studio/_components/codevalancheAgentTurnActivityModel.ts").CodevalancheAgentTurnActivityItem

const PROJECT = "C:\\Users\\me\\projects\\shop"

function journal(runId: string) {
  let seq = 0
  const events: CodevalancheAgentEvent[] = []
  const push = (kind: CodevalancheAgentEvent["kind"], payload: unknown) => {
    seq += 1
    events.push({ v: 1, runId, seq, ts: new Date(Date.parse("2026-10-13T08:00:00.000Z") + seq * 1000).toISOString(), kind, payloadV: 1, payload } as CodevalancheAgentEvent)
  }
  const line = (frame: Record<string, unknown>) => push("evidence.added", {
    toolCallId: "tc", capabilityId: "external_agent.run", providerId: "external-agent", kind: "stream_json", content: JSON.stringify(frame),
  })
  const text = (id: string, words: string) => line({ type: "assistant", message: { id, content: [{ type: "text", text: words }] }, parent_tool_use_id: null })
  const toolUse = (id: string, name: string, input: Record<string, unknown>) =>
    line({ type: "assistant", message: { id: `msg_${id}`, content: [{ type: "tool_use", id, name, input }] }, parent_tool_use_id: null })
  const toolResult = (id: string, content: string, isError = false) =>
    line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] }, parent_tool_use_id: null })
  push("run.started", { actor: { id: "u", kind: "local_user" }, workspace: { id: "w1", rootRef: `local:${PROJECT}` } })
  return { events, push, line, text, toolUse, toolResult }
}

const M1 = "I will read the configuration first."
const M2 = "The test failed because the port is fixed. Fixing it now."
const ANSWER = "Done: the port comes from the environment, with 3000 as the default.\n\n- all 12 tests pass."

/** A Claude Code turn whose kept answer holds every message (F1): words, Read, words, three Bash, answer. */
function claudeTurnKeepingEveryMessage() {
  const run = journal("run_f1")
  run.text("msg_1", M1)
  run.toolUse("toolu_read", "Read", { file_path: `${PROJECT}\\src\\config.ts` })
  run.toolResult("toolu_read", "export const config = { port: 3000 }")
  run.text("msg_2", M2)
  run.toolUse("toolu_bash_1", "Bash", { command: "npm test -- config" })
  run.toolResult("toolu_bash_1", "Exit code 1\nFAIL", true)
  run.toolUse("toolu_bash_2", "Bash", { command: "npm run lint" })
  run.toolResult("toolu_bash_2", "ok")
  run.toolUse("toolu_bash_3", "Bash", { command: "npm test" })
  run.toolResult("toolu_bash_3", "12 passed")
  run.text("msg_3", ANSWER)
  run.line({ type: "result", subtype: "success", is_error: false, result: ANSWER, session_id: "s" })
  const kept = [M1, M2, ANSWER].join("\n\n")
  run.push("tool.resolved", { toolCallId: "tc", capabilityId: "external_agent.run", providerId: "external-agent", output: { assistantMessage: kept } })
  run.push("run.finished", { status: "finished" })
  return { events: run.events, body: kept }
}

function describeItems(items: readonly Item[]): string[] {
  return items.map((item) => item.type === "text"
    ? `text:${item.text.trim().slice(0, 24)}`
    : item.type === "narration"
      ? `${item.narration.kind}:${item.narration.text.slice(0, 24)}`
      : `${item.family}[${item.steps.map((step) => step.status).join(",")}]`)
}

test("the fold marks where each message the answer holds sat, and the marks survive the wire", () => {
  const { events } = claudeTurnKeepingEveryMessage()
  const snapshot = foldCodevalancheAgentRunSteps(events, { workspaceRoot: PROJECT })
  assert.deepEqual(snapshot.narration.filter((item) => item.kind === "message"), [], "the answer holds every message: none is narrated twice")
  const marks = snapshot.answerMarks ?? []
  assert.equal(marks.length, 3)
  assert.deepEqual(marks.map((mark) => mark.beforeStepId), ["claude:toolu_read", "claude:toolu_bash_1", null])
  assert.equal(marks[0]!.head, M1)
  assert.ok(marks[2]!.head.length <= 80 && ANSWER.startsWith(marks[2]!.head), "the first words only, never the whole message")
  assert.ok(ANSWER.endsWith(marks[2]!.tail))
  const parsed = parseCodevalancheAgentRunStepsSnapshot(JSON.parse(JSON.stringify(snapshot)))
  assert.deepEqual(parsed?.answerMarks, marks)
})

test("a finished turn reads in order: words, the read, words, the three commands in one row, the answer -- every character once", () => {
  const { events, body } = claudeTurnKeepingEveryMessage()
  const snapshot = foldCodevalancheAgentRunSteps(events, { workspaceRoot: PROJECT })
  const timeline = buildCodevalancheAgentTurnActivityTimeline({ snapshot, body })
  assert.deepEqual(describeItems(timeline.items), [
    "text:I will read the configur",
    "explore[done]",
    "text:The test failed because ",
    "command[failed,done,done]",
    "text:Done: the port comes fro",
  ])
  const pieces = timeline.items.filter((item) => item.type === "text")
  assert.equal(pieces.map((piece) => piece.text).join(""), body, "the pieces are cuts of the answer, nothing rewritten or lost")
  for (const piece of pieces) assert.equal(body.slice(piece.start, piece.start + piece.text.length), piece.text)
  const groups = timeline.items.filter((item) => item.type === "group")
  assert.equal(describeCodevalancheAgentTurnActivityGroup(groups[0]!.steps), "Read src/config.ts")
  assert.equal(describeCodevalancheAgentTurnActivityGroup(groups[1]!.steps), "Ran 3 commands")
  assert.equal(hasCodevalancheAgentTurnActivity(timeline), true)
})

test("an answer whose words cannot all be found keeps them: an unplaced message stays with the piece before it", () => {
  const { events, body } = claudeTurnKeepingEveryMessage()
  const snapshot = foldCodevalancheAgentRunSteps(events, { workspaceRoot: PROJECT })
  // The second message was reworded in the stored answer (a localized receipt, say).
  const reworded = body.replace("The test failed because the port is fixed.", "A test failed.")
  const timeline = buildCodevalancheAgentTurnActivityTimeline({ snapshot, body: reworded })
  const pieces = timeline.items.filter((item) => item.type === "text")
  assert.equal(pieces.map((piece) => piece.text).join(""), reworded)
  assert.deepEqual(describeItems(timeline.items), [
    "text:I will read the configur",
    "explore[done]",
    "command[failed,done,done]",
    "text:Done: the port comes fro",
  ])
  assert.ok(pieces[0]!.text.includes("A test failed."), "its words are not hidden")
  // Whitespace is no difference: a CRLF answer is cut at the same words, and every character stays.
  const crlf = body.replace(/\n/gu, "\r\n")
  const crlfPieces = buildCodevalancheAgentTurnActivityTimeline({ snapshot, body: crlf }).items.filter((item) => item.type === "text")
  assert.equal(crlfPieces.length, 3)
  assert.equal(crlfPieces.map((piece) => piece.text).join(""), crlf)
})

test("the gallery's Claude Code turn (answer = last message): its earlier words are rows, the subagent is a row where it ran, the answer ends it", () => {
  const events = buildResponseGalleryClaudeToolRunEvents({ root: PROJECT, endedAtMs: Date.parse("2026-10-13T09:00:00.000Z") })
  const snapshot = foldCodevalancheAgentRunSteps(events, { workspaceRoot: PROJECT })
  const timeline = buildCodevalancheAgentTurnActivityTimeline({ snapshot, body: RESPONSE_GALLERY_TOOL_RUN_ANSWER })
  assert.deepEqual(describeItems(timeline.items), [
    `message:${RESPONSE_GALLERY_TOOL_RUN_NARRATION[0]!.slice(0, 24)}`,
    "explore[done]",
    "command[failed]",
    `message:${RESPONSE_GALLERY_TOOL_RUN_NARRATION[1]!.slice(0, 24)}`,
    "subagent[done]",
    "edit[done]",
    "command[done]",
    `text:${RESPONSE_GALLERY_TOOL_RUN_ANSWER.slice(0, 24)}`,
  ])
  const groups = timeline.items.filter((item) => item.type === "group")
  assert.equal(describeCodevalancheAgentTurnActivityGroup(groups[1]!.steps), "Rulează testele de configurare", "a lone step reads the harness's own description, never the raw command")
  assert.equal(describeCodevalancheAgentTurnActivityGroup(groups[3]!.steps), "Edited src/config.ts")
  const stepCount = groups.reduce((total, group) => total + (group.type === "group" ? group.steps.length : 0), 0)
  assert.equal(stepCount, snapshot.steps.length, "every step is in exactly one row")
})

test("a running turn: the answer entry holds the words so far; each sits before the steps that followed it, and new words come last", () => {
  const run = journal("run_live")
  run.text("msg_1", M1)
  run.toolUse("toolu_read", "Read", { file_path: `${PROJECT}\\src\\config.ts` })
  run.toolResult("toolu_read", "export const config = {}")
  run.toolUse("toolu_bash_1", "Bash", { command: "npm test" })
  const snapshot = foldCodevalancheAgentRunSteps(run.events, { workspaceRoot: PROJECT })
  assert.equal(snapshot.settled, false)
  // The stream has also started the next message, which no event has closed yet.
  const body = `${M1}\n\nRunning the tests`
  const timeline = buildCodevalancheAgentTurnActivityTimeline({ snapshot, body })
  const described = describeItems(timeline.items)
  assert.equal(described[0], "text:I will read the configur")
  assert.ok(described.includes("explore[done]") && described.includes("command[running]"))
  assert.ok(!described.some((entry) => entry.startsWith("message:")), "a running turn's words are the answer's, not rows")
  const pieces = timeline.items.filter((item) => item.type === "text")
  assert.equal(pieces.map((piece) => piece.text).join(""), body)
})

test("the history fold maps late selections to labels in question order before the wire", () => {
  const cases = [
    { count: 12, selected: [12], expected: ["Choice 12"] },
    { count: 13, selected: [13], expected: ["Choice 13"] },
    { count: 20, selected: [20], expected: ["Choice 20"] },
    { count: 20, selected: [20, 1, 13], expected: ["Choice 1", "Choice 13", "Choice 20"] },
    {
      count: 20, selected: Array.from({ length: 20 }, (_, i) => 20 - i), freeText: "Other",
      expected: [...Array.from({ length: 20 }, (_, i) => `Choice ${i + 1}`), "Other"],
    },
  ]
  for (const { count, selected, freeText, expected } of cases) {
    const run = journal("run_choices")
    const labels = Array.from({ length: count }, (_, i) => `Choice ${i + 1}`)
    const options = labels.map((label, i) => ({ id: `o${i + 1}`, label }))
    const request = { requestId: "ask", toolCallId: "tc", providerId: "external-agent" }
    run.push("user_question.requested", {
      ...request, expiresAt: "2026-10-13T09:00:00.000Z",
      questions: [{ id: "q", prompt: "Which?", multiSelect: selected.length > 1, allowOther: true, options }],
    })
    run.push("user_question.answered", {
      ...request, answers: { q: { selectedOptionIds: selected.map((n) => `o${n}`), ...(freeText ? { freeText } : {}) } },
    })
    run.push("run.finished", { status: "finished" })
    const snapshot = foldCodevalancheAgentRunSteps(run.events, { workspaceRoot: PROJECT })
    assert.deepEqual(snapshot.steps.map(({ kind, status, questions }) => [kind, status, questions]), [
      ["question", "done", [{ prompt: "Which?", options: labels, answer: expected }]],
    ])
    const parsed = parseCodevalancheAgentRunStepsSnapshot(JSON.parse(JSON.stringify(snapshot)))
    assert.deepEqual(parsed?.steps[0]?.questions, snapshot.steps[0]?.questions)
  }
})

test("the steps wire retains every allowed label and a single free-text slot independently of the fold", () => {
  const labels = Array.from({ length: 20 }, (_, i) => `Choice ${i + 1}`)
  const parts = [...labels, "Other"]
  const read = (options: string[], answer: string[] | null) => parseCodevalancheAgentRunStepsSnapshot({
    format: "codevalanche.agent_run_steps.v1", runId: "run_choices",
    steps: [{ id: "question:ask", kind: "question", status: answer ? "done" : "failed",
      questions: [{ prompt: "Which?", options, answer }] }],
  })?.steps[0]?.questions
  const expected = [{ prompt: "Which?", options: labels, answer: parts }]
  assert.deepEqual(read(labels, parts), expected)
  assert.deepEqual(read([...labels, "Overflow"], [...parts, "Overflow"]), expected)
  assert.deepEqual(read(labels, ["Choice 20"]), [{ prompt: "Which?", options: labels, answer: ["Choice 20"] }])
  assert.deepEqual(read(labels, null), [{ prompt: "Which?", options: labels, answer: null }])
})

test("a malformed historical request cannot extend the option list or create an answer", () => {
  const run = journal("run_oversized")
  const labels = Array.from({ length: 20 }, (_, i) => `Choice ${i + 1}`)
  const options = [...labels, "Overflow"].map((label, i) => ({ id: `o${i + 1}`, label }))
  run.push("user_question.requested", {
    requestId: "ask", toolCallId: "tc", providerId: "external-agent", expiresAt: "2026-10-13T09:00:00.000Z",
    questions: [{ id: "q", prompt: "Which?", multiSelect: false, allowOther: true, options }],
  })
  const snapshot = foldCodevalancheAgentRunSteps(run.events, { workspaceRoot: PROJECT })
  assert.deepEqual(snapshot.steps[0]?.questions, [{ prompt: "Which?", options: labels, answer: null }])
})

test("a question keeps what it asked, its options and the answer -- or that it was not answered -- across the wire", () => {
  const run = journal("run_question")
  const question = (requestId: string, prompt: string) => run.push("user_question.requested", {
    requestId, toolCallId: "tc", providerId: "external-agent", expiresAt: "2026-10-13T09:00:00.000Z",
    questions: [{ id: "q", header: "DB", prompt, multiSelect: false, allowOther: true, options: [
      { id: "pg", label: "Postgres" }, { id: "sqlite", label: "SQLite" }, { id: "mysql", label: "MySQL" },
    ] }],
  })
  question("r1", "Which database should we use?")
  run.push("user_question.answered", { requestId: "r1", toolCallId: "tc", providerId: "external-agent", answers: { q: { selectedOptionIds: ["pg"] } } })
  question("r2", "Keep the old table?")
  run.push("user_question.answered", { requestId: "r2", toolCallId: "tc", providerId: "external-agent", answers: { q: { freeText: "Only for a week" } } })
  question("r3", "Deploy now?")
  run.push("user_question.cancelled", { requestId: "r3", toolCallId: "tc", providerId: "external-agent", reason: "turn_ended" })
  run.push("run.finished", { status: "finished" })
  const snapshot = foldCodevalancheAgentRunSteps(run.events, { workspaceRoot: PROJECT })
  const parsed = parseCodevalancheAgentRunStepsSnapshot(JSON.parse(JSON.stringify(snapshot))) as Snapshot
  assert.deepEqual(parsed.steps.map((step) => [step.kind, step.status, step.questions]), [
    ["question", "done", [{ prompt: "Which database should we use?", options: ["Postgres", "SQLite", "MySQL"], answer: ["Postgres"] }]],
    ["question", "done", [{ prompt: "Keep the old table?", options: ["Postgres", "SQLite", "MySQL"], answer: ["Only for a week"] }]],
    ["question", "failed", [{ prompt: "Deploy now?", options: ["Postgres", "SQLite", "MySQL"], answer: null }]],
  ])
  const timeline = buildCodevalancheAgentTurnActivityTimeline({ snapshot: parsed, body: "Using Postgres." })
  assert.deepEqual(describeItems(timeline.items), ["question[done]", "question[done]", "question[failed]", "text:Using Postgres."], "a question is always a row of its own")
})
