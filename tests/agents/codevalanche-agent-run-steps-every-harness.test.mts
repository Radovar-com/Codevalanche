/**
 * Owner, 11 Oct 2026: the Steps group -- one row per tool call, the harness's
 * own description first, and the summary line -- for EVERY harness, not only
 * Claude Code and Codex. Gemini CLI, ZCode and the DeepSeek harness report their
 * tool calls on their own wire; `codevalancheAgentRunHarnessToolCalls.ts` reads
 * them as Claude Code's calls and the fold describes them with Claude Code's
 * describer. The frames below are the recorded wire shapes:
 *
 *   Gemini CLI 0.63.0 `--output-format stream-json`: `tool_use {tool_name,
 *     tool_id, parameters}` / `tool_result {tool_id, status, output?, error?}`
 *     (geminiCliStreamCollector.ts), its built-in tools as the installed CLI
 *     names them (`run_shell_command {command, description, dir_path}`,
 *     `read_file {file_path}`, `replace`, `grep_search {pattern, dir_path}`,
 *     `google_web_search {query}`, `invoke_agent {agent_name, prompt}`).
 *   ZCode 0.16.9 `session/event` (the shapes of
 *     codevalanche-native-subagents-every-harness.test.mts).
 *   ACP `session/update` `tool_call` / `tool_call_update` (Agent Client
 *     Protocol schema: toolCallId, title, kind, status, rawInput, locations,
 *     content), as the DeepSeek harness adapter journals them.
 */
import assert from "node:assert/strict"
import test from "node:test"
import cases from "../fixtures/fn3-agent-runtime/foreground-command-progress.json" with { type: "json" }

import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

const { foldCodevalancheAgentRunSteps } = await import("../../lib/agent/codevalancheAgentRunSteps.ts")
const { projectCodevalancheHarnessSemanticEvent } = await import("../../lib/desktop/codevalancheDesktopHarnessSemanticEvent.ts")
const { createDeepseekHarnessAcpClient } = await import("../../lib/desktop/deepseekHarnessExternalAgentProvider.ts")
const { formatCodevalancheAgentRunStepsSummary } = await import("../../app/studio/_components/codevalancheAgentRunStepsSummary.ts")
type CodevalancheAgentEvent = import("../../lib/agent/codevalancheAgentPlatformKernel.ts").CodevalancheAgentEvent

const ROOT = "C:/repo/shop"
const BASE_MS = Date.parse("2026-10-11T09:00:00.000Z")
const at = (seconds: number) => new Date(BASE_MS + seconds * 1000).toISOString()

function journal(harnessId: string | null) {
  const events: CodevalancheAgentEvent[] = []
  const push = (kind: string, payload: Record<string, unknown>, seconds = events.length) =>
    events.push({ runId: "run_steps", seq: events.length + 1, ts: at(seconds), kind, payload } as unknown as CodevalancheAgentEvent)
  if (harnessId) {
    push("run.started", { workspace: { id: "w1", rootRef: `local:${ROOT}` }, engine: { selectedModelId: "x:y", source: "manual", modelChoice: { connectionId: "c1", harnessId } } })
  }
  const base = { toolCallId: "tc", capabilityId: "external_agent.run", providerId: "external-agent" }
  return {
    events,
    stdout: (chunk: string) => push("tool.stdout", { ...base, chunk }),
    evidence: (content: string) => push("evidence.added", { ...base, kind: "stream_json", content }),
    end: () => push("run.finished", {}),
  }
}

const rows = (events: readonly CodevalancheAgentEvent[]) => foldCodevalancheAgentRunSteps(events).steps.map((step) => ({
  id: step.id, kind: step.kind, label: step.label, status: step.status,
  ...(step.description ? { description: step.description } : {}),
  ...(step.fileAction ? { fileAction: step.fileAction } : {}),
  ...(step.output ? { output: step.output.lines.join("\n") } : {}),
}))

for (const [harness, frames] of Object.entries(cases)) {
  test(harness + " replaces cumulative shell output while running and ignores a late sample", () => {
    const run = journal(harness)
    const emit = (raw: Record<string, unknown>) => run.evidence(JSON.stringify({
      schema: "codevalanche.harness_semantic_event.v1", harnessId: harness, eventType: raw.type ?? "unknown", raw,
    }))
    frames.slice(0, 3).forEach(emit)
    const [step] = rows(run.events)
    assert.equal(step?.label, "npm run build")
    assert.equal(step?.status, "running")
    assert.equal(step?.output, "compile\nlink")
    emit(frames[3]!)
    emit(frames[2]!)
    assert.deepEqual(rows(run.events), [{ ...step, output: "finished", status: "done" }])
  })
}

test("acp: the app's own ACP connection shows only shell calls as rows", () => {
  const run = journal("acp")
  run.evidence(JSON.stringify({
    schema: "codevalanche.harness_semantic_event.v1", harnessId: "acp", eventType: "session/update",
    raw: { type: "session/update", update: { sessionUpdate: "tool_call", toolCallId: "read", kind: "read", title: "Read file", rawInput: { path: "src/a.ts" } } },
  }))
  assert.deepEqual(rows(run.events), [])
})

// ── Gemini CLI ───────────────────────────────────────────────────────────

function geminiTurn() {
  const lines = [
    { type: "init", timestamp: at(0), session_id: "6b1f0f2a", model: "gemini-3-pro-preview" },
    { type: "tool_use", timestamp: at(1), tool_name: "run_shell_command", tool_id: "run_shell_command-1", parameters: { command: "npm test -- cart", description: "Run the cart tests", dir_path: ROOT } },
    { type: "tool_result", timestamp: at(3), tool_id: "run_shell_command-1", status: "success", output: "1 failing: applies the discount" },
    { type: "tool_use", timestamp: at(4), tool_name: "grep_search", tool_id: "grep_search-2", parameters: { pattern: "discount", dir_path: `${ROOT}/src` } },
    { type: "tool_result", timestamp: at(4), tool_id: "grep_search-2", status: "success", output: "src/cart.ts:14" },
    { type: "tool_use", timestamp: at(5), tool_name: "read_file", tool_id: "read_file-3", parameters: { file_path: `${ROOT}/src/cart.ts` } },
    { type: "tool_result", timestamp: at(5), tool_id: "read_file-3", status: "success" },
    { type: "tool_use", timestamp: at(6), tool_name: "replace", tool_id: "replace-4", parameters: { file_path: `${ROOT}/src/cart.ts`, old_string: "discount = 0", new_string: "discount = rate" } },
    { type: "tool_result", timestamp: at(7), tool_id: "replace-4", status: "error", error: { type: "edit_no_occurrence_found", message: "Failed to edit, 0 occurrences found" } },
    { type: "tool_use", timestamp: at(8), tool_name: "google_web_search", tool_id: "google_web_search-5", parameters: { query: "javascript rounding money" } },
    { type: "message", timestamp: at(9), role: "assistant", content: "The discount is reset in cart.ts.", delta: true },
  ].map((line) => JSON.stringify(line)).join("\n") + "\n"
  return lines
}

test("Gemini CLI: each tool call is a step row, the shell call's own description first", () => {
  const run = journal("gemini-cli")
  const text = geminiTurn()
  // The CLI's stdout arrives in arbitrary chunks; a line split across two is read once, whole.
  run.stdout(text.slice(0, 157))
  run.stdout(text.slice(157, 900))
  run.stdout(text.slice(900))
  assert.deepEqual(rows(run.events), [
    { id: "gemini:run_shell_command-1", kind: "command", label: "npm test -- cart", status: "done", description: "Run the cart tests", output: "1 failing: applies the discount" },
    { id: "gemini:grep_search-2", kind: "search", label: "discount · src", status: "done", output: "src/cart.ts:14" },
    { id: "gemini:read_file-3", kind: "file_read", label: "src/cart.ts", status: "done" },
    { id: "gemini:replace-4", kind: "file_edit", label: "src/cart.ts", status: "failed", fileAction: "edit", output: "Failed to edit, 0 occurrences found" },
    { id: "gemini:google_web_search-5", kind: "web", label: "javascript rounding money", status: "running" },
  ])
  run.end()
  const settled = foldCodevalancheAgentRunSteps(run.events)
  assert.equal(settled.steps.at(-1)?.status, "stopped", "a call still open when the turn ended stopped with it")
  assert.equal(formatCodevalancheAgentRunStepsSummary(settled.steps, "en"), "Ran 1 command, searched once, read 1 file, didn't change 1 file, and searched the web once",
    "the replace found 0 occurrences: the file was not edited (Astra's Linux audit, 17 Dec 2026)")
})

test("Gemini CLI: a view that joined after the run's start still reads the calls; another harness's stdout is never read as Gemini's", () => {
  const joined = journal(null)
  joined.stdout(geminiTurn())
  assert.equal(rows(joined.events).length, 5)
  const claude = journal("claude-code")
  claude.stdout(geminiTurn())
  assert.deepEqual(rows(claude.events), [])
})

test("Gemini CLI: an agent call is a subagent row, and an unknown tool keeps its own name and main argument", () => {
  const run = journal("gemini-cli")
  run.stdout([
    { type: "tool_use", timestamp: at(1), tool_name: "invoke_agent", tool_id: "agent-1", parameters: { agent_name: "codebase_investigator", prompt: "Find the cart bug" } },
    { type: "tool_result", timestamp: at(9), tool_id: "agent-1", status: "success", output: "cart.ts resets the discount" },
    { type: "tool_use", timestamp: at(10), tool_name: "list_directory", tool_id: "ls-2", parameters: { dir_path: `${ROOT}/src` } },
    { type: "tool_use", timestamp: at(11), tool_name: "mcp_github_search_issues", tool_id: "mcp-3", parameters: { query: "discount" } },
  ].map((line) => JSON.stringify(line)).join("\n") + "\n")
  assert.deepEqual(rows(run.events).map(({ id, kind, label }) => ({ id, kind, label })), [
    { id: "gemini:agent-1", kind: "subagent", label: "codebase_investigator" },
    { id: "gemini:ls-2", kind: "search", label: "src" },
    { id: "gemini:mcp-3", kind: "tool", label: "discount" },
  ])
})

// ── ZCode ────────────────────────────────────────────────────────────────

function zcodeLine(seq: number, type: string, payload: Record<string, unknown>) {
  return JSON.stringify({ harnessId: "zcode", eventId: `evt_${seq}`, sessionId: "sess_1", turnId: "turn_1", seq, timestamp: BASE_MS + seq * 1000, type, payload })
}

test("ZCode: its tool calls are step rows, with the input the model streamed, and an agent's own calls stay out", () => {
  const run = journal("zcode")
  // Streamed input: the whole call on model.streaming, then `scheduled` without it.
  run.evidence(zcodeLine(2, "model.streaming", { kind: "tool_call", toolCallId: "call_bash", toolName: "Bash", input: { command: "npm test", description: "Run the test suite" } }))
  run.evidence(zcodeLine(3, "tool.updated", { kind: "scheduled", toolCallId: "call_bash", toolName: "Bash", inputOmitted: true, inputRef: "model_stream" }))
  run.evidence(zcodeLine(4, "tool.updated", { kind: "started", toolCallId: "call_bash", startedAt: BASE_MS + 4000 }))
  run.evidence(zcodeLine(5, "tool.updated", { kind: "result", toolCallId: "call_bash", toolName: "Bash", result: { success: true, content: [{ type: "text", text: "12 passing" }] }, duration: 2100 }))
  run.evidence(zcodeLine(6, "tool.updated", { kind: "scheduled", toolCallId: "call_edit", toolName: "Edit", input: { file_path: `${ROOT}/src/cart.ts`, old_string: "a", new_string: "b" } }))
  run.evidence(zcodeLine(7, "tool.updated", { kind: "error", toolCallId: "call_edit", error: { type: "ToolCancelled", code: "TOOL_CANCELLED", message: "cancelled" } }))
  // The order can be the other way round: scheduled first, the streamed input after.
  run.evidence(zcodeLine(8, "tool.updated", { kind: "scheduled", toolCallId: "call_read", toolName: "Read", inputOmitted: true }))
  run.evidence(zcodeLine(9, "model.streaming", { kind: "tool_call", toolCallId: "call_read", toolName: "Read", input: { file_path: `${ROOT}/README.md` } }))
  // An agent's own call, mirrored into the parent session, is the agent's.
  run.evidence(zcodeLine(10, "tool.updated", { source: "subagent", parentToolCallId: "call_agent", childToolCallId: "child_grep", kind: "scheduled", toolCallId: "m_grep", toolName: "Grep", input: { pattern: "x" } }))
  assert.deepEqual(rows(run.events), [
    { id: "zcode:call_bash", kind: "command", label: "npm test", status: "done", description: "Run the test suite", output: "12 passing" },
    { id: "zcode:call_edit", kind: "file_edit", label: "src/cart.ts", status: "stopped", fileAction: "edit", output: "cancelled" },
    { id: "zcode:call_read", kind: "file_read", label: "README.md", status: "running" },
  ])
})

// ── DeepSeek harness (ACP) ───────────────────────────────────────────────

function acpLine(update: Record<string, unknown>) {
  return JSON.stringify(projectCodevalancheHarnessSemanticEvent({ harnessId: "deepseek-harness", raw: { type: "session/update", sessionId: "acp-1", update } }))
}

test("DeepSeek harness: ACP tool calls are step rows, the harness's own title as the description", () => {
  const run = journal("deepseek-harness")
  run.evidence(acpLine({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Run the cart tests", kind: "execute", status: "pending", rawInput: { command: "pytest tests/test_cart.py" } }))
  run.evidence(acpLine({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "in_progress" }))
  run.evidence(acpLine({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", content: [{ type: "content", content: { type: "text", text: "3 passed" } }] }))
  run.evidence(acpLine({ sessionUpdate: "tool_call", toolCallId: "t2", title: "Read cart.py", kind: "read", status: "pending", locations: [{ path: `${ROOT}/cart.py` }] }))
  run.evidence(acpLine({ sessionUpdate: "tool_call_update", toolCallId: "t2", status: "failed", content: [{ type: "content", content: { type: "text", text: "permission denied" } }] }))
  run.evidence(acpLine({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } }))
  assert.deepEqual(rows(run.events), [
    { id: "acp:t1", kind: "command", label: "pytest tests/test_cart.py", status: "done", description: "Run the cart tests", output: "3 passed" },
    { id: "acp:t2", kind: "file_read", label: "cart.py", status: "failed", description: "Read cart.py", output: "permission denied" },
  ])
  assert.equal(formatCodevalancheAgentRunStepsSummary(foldCodevalancheAgentRunSteps(run.events).steps, "en"), "Ran 1 command and read 1 file")
})

test("DeepSeek harness: the ACP client hands its tool calls over verbatim and never as answer text", () => {
  const answer: string[] = []
  const calls: Record<string, unknown>[] = []
  const client = createDeepseekHarnessAcpClient({
    write: () => {},
    onAssistantText: (text) => answer.push(text),
    onToolCall: (params) => calls.push(params),
    resolvePermission: async () => "deny",
  })
  const update = { sessionUpdate: "tool_call", toolCallId: "t1", title: "List files", kind: "read", status: "pending", content: { type: "text", text: "not an answer" } }
  client.acceptChunk(`${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-1", update } })}\n`)
  client.acceptChunk(`${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } } } })}\n`)
  assert.deepEqual(calls, [{ sessionId: "acp-1", update }])
  assert.deepEqual(answer, ["Hello"])
})
