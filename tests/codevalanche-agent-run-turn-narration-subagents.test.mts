import assert from "node:assert/strict"
import test from "node:test"

import type { CodevalancheAgentEvent } from "../lib/agent/codevalancheAgentPlatformKernel.ts"
import { createEmptyCodevalancheChatKernelState as createEmptyCodevalancheAgentRunState } from "../lib/agent/codevalancheAgentRunStateHelpers.ts"
import {
  createCodevalancheAgentRunStepFold,
  foldCodevalancheAgentRunSteps,
  parseCodevalancheAgentRunStepsSnapshot,
} from "../lib/agent/codevalancheAgentRunSteps.ts"
import { buildCodevalancheAgentStudioProjection } from "../lib/agent/codevalancheAgentStudioProjection.ts"
import { buildCodevalancheHarnessSteerDeliveredEnvelope } from "../lib/agent/codevalancheAgentHarnessTelemetry.ts"
import { projectCodevalancheHarnessSemanticEvent } from "../lib/desktop/codevalancheDesktopHarnessSemanticEvent.ts"

/**
 * Lot D — lane D3: a Codex turn the way Codex shows it.
 *
 *  - Q77: the agent's messages between its steps are kept in the finished
 *    turn, in order, each before the step that followed it, and the final
 *    answer is never repeated among them.
 *  - Q67: a message steered into the turn is kept where it entered.
 *  - Q76: each Codex subagent is ONE row (name, task, how it ended, what it
 *    returned); the parent's `wait` calls are folded into those rows, never
 *    rows of their own; the Subagents panel reads the same subagents.
 *
 * Every Codex line is built by the REAL producer
 * (`projectCodevalancheHarnessSemanticEvent`, exactly as the Codex provider
 * writes both `evidence.added` and `tool.stdout`), with the item shapes the
 * bundled Codex 0.156.1 app-server declares and the owner's 0.2.7820 journal
 * recorded (RAPORT-ZI-20260925 Q76). Ids are neutral stand-ins.
 */

const RUN_ID = "run_9_turn"
const ROOT = "C:\\Users\\me\\projects\\vite-app"
const BASE_MS = Date.parse("2026-09-25T09:00:00.000Z")
const THREAD = "019a0000-0000-7000-8000-0000000000a0"
const TURN = "019a0000-0000-7000-8000-0000000000b0"
const CHILD_A = "019a0000-0000-7000-8000-0000000000c1"
const CHILD_B = "019a0000-0000-7000-8000-0000000000c2"

function createJournal() {
  let seq = 0
  const events: CodevalancheAgentEvent[] = []
  const push = (kind: CodevalancheAgentEvent["kind"], payload: unknown): CodevalancheAgentEvent => {
    seq += 1
    const event: CodevalancheAgentEvent = {
      v: 1,
      runId: RUN_ID,
      seq,
      ts: new Date(BASE_MS + seq * 1000).toISOString(),
      kind,
      payloadV: 1,
      payload,
    }
    events.push(event)
    return event
  }
  /** One Codex notification, written twice as the provider writes it: stdout and evidence. */
  const codex = (method: string, item: Record<string, unknown>) => {
    const line = JSON.stringify(projectCodevalancheHarnessSemanticEvent({
      harnessId: "codex",
      raw: { type: method, threadId: THREAD, turnId: TURN, item },
    }))
    push("tool.stdout", { toolCallId: "tc_external", capabilityId: "external_agent.run", chunk: `${line}\n` })
    return push("evidence.added", {
      toolCallId: "tc_external",
      capabilityId: "external_agent.run",
      providerId: "external-agent",
      kind: "stream_json",
      content: line,
    })
  }
  const stdout = (chunk: string) => push("tool.stdout", { toolCallId: "tc_external", capabilityId: "external_agent.run", chunk })
  const started = () => push("run.started", {
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "w1", rootRef: `local:${ROOT}` },
  })
  return { events, push, codex, stdout, started }
}

function agentMessage(id: string, text: string, phase: "commentary" | "final_answer" | null) {
  return { type: "agentMessage", id, text, phase, memoryCitation: null, delivery: null, questions: null }
}

function userMessage(id: string, text: string, clientId: string | null) {
  return { type: "userMessage", id, clientId, content: [{ type: "text", text, text_elements: [] }] }
}

function command(id: string, text: string, extra: Record<string, unknown> = {}) {
  return {
    type: "commandExecution", id, command: text, cwd: ROOT, processId: null, source: "agent", status: "completed",
    commandActions: [], aggregatedOutput: "", exitCode: 0, durationMs: 1_200, pluginId: null, scriptPath: null, ...extra,
  }
}

function browserSnapshot(id: string) {
  return {
    type: "dynamicToolCall", id, namespace: null, tool: "browser_snapshot", arguments: { url: "http://localhost:5173" },
    status: "completed", contentItems: [{ type: "inputText", text: "Vite + React" }], success: true, durationMs: 300,
  }
}

/** The turn from the owner's report: narration, a preview, a look in the browser, the answer. */
function previewTurn(end: "run.finished" | "run.failed" | null) {
  const journal = createJournal()
  journal.started()
  journal.codex("item/started", userMessage("item_prompt", "Run the project and check it in the browser.", null))
  journal.codex("item/completed", userMessage("item_prompt", "Run the project and check it in the browser.", null))
  journal.codex("item/started", agentMessage("msg_1", "", null))
  journal.codex("item/completed", agentMessage("msg_1", "I'll start the project preview and check that the page loads in the browser.", "commentary"))
  journal.codex("item/started", command("cmd_dev", "npm run dev", { status: "inProgress", exitCode: null, durationMs: null }))
  journal.codex("item/completed", command("cmd_dev", "npm run dev"))
  journal.codex("item/completed", agentMessage("msg_2", "The server is up. Now I'll look at the page: `http://localhost:5173`.", "commentary"))
  journal.codex("item/completed", browserSnapshot("tool_snapshot"))
  journal.codex("item/completed", agentMessage("msg_3", "The preview runs at http://localhost:5173 and the page loads with the title **Vite + React**.", "final_answer"))
  if (end) journal.push(end, {})
  return journal
}

// ── Q77 ───────────────────────────────────────────────────────────────────

test("Q77: the agent's words between its steps are kept, in order, each before the step that followed it; the answer is not repeated", () => {
  const snapshot = foldCodevalancheAgentRunSteps(previewTurn("run.finished").events)
  assert.deepEqual(snapshot.steps.map((step) => [step.id, step.kind, step.label]), [
    ["codex:cmd_dev", "command", "npm run dev"],
    ["codex:tool_snapshot", "browser", "browser_snapshot http://localhost:5173"],
  ])
  assert.deepEqual(snapshot.narration, [
    {
      id: "message:msg_1",
      kind: "message",
      text: "I'll start the project preview and check that the page loads in the browser.",
      beforeStepId: "codex:cmd_dev",
    },
    {
      id: "message:msg_2",
      kind: "message",
      text: "The server is up. Now I'll look at the page: `http://localhost:5173`.",
      beforeStepId: "codex:tool_snapshot",
    },
  ])
  assert.equal(snapshot.totalStepCount, 2, "words are not steps: the count stays the steps'")
  assert.equal(snapshot.omittedNarrationCount, 0)
  assert.ok(!snapshot.narration.some((item) => item.text.includes("**Vite + React**")), "the final answer is shown once, by the answer entry")
  assert.ok(!snapshot.narration.some((item) => item.kind === "steer"), "the turn's own prompt is not a steered message")
  // The wire carries it unchanged.
  assert.deepEqual(parseCodevalancheAgentRunStepsSnapshot(JSON.parse(JSON.stringify(snapshot))), snapshot)
})

test("Q77: a turn that failed or is still running keeps every word, because no answer of its own shows them", () => {
  const failed = foldCodevalancheAgentRunSteps(previewTurn("run.failed").events)
  assert.deepEqual(failed.narration.map((item) => item.id), ["message:msg_1", "message:msg_2", "message:msg_3"])
  assert.equal(failed.narration[2]!.beforeStepId, null, "after the last step")

  const journal = previewTurn(null)
  const fold = createCodevalancheAgentRunStepFold({ workspaceRoot: ROOT })
  for (const event of journal.events) fold.accept(event)
  assert.deepEqual(fold.snapshot().narration.map((item) => item.id), ["message:msg_1", "message:msg_2", "message:msg_3"])
  // The run ends: its last message becomes the answer and leaves the narration.
  assert.equal(fold.accept(journal.push("run.finished", {})), true)
  assert.deepEqual(fold.snapshot().narration.map((item) => item.id), ["message:msg_1", "message:msg_2"])
  // A delta, a started message and the prompt echo change nothing.
  const before = fold.snapshot()
  assert.equal(fold.accept(journal.codex("item/agentMessage/delta", { id: "msg_4" })), false)
  assert.equal(fold.snapshot(), before)
})

test("Q77: a Claude Code turn keeps its words too; each turn's answer (a steered run has two) stays with the answer entry", () => {
  const journal = createJournal()
  const claude = (line: Record<string, unknown>) => journal.push("evidence.added", {
    toolCallId: "tc_external", capabilityId: "external_agent.run", providerId: "external-agent", kind: "stream_json",
    content: JSON.stringify(line),
  })
  const assistant = (id: string, content: unknown[]) => claude({ type: "assistant", message: { id, type: "message", role: "assistant", content }, parent_tool_use_id: null, session_id: "session-1" })
  journal.started()
  assistant("msg_a", [{ type: "text", text: "I'll read the Vite config first." }, { type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: `${ROOT}\\vite.config.ts` } }])
  claude({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "export default {}" }] }, parent_tool_use_id: null, session_id: "session-1" })
  assistant("msg_b", [{ type: "text", text: "The port is the default one, 5173." }])
  claude({ type: "result", subtype: "success", is_error: false, result: "The port is the default one, 5173.", session_id: "session-1" })
  // A steer starts a second turn; its answer is the transcript's too.
  journal.stdout(`${buildCodevalancheHarnessSteerDeliveredEnvelope({ source: "claude_cli", runId: RUN_ID, messageId: "steer_c2", turnId: "session-1#2" })}\n`)
  assistant("msg_c", [{ type: "text", text: "Checking the dev script as well." }, { type: "tool_use", id: "toolu_2", name: "Read", input: { file_path: `${ROOT}\\package.json` } }])
  claude({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_2", content: "{}" }] }, parent_tool_use_id: null, session_id: "session-1" })
  assistant("msg_d", [{ type: "text", text: "It runs `vite` on 5173 too." }])
  claude({ type: "result", subtype: "success", is_error: false, result: "It runs `vite` on 5173 too.", session_id: "session-1" })
  journal.push("run.finished", {})
  const snapshot = foldCodevalancheAgentRunSteps(journal.events, { workspaceRoot: ROOT })
  assert.deepEqual(snapshot.steps.map((step) => [step.id, step.label]), [["claude:toolu_1", "vite.config.ts"], ["claude:toolu_2", "package.json"]])
  assert.deepEqual(snapshot.narration.map((item) => [item.kind, item.text, item.beforeStepId]), [
    ["message", "I'll read the Vite config first.", "claude:toolu_1"],
    ["steer", "", "claude:toolu_2"],
    ["message", "Checking the dev script as well.", "claude:toolu_2"],
  ])
})

/**
 * Lot fidelitate F1 (9 Oct 2026): the Claude provider now keeps EVERY text
 * block of the turn as its answer (`external_agent.run`'s output). Those words
 * are on screen in the answer, so the steps do not repeat them beside their
 * rows; the rows and the steers stay. A turn that FAILED keeps its words the
 * same way (F2), so its narration is not repeated either.
 */
function playClaudeTurnWithKeptAnswer(ending: "finished" | "failed", keptAnswer: string) {
  const journal = createJournal()
  const claude = (line: Record<string, unknown>) => journal.push("evidence.added", {
    toolCallId: "tc_external", capabilityId: "external_agent.run", providerId: "external-agent", kind: "stream_json",
    content: JSON.stringify(line),
  })
  const assistant = (id: string, content: unknown[]) => claude({ type: "assistant", message: { id, type: "message", role: "assistant", content }, parent_tool_use_id: null, session_id: "session-1" })
  journal.started()
  assistant("msg_a", [{ type: "text", text: "I'll read the Vite config first." }, { type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: `${ROOT}\\vite.config.ts` } }])
  claude({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "export default {}" }] }, parent_tool_use_id: null, session_id: "session-1" })
  journal.stdout(`${buildCodevalancheHarnessSteerDeliveredEnvelope({ source: "claude_cli", runId: RUN_ID, messageId: "steer_c2", turnId: "session-1#1" })}\n`)
  assistant("msg_c", [{ type: "text", text: "Checking the dev script as well." }, { type: "tool_use", id: "toolu_2", name: "Read", input: { file_path: `${ROOT}\\package.json` } }])
  claude({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_2", content: "{}" }] }, parent_tool_use_id: null, session_id: "session-1" })
  assistant("msg_d", [{ type: "text", text: "It runs `vite` on 5173." }])
  if (ending === "finished") {
    claude({ type: "result", subtype: "success", is_error: false, result: "It runs `vite` on 5173.", session_id: "session-1" })
    journal.push("tool.resolved", { toolCallId: "tc_external", capabilityId: "external_agent.run", providerId: "external-agent", output: { assistantMessage: keptAnswer } })
    journal.push("run.finished", {})
  } else {
    claude({ type: "result", subtype: "success", is_error: true, result: "API Error: 500 overloaded", session_id: "session-1" })
    journal.push("tool.failed", { toolCallId: "tc_external", capabilityId: "external_agent.run", providerId: "external-agent",
      output: { assistantMessage: keptAnswer }, error: { code: "claude_cli_error_result", message: "API Error: 500 overloaded" } })
    journal.push("run.failed", { reason: "claude_cli_error_result" })
  }
  return foldCodevalancheAgentRunSteps(journal.events, { workspaceRoot: ROOT })
}

const EVERY_BLOCK = "I'll read the Vite config first.\n\nChecking the dev script as well.\n\nIt runs `vite` on 5173."

for (const ending of ["finished", "failed"] as const) {
  test(`F1: a ${ending} Claude turn whose answer holds every text block does not repeat them beside its steps`, () => {
    const snapshot = playClaudeTurnWithKeptAnswer(ending, EVERY_BLOCK)
    assert.deepEqual(snapshot.steps.map((step) => step.id), ["claude:toolu_1", "claude:toolu_2"], "the rows stay")
    assert.deepEqual(snapshot.narration.map((item) => [item.kind, item.beforeStepId]), [["steer", "claude:toolu_2"]], "the steer stays")
  })
}

test("F1 control: a message the kept answer does not hold is still narrated (a run saved before F1)", () => {
  // Before F1 the answer was only the CLI's `result`, the last block.
  const snapshot = playClaudeTurnWithKeptAnswer("finished", "It runs `vite` on 5173.")
  assert.deepEqual(snapshot.narration.map((item) => [item.kind, item.text]), [
    ["message", "I'll read the Vite config first."],
    ["steer", ""],
    ["message", "Checking the dev script as well."],
  ])
})

test("Q77: the narration is bounded, and the words are redacted like every step text", () => {
  const journal = createJournal()
  journal.started()
  journal.codex("item/completed", agentMessage("msg_secret", "I'll use OPENAI_API_KEY=sk-live-abcdefghijklmnopqrstuvwxyz to call it.", "commentary"))
  journal.codex("item/completed", agentMessage("msg_long", "x".repeat(9_000), "commentary"))
  journal.codex("item/completed", agentMessage("msg_answer", "Done.", "final_answer"))
  journal.push("run.finished", {})
  const snapshot = foldCodevalancheAgentRunSteps(journal.events)
  assert.equal(snapshot.narration.length, 2)
  assert.doesNotMatch(snapshot.narration[0]!.text, /sk-live-abcdefghijklmnopqrstuvwxyz/u)
  assert.equal(snapshot.narration[1]!.text.length, 4_000, "one message is cut to its bound")
  assert.ok(snapshot.narration[1]!.text.endsWith("…"))
})

// ── Q67 ───────────────────────────────────────────────────────────────────

test("Q67: a steered message is kept where it entered the turn, with the words Codex echoed", () => {
  const journal = createJournal()
  journal.started()
  journal.codex("item/completed", userMessage("item_prompt", "Wait 150 seconds.", null))
  journal.codex("item/completed", command("cmd_sleep", "Start-Sleep -Seconds 150"))
  // The steer route's delivery record, as the Codex provider writes it after `turn/steer`.
  journal.stdout(`${buildCodevalancheHarnessSteerDeliveredEnvelope({ source: "codex_cli", runId: RUN_ID, messageId: "steer_7k2", turnId: TURN })}\n`)
  // Codex echoes the steered words as a user message carrying the Studio's id.
  journal.codex("item/completed", userMessage("item_steer", "Also print the date.", "steer_7k2"))
  journal.codex("item/completed", agentMessage("msg_date", "Printing the date as asked.", "commentary"))
  journal.codex("item/completed", command("cmd_date", "Get-Date"))
  journal.codex("item/completed", agentMessage("msg_answer", "Waited 150 s; the date is printed above.", "final_answer"))
  journal.push("run.finished", {})
  const snapshot = foldCodevalancheAgentRunSteps(journal.events)
  assert.deepEqual(snapshot.narration.map((item) => [item.kind, item.text, item.beforeStepId]), [
    ["steer", "Also print the date.", "codex:cmd_date"],
    ["message", "Printing the date as asked.", "codex:cmd_date"],
  ], "between the step it came after and the step it asked for")
  assert.deepEqual(snapshot.steps.map((step) => step.id), ["codex:cmd_sleep", "codex:cmd_date"])
})

test("Q67: a steer whose words the harness does not echo is still marked where it entered; an echo without an id joins its delivery", () => {
  // Claude Code: only the delivery record reaches the run.
  const claude = createJournal()
  claude.started()
  claude.stdout(`${buildCodevalancheHarnessSteerDeliveredEnvelope({ source: "claude_cli", runId: RUN_ID, messageId: "steer_c1", turnId: "session#2" })}\n`)
  claude.push("run.finished", {})
  // It names the message the Studio sent: the conversation's own turn for it (14 Oct 2026, one message, one bubble).
  assert.deepEqual(foldCodevalancheAgentRunSteps(claude.events).narration, [
    { id: "steer:steer_c1", kind: "steer", text: "", beforeStepId: null, messageId: "steer_c1" },
  ])

  // An echo that came first and carried no client id is the same message as the delivery after it.
  const codex = createJournal()
  codex.started()
  codex.codex("item/completed", userMessage("item_prompt", "Build it.", null))
  codex.codex("item/completed", userMessage("item_steer", "Use pnpm instead.", null))
  codex.stdout(`${buildCodevalancheHarnessSteerDeliveredEnvelope({ source: "codex_cli", runId: RUN_ID, messageId: "steer_p9", turnId: TURN })}\n`)
  codex.codex("item/completed", command("cmd_pnpm", "pnpm install"))
  codex.push("run.finished", {})
  assert.deepEqual(foldCodevalancheAgentRunSteps(codex.events).narration.map((item) => [item.kind, item.text, item.beforeStepId, item.messageId]), [
    ["steer", "Use pnpm instead.", "codex:cmd_pnpm", "steer_p9"],
  ])
  // Streamed, the echo says which message it is the moment the delivery names it, not at the next step.
  const live = createCodevalancheAgentRunStepFold()
  const delivery = codex.events.findIndex((event) => event.kind === "tool.stdout" && String((event.payload as { chunk?: unknown }).chunk).includes("harness_steer_delivered"))
  for (const event of codex.events.slice(0, delivery)) live.accept(event)
  assert.equal(live.snapshot().narration[0]?.messageId, undefined)
  assert.equal(live.accept(codex.events[delivery]!), true, "the delivery changed what the turn shows")
  assert.equal(live.snapshot().narration[0]?.messageId, "steer_p9")

  // Given back unread at Stop (23 Dec 2026): it is no part of the turn.
  const returned = createJournal()
  returned.started()
  for (const messageId of ["kept", "returned"]) returned.stdout(`${buildCodevalancheHarnessSteerDeliveredEnvelope({ source: "claude_cli", runId: RUN_ID, messageId, turnId: TURN })}\n`)
  returned.stdout(`${JSON.stringify({ format: "codevalanche.harness_steer_withdrawn.v1", source: "claude_cli", runId: RUN_ID, messageId: "returned", withdrawnAt: "2026-12-23T00:00:00.000Z" })}\n`)
  returned.push("run.cancelled", {})
  assert.deepEqual(foldCodevalancheAgentRunSteps(returned.events).narration.map((item) => item.messageId), ["kept"])

  // A delivery first, then its echo (no client id) completed twice: still one message.
  const repeated = createJournal()
  repeated.started()
  repeated.codex("item/completed", userMessage("item_prompt", "Build it.", null))
  repeated.stdout(`${buildCodevalancheHarnessSteerDeliveredEnvelope({ source: "codex_cli", runId: RUN_ID, messageId: "steer_r2", turnId: TURN })}\n`)
  repeated.codex("item/completed", userMessage("item_steer", "Use pnpm instead.", null))
  repeated.codex("item/completed", userMessage("item_steer", "Use pnpm instead.", null))
  repeated.push("run.finished", {})
  assert.deepEqual(foldCodevalancheAgentRunSteps(repeated.events).narration.map((item) => [item.id, item.text, item.messageId]), [
    ["steer:steer_r2", "Use pnpm instead.", "steer_r2"],
  ])
})

// ── Q76 ───────────────────────────────────────────────────────────────────

/** Two subagents: one spawned with its task (v1 `spawnAgent`), one known only from its activity. */
function subagentTurn() {
  const journal = createJournal()
  journal.started()
  journal.codex("item/completed", userMessage("item_prompt", "Count the source and test files with helpers.", null))
  // The parent turn itself reports as `/root`: never one of its subagents.
  journal.codex("item/started", { type: "subAgentActivity", id: "call_root", kind: "started", agentThreadId: THREAD, agentPath: "/root" })
  const spawn = {
    type: "collabAgentToolCall", id: "call_spawn_a", tool: "spawnAgent", status: "inProgress", senderThreadId: THREAD,
    receiverThreadIds: [], prompt: "List every file under src and report how many there are.", model: null,
    reasoningEffort: null, agentsStates: {},
  }
  journal.codex("item/started", spawn)
  journal.codex("item/completed", { ...spawn, status: "completed", receiverThreadIds: [CHILD_A], agentsStates: { [CHILD_A]: { status: "pendingInit", message: null } } })
  const startedA = { type: "subAgentActivity", id: "call_act_a1", kind: "started", agentThreadId: CHILD_A, agentPath: "/root/src_files" }
  journal.codex("item/started", startedA)
  journal.codex("item/completed", startedA)
  const startedB = { type: "subAgentActivity", id: "call_act_b1", kind: "started", agentThreadId: CHILD_B, agentPath: "/root/test_files" }
  journal.codex("item/started", startedB)
  journal.codex("item/completed", startedB)
  // The owner's journal: `wait` with no receivers and no states when it starts.
  const wait = {
    type: "collabAgentToolCall", id: "call_wait_1", tool: "wait", status: "inProgress", senderThreadId: THREAD,
    receiverThreadIds: [], prompt: null, model: null, reasoningEffort: null, agentsStates: {},
  }
  journal.codex("item/started", wait)
  journal.codex("item/completed", { ...wait, status: "completed", receiverThreadIds: [CHILD_A], agentsStates: { [CHILD_A]: { status: "completed", message: "There are 12 files under src." } } })
  const doneA = { type: "subAgentActivity", id: "call_act_a2", kind: "completed", agentThreadId: CHILD_A, agentPath: "/root/src_files" }
  journal.codex("item/started", doneA)
  journal.codex("item/completed", doneA)
  const waitB = { ...wait, id: "call_wait_2" }
  journal.codex("item/started", waitB)
  journal.codex("item/completed", { ...waitB, status: "completed", receiverThreadIds: [CHILD_B], agentsStates: { [CHILD_B]: { status: "completed", message: "There are 4 test files." } } })
  const waitC = { ...wait, id: "call_wait_3" }
  journal.codex("item/started", waitC)
  journal.codex("item/completed", { ...waitC, status: "completed" })
  const doneB = { type: "subAgentActivity", id: "call_act_b2", kind: "completed", agentThreadId: CHILD_B, agentPath: "/root/test_files" }
  journal.codex("item/started", doneB)
  journal.codex("item/completed", doneB)
  journal.codex("item/completed", agentMessage("msg_answer", "src has 12 files and tests has 4.", "final_answer"))
  journal.push("run.finished", {})
  return journal
}

test("Q76: each Codex subagent is one row with its name, task, end and result; the waits are folded into them", () => {
  const snapshot = foldCodevalancheAgentRunSteps(subagentTurn().events, { workspaceRoot: ROOT })
  assert.deepEqual(snapshot.steps.map((step) => ({
    id: step.id, kind: step.kind, label: step.label, status: step.status, toolName: step.toolName, subagent: step.subagent,
  })), [
    {
      id: `subagent:${CHILD_A}`, kind: "subagent", label: "src_files", status: "done", toolName: null,
      subagent: { path: "/root/src_files", task: "List every file under src and report how many there are.", result: "There are 12 files under src." },
    },
    {
      id: `subagent:${CHILD_B}`, kind: "subagent", label: "test_files", status: "done", toolName: null,
      subagent: { path: "/root/test_files", task: null, result: "There are 4 test files." },
    },
  ])
  assert.equal(snapshot.totalStepCount, 2, "two subagents, no wait rows, no row for the parent turn")
  assert.ok(snapshot.steps.every((step) => step.durationMs !== null && step.durationMs > 0), "from first sight to its end")
  assert.deepEqual(parseCodevalancheAgentRunStepsSnapshot(JSON.parse(JSON.stringify(snapshot))), snapshot)
})

test("Q76: a subagent still running when the turn ended is stopped, not done", () => {
  const journal = createJournal()
  journal.started()
  const started = { type: "subAgentActivity", id: "call_act", kind: "started", agentThreadId: CHILD_A, agentPath: "/root/src_files" }
  journal.codex("item/started", started)
  journal.codex("item/completed", started)
  journal.push("run.cancelled", {})
  const [row] = foldCodevalancheAgentRunSteps(journal.events).steps
  assert.equal(row?.status, "stopped")
})

test("Q76: the Subagents panel and the transcript row read the same Codex subagents", () => {
  const journal = subagentTurn()
  const state = {
    ...createEmptyCodevalancheAgentRunState(),
    runId: RUN_ID,
    status: "finished",
    toolCalls: [{ toolCallId: "tc_external", capabilityId: "external_agent.run", status: "resolved", input: {} }],
  }
  const projection = buildCodevalancheAgentStudioProjection({ state: state as never, events: journal.events })
  assert.deepEqual(projection.childActivities.map((child) => ({
    source: child.source, childId: child.childId, parentChildId: child.parentChildId, label: child.label,
    status: child.status, detail: child.detail, resultPreview: child.resultPreview,
  })), [
    {
      source: "codex_app_server", childId: CHILD_A, parentChildId: null, label: "src_files", status: "finished",
      detail: "List every file under src and report how many there are.", resultPreview: "There are 12 files under src.",
    },
    {
      source: "codex_app_server", childId: CHILD_B, parentChildId: null, label: "test_files", status: "finished",
      detail: undefined, resultPreview: "There are 4 test files.",
    },
  ])
  for (const child of projection.childActivities) {
    assert.equal(new Date(child.startedAt!).toISOString(), child.startedAt, "timestamps the panel can count from")
    assert.equal(new Date(child.updatedAt!).toISOString(), child.updatedAt)
  }

  // A subagent that never reported its end before the run ended is not "working" forever.
  const unfinished = createJournal()
  unfinished.started()
  unfinished.codex("item/started", { type: "subAgentActivity", id: "call_act", kind: "started", agentThreadId: CHILD_A, agentPath: "/root/src_files/deep" })
  unfinished.push("run.failed", {})
  const [child] = buildCodevalancheAgentStudioProjection({ state: state as never, events: unfinished.events }).childActivities
  assert.equal(child?.status, "failed")
  assert.equal(child?.label, "deep")

  // Defect 10: a subagent Codex itself reports interrupted is stopped, not failed.
  const interrupted = createJournal()
  interrupted.started()
  interrupted.codex("item/started", { type: "subAgentActivity", id: "call_act", kind: "started", agentThreadId: CHILD_A, agentPath: "/root/src_files" })
  interrupted.codex("item/completed", { type: "subAgentActivity", id: "call_stop", kind: "interrupted", agentThreadId: CHILD_A, agentPath: "/root/src_files" })
  interrupted.push("run.finished", {})
  const [stopped] = buildCodevalancheAgentStudioProjection({ state: state as never, events: interrupted.events }).childActivities
  assert.equal(stopped?.status, "stopped")
})

test("Q76: Codex subagent items are presented as subagent events, not as generic ones", () => {
  const activity = projectCodevalancheHarnessSemanticEvent({
    harnessId: "codex",
    raw: { type: "item/started", item: { type: "subAgentActivity", id: "call_x", kind: "started", agentThreadId: CHILD_A, agentPath: "/root/src_files" } },
  })
  assert.deepEqual(activity.presentation, { kind: "known", component: "subagent", label: "subagent · item/started" })
  const wait = projectCodevalancheHarnessSemanticEvent({
    harnessId: "codex",
    raw: { type: "item/completed", item: { type: "collabAgentToolCall", id: "call_w", tool: "wait", status: "completed", senderThreadId: THREAD, receiverThreadIds: [], prompt: null, model: null, reasoningEffort: null, agentsStates: {} } },
  })
  assert.equal(wait.presentation.kind, "known")
  assert.equal(wait.presentation.component, "subagent")
})
