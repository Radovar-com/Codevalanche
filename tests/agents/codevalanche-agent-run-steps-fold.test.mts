import assert from "node:assert/strict"
import test from "node:test"

import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import {
  CODEVALANCHE_AGENT_RUN_STEP_LIMITS,
  createCodevalancheAgentRunStepFold,
  foldCodevalancheAgentRunSteps,
  isEnvironmentValueCommand,
  parseCodevalancheAgentRunStepsSnapshot,
  toProjectRelativePath,
} from "../../lib/agent/codevalancheAgentRunSteps.ts"
import { codexCommandMayStillRun } from "../../app/studio/_components/codevalancheAgentRunStepExit.ts"
import { projectCodevalancheHarnessSemanticEvent } from "../../lib/desktop/codevalancheDesktopHarnessSemanticEvent.ts"

/**
 * Lane ST: the fold that turns a run's journal into one row per step.
 *
 * Every Codex line here is built by the REAL producer
 * (`projectCodevalancheHarnessSemanticEvent`, exactly as the Codex provider
 * writes `evidence.added`), so the fold's fast prefix read is checked against
 * the key order the product actually writes, not against a hand-typed copy.
 */

const RUN_ID = "run_7_steps"
const ROOT = "C:\\Users\\me\\projects\\vite-app"
const BASE_MS = Date.parse("2026-09-25T20:00:00.000Z")
const POWERSHELL = "\"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe\" -Command"

function createJournal() {
  let seq = 0
  const events: CodevalancheAgentEvent[] = []
  const push = (kind: CodevalancheAgentEvent["kind"], payload: unknown, atMs?: number): CodevalancheAgentEvent => {
    seq += 1
    const event: CodevalancheAgentEvent = {
      v: 1,
      runId: RUN_ID,
      seq,
      ts: new Date(atMs ?? BASE_MS + seq * 1000).toISOString(),
      kind,
      payloadV: 1,
      payload,
    }
    events.push(event)
    return event
  }
  const codex = (method: string, params: Record<string, unknown>, atMs?: number) => push("evidence.added", {
    toolCallId: "tc_external",
    capabilityId: "external_agent.run",
    providerId: "external-agent",
    kind: "stream_json",
    content: JSON.stringify(projectCodevalancheHarnessSemanticEvent({ harnessId: "codex", raw: { type: method, ...params } })),
  }, atMs)
  const claude = (line: Record<string, unknown>, atMs?: number) => push("evidence.added", {
    toolCallId: "tc_external",
    capabilityId: "external_agent.run",
    providerId: "external-agent",
    kind: "stream_json",
    content: JSON.stringify(line),
  }, atMs)
  const started = () => push("run.started", {
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "w1", rootRef: `local:${ROOT}` },
  })
  return { events, push, codex, claude, started }
}

function commandItem(id: string, command: string, extra: Record<string, unknown> = {}) {
  return { type: "commandExecution", id, command, cwd: ROOT, status: "inProgress", commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null, ...extra }
}

test("a Codex command is one row: the command as the agent meant it, live output, then how it ended", () => {
  const journal = createJournal()
  journal.started()
  const fold = createCodevalancheAgentRunStepFold()
  for (const event of journal.events) fold.accept(event)
  const item = commandItem("call_1", `${POWERSHELL} 'npm install'`, { commandActions: [{ type: "unknown", command: "npm install" }] })
  assert.equal(fold.accept(journal.codex("item/started", { item, threadId: "t", turnId: "u", startedAtMs: BASE_MS + 10_000 })), true)
  let [row] = fold.snapshot().steps
  assert.deepEqual(
    { kind: row!.kind, label: row!.label, status: row!.status, output: row!.output },
    { kind: "command", label: "npm install", status: "running", output: null },
    "the wrapper shell never reaches the row",
  )
  fold.accept(journal.codex("item/commandExecution/outputDelta", { threadId: "t", turnId: "u", itemId: "call_1", delta: "added 1 package\r\n" }))
  fold.accept(journal.codex("item/commandExecution/outputDelta", { threadId: "t", turnId: "u", itemId: "call_1", delta: "found 0 vulnerabilities" }))
  ;[row] = fold.snapshot().steps
  assert.deepEqual(row!.output?.lines, ["added 1 package", "found 0 vulnerabilities"], "a partial last line is shown while it streams")
  fold.accept(journal.codex("item/completed", {
    item: { ...item, status: "completed", exitCode: 0, durationMs: 4_210, aggregatedOutput: "added 212 packages in 4s\n\nfound 0 vulnerabilities\n" },
    threadId: "t", turnId: "u", completedAtMs: BASE_MS + 14_210,
  }))
  ;[row] = fold.snapshot().steps
  assert.equal(row!.status, "done")
  assert.equal(row!.exitCode, 0)
  assert.equal(row!.durationMs, 4_210, "the harness's own duration wins")
  assert.equal(row!.startedAt, new Date(BASE_MS + 10_000).toISOString())
  assert.deepEqual(row!.output?.lines, ["added 212 packages in 4s", "", "found 0 vulnerabilities"], "the aggregated output replaces the streamed one")
  // A delta that arrives after the final output changes nothing.
  assert.equal(fold.accept(journal.codex("item/commandExecution/outputDelta", { threadId: "t", turnId: "u", itemId: "call_1", delta: "late" })), false)
})

test("a command the Stop ended reads stopped with its exit, not failed or still running", () => {
  const journal = createJournal()
  journal.started()
  const item = commandItem("call_1", "npm run dev")
  const params = { threadId: "t", turnId: "u" }
  journal.codex("item/started", { item, ...params })
  journal.push("run.cancel.requested", { reason: "stopped_by_user" })
  journal.codex("turn/completed", { threadId: "t", turn: { id: "u", status: "interrupted" } })
  journal.codex("item/completed", { item: { ...item, status: "stopped", exitCode: -1 }, ...params })
  journal.push("run.cancelled", { reason: "safe_boundary_reached" })
  const [row] = foldCodevalancheAgentRunSteps(journal.events).steps
  assert.deepEqual([row!.status, row!.exitCode], ["stopped", -1])
  assert.equal(codexCommandMayStillRun(row!), false)
})

test("steps are grouped by their own id and ordered by the event that opened them", () => {
  const journal = createJournal()
  journal.started()
  journal.codex("item/started", { item: commandItem("a", "npm run build"), threadId: "t", turnId: "u" })
  journal.codex("item/started", { item: { type: "fileChange", id: "b", status: "inProgress", changes: [{ path: `${ROOT}\\src\\App.tsx`, kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-old\n+new\n" }] }, threadId: "t", turnId: "u" })
  journal.codex("item/commandExecution/outputDelta", { threadId: "t", turnId: "u", itemId: "a", delta: "vite v7 building for production...\n" })
  journal.codex("item/completed", { item: { type: "fileChange", id: "b", status: "completed", changes: [{ path: `${ROOT}\\src\\App.tsx`, kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-old\n+new\n" }] }, threadId: "t", turnId: "u" })
  journal.codex("item/completed", { item: commandItem("a", "npm run build", { status: "failed", exitCode: 1, aggregatedOutput: "error TS2307: Cannot find module './x'\n" }), threadId: "t", turnId: "u" })
  // Shuffled: the route hands the fold a run's events in any order.
  const snapshot = foldCodevalancheAgentRunSteps([...journal.events].reverse())
  assert.deepEqual(snapshot.steps.map((step) => [step.id, step.kind, step.status]), [
    ["codex:a", "command", "failed"],
    ["codex:b", "file_edit", "done"],
  ])
  assert.equal(snapshot.steps[0]!.exitCode, 1)
  // Started at seq 2, completed at seq 6: the journal is one event per second.
  assert.equal(snapshot.steps[0]!.durationMs, 4_000, "measured from the journal when the harness gives no duration")
  assert.equal(snapshot.steps[1]!.label, "src/App.tsx", "the path is relative to the project, from the run's own root")
  assert.equal(snapshot.steps[1]!.fileAction, "edit")
  assert.deepEqual(snapshot.steps[1]!.output?.lines, ["@@ -1 +1 @@", "-old", "+new"])
  assert.equal(snapshot.totalStepCount, 2)
  assert.equal(snapshot.settled, false)
})

test("reads, searches, created files, web searches and browser and computer-use tools get their own kinds", () => {
  const journal = createJournal()
  journal.started()
  journal.codex("item/completed", { item: commandItem("read", `${POWERSHELL} 'Get-Content -Raw src/main.tsx'`, { status: "completed", exitCode: 0, commandActions: [{ type: "read", command: "Get-Content -Raw src/main.tsx", name: "main.tsx", path: `${ROOT}\\src\\main.tsx` }] }), threadId: "t", turnId: "u" })
  journal.codex("item/completed", { item: commandItem("grep", "rg -n useState src", { status: "completed", exitCode: 0, commandActions: [{ type: "search", command: "rg -n useState src", query: "useState", path: "src" }] }), threadId: "t", turnId: "u" })
  journal.codex("item/completed", { item: { type: "fileChange", id: "new", status: "completed", changes: [{ path: `${ROOT}/index.html`, kind: { type: "add" }, diff: "<!doctype html>" }] }, threadId: "t", turnId: "u" })
  journal.codex("item/completed", { item: { type: "webSearch", id: "web", query: "vite 7 release notes", action: null, results: null }, threadId: "t", turnId: "u" })
  journal.codex("item/completed", { item: { type: "dynamicToolCall", id: "tab", namespace: null, tool: "browser_snapshot", arguments: { tabId: "tab-3" }, status: "completed", contentItems: [{ type: "inputText", text: "Vite + React" }], success: true, durationMs: 180 }, threadId: "t", turnId: "u" })
  journal.codex("item/completed", { item: { type: "dynamicToolCall", id: "cu", namespace: null, tool: "computer_type", arguments: { appId: "notepad-1", text: "hunter2" }, status: "completed", contentItems: [], success: true, durationMs: 90 }, threadId: "t", turnId: "u" })
  journal.codex("item/completed", { item: { type: "mcpToolCall", id: "mcp", server: "github", tool: "list_issues", status: "failed", arguments: {}, result: null, error: { message: "401 Bad credentials" }, durationMs: 50 }, threadId: "t", turnId: "u" })
  const steps = foldCodevalancheAgentRunSteps(journal.events).steps
  assert.deepEqual(steps.map((step) => [step.kind, step.label, step.status]), [
    ["file_read", "src/main.tsx", "done"],
    ["search", "rg -n useState src", "done"],
    ["file_edit", "index.html", "done"],
    ["web", "vite 7 release notes", "done"],
    ["browser", "browser_snapshot tab-3", "done"],
    ["computer_use", "computer_type notepad-1", "done"],
    ["tool", "github · list_issues", "failed"],
  ])
  assert.equal(steps[2]!.fileAction, "create")
  assert.doesNotMatch(JSON.stringify(steps[5]), /hunter2/u, "what an agent types is never a label")
  assert.deepEqual(steps[6]!.output?.lines, ["401 Bad credentials"])
})

test("Claude Code: one row per tool use of the main turn, finished by its tool result", () => {
  const journal = createJournal()
  journal.started()
  journal.claude({ type: "assistant", message: { content: [
    { type: "text", text: "I will look first." },
    { type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: `${ROOT}\\package.json` } },
    { type: "tool_use", id: "toolu_2", name: "TodoWrite", input: { todos: [] } },
  ] }, parent_tool_use_id: null, session_id: "s" })
  journal.claude({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_3", name: "Bash", input: { command: "npm test", description: "Run tests" } }] }, parent_tool_use_id: null })
  // A subagent's own tool: its row lives with the subagent.
  journal.claude({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_sub", name: "Bash", input: { command: "ls" } }] }, parent_tool_use_id: "toolu_task" })
  journal.claude({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "{\n  \"name\": \"vite-app\"\n}" }] }, parent_tool_use_id: null })
  journal.claude({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_3", is_error: true, content: [{ type: "text", text: "1 failing\nExpected 2, got 3" }] }] }, parent_tool_use_id: null })
  journal.claude({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_4", name: "mcp__codevalanche_permission__browser_click", input: { tabId: "t1", snapshotId: "s1", ref: "e12" } }] }, parent_tool_use_id: null })
  const steps = foldCodevalancheAgentRunSteps(journal.events).steps
  assert.deepEqual(steps.map((step) => [step.id, step.kind, step.label, step.status]), [
    ["claude:toolu_1", "file_read", "package.json", "done"],
    ["claude:toolu_3", "command", "npm test", "failed"],
    ["claude:toolu_4", "browser", "browser_click t1", "running"],
  ])
  assert.deepEqual(steps[1]!.output?.lines, ["1 failing", "Expected 2, got 3"])
})

test("late command output and completion leave the stopped rows and durations intact", () => {
  const journal = createJournal()
  journal.started()
  const local = { toolCallId: "local", capabilityId: "terminal.exec", providerId: "local-terminal" }
  journal.push("tool.requested", { ...local, input: { command: "npm test" } })
  journal.codex("item/started", { item: commandItem("codex", "npm test") })
  journal.claude({ type: "assistant", message: { content: [{ type: "tool_use", id: "claude", name: "Bash", input: { command: "npm test" } }] } })
  journal.push("run.cancelled", { reason: "user" })
  const stopped = foldCodevalancheAgentRunSteps(journal.events).steps
  assert.deepEqual(stopped.map(s => s.status), ["stopped", "stopped", "stopped"])
  journal.push("tool.stdout", { ...local, chunk: "late" })
  journal.push("tool.resolved", local)
  journal.codex("item/commandExecution/outputDelta", { itemId: "codex", delta: "late" })
  journal.codex("item/completed", { item: commandItem("codex", "npm test", { status: "completed", aggregatedOutput: "late" }) })
  journal.claude({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "claude", content: "late" }] } })
  assert.deepEqual(foldCodevalancheAgentRunSteps(journal.events).steps, stopped)
})

test("Codevalanche's own tools are grouped by tool call id; the harness turn itself is never a step", () => {
  const journal = createJournal()
  journal.started()
  journal.push("tool.requested", { toolCallId: "tc_external", capabilityId: "external_agent.run", providerId: "external-agent", input: { prompt: "x" }, cancelPolicy: "reversible" })
  journal.push("tool.stdout", { toolCallId: "tc_external", capabilityId: "external_agent.run", providerId: "external-agent", chunk: "{\"format\":\"codevalanche.assistant_delta.v1\"}\n" })
  journal.push("tool.requested", { toolCallId: "tc_verify", capabilityId: "terminal.exec", providerId: "local-terminal", input: { command: "npm run typecheck", cwd: ROOT }, cancelPolicy: "reversible" })
  journal.push("tool.started", { toolCallId: "tc_verify", capabilityId: "terminal.exec", providerId: "local-terminal", startedAt: new Date(BASE_MS + 4_000).toISOString() })
  journal.push("tool.stdout", { toolCallId: "tc_verify", capabilityId: "terminal.exec", providerId: "local-terminal", chunk: `${ROOT}\\src\\a.ts(1,1): error TS1005\n` })
  journal.push("tool.stderr", { toolCallId: "tc_verify", capabilityId: "terminal.exec", providerId: "local-terminal", chunk: "exit status 2\n" })
  journal.push("tool.exited", { toolCallId: "tc_verify", capabilityId: "terminal.exec", providerId: "local-terminal", exitCode: 2 })
  journal.push("tool.resolved", { toolCallId: "tc_verify", capabilityId: "terminal.exec", providerId: "local-terminal", output: {} })
  journal.push("tool.requested", { toolCallId: "tc_read", capabilityId: "fs.read_file", providerId: "local", input: { path: `${ROOT}\\README.md` }, cancelPolicy: "reversible" })
  journal.push("tool.failed", { toolCallId: "tc_read", capabilityId: "fs.read_file", providerId: "local", error: { code: "enoent", message: "README.md does not exist" } })
  const steps = foldCodevalancheAgentRunSteps(journal.events).steps
  assert.deepEqual(steps.map((step) => [step.id, step.kind, step.label, step.status, step.exitCode]), [
    ["tool:tc_verify", "command", "npm run typecheck", "failed", 2],
    ["tool:tc_read", "file_read", "README.md", "failed", null],
  ])
  assert.deepEqual(steps[0]!.output?.lines, ["src\\a.ts(1,1): error TS1005", "exit status 2"], "stdout and stderr joined, the project root taken out")
  assert.deepEqual(steps[1]!.output?.lines, ["README.md does not exist"])
})

test("approvals and questions are steps; a run that ends stops whatever was still open", () => {
  const journal = createJournal()
  journal.started()
  journal.push("approval.requested", { approvalId: "ap_1", scope: "terminal.exec", grant: "ask", boundary: "provider", nativeRequest: { harnessId: "codex", method: "item/commandExecution/requestApproval", commandPreview: `${POWERSHELL} 'npm install -D vitest'` } })
  journal.push("approval.granted", { approvalId: "ap_1", scope: "terminal.exec", grant: "once", boundary: "provider" })
  journal.push("approval.requested", { approvalId: "ap_2", scope: "fs.write", grant: "ask", boundary: "workspace", nativeRequest: { harnessId: "codex", method: "item/fileChange/requestApproval" } })
  journal.push("approval.rejected", { approvalId: "ap_2", scope: "fs.write", grant: "ask", boundary: "workspace" })
  journal.push("user_question.requested", { requestId: "q_1", toolCallId: "tc_external", providerId: "external-agent", expiresAt: "2026-09-25T21:00:00.000Z", questions: [{ id: "a", prompt: "Which port should the dev server use?", multiSelect: false, allowOther: true, options: [] }] })
  journal.push("user_question.answered", { requestId: "q_1", toolCallId: "tc_external", providerId: "external-agent", answers: { a: { freeText: "5173" } } })
  journal.codex("item/started", { item: commandItem("dev", "npm run dev"), threadId: "t", turnId: "u" })
  const fold = createCodevalancheAgentRunStepFold()
  for (const event of journal.events) fold.accept(event)
  assert.equal(fold.snapshot().steps.at(-1)!.status, "running")
  fold.accept(journal.push("run.cancelled", { reason: "user" }))
  const snapshot = fold.snapshot()
  assert.deepEqual(snapshot.steps.map((step) => [step.kind, step.label, step.status]), [
    ["approval", "npm install -D vitest", "done"],
    ["approval", "", "failed"],
    ["question", "Which port should the dev server use?", "done"],
    ["command", "npm run dev", "stopped"],
  ])
  assert.equal(snapshot.settled, true)
})

test("an approval and a question sharing an id finish independently, once, at their own timestamps", () => {
  const { push } = createJournal()
  const fold = createCodevalancheAgentRunStepFold()
  const approval = { approvalId: "same", nativeRequest: { computerUse: { application: "Editor" } } }
  const question = { requestId: "same", questions: [{ id: "q", prompt: "Where?", options: [{ id: "a", label: "Local" }] }] }
  assert.equal(fold.accept(push("approval.rejected", approval)), false)
  assert.equal(fold.accept(push("user_question.answered", question)), false)
  const request = push("approval.requested", approval)
  fold.accept(request)
  fold.accept(push("user_question.requested", question))
  const waiting = fold.snapshot()
  assert.deepEqual(waiting.steps.map(step => [step.id, step.label, step.status, step.durationMs]), [
    ["approval:same", "Editor", "running", null],
    ["question:same", "Where?", "running", null],
  ])
  assert.equal(fold.accept(push("user_question.resume_started", question)), false)
  assert.equal(fold.snapshot(), waiting)
  assert.equal(fold.accept(push("approval.batched", approval)), true)
  const partial = fold.snapshot()
  assert.equal(partial.steps[1], waiting.steps[1])
  assert.equal(partial.steps[1]!.questions![0]!.answer, null)
  assert.equal(fold.accept(push("user_question.answered", {
    requestId: "same", answers: { q: { selectedOptionIds: ["a"], freeText: "  notes  " } },
  }, BASE_MS + 7520)), true)
  const closed = fold.snapshot()
  assert.deepEqual(closed.steps.map(step => [step.status, step.durationMs]), [["done", 3000], ["done", 3520]])
  assert.deepEqual(closed.steps[1]!.questions![0]!.answer, ["Local", "notes"])
  assert.equal(fold.accept(request), false)
  assert.equal(fold.accept(push("approval.rejected", approval)), false)
  assert.equal(fold.accept(push("user_question.answered", { requestId: "same", answers: {} })), false)
  assert.equal(fold.snapshot(), closed)
})

test("cancelled, timed out and stopped questions keep their first outcome when an answer arrives late", () => {
  for (const kind of ["user_question.cancelled", "user_question.timed_out", "run.cancelled"] as const) {
    const { push } = createJournal()
    const fold = createCodevalancheAgentRunStepFold()
    fold.accept(push("user_question.requested", { requestId: "q", questions: [{ id: "a", prompt: "Which?" }] }))
    fold.accept(push(kind, kind === "run.cancelled" ? { reason: "user" } : { requestId: "q" }))
    const closed = fold.snapshot()
    const step = closed.steps[0]!
    assert.equal(step.status, kind === "run.cancelled" ? "stopped" : "failed")
    assert.equal(step.durationMs, 1000)
    assert.equal(step.questions![0]!.answer, null)
    assert.equal(fold.accept(push("user_question.answered", { requestId: "q", answers: { a: { freeText: "late" } } })), false)
    assert.equal(fold.snapshot(), closed)
  }
})

test("output is bounded: the last 40 lines of a long stream, lines cut, progress redraws folded", () => {
  const limits = CODEVALANCHE_AGENT_RUN_STEP_LIMITS
  const journal = createJournal()
  journal.started()
  journal.codex("item/started", { item: commandItem("long", "npm install"), threadId: "t", turnId: "u" })
  for (let index = 1; index <= 5_000; index += 1) {
    journal.codex("item/commandExecution/outputDelta", { threadId: "t", turnId: "u", itemId: "long", delta: `line ${index}\n` })
  }
  journal.codex("item/commandExecution/outputDelta", { threadId: "t", turnId: "u", itemId: "long", delta: `${"x".repeat(5_000)}\n` })
  journal.codex("item/commandExecution/outputDelta", { threadId: "t", turnId: "u", itemId: "long", delta: "progress 10%\rprogress 50%\r" })
  journal.codex("item/commandExecution/outputDelta", { threadId: "t", turnId: "u", itemId: "long", delta: "progress 100%\n\u001b[32mdone\u001b[0m\n" })
  const [row] = foldCodevalancheAgentRunSteps(journal.events).steps
  const output = row!.output!
  assert.equal(output.lines.length, limits.outputLines)
  assert.equal(output.omitted, "before")
  assert.equal(output.omittedLineCount + output.lines.length, 5_003, "every line is either shown or counted")
  assert.equal(output.lines.at(-1), "done", "colour codes are removed")
  assert.equal(output.lines.at(-2), "progress 100%", "a carriage return redraws the line")
  const cut = output.lines.at(-3)!
  assert.ok(cut.length <= limits.lineChars + 1 && cut.endsWith("…"), "a long line is cut and says so")

  // One enormous chunk costs a scan, not an array of its lines.
  const huge = createJournal()
  huge.started()
  huge.codex("item/started", { item: commandItem("huge", "cat big.log"), threadId: "t", turnId: "u" })
  huge.codex("item/commandExecution/outputDelta", { threadId: "t", turnId: "u", itemId: "huge", delta: Array.from({ length: 200_000 }, (_, index) => `row ${index}`).join("\n") })
  const [hugeRow] = foldCodevalancheAgentRunSteps(huge.events).steps
  assert.equal(hugeRow!.output!.lines.at(-1), "row 199999")
  assert.equal(hugeRow!.output!.lines.length, limits.outputLines)
  assert.equal(hugeRow!.output!.omittedLineCount + hugeRow!.output!.lines.length, 200_000)
})

test("a long run keeps its newest steps and counts the rest", () => {
  const journal = createJournal()
  journal.started()
  for (let index = 0; index < 350; index += 1) {
    journal.codex("item/completed", { item: commandItem(`c${index}`, `echo ${index}`, { status: "completed", exitCode: 0, aggregatedOutput: `${index}\n` }), threadId: "t", turnId: "u" })
  }
  const snapshot = foldCodevalancheAgentRunSteps(journal.events)
  assert.equal(snapshot.steps.length, CODEVALANCHE_AGENT_RUN_STEP_LIMITS.steps)
  assert.equal(snapshot.totalStepCount, 350)
  assert.equal(snapshot.omittedStepCount, 50)
  assert.equal(snapshot.steps[0]!.label, "echo 50")
  assert.equal(snapshot.steps.at(-1)!.label, "echo 349")
})

test("secrets and environment values never reach a row", () => {
  const journal = createJournal()
  journal.started()
  journal.codex("item/completed", { item: commandItem("env", `${POWERSHELL} 'Get-ChildItem env:'`, { status: "completed", exitCode: 0, aggregatedOutput: "OPENAI_API_KEY  sk-live-abcdefghijklmnop\nPATH  C:\\Windows\n" }), threadId: "t", turnId: "u" })
  journal.codex("item/completed", { item: commandItem("dotenv", "cat .env", { status: "completed", exitCode: 0, aggregatedOutput: "DATABASE_URL=postgres://me:pw@db/app\n" }), threadId: "t", turnId: "u" })
  journal.codex("item/completed", { item: commandItem("deploy", "API_TOKEN=abc123secret npm run deploy", { status: "completed", exitCode: 0, aggregatedOutput: "using GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz\nAuthorization: Bearer eyJhbGciOi.payload.sig\ndeployed\n" }), threadId: "t", turnId: "u" })
  journal.claude({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_env", name: "Read", input: { file_path: `${ROOT}\\.env.local` } }] }, parent_tool_use_id: null })
  journal.claude({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_env", content: "SESSION_SECRET_VALUE=zzz" }] }, parent_tool_use_id: null })
  const steps = foldCodevalancheAgentRunSteps(journal.events).steps
  const text = JSON.stringify(steps)
  assert.equal(steps[0]!.outputHidden, true)
  assert.equal(steps[0]!.output, null)
  assert.equal(steps[1]!.outputHidden, true)
  assert.equal(steps[3]!.outputHidden, true)
  assert.equal(steps[3]!.label, ".env.local")
  for (const secret of ["sk-live-abcdefghijklmnop", "postgres://me:pw", "abc123secret", "ghp_abcdefghijklmnopqrstuvwxyz", "eyJhbGciOi.payload.sig", "zzz"]) {
    assert.doesNotMatch(text, new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"), `${secret} leaked`)
  }
  assert.match(steps[2]!.output!.lines.at(-1)!, /^deployed$/u, "the rest of the output stays readable")
  assert.equal(isEnvironmentValueCommand("npm run build"), false)
  assert.equal(isEnvironmentValueCommand("echo $env:OPENAI_API_KEY"), true)
  assert.equal(isEnvironmentValueCommand("node -e \"console.log(process.env)\""), true)
  assert.equal(isEnvironmentValueCommand("printenv"), true)
})

test("the fold is incremental: each event once, rows reused, the snapshot rebuilt only on change", () => {
  const journal = createJournal()
  journal.started()
  journal.codex("item/completed", { item: commandItem("one", "npm ci", { status: "completed", exitCode: 0 }), threadId: "t", turnId: "u" })
  journal.codex("item/started", { item: commandItem("two", "npm test"), threadId: "t", turnId: "u" })
  const fold = createCodevalancheAgentRunStepFold({ workspaceRoot: ROOT })
  for (const event of journal.events) fold.accept(event)
  const first = fold.snapshot()
  assert.equal(fold.snapshot(), first, "no event, same snapshot object")
  const repeated = journal.events.at(-1)!
  assert.equal(fold.accept(repeated), false, "an event at or below the last seq is ignored")
  // A reasoning delta or an agent message is not a step and changes nothing.
  assert.equal(fold.accept(journal.codex("item/agentMessage/delta", { threadId: "t", turnId: "u", itemId: "m", delta: "Hello" })), false)
  assert.equal(fold.snapshot(), first)
  fold.accept(journal.codex("item/commandExecution/outputDelta", { threadId: "t", turnId: "u", itemId: "two", delta: "ok 1\n" }))
  const second = fold.snapshot()
  assert.notEqual(second, first)
  assert.equal(second.steps[0], first.steps[0], "a row that did not change is the same object")
  assert.notEqual(second.steps[1], first.steps[1])
  // Another run's event is not this fold's.
  assert.equal(fold.accept({ ...journal.events.at(-1)!, runId: "run_8_other", seq: 999 }), false)
})

test("paths read relative to the project, and the wire snapshot is validated on the way in", () => {
  assert.equal(toProjectRelativePath("C:\\Users\\me\\projects\\vite-app\\src\\App.tsx", ROOT), "src/App.tsx")
  assert.equal(toProjectRelativePath("c:/users/me/projects/vite-app", ROOT), ".")
  assert.equal(toProjectRelativePath("D:\\other\\file.ts", ROOT), "D:/other/file.ts")
  assert.equal(toProjectRelativePath("C:\\Users\\me\\projects\\vite-app2\\x.ts", ROOT), "C:/Users/me/projects/vite-app2/x.ts")

  const journal = createJournal()
  journal.started()
  journal.codex("item/completed", { item: commandItem("x", `Get-Content ${ROOT}\\src\\a.ts`, { status: "completed", exitCode: 0, aggregatedOutput: "a\n" }), threadId: "t", turnId: "u" })
  const snapshot = foldCodevalancheAgentRunSteps(journal.events)
  assert.equal(snapshot.steps[0]!.label, "Get-Content src\\a.ts", "the project root is taken out of a command, too")
  const wire = JSON.parse(JSON.stringify(snapshot))
  assert.deepEqual(parseCodevalancheAgentRunStepsSnapshot(wire), snapshot)
  assert.equal(parseCodevalancheAgentRunStepsSnapshot({ format: "something-else", steps: [] }), null)
  assert.equal(parseCodevalancheAgentRunStepsSnapshot(null), null)
  const tampered = parseCodevalancheAgentRunStepsSnapshot({ ...wire, steps: [{ id: "", kind: "command", status: "done" }, { id: "y", kind: "rm -rf", status: "done" }, ...wire.steps] })
  assert.equal(tampered?.steps.length, 1, "rows without an id or with an unknown kind are dropped")
})

// ── Codex's automatic reviewer ("Approve for me"), 4 Oct 2026 ──────────────
//
// The owner's local-model run: Codex's reviewer could not reach its model and
// denied every command. Codex reported why on the stream -- a `guardianWarning`
// and an `item/autoApprovalReview/completed` naming the command item -- and
// the steps showed only "Failed". The shapes below are the ones recorded in
// that run's journal (ids neutral).

const REVIEW_THREAD = "019a0000-0000-7000-8000-00000000d0a1"
const REVIEW_TURN = "019a0000-0000-7000-8000-00000000d0b1"
const REVIEW_FAILURE = "Automatic approval review failed: unexpected status 404 Not Found: model not found: codex-auto-review, url: http://127.0.0.1:11540/v1/responses"

test("Codex configuration, recovery, general and deprecation warnings keep their words, details and place among steps", () => {
  const journal = createJournal()
  journal.started()
  journal.codex("configWarning", {
    summary: "Codex recovered its local state database.",
    details: "The original database was backed up to C:\\fixture\\state.sqlite.backup. api_key=sk-proj-abcdefghijklmnopqrstuvwxyz0123456789",
    path: null, range: null,
  })
  journal.codex("item/started", { item: commandItem("first", "npm test"), threadId: "t", turnId: "u" })
  journal.codex("warning", { threadId: "t", message: "The workspace configuration could not be loaded." })
  journal.codex("deprecationNotice", { summary: "This configuration option is deprecated.", details: "Use the replacement option." })
  journal.codex("guardianWarning", { threadId: "t", message: "Automatic approval review approved (risk: low): allowed." })
  journal.codex("item/completed", { item: commandItem("last", "npm run build", { status: "completed", exitCode: 0 }), threadId: "t", turnId: "u" })
  journal.push("run.finished", {})
  const snapshot = foldCodevalancheAgentRunSteps(journal.events)
  assert.equal(snapshot.narration?.length, 3, "the three native warnings are visible; the approval is silent")
  assert.deepEqual(snapshot.narration?.map(item => [item.kind, item.beforeStepId]), [
    ["warning", "codex:first"], ["warning", "codex:last"], ["warning", "codex:last"],
  ])
  assert.match(snapshot.narration![0]!.text, /^Codex recovered its local state database\.\nThe original database was backed up to C:\\fixture\\state\.sqlite\.backup\./u)
  assert.match(snapshot.narration![0]!.text, /redacted/iu)
  assert.doesNotMatch(snapshot.narration![0]!.text, /abcdefghijklmnopqrstuvwxyz/u)
  assert.equal(snapshot.narration![1]!.text, "The workspace configuration could not be loaded.")
  assert.equal(snapshot.narration![2]!.text, "This configuration option is deprecated.\nUse the replacement option.")
})

// f105 (pas 2, lot 3, 20 Nov 2026): on a model Codex has no catalogue entry for
// (a local server, a custom provider), every turn showed "Model metadata for
// `f6-synthetic-provider` not found. Defaulting to fallback metadata; this can
// degrade performance and cause issues." as a step of the turn: Codex's note to
// itself, nothing the person can act on. It stays in the run's journal and is
// not a step; every other warning is still said.
test("f105: Codex's fallback model metadata note is not a step of the turn; other warnings still are", () => {
  const journal = createJournal()
  journal.started()
  journal.codex("warning", { threadId: "t", message: "Model metadata for `f6-synthetic-provider` not found. Defaulting to fallback metadata; this can degrade performance and cause issues." })
  journal.codex("item/started", { item: commandItem("first", "npm test"), threadId: "t", turnId: "u" })
  journal.codex("warning", { threadId: "t", message: "The workspace configuration could not be loaded." })
  journal.codex("item/completed", { item: commandItem("first", "npm test", { status: "completed", exitCode: 0 }), threadId: "t", turnId: "u" })
  journal.push("run.finished", {})
  const snapshot = foldCodevalancheAgentRunSteps(journal.events)
  assert.deepEqual(snapshot.narration?.map(item => item.text), ["The workspace configuration could not be loaded."])
  const fold = createCodevalancheAgentRunStepFold()
  for (const event of journal.events) fold.accept(event)
  assert.deepEqual(fold.snapshot().narration?.map(item => item.text), ["The workspace configuration could not be loaded."], "live, the same")
})

// F2 (owner, 14 Oct 2026, EXE 0.2.9416): "Codex is ignoring 1 unrecognized
// configuration setting…" twice after every answer. The bundled 0.156.1, run in
// a throwaway CODEX_HOME whose config carries the owner's unknown key, says it
// as `configWarning` right after `initialize` (the whole text in `summary`,
// `details: null`) and again as `warning` right after `thread/start`, the same
// words in `message`. Shapes as recorded; the user folder is neutral.
const CODEX_UNKNOWN_CONFIG_KEY_WARNING = "Codex is ignoring 1 unrecognized configuration setting. Check for typos or deprecated settings.\n  user (C:\\Users\\fixture\\.codex\\config.toml): `computer_use.windows.always_allowed_app_ids` is ignored."

test("F2: Codex's configuration warning said at process start and again at thread start is one line of the turn, live and from history", () => {
  const journal = createJournal()
  journal.started()
  const fold = createCodevalancheAgentRunStepFold()
  for (const event of journal.events) fold.accept(event)
  assert.equal(fold.accept(journal.codex("configWarning", { summary: CODEX_UNKNOWN_CONFIG_KEY_WARNING, details: null })), true)
  assert.equal(fold.accept(journal.codex("warning", { threadId: "t", message: CODEX_UNKNOWN_CONFIG_KEY_WARNING })), false, "the thread's echo of the same words adds nothing")
  // The same words split into summary and details, spaced differently, are still the same words.
  const [summary, details] = CODEX_UNKNOWN_CONFIG_KEY_WARNING.split("\n  ")
  assert.equal(fold.accept(journal.codex("configWarning", { summary, details })), false)
  // Different words are still said.
  const other = "Codex is ignoring 1 unrecognized configuration setting. Check for typos or deprecated settings.\n  user (C:\\Users\\fixture\\.codex\\config.toml): `tui.fixture_unknown` is ignored."
  assert.equal(fold.accept(journal.codex("warning", { threadId: "t", message: other })), true)
  fold.accept(journal.codex("item/completed", { item: { id: "answer", type: "agentMessage", text: "Done." }, threadId: "t", turnId: "u" }))
  fold.accept(journal.push("run.finished", {}))
  const live = fold.snapshot()
  assert.deepEqual(live.narration?.filter((item) => item.kind === "warning").map((item) => item.text.match(/`([^`]+)` is ignored/u)?.[1]), [
    "computer_use.windows.always_allowed_app_ids",
    "tui.fixture_unknown",
  ], "each warning once, in the order Codex said them")
  assert.match(live.narration![0]!.text, /^Codex is ignoring 1 unrecognized configuration setting\. Check for typos or deprecated settings\./u)
  // A turn read back from its journal (history, or a journal written before
  // this fix with both frames in it) shows the same one line each.
  const history = foldCodevalancheAgentRunSteps(journal.events)
  assert.deepEqual(history.narration, live.narration)
  assert.deepEqual(parseCodevalancheAgentRunStepsSnapshot(JSON.parse(JSON.stringify(history))), history)
})

test("F2: a reviewer's identical verdicts on two commands stay one line each", () => {
  const journal = createJournal()
  journal.started()
  journal.codex("guardianWarning", { threadId: "t", message: REVIEW_FAILURE })
  journal.codex("item/started", { item: commandItem("first", "npm test"), threadId: "t", turnId: "u" })
  journal.codex("guardianWarning", { threadId: "t", message: REVIEW_FAILURE })
  journal.codex("item/started", { item: commandItem("second", "npm run build"), threadId: "t", turnId: "u" })
  journal.push("run.finished", {})
  const snapshot = foldCodevalancheAgentRunSteps(journal.events)
  assert.deepEqual(snapshot.narration?.map((item) => [item.kind, item.beforeStepId]), [
    ["warning", "codex:first"], ["warning", "codex:second"],
  ])
})

// F5 (10 Oct 2026): a compaction the harness itself reported is a short line of
// the turn, where it happened. Claude Code names its trigger and the tokens
// before it (`compact_metadata`); Codex's `contextCompaction` item names neither.
test("a native context compaction is a line of the turn: Claude Code's trigger and tokens before, Codex's bare item", () => {
  const claude = createJournal()
  claude.started()
  claude.claude({ type: "system", subtype: "compact_boundary", session_id: "s", compact_metadata: { trigger: "auto", pre_tokens: 154_000, post_tokens: 12_000 } })
  // A subagent's own compaction is its context, not the conversation's.
  claude.claude({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 90_000 }, parent_tool_use_id: "toolu_task" })
  claude.claude({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "npm test" } }] }, parent_tool_use_id: null })
  claude.claude({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual" } })
  claude.push("run.finished", {})
  const claudeSnapshot = foldCodevalancheAgentRunSteps(claude.events)
  assert.deepEqual(claudeSnapshot.narration?.map(item => [item.kind, item.text, item.beforeStepId]), [
    ["compaction", "auto 154000 12000", "claude:toolu_1"], // #141: and what it left
    ["compaction", "manual", null],
  ])

  const codex = createJournal()
  codex.started()
  codex.codex("item/started", { item: { type: "contextCompaction", id: "compact_1" }, threadId: "t", turnId: "u" })
  codex.codex("item/completed", { item: { type: "contextCompaction", id: "compact_1" }, threadId: "t", turnId: "u" })
  codex.push("run.finished", {})
  const codexSnapshot = foldCodevalancheAgentRunSteps(codex.events)
  assert.deepEqual(codexSnapshot.narration?.map(item => [item.kind, item.text]), [["compaction", "unknown"]])
  assert.equal(codexSnapshot.steps.length, 0, "a compaction is never a step")
  // The steps route keeps them.
  assert.deepEqual(parseCodevalancheAgentRunStepsSnapshot(JSON.parse(JSON.stringify(claudeSnapshot)))?.narration.map(item => item.text), ["auto 154000 12000", "manual"])
})
const LIST_COMMAND = `${POWERSHELL} 'Get-ChildItem -Force'`

function autoReviewCompleted(targetItemId: string, review: Record<string, unknown>, command = LIST_COMMAND) {
  return {
    threadId: REVIEW_THREAD,
    turnId: REVIEW_TURN,
    reviewId: `review_${targetItemId}`,
    targetItemId,
    decisionSource: "agent",
    review: { riskLevel: null, userAuthorization: null, ...review },
    action: { type: "command", source: "unifiedExec", command, cwd: ROOT },
  }
}

test("a command Codex's automatic reviewer denied says so on its row, with the reviewer's own reason; its warning is a line of the turn", () => {
  const journal = createJournal()
  journal.started()
  const item = commandItem("call_ls", LIST_COMMAND)
  journal.codex("item/started", { item, threadId: REVIEW_THREAD, turnId: REVIEW_TURN })
  journal.codex("item/autoApprovalReview/started", {
    threadId: REVIEW_THREAD, turnId: REVIEW_TURN, reviewId: "review_call_ls", targetItemId: "call_ls",
    review: { status: "inProgress", riskLevel: null, userAuthorization: null, rationale: null },
    action: { type: "command", source: "unifiedExec", command: LIST_COMMAND, cwd: ROOT },
  })
  journal.codex("guardianWarning", { threadId: REVIEW_THREAD, message: REVIEW_FAILURE })
  journal.codex("item/autoApprovalReview/completed", autoReviewCompleted("call_ls", { status: "denied", rationale: REVIEW_FAILURE }))
  journal.codex("item/completed", { item: { ...item, status: "declined" }, threadId: REVIEW_THREAD, turnId: REVIEW_TURN })
  journal.push("run.finished", {})

  const snapshot = foldCodevalancheAgentRunSteps(journal.events)
  assert.equal(snapshot.steps.length, 1, "the review is about the command's own row, never a row of its own")
  const [row] = snapshot.steps
  assert.deepEqual(
    { id: row!.id, kind: row!.kind, label: row!.label, status: row!.status, review: row!.review },
    {
      id: "codex:call_ls",
      kind: "command",
      label: "Get-ChildItem -Force",
      status: "failed",
      review: { reviewer: "codex_auto_review", status: "denied", rationale: REVIEW_FAILURE },
    },
    "the row says the reviewer denied it, and why, in the harness's words",
  )
  assert.deepEqual(
    snapshot.narration.map((entry) => ({ kind: entry.kind, text: entry.text })),
    [{ kind: "warning", text: REVIEW_FAILURE }],
    "the reviewer's warning is shown where it happened, as reported",
  )
  const wire = JSON.parse(JSON.stringify(snapshot))
  assert.deepEqual(parseCodevalancheAgentRunStepsSnapshot(wire), snapshot, "a turn from history carries the verdict and the warning too")
})

test("the reviewer's verdict can come before the item it names; an approval adds nothing; another verdict keeps its own word", () => {
  const journal = createJournal()
  journal.started()
  const fold = createCodevalancheAgentRunStepFold()
  for (const event of journal.events) fold.accept(event)
  // The verdict first: the row opens from the reviewed action.
  const removeCommand = `${POWERSHELL} 'Remove-Item -Recurse C:\\Users\\me\\Documents'`
  assert.equal(fold.accept(journal.codex("item/autoApprovalReview/completed", autoReviewCompleted("call_early", { status: "denied", rationale: "Deletes files outside the project." }, removeCommand))), true)
  let [row] = fold.snapshot().steps
  assert.deepEqual(
    { id: row!.id, label: row!.label, status: row!.status, review: row!.review },
    { id: "codex:call_early", label: "Remove-Item -Recurse C:\\Users\\me\\Documents", status: "failed", review: { reviewer: "codex_auto_review", status: "denied", rationale: "Deletes files outside the project." } },
    "the row opens from the reviewed command, the shell wrapper removed",
  )
  fold.accept(journal.codex("item/completed", { item: commandItem("call_early", removeCommand, { status: "declined" }), threadId: REVIEW_THREAD, turnId: REVIEW_TURN }))
  assert.equal(fold.snapshot().steps.length, 1, "the item joins the row its verdict opened")
  ;[row] = fold.snapshot().steps
  assert.equal(row!.status, "failed")
  assert.equal(row!.review?.status, "denied")

  // An approved command: the reviewer adds nothing to its row.
  fold.accept(journal.codex("item/started", { item: commandItem("call_ok", "npm test"), threadId: REVIEW_THREAD, turnId: REVIEW_TURN }))
  fold.accept(journal.codex("item/autoApprovalReview/completed", autoReviewCompleted("call_ok", { status: "approved", rationale: "Runs the project's tests." }, "npm test")))
  fold.accept(journal.codex("item/completed", { item: commandItem("call_ok", "npm test", { status: "completed", exitCode: 0 }), threadId: REVIEW_THREAD, turnId: REVIEW_TURN }))
  const approved = fold.snapshot().steps.find((step) => step.id === "codex:call_ok")
  assert.equal(approved?.status, "done")
  assert.equal(approved && "review" in approved, false, "an approval stays silent")

  // A verdict that is neither: the reviewer's own status word, no reason given.
  fold.accept(journal.codex("item/started", { item: commandItem("call_slow", "npm run e2e"), threadId: REVIEW_THREAD, turnId: REVIEW_TURN }))
  fold.accept(journal.codex("item/autoApprovalReview/completed", autoReviewCompleted("call_slow", { status: "timedOut", rationale: null }, "npm run e2e")))
  const timedOut = fold.snapshot().steps.find((step) => step.id === "codex:call_slow")
  assert.deepEqual(
    { status: timedOut?.status, review: timedOut?.review },
    { status: "failed", review: { reviewer: "codex_auto_review", status: "timedOut", rationale: null } },
  )
})

test("a harness warning is kept in a running turn too, before the step that came after it, redacted like every step text", () => {
  const journal = createJournal()
  journal.started()
  const fold = createCodevalancheAgentRunStepFold()
  for (const event of journal.events) fold.accept(event)
  assert.equal(fold.accept(journal.codex("guardianWarning", { threadId: REVIEW_THREAD, message: "Automatic approval review failed: 401 Unauthorized (api_key=sk-proj-abcdefghijklmnopqrstuvwxyz0123456789)" })), true)
  fold.accept(journal.codex("item/started", { item: commandItem("call_next", "npm run build"), threadId: REVIEW_THREAD, turnId: REVIEW_TURN }))
  const snapshot = fold.snapshot()
  assert.equal(snapshot.settled, false)
  assert.equal(snapshot.narration.length, 1)
  const [warning] = snapshot.narration
  assert.equal(warning!.kind, "warning")
  assert.equal(warning!.beforeStepId, "codex:call_next")
  assert.match(warning!.text, /^Automatic approval review failed: 401 Unauthorized/u)
  assert.ok(!warning!.text.includes("sk-proj-abcdefghijklmnopqrstuvwxyz0123456789"), "a secret in a warning never reaches the list")
  // An empty warning says nothing.
  assert.equal(fold.accept(journal.codex("guardianWarning", { threadId: REVIEW_THREAD, message: "  " })), false)
  // 0.2.8762 (5 Oct 2026): Codex also sends every approval on this channel. An approved
  // command already reads as done; it is never a warning line. Real warnings stay.
  for (const message of [
    "Automatic approval review approved (risk: low, authorization: high): Auto-review returned a low-risk allow decision.",
    "  Automatic approval review approved (risk: medium, authorization: high): ok",
  ]) assert.equal(fold.accept(journal.codex("guardianWarning", { threadId: REVIEW_THREAD, message })), false)
  for (const message of [
    "Automatic approval review timed out while evaluating the requested approval.",
    "Automatic approval review rejected too many approval requests for this turn (3)",
  ]) assert.equal(fold.accept(journal.codex("guardianWarning", { threadId: REVIEW_THREAD, message })), true)
  assert.deepEqual(fold.snapshot().narration.map((item) => item.text.split(" ").slice(0, 4).join(" ")), [
    "Automatic approval review failed:", "Automatic approval review timed", "Automatic approval review rejected",
  ])
})

test("#109: a denied Claude tool's rejection is not its output: Claude Code's own words (main agent, subagent, with the person's words) and the words old journals carry", () => {
  const journal = createJournal()
  journal.started()
  const rejections = [
    "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.",
    "Permission for this tool use was denied. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). Try a different approach or report the limitation to complete your task.",
    "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). To tell you how to proceed, the user said:\nuse pnpm",
    "The user denied this action in Codevalanche.",
    "Error: 1 failing",
  ]
  rejections.forEach((text, index) => {
    journal.claude({ type: "assistant", message: { content: [{ type: "tool_use", id: `toolu_d${index}`, name: "Bash", input: { command: `npm run t${index}` } }] }, parent_tool_use_id: null })
    journal.claude({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: `toolu_d${index}`, is_error: true, content: text }] }, parent_tool_use_id: null })
  })
  const steps = foldCodevalancheAgentRunSteps(journal.events).steps
  assert.deepEqual(steps.map((step) => [step.status, step.output?.lines ?? null]), [
    ["failed", null], ["failed", null], ["failed", null], ["failed", null], ["failed", ["Error: 1 failing"]],
  ])
})
