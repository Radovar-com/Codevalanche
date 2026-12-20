import "./_helpers/codevalancheTestSandboxIsolate.mts"

import assert from "node:assert/strict"
import test from "node:test"

import {
  parseCodevalancheAgentChildActivityEnvelope,
} from "../lib/agent/codevalancheAgentChildActivityEnvelope.ts"
import { createClaudeCliStreamCollector } from "../compat/motor-node/retained-claude/lib/desktop/claudeCliStreamCollector.ts"

test("a known Claude child's session cannot be replaced by a foreign frame", () => {
  const evidence: string[] = []
  const collector = createClaudeCliStreamCollector({ started() {}, stdout() {}, stderr() {}, exited() {}, evidence(event) { evidence.push(event.content) } })
  const send = (event: unknown) => collector.ingestStdout(JSON.stringify(event) + "\n")
  send({ type: "system", subtype: "init", session_id: "aaaaaaaa-1111-4111-8111-111111111111", model: "claude-sonnet-5" })
  send({ type: "assistant", session_id: "aaaaaaaa-1111-4111-8111-111111111111", message: { model: "claude-sonnet-5", content: [{ type: "tool_use", id: "child-owned", name: "Agent", input: { description: "Owned child" } }] } })
  send({ type: "system", subtype: "init", parent_tool_use_id: "child-owned", session_id: "bbbbbbbb-1111-4111-8111-111111111111", model: "claude-haiku-4-5" })
  send({ type: "assistant", parent_tool_use_id: "child-owned", session_id: "cccccccc-1111-4111-8111-111111111111", message: { model: "claude-haiku-4-5", content: [{ type: "text", text: "FOREIGN SESSION PAYLOAD" }] } })
  assert.equal(evidence.some(text => text.includes("FOREIGN SESSION PAYLOAD")), false)
})
import { parseCodevalancheAgentPlanEnvelope } from "../lib/agent/codevalancheAgentPlanEnvelope.ts"

test("Claude child messages preserve parent model, text, plan, identity and terminal ownership", () => {
  // SDK assistant/stream envelopes carry parent_tool_use_id (string for a
  // child, null for the parent): https://code.claude.com/docs/en/agent-sdk/typescript
  for (const checkedIdentity of [true, false]) {
    const stdout: string[] = [], bound: unknown[] = []
    let aborts = 0, completed = 0, terminalFailures = 0
    const parentSession = "0d6f1d1e-1111-4bd9-9d54-3a3d4c2a1f00"
    const childSession = "1d6f1d1e-2222-4bd9-9d54-3a3d4c2a1f00"
    const collector = createClaudeCliStreamCollector({ started() {}, stdout: chunk => stdout.push(chunk), stderr() {}, evidence() {}, exited() {} }, {
      ...(checkedIdentity ? { expectedIdentity: { modelId: "claude-sonnet-5", sessionId: parentSession, abort: () => { aborts++ } } } : {}),
      onSessionBound: value => { bound.push(value) },
      onTurnResult: () => { completed++; return "finish" }, onTerminalFailure: () => { terminalFailures++ },
    })
    const send = (event: unknown) => collector.ingestStdout(JSON.stringify(event) + "\n")
    send({ type: "system", subtype: "init", model: "claude-sonnet-5", session_id: parentSession })
    send({ type: "assistant", parent_tool_use_id: null, session_id: parentSession, message: { id: "parent-message", model: "claude-sonnet-5", content: [
      { type: "tool_use", id: "parent-plan", name: "TodoWrite", input: { todos: [{ content: "Parent plan", activeForm: "Parent work", status: "in_progress" }] } },
      { type: "tool_use", id: "child-a", name: "Agent", input: { description: "Inspect A", subagent_type: "explorer" } },
      { type: "tool_use", id: "child-b", name: "Agent", input: { description: "Inspect B", subagent_type: "explorer" } },
    ] } })
    send({ type: "stream_event", parent_tool_use_id: null, session_id: parentSession, event: { type: "message_start", message: { id: "parent-stream" } } })
    send({ type: "system", subtype: "init", parent_tool_use_id: "child-a", model: "claude-haiku-4-5", session_id: childSession })
    send({ type: "stream_event", parent_tool_use_id: "child-a", session_id: childSession, event: { type: "message_start", message: { id: "child-stream", model: "claude-haiku-4-5" } } })
    send({ type: "stream_event", parent_tool_use_id: "child-a", session_id: childSession, event: { type: "content_block_delta", delta: { type: "text_delta", text: "Child private answer" } } })
    send({ type: "assistant", parent_tool_use_id: "child-a", session_id: childSession, message: { id: "child-message", model: "claude-haiku-4-5", content: [
      { type: "text", text: "Inspecting child A" },
      { type: "tool_use", id: "child-plan", name: "TodoWrite", input: { todos: [{ content: "Child plan", activeForm: "Child work", status: "in_progress" }] } },
      { type: "tool_use", id: "grandchild-a", name: "Agent", input: { description: "Inspect nested A", subagent_type: "explorer" } },
    ] } })
    send({ type: "user", parent_tool_use_id: "child-a", session_id: childSession, message: { content: [
      { type: "tool_result", tool_use_id: "grandchild-a", content: "Nested child returned" },
      { type: "tool_result", tool_use_id: "child-b", content: "Cannot finish a sibling owned by root" },
    ] } })
    send({ type: "result", parent_tool_use_id: "child-a", session_id: childSession, is_error: true, result: "Child failed independently" })
    send({ type: "result", parent_tool_use_id: {}, session_id: parentSession, is_error: false, result: "Malformed ownership" })
    assert.equal(collector.getStreamIdentityFailure(), null)
    assert.equal(collector.getFailure(), null)
    assert.equal(collector.getSessionId(), parentSession)
    assert.equal(collector.getExecutedModelId(), "claude-sonnet-5")
    assert.equal(collector.getAssistantMessage(), "")
    assert.equal(collector.hasTerminalOutcome(), false)
    assert.equal(collector.getTurnCount(), 0)
    assert.equal(aborts + completed + terminalFailures, 0)
    assert.equal(bound.length, checkedIdentity ? 1 : 0)
    const plans = stdout.map(parseCodevalancheAgentPlanEnvelope).filter(Boolean)
    assert.equal(plans.at(-1)?.steps[0]?.title, "Parent work")
    const childActivity = stdout.map(parseCodevalancheAgentChildActivityEnvelope).filter(Boolean)
    assert.ok(childActivity.some(activity => activity?.childId === "child-a" && activity.detail === "Inspecting child A"))
    assert.ok(childActivity.some(activity => activity?.childId === "grandchild-a" && activity.parentChildId === "child-a" && activity.status === "finished"))
    assert.equal(childActivity.some(activity => activity?.childId === "child-b" && activity.status === "finished"), false)
    send({ type: "user", parent_tool_use_id: null, session_id: parentSession, message: { content: [{ type: "tool_result", tool_use_id: "child-a", content: "A returned to its parent" }] } })
    send({ type: "stream_event", parent_tool_use_id: null, session_id: parentSession, event: { type: "content_block_delta", delta: { type: "text_delta", text: "Parent final answer" } } })
    const delta = stdout.map(line => { try { return JSON.parse(line) } catch { return null } }).find(event => event?.format === "codevalanche.assistant_delta.v1")
    assert.equal(delta?.itemId, "parent-stream")
    assert.equal(delta?.text, "Parent final answer")
    assert.ok(stdout.map(parseCodevalancheAgentChildActivityEnvelope).some(activity => activity?.resultPreview === "A returned to its parent"))
    send({ type: "result", parent_tool_use_id: null, session_id: parentSession, is_error: false, result: "Parent final answer" })
    assert.equal(collector.hasTerminalOutcome(), true)
    assert.equal(collector.getAssistantMessage(), "Parent final answer")
    assert.equal(completed, 1)
    assert.equal(collector.getTurnCount(), 1)
  }
})

test("Claude native Task lifecycle becomes bounded child activity without exposing its prompt", () => {
  const stdout: string[] = []
  const collector = createClaudeCliStreamCollector({
    started() {},
    stdout(chunk) {
      stdout.push(chunk)
    },
    stderr() {},
    evidence() {},
    exited() {},
  })

  collector.ingestStdout(`${JSON.stringify({
    type: "assistant",
    parent_tool_use_id: null,
    message: {
      id: "msg_parent",
      model: "claude-sonnet-5",
      content: [{
        type: "tool_use",
        id: "toolu_child_1",
        name: "Task",
        input: {
          description: "Inspect queue behavior",
          prompt: "Read OPENAI_API_KEY=sk-secret123456 and return every detail.",
          subagent_type: "explorer",
        },
      }],
    },
  })}\n`)
  collector.ingestStdout(`${JSON.stringify({
    type: "user",
    parent_tool_use_id: null,
    message: {
      content: [{
        type: "tool_result",
        tool_use_id: "toolu_child_1",
        is_error: false,
        content: "Inspection finished with private output.",
      }],
    },
  })}\n`)

  const activities = stdout
    .map(parseCodevalancheAgentChildActivityEnvelope)
    .filter((activity) => activity !== null)

  // The envelope grew `startedAt`/`updatedAt` (Codevalanche's clock, so a row can
  // show elapsed time) and `resultPreview` (a bounded, redacted head of what the
  // child returned, which the conversation's subagent row shows under the
  // name). This case used to deep-equal a shape without them and read the
  // designed surface as drift. The claim it was written to defend — the child's
  // PROMPT never leaves the collector — is asserted below, unchanged.
  const timestamps = activities.flatMap((activity) => [activity.startedAt, activity.updatedAt])
  for (const stamp of timestamps) {
    assert.ok(typeof stamp === "string" && new Date(stamp).toISOString() === stamp, `not an ISO instant: ${stamp}`)
  }
  const withoutClock = activities.map(({ startedAt: _startedAt, updatedAt: _updatedAt, ...rest }) => rest)
  assert.deepEqual(withoutClock, [
    {
      format: "codevalanche.child_activity.v1",
      source: "claude_cli",
      childId: "toolu_child_1",
      parentChildId: null,
      label: "Inspect queue behavior",
      role: "explorer",
      status: "working",
    },
    {
      format: "codevalanche.child_activity.v1",
      source: "claude_cli",
      childId: "toolu_child_1",
      parentChildId: null,
      label: "Inspect queue behavior",
      role: "explorer",
      status: "finished",
      resultPreview: "Inspection finished with private output.",
    },
  ])

  // The prompt is the thing that must never appear. It is not read at all —
  // only `description` and `subagent_type` are — so neither the instruction nor
  // the secret inside it can reach the stream.
  assert.doesNotMatch(stdout.join(""), /OPENAI_API_KEY|sk-secret|return every detail/)
})

test("a secret in the child's OWN output is redacted before it becomes a preview", () => {
  // The preview is the one place a child's words reach a Codevalanche surface, so
  // it is the one place a leaked credential would be displayed. Without this the
  // preview is indistinguishable from a raw passthrough of the tool result.
  const stdout: string[] = []
  const collector = createClaudeCliStreamCollector({
    started() {},
    stdout(chunk) {
      stdout.push(chunk)
    },
    stderr() {},
    evidence() {},
    exited() {},
  })

  collector.ingestStdout(`${JSON.stringify({
    type: "assistant",
    message: {
      content: [{
        type: "tool_use",
        id: "toolu_child_secret",
        name: "Task",
        input: { description: "Read the env file", subagent_type: "explorer" },
      }],
    },
  })}\n`)
  collector.ingestStdout(`${JSON.stringify({
    type: "user",
    message: {
      content: [{
        type: "tool_result",
        tool_use_id: "toolu_child_secret",
        is_error: false,
        content: "Found OPENAI_API_KEY=sk-secret123456 in .env and also ghp_abcdef123456.",
      }],
    },
  })}\n`)

  const finished = stdout
    .map(parseCodevalancheAgentChildActivityEnvelope)
    .filter((activity) => activity !== null)
    .at(-1)

  assert.equal(finished?.status, "finished")
  assert.ok(finished?.resultPreview, "the child returned text, so the preview must carry it")
  assert.match(finished.resultPreview, /\[REDACTED\]/)
  assert.doesNotMatch(stdout.join(""), /sk-secret123456|ghp_abcdef123456/)
})

test("Claude native failed Agent result is represented as failed, never as completed", () => {
  const stdout: string[] = []
  const collector = createClaudeCliStreamCollector({
    started() {},
    stdout(chunk) {
      stdout.push(chunk)
    },
    stderr() {},
    evidence() {},
    exited() {},
  })

  collector.ingestStdout(`${JSON.stringify({
    type: "assistant",
    message: {
      content: [{
        type: "tool_use",
        id: "toolu_child_failed",
        name: "Agent",
        input: { description: "Verify undo", subagent_type: "worker" },
      }],
    },
  })}\n`)
  collector.ingestStdout(`${JSON.stringify({
    type: "user",
    message: {
      content: [{
        type: "tool_result",
        tool_use_id: "toolu_child_failed",
        is_error: true,
        content: "Failure detail that must stay private.",
      }],
    },
  })}\n`)

  const activities = stdout
    .map(parseCodevalancheAgentChildActivityEnvelope)
    .filter((activity) => activity !== null)

  const last = activities.at(-1)
  assert.equal(last?.status, "failed")
  // The failure TEXT is the preview, by design: a subagent row that says only
  // "failed" sends the reader back to the transcript to find out why, and
  // codevalancheStudioUiStateOverride's own fixtures show a failure reason in
  // exactly this field. What must not appear is the child's instruction.
  assert.equal(last?.resultPreview, "Failure detail that must stay private.")
  assert.doesNotMatch(stdout.join(""), /Verify undo the hard way/)
  // "failed" must not be reachable as "finished" on the same frame.
  assert.deepEqual(activities.map((activity) => activity.status), ["working", "failed"])
})

test("child activity parser rejects unrelated stdout and unbounded or malformed envelopes", () => {
  assert.equal(parseCodevalancheAgentChildActivityEnvelope("plain stdout"), null)
  assert.equal(parseCodevalancheAgentChildActivityEnvelope(JSON.stringify({
    format: "codevalanche.child_activity.v1",
    source: "claude_cli",
    childId: "x".repeat(300),
    parentChildId: null,
    label: "Too long",
    role: null,
    status: "working",
  })), null)
  assert.equal(parseCodevalancheAgentChildActivityEnvelope(JSON.stringify({
    format: "codevalanche.child_activity.v1",
    source: "claude_cli",
    childId: "toolu_1",
    parentChildId: null,
    label: "Invalid status",
    role: null,
    status: "passed",
  })), null)
  assert.equal(parseCodevalancheAgentChildActivityEnvelope(JSON.stringify({
    format: "codevalanche.child_activity.v1",
    source: "codex_app_server",
    childId: "child_1",
    parentChildId: null,
    label: "Child",
    role: null,
    status: "working",
    rootRunId: "x".repeat(300),
    goalId: "goal_1",
  })), null)
})

test("child activity preserves bounded root-run and goal correlation", () => {
  assert.deepEqual(parseCodevalancheAgentChildActivityEnvelope(JSON.stringify({
    format: "codevalanche.child_activity.v1",
    source: "codex_app_server",
    childId: "child_1",
    parentChildId: null,
    label: "Child",
    role: null,
    status: "working",
    rootRunId: "run_root_1",
    correlationId: "correlation_root_1",
    goalId: "goal_root_1",
    inheritedProfile: {
      evidence: "root_thread_configuration",
      modelId: "codex:gpt-5.5",
      reasoningEffort: "medium",
    },
  })), {
    format: "codevalanche.child_activity.v1",
    source: "codex_app_server",
    childId: "child_1",
    parentChildId: null,
    label: "Child",
    role: null,
    status: "working",
    rootRunId: "run_root_1",
    correlationId: "correlation_root_1",
    goalId: "goal_root_1",
    inheritedProfile: {
      evidence: "root_thread_configuration",
      modelId: "codex:gpt-5.5",
      reasoningEffort: "medium",
    },
  })
})

/**
 * Defect 10 (owner, 9 Oct 2026): "Attachment chip bugs 4 and 6" was launched in
 * the background by a subagent, cut off half-way by Claude Code, and the panel
 * said "Done". Frame shapes are the installed CLI's own: the Agent tool_result
 * of a background launch carries `tool_use_result.status: "async_launched"`,
 * and the task's end is `system/task_notification` with `tool_use_id` and
 * `status` one of completed | failed | stopped (no parent_tool_use_id).
 */
function childActivityCollector() {
  const stdout: string[] = []
  const collector = createClaudeCliStreamCollector({ started() {}, stdout: chunk => stdout.push(chunk), stderr() {}, evidence() {}, exited() {} })
  const send = (event: unknown) => collector.ingestStdout(JSON.stringify(event) + "\n")
  const activities = () => stdout.map(parseCodevalancheAgentChildActivityEnvelope).filter((activity) => activity !== null)
  return { send, activities }
}

test("defect 10: a background subagent stays working after its launch receipt and reads stopped when the CLI stops it", () => {
  const { send, activities } = childActivityCollector()
  send({ type: "assistant", parent_tool_use_id: null, message: { content: [
    { type: "tool_use", id: "toolu_investigator", name: "Agent", input: { description: "Investigate bugs 1, 4 and 6", subagent_type: "general-purpose" } },
  ] } })
  send({ type: "assistant", parent_tool_use_id: "toolu_investigator", session_id: "s", message: { content: [
    { type: "tool_use", id: "toolu_chips", name: "Agent", input: { description: "Attachment chip bugs 4 and 6", subagent_type: "Explore" } },
  ] } })
  send({
    type: "user", parent_tool_use_id: "toolu_investigator", session_id: "s",
    message: { content: [{ type: "tool_result", tool_use_id: "toolu_chips", content: "Async agent launched successfully. agentId: a1" }] },
    tool_use_result: { status: "async_launched", agentId: "a1", description: "Attachment chip bugs 4 and 6", outputFile: "" },
  })
  assert.deepEqual(activities().filter((activity) => activity.childId === "toolu_chips").map((activity) => activity.status), ["working"],
    "the launch receipt is not the subagent's result")
  // The investigator hands in its report without waiting for it.
  send({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "toolu_investigator", content: "Report for 1, 4 and 6." }] } })
  send({ type: "system", subtype: "task_notification", task_id: "a1", tool_use_id: "toolu_chips", status: "stopped", output_file: "", summary: "Attachment chip bugs 4 and 6" })
  const last = activities().filter((activity) => activity.childId === "toolu_chips").at(-1)
  assert.equal(last?.status, "stopped")
  assert.equal(last?.parentChildId, "toolu_investigator")
  assert.equal(last?.resultPreview, undefined, "the receipt text is not a result")
  assert.equal(activities().filter((activity) => activity.childId === "toolu_investigator").at(-1)?.status, "finished")
})

test("defect 10: a background subagent the CLI reports completed or failed ends that way", () => {
  const { send, activities } = childActivityCollector()
  send({ type: "assistant", message: { content: [
    { type: "tool_use", id: "toolu_bg_ok", name: "Agent", input: { description: "Background ok", run_in_background: true } },
    { type: "tool_use", id: "toolu_bg_bad", name: "Agent", input: { description: "Background bad", run_in_background: true } },
  ] } })
  // Two receipts in one message: no single tool_use_result, the input flag still says background.
  send({ type: "user", message: { content: [
    { type: "tool_result", tool_use_id: "toolu_bg_ok", content: "Async agent launched successfully." },
    { type: "tool_result", tool_use_id: "toolu_bg_bad", content: "Async agent launched successfully." },
  ] } })
  assert.deepEqual(activities().map((activity) => activity.status), ["working", "working"])
  send({ type: "system", subtype: "task_notification", task_id: "t1", tool_use_id: "toolu_bg_ok", status: "completed", output_file: "", summary: "" })
  send({ type: "system", subtype: "task_notification", task_id: "t2", tool_use_id: "toolu_bg_bad", status: "failed", output_file: "", summary: "" })
  const latest = new Map(activities().map((activity) => [activity.childId, activity.status]))
  assert.deepEqual(Object.fromEntries(latest), { toolu_bg_ok: "finished", toolu_bg_bad: "failed" })
})

test("defect 10: a foreground subagent keeps its result; only the CLI's stop changes what it is called", () => {
  const { send, activities } = childActivityCollector()
  send({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_fg", name: "Task", input: { description: "Foreground" } }] } })
  // The notification may come before the tool_result; ending the child here would drop its result.
  send({ type: "system", subtype: "task_notification", task_id: "t", tool_use_id: "toolu_fg", status: "completed", output_file: "", summary: "" })
  send({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_fg", content: "Partial findings." }] } })
  assert.deepEqual(activities().map((activity) => activity.status), ["working", "finished"])
  send({ type: "system", subtype: "task_notification", task_id: "t", tool_use_id: "toolu_fg", status: "stopped", output_file: "", summary: "" })
  const last = activities().at(-1)
  assert.equal(last?.status, "stopped")
  assert.equal(last?.resultPreview, "Partial findings.", "what it returned stays readable")
  // A notification for a tool the stream never saw spawn a child is ignored.
  send({ type: "system", subtype: "task_notification", task_id: "x", tool_use_id: "toolu_unknown", status: "stopped", output_file: "", summary: "" })
  assert.equal(activities().some((activity) => activity.childId === "toolu_unknown"), false)
})

test("defect 10: the envelope carries stopped", () => {
  const parsed = parseCodevalancheAgentChildActivityEnvelope(JSON.stringify({
    format: "codevalanche.child_activity.v1", source: "claude_cli", childId: "toolu_1", parentChildId: null, label: "Child", role: null, status: "stopped",
  }))
  assert.equal(parsed?.status, "stopped")
})

test("defect 10: a background subagent still owed its notification when the background hold is released ends unconfirmed, never a working ghost", () => {
  const stdout: string[] = []
  const collector = createClaudeCliStreamCollector(
    { started() {}, stdout: chunk => stdout.push(chunk), stderr() {}, evidence() {}, exited() {} },
    { onTurnResult: (state) => state.pendingBackgroundTaskCount > 0 ? "continue" : "finish" },
  )
  const send = (event: unknown) => collector.ingestStdout(JSON.stringify(event) + "\n")
  send({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_bg", name: "Agent", input: { description: "Background" } }] } })
  send({ type: "system", subtype: "task_started", task_id: "a1", tool_use_id: "toolu_bg", description: "Background", is_backgrounded: true })
  send({
    type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_bg", content: "Async agent launched successfully." }] },
    tool_use_result: { status: "async_launched" },
  })
  send({ type: "result", is_error: false, result: "Report." })
  assert.equal(collector.isBackgroundHoldPending(), true)
  assert.notEqual(collector.releaseBackgroundHold(), null)
  const last = stdout.map(parseCodevalancheAgentChildActivityEnvelope).filter((activity) => activity !== null).at(-1)
  assert.equal(last?.childId, "toolu_bg")
  assert.equal(last?.status, "failed", "the run is terminal: the child cannot stay working forever")
  assert.match(last?.resultPreview ?? "", /not confirmed/u)
})
