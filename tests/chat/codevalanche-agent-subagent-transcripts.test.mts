/**
 * Owner, 11 Oct 2026: a subagent's detail is its TRANSCRIPT -- what it was
 * asked, what it said, its tool calls, its report as Markdown, how long it
 * worked and how big it got -- never the delivery receipt its Agent tool result
 * is when it handed its report back through `SubagentHandback`.
 *
 * Runs the REAL fold (`codevalancheAgentSubagentTranscripts.ts`) over Claude
 * Code's own stream-json frames as the run's journal keeps them (nested frames
 * carry `parent_tool_use_id`), and over Codex's semantic events, where only the
 * root thread reaches the run.
 */
import assert from "node:assert/strict"
import test from "node:test"

import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import {
  createCodevalancheAgentSubagentTranscriptFold,
  foldCodevalancheAgentSubagentSummaries,
  foldCodevalancheAgentSubagentTranscript,
  parseCodevalancheAgentSubagentTranscript,
} from "../../lib/agent/codevalancheAgentSubagentTranscripts.ts"
import { projectCodevalancheHarnessSemanticEvent } from "../../lib/desktop/codevalancheDesktopHarnessSemanticEvent.ts"

const PROJECT = "C:\\Users\\me\\projects\\shop"
const BASE_MS = Date.parse("2026-10-11T08:00:00.000Z")
const AGENT = "toolu_01AgentExplore"
const RECEIPT = [
  "This agent's report was delivered to you as a SubagentHandback message above.",
  "agentId: a1b2c3d4e5f6",
  "<usage>total_tokens: 48213",
  "tool_uses: 7",
  "duration_ms: 252000</usage>",
].join("\n")
const REPORT = "## Findings\n\n- `src/cart.ts` drops the discount on refresh.\n- Fixed in `applyDiscount`."

function journal(runId = "run_sub") {
  let seq = 0
  const events: CodevalancheAgentEvent[] = []
  const push = (kind: CodevalancheAgentEvent["kind"], payload: unknown, atMs?: number) => {
    seq += 1
    const event = { v: 1, runId, seq, ts: new Date(atMs ?? BASE_MS + seq * 1000).toISOString(), kind, payloadV: 1, payload } as CodevalancheAgentEvent
    events.push(event)
    return event
  }
  const line = (frame: Record<string, unknown>, atMs?: number) => push("evidence.added", {
    toolCallId: "tc", capabilityId: "external_agent.run", providerId: "external-agent", kind: "stream_json", content: JSON.stringify(frame),
  }, atMs)
  const assistant = (parent: string | null, content: unknown[], usage?: Record<string, number>) =>
    line({ type: "assistant", message: { id: `msg_${seq + 1}`, content, ...(usage ? { usage } : {}) }, parent_tool_use_id: parent })
  const result = (parent: string | null, toolUseId: string, content: string, extra: Record<string, unknown> = {}) =>
    line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: toolUseId, content }] }, parent_tool_use_id: parent, ...extra })
  const codex = (method: string, item: Record<string, unknown>) => push("evidence.added", {
    toolCallId: "tc", capabilityId: "external_agent.run", providerId: "external-agent", kind: "stream_json",
    content: JSON.stringify(projectCodevalancheHarnessSemanticEvent({ harnessId: "codex", raw: { type: method, threadId: "thread_root", turnId: "turn_1", item } })),
  })
  push("run.started", { actor: { id: "u", kind: "local_user" }, workspace: { id: "w1", rootRef: `local:${PROJECT}` } }, BASE_MS)
  return { events, push, line, assistant, result, codex }
}

/** One Claude Code agent from its call to its report, as the CLI streams it. */
function explorerRun() {
  const run = journal()
  run.assistant(null, [{ type: "tool_use", id: AGENT, name: "Agent", input: { description: "Find the cart bug", subagent_type: "Explore", prompt: "Look through src/ and find why the discount disappears." } }])
  run.assistant(AGENT, [{ type: "text", text: "I'll start with the cart module." }], { input_tokens: 9000, cache_read_input_tokens: 3000, output_tokens: 120 })
  run.assistant(AGENT, [{ type: "tool_use", id: "toolu_grep", name: "Grep", input: { pattern: "discount", path: `${PROJECT}\\src` } }])
  run.result(AGENT, "toolu_grep", "src/cart.ts:14: discount = 0")
  run.assistant(AGENT, [{ type: "tool_use", id: "toolu_read", name: "Read", input: { file_path: `${PROJECT}\\src\\cart.ts` } }])
  run.result(AGENT, "toolu_read", "export function applyDiscount() {}")
  run.assistant(AGENT, [{ type: "text", text: "The refresh path resets it." }])
  return run
}

function finishExplorer(run: ReturnType<typeof journal>) {
  run.assistant(AGENT, [{ type: "tool_use", id: "toolu_handback", name: "SubagentHandback", input: { message: REPORT } }])
  run.result(AGENT, "toolu_handback", "Delivered.")
  run.result(null, AGENT, RECEIPT, { tool_use_result: { status: "completed", totalTokens: 48213, totalDurationMs: 252000, totalToolUseCount: 7 } })
}

test("a handed-back agent reads as its own transcript and report, never as the delivery receipt", () => {
  const run = explorerRun()
  finishExplorer(run)
  run.push("run.finished", {})
  const transcript = foldCodevalancheAgentSubagentTranscript(run.events, AGENT)
  assert.ok(transcript)
  assert.equal(transcript.label, "Find the cart bug")
  assert.equal(transcript.role, "Explore")
  assert.equal(transcript.prompt, "Look through src/ and find why the discount disappears.")
  assert.equal(transcript.status, "finished")
  assert.equal(transcript.report, REPORT, "the report is the handback, Markdown as written")
  const whole = JSON.stringify(transcript)
  assert.doesNotMatch(whole, /report was delivered|agentId|<usage>|Delivered\./u, "nothing of the receipt reaches the transcript")
  // The harness's own numbers.
  assert.equal(transcript.tokens, 48213)
  assert.equal(transcript.tokensEstimated, false)
  assert.equal(transcript.durationMs, 252000)
  assert.equal(transcript.toolUses, 7)
  // Its words and steps, in order; the handback is not a step.
  assert.ok(transcript.steps)
  assert.deepEqual(transcript.steps.steps.map((step) => step.kind), ["search", "file_read"])
  assert.equal(transcript.steps.steps[1]!.label, "src/cart.ts", "paths read relative to the project, as the turn's do")
  assert.deepEqual(transcript.steps.narration.map((item) => item.text), ["I'll start with the cart module.", "The refresh path resets it."])
  // Its last words sat before the handback call, which is not a step: they stay after its steps, not at the top.
  assert.equal(transcript.steps.narration.at(-1)!.beforeStepId, null)
  // The wire keeps it whole.
  assert.deepEqual(parseCodevalancheAgentSubagentTranscript(JSON.parse(JSON.stringify(transcript))), transcript)
})

test("without a handback the report is the tool result with its receipt lines taken out", () => {
  const run = journal()
  run.assistant(null, [{ type: "tool_use", id: AGENT, name: "Task", input: { description: "Summarise the README", subagent_type: "general-purpose", prompt: "Read README.md" } }])
  run.assistant(AGENT, [{ type: "text", text: "Reading it now." }])
  run.result(null, AGENT, "The README explains setup in three steps.\nagentId: zz99\n<usage>total_tokens: 1200\ntool_uses: 1\nduration_ms: 9000</usage>")
  run.push("run.finished", {})
  const transcript = foldCodevalancheAgentSubagentTranscript(run.events, AGENT)!
  assert.equal(transcript.report, "The README explains setup in three steps.")
  assert.equal(transcript.tokens, 1200)
  assert.equal(transcript.durationMs, 9000)
  assert.deepEqual(transcript.steps!.narration.map((item) => item.text), ["Reading it now."])
})

test("a working agent's transcript is live: it grows with each frame, says its size as an estimate, and is the same object while nothing changed", () => {
  const run = explorerRun()
  const fold = createCodevalancheAgentSubagentTranscriptFold({ workspaceRoot: PROJECT })
  for (const event of run.events) fold.accept(event)
  const working = fold.get(AGENT)!
  assert.equal(working.status, "working")
  assert.equal(working.report, null, "no report before the agent ends")
  assert.equal(working.tokens, 12120)
  assert.equal(working.tokensEstimated, true)
  assert.equal(working.steps!.steps.length, 2)
  // Nothing new for this agent: the same transcript, so a memoized row does not re-render.
  run.push("tool.stdout", { toolCallId: "tc", capabilityId: "external_agent.run", chunk: "noise\n" })
  fold.accept(run.events.at(-1)!)
  assert.equal(fold.get(AGENT), working)
  // A new step arrives: a new transcript with it.
  run.assistant(AGENT, [{ type: "tool_use", id: "toolu_test", name: "Bash", input: { command: "npm test", description: "Run the cart tests" } }])
  fold.accept(run.events.at(-1)!)
  const grown = fold.get(AGENT)!
  assert.notEqual(grown, working)
  assert.equal(grown.steps!.steps.at(-1)!.description, "Run the cart tests")
  assert.equal(grown.steps!.steps.at(-1)!.status, "running")
  // Task progress from the harness is its latest line.
  run.line({ type: "system", subtype: "task_progress", task_id: "task_1", tool_use_id: AGENT, description: "Find the cart bug", summary: "Running the cart tests", usage: { total_tokens: 20000, tool_uses: 3, duration_ms: 61000 } })
  fold.accept(run.events.at(-1)!)
  assert.equal(fold.get(AGENT)!.progress, "Running the cart tests")
  assert.equal(fold.get(AGENT)!.tokens, 20000)
  assert.equal(fold.get(AGENT)!.tokensEstimated, false)
  // It ends: the report, the harness's total, and no progress line.
  finishExplorer(run)
  for (const event of run.events.slice(-3)) fold.accept(event)
  const ended = fold.get(AGENT)!
  assert.equal(ended.status, "finished")
  assert.equal(ended.report, REPORT)
  assert.equal(ended.progress, null)
  assert.equal(ended.tokens, 48213)
  assert.equal(ended.steps!.steps.at(-1)!.status, "stopped", "a step still open when the agent ended stops with it")
})

test("a background agent outlives the turn until the harness says it ended; a foreground one stops with the turn", () => {
  const run = journal()
  run.assistant(null, [
    { type: "tool_use", id: "toolu_bg", name: "Agent", input: { description: "Watch the build", subagent_type: "general-purpose", prompt: "Watch", run_in_background: true } },
    { type: "tool_use", id: "toolu_fg", name: "Agent", input: { description: "Read the docs", subagent_type: "Explore", prompt: "Read" } },
  ])
  run.line({ type: "system", subtype: "task_started", task_id: "task_bg", tool_use_id: "toolu_bg", task_type: "local_agent", is_backgrounded: true })
  run.result(null, "toolu_bg", "Async agent launched successfully.\nagentId: bg1", { tool_use_result: { status: "async_launched" } })
  run.push("run.finished", {})
  const atTurnEnd = foldCodevalancheAgentSubagentSummaries(run.events, { status: "finished", finishedAt: run.events.at(-1)!.ts })
  const status = (summaries: typeof atTurnEnd, id: string) => summaries.find((item) => item.childId === id)?.status
  assert.equal(status(atTurnEnd, "toolu_bg"), "working", "the launch receipt is not its end")
  assert.equal(status(atTurnEnd, "toolu_fg"), "stopped")
  run.line({ type: "system", subtype: "task_notification", task_id: "task_bg", status: "completed", usage: { total_tokens: 5100, tool_uses: 2, duration_ms: 30000 } })
  const later = foldCodevalancheAgentSubagentSummaries(run.events)
  const bg = later.find((item) => item.childId === "toolu_bg")!
  assert.equal(bg.status, "finished")
  assert.equal(bg.tokens, 5100)
  assert.equal(bg.durationMs, 30000)
  assert.equal(foldCodevalancheAgentSubagentTranscript(run.events, "toolu_bg")!.report, null, "the receipt is never its report")
})

test("Codex: an agent is its task and what it returned, with no steps and no made-up size", () => {
  const run = journal("run_codex")
  const child = "019a0000-0000-7000-8000-0000000000c1"
  const spawn = { type: "collabAgentToolCall", id: "call_spawn", tool: "spawnAgent", status: "inProgress", senderThreadId: "thread_root", receiverThreadIds: [], prompt: "Count the files under src.", model: null, reasoningEffort: null, agentsStates: {} }
  run.codex("item/started", spawn)
  run.codex("item/completed", { ...spawn, status: "completed", receiverThreadIds: [child], agentsStates: { [child]: { status: "pendingInit", message: null } } })
  run.codex("item/completed", { type: "subAgentActivity", id: "act_1", kind: "started", agentThreadId: child, agentPath: "/root/src_files" })
  const wait = { type: "collabAgentToolCall", id: "call_wait", tool: "wait", status: "completed", senderThreadId: "thread_root", receiverThreadIds: [child], prompt: null, model: null, reasoningEffort: null, agentsStates: { [child]: { status: "completed", message: "There are 12 files under src." } } }
  run.codex("item/completed", wait)
  run.push("run.finished", {})
  const transcript = foldCodevalancheAgentSubagentTranscript(run.events, child)
  assert.ok(transcript, "the Codex agent is known by its thread")
  assert.equal(transcript.source, "codex")
  assert.equal(transcript.prompt, "Count the files under src.")
  assert.equal(transcript.report, "There are 12 files under src.")
  assert.equal(transcript.status, "finished")
  assert.equal(transcript.steps, null, "Codex does not stream a subagent's own thread to the run")
  assert.equal(transcript.tokens, null)
})

test("a foreground child ignores an early terminal event and settles on the parent verdict alone", () => {
  const run = journal()
  run.assistant(null, [{ type: "tool_use", id: AGENT, name: "Agent", input: { description: "Read docs", prompt: "Read" } }])
  run.push("run.cancelled", {})
  const fold = createCodevalancheAgentSubagentTranscriptFold()
  for (const event of run.events) fold.accept(event)
  assert.equal(fold.get(AGENT)?.status, "working")
  const state = { status: "cancelled" as const, finishedAt: run.events.at(-1)!.ts }
  assert.equal(fold.acceptRunState(state), true)
  assert.equal(fold.get(AGENT)?.status, "stopped")
  assert.equal(fold.acceptRunState(state), false)
  const late = createCodevalancheAgentSubagentTranscriptFold()
  late.acceptRunState(state)
  for (const event of run.events.slice(0, -1)) late.accept(event)
  assert.equal(late.get(AGENT)?.status, "stopped")
})
