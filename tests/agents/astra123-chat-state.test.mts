import assert from "node:assert/strict"
import test from "node:test"
import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"

const load = async () => import("../../lib/agent/codevalancheChatState.ts").catch(() => null)
const event = (seq: number, kind: CodevalancheAgentEvent["kind"], payload: unknown): CodevalancheAgentEvent => ({
  v: 1, runId: "chat-state-fixture", seq, kind, payloadV: 1, ts: `2026-10-01T00:00:0${seq}.000Z`, payload,
})

test("ASTRA-123: one event owner reduces steps, with stable projections between events", async () => {
  const api = await load()
  assert.ok(api?.createCodevalancheChatState, "the shared chat state owner exists")
  const owner = api.createCodevalancheChatState({ steps: true })
  owner.acceptAgentEvent(event(1, "run.started", {
    actor: { id: "fixture-user", kind: "local_user" }, workspace: { id: "fixture-workspace", rootRef: "fixture" }, permissionSnapshot: [],
  }))
  owner.acceptAgentEvent(event(2, "tool.requested", { toolCallId: "command", capabilityId: "terminal.exec", providerId: "terminal", input: { command: "npm test" }, cancelPolicy: "reversible" }))
  owner.acceptAgentEvent(event(3, "tool.started", { toolCallId: "command", capabilityId: "terminal.exec", providerId: "terminal" }))
  assert.equal(owner.snapshot().steps?.steps[0]?.status, "running")
  assert.equal(owner.snapshot(), owner.snapshot(), "selecting unchanged state preserves snapshot identity")
  owner.acceptAgentEvent(event(4, "run.cancelled", { reason: "person stopped" }))
  assert.equal(owner.snapshot().steps?.steps[0]?.status, "stopped")
})

test("ASTRA-123: normalized ingress owns a decoded stream output without retaining a second raw parse", async () => {
  const api = await import("../../lib/agent/codevalancheChatEvent.ts").catch(() => null)
  assert.ok(api?.normalizeCodevalancheChatEvent, "normalization exists before any state reducer")
  const normalized = api.normalizeCodevalancheChatEvent(event(1, "tool.stdout", {
    toolCallId: "model", capabilityId: "external_agent.run", providerId: "external-agent",
    chunk: JSON.stringify({ format: "codevalanche.assistant_delta.v1", source: "codex_app_server", itemId: "reply", text: "Salut", done: false }),
  }))
  assert.equal(normalized.contract, "codevalanche.chat_event.v1")
  assert.equal(normalized.output?.assistantDelta?.text, "Salut")
  assert.equal(normalized.event.seq, 1)
})

test("ASTRA-123: normalization preserves unmarked historical CLI evidence for steps", async () => {
  const api = await load()
  assert.ok(api)
  const owner = api.createCodevalancheChatState({ steps: true })
  owner.acceptAgentEvent(event(1, "evidence.added", { kind: "stream_json", content: JSON.stringify({ type: "assistant", message: { id: "turn", content: [{ type: "tool_use", id: "read", name: "Read", input: { file_path: "README.md" } }] } }) }))
  assert.equal(owner.snapshot().steps?.steps.length, 1)
})

test("ASTRA-123: workspace ingress shares the public normalized contract and selector", async () => {
  const state = await load()
  const ingress = await import("../../lib/agent/codevalancheChatEvent.ts")
  const { buildCodevalancheRunAdapterDefaults } = await import("../../lib/codevalanche/run-os/projectionInputAdapter.ts")
  assert.ok(state)
  const defaults = buildCodevalancheRunAdapterDefaults({ runId: "workspace-run", workspaceId: "workspace", conversationId: "conversation", runKind: "main", timestamp: "2026-10-01T00:00:00Z", actor: { id: "fixture", kind: "local_user" }, permissionMode: "unknown" })
  const owner = state.createCodevalancheChatState({ runOs: { defaults } })
  const normalized = ingress.normalizeCodevalancheWorkspaceChatEvent({ type: "assistant_message", data: { text: "Workspace answer", runId: "workspace-run" } }, defaults)
  owner.accept(normalized)
  assert.equal(normalized.contract, "codevalanche.chat_event.v1")
  assert.equal(owner.snapshot().runOs?.messages[0]?.body, "Workspace answer")
})

test("ASTRA-123: a published Run-OS snapshot stays immutable when another stream event arrives", async () => {
  const api = await load()
  const { buildCodevalancheRunAdapterDefaults } = await import("../../lib/codevalanche/run-os/projectionInputAdapter.ts")
  assert.ok(api)
  const defaults = buildCodevalancheRunAdapterDefaults({ runId: "snapshot-run", workspaceId: "workspace", conversationId: "conversation", runKind: "main", timestamp: "2026-10-01T00:00:00Z", actor: { id: "fixture", kind: "local_user" }, permissionMode: "unknown" })
  const owner = api.createCodevalancheChatState({ runOs: { defaults } })
  owner.acceptWorkspaceEvent({ type: "assistant_message", data: { text: "First" } }, defaults)
  const before = owner.snapshot()
  owner.acceptWorkspaceEvent({ type: "assistant_message", data: { text: "Second" } }, defaults)
  assert.equal(before.runOs?.messages.length, 1)
  assert.equal(owner.snapshot().runOs?.messages.length, 2)
})

test("ASTRA-123: replay publication detaches question arrays from the recorded event", async () => {
  const { replayCodevalancheAgentRunState } = await import("../../lib/agent/codevalancheAgentRunStateReducer.ts")
  const question = event(1, "user_question.requested", { requestId: "question", toolCallId: "model", questions: [{ id: "q", question: "Before", options: [] }] })
  const output = replayCodevalancheAgentRunState([question])
  output.pendingUserQuestion!.questions[0]!.question = "After"
  assert.equal((question.payload as any).questions[0].question, "Before")
})

test("ASTRA-123: every workspace wire event is represented by the common state and projection", async () => {
  const api = await load()
  const { buildCodevalancheRunAdapterDefaults } = await import("../../lib/codevalanche/run-os/projectionInputAdapter.ts")
  assert.ok(api)
  const defaults = buildCodevalancheRunAdapterDefaults({ runId: "workspace-run", workspaceId: "workspace", conversationId: "conversation", runKind: "main", timestamp: "2026-10-01T00:00:00Z", actor: { id: "fixture", kind: "local_user" }, permissionMode: "unknown" })
  const owner = api.createCodevalancheChatState({ runOs: { defaults } })
  const frames: any[] = [
    { type: "session_started", data: { workspaceId: "workspace", conversationId: "conversation", driverRunId: "driver", truthMode: "local" } },
    { type: "intent_parsed", data: { mode: "write", status: "accepted" } },
    { type: "plan_ready", data: { objective: "Build", planSteps: ["Read", "Write"], mode: "write", riskLevel: "low" } },
    { type: "assistant_delta", data: { messageId: "answer", text: "Part " } },
    { type: "assistant_delta", data: { messageId: "answer", text: "two" } },
    { type: "tool_completed", data: { toolName: "write_file", status: "success", summary: "Written", changedPaths: ["one.ts"] } },
    { type: "operation_applied", data: { changedPaths: ["one.ts"], toolName: "write_file" } },
    { type: "file_updated", data: { path: "one.ts" } },
    { type: "preview_rerendered", data: { status: "ready", summary: "Preview" } },
    { type: "assistant_message", data: { messageId: "answer", text: "Part two complete", source: "provider", runId: "workspace-run" } },
    { type: "subscription_quota_paused", data: { message: "Wait", httpStatus: 202 } },
    { type: "error", data: { message: "First failure", status: 500 } },
    { type: "error", data: { message: "Second failure", status: 500 } },
    { type: "final_result", data: { run: { id: "workspace-run", status: "completed" }, workspaceRevision: "rev" } },
  ]
  for (const frame of frames) owner.acceptWorkspaceEvent(frame, defaults)
  const projection = owner.snapshot() as any
  assert.ok(projection.workspace, "workspace events have a projected state")
  assert.equal(projection.workspace.revision, frames.length)
  assert.deepEqual(projection.workspace.session, frames[0].data)
  assert.deepEqual(projection.workspace.intent, frames[1].data)
  assert.deepEqual(projection.workspace.plan, frames[2].data)
  assert.equal(projection.workspace.messages[0].text, "Part two complete")
  assert.equal(projection.workspace.messages[0].completed, true)
  assert.deepEqual(projection.workspace.tools, [frames[5].data])
  assert.deepEqual(projection.workspace.operations, [frames[6].data])
  assert.deepEqual(projection.workspace.files, ["one.ts"])
  assert.deepEqual(projection.workspace.preview, frames[8].data)
  assert.deepEqual(projection.workspace.quota, frames[10].data)
  assert.deepEqual(projection.workspace.errors, [frames[11].data, frames[12].data])
  assert.deepEqual(projection.workspace.result, frames[13].data)
  assert.equal(new Set(projection.runOs.errors.map((error: any) => error.id)).size, 2)
})

test("ASTRA-123: legacy v0 results retain their original steps narration semantics", async () => {
  const { foldCodevalancheAgentRunSteps } = await import("../../lib/agent/codevalancheAgentRunSteps.ts")
  const journal = [
    event(1, "evidence.added", { kind: "stream_json", content: JSON.stringify({ type: "assistant", message: { id: "answer", content: [{ type: "text", text: "Hello there" }] } }) }),
    { ...event(2, "tool.resolved", { toolCallId: "model", capabilityId: "external_agent.run", providerId: "external-agent", result: { assistantMessage: "Hello there" } }), payloadV: 0 },
    event(3, "run.failed", { reason: "failed" }),
  ]
  assert.deepEqual(foldCodevalancheAgentRunSteps(journal).narration.map(item => item.text), ["Hello there"])
})

test("ASTRA-123: the shared snapshot owns plan, child and timeline facts before presentation", async () => {
  const api = await load()
  assert.ok(api)
  const owner = api.createCodevalancheChatState({ presentation: { full: true } })
  owner.acceptAgentEvent(event(1, "run.started", { actor: { id: "fixture", kind: "local_user" }, workspace: { id: "workspace", rootRef: "fixture" }, permissionSnapshot: [] }))
  owner.acceptAgentEvent(event(2, "run.cancel.requested", { reason: "person" }))
  const output = owner.snapshot() as any
  assert.ok(output.presentation, "presentation reads reducer-owned facts")
  assert.equal(output.presentation.timeline.at(-1).label, "Cancel requested")
  assert.equal(output.presentation.agentPlan, null)
  assert.deepEqual(output.presentation.childActivities, [])
})

test("ASTRA-123: workspace state rejects a foreign session with an explicit dropped-event receipt", async () => {
  const api = await load()
  const { buildCodevalancheRunAdapterDefaults } = await import("../../lib/codevalanche/run-os/projectionInputAdapter.ts")
  assert.ok(api)
  const defaults = buildCodevalancheRunAdapterDefaults({ runId: "run-a", workspaceId: "workspace-a", conversationId: "conversation-a", runKind: "main", timestamp: "2026-10-01T00:00:00Z", actor: { id: "fixture", kind: "local_user" }, permissionMode: "unknown" })
  const owner = api.createCodevalancheChatState({ runOs: { defaults, activeContext: { runId: "run-a", workspaceId: "workspace-a", conversationId: "conversation-a" } } })
  owner.acceptWorkspaceEvent({ type: "session_started", data: { workspaceId: "workspace-b", conversationId: "conversation-b", driverRunId: "run-b" } }, defaults)
  owner.acceptWorkspaceEvent({ type: "assistant_message", data: { text: "Foreign", runId: "run-b" } }, defaults)
  const output = owner.snapshot() as any
  assert.deepEqual(output.workspace.messages, [])
  assert.deepEqual(output.runOs.messages, [])
  assert.deepEqual(output.workspace.droppedEvents.map((item: any) => item.reason), ["stale_context", "stale_context"])
})

test("ASTRA-123: the workspace boundary projects deltas and plans through the common owner", async () => {
  const boundary = await import("../../lib/agent/codevalancheChatProjection.ts") as any
  assert.equal(typeof boundary.projectCodevalancheWorkspaceChat, "function", "workspace events have the common projection boundary")
  const { buildCodevalancheRunAdapterDefaults } = await import("../../lib/codevalanche/run-os/projectionInputAdapter.ts")
  const defaults = buildCodevalancheRunAdapterDefaults({ runId: "run", workspaceId: "workspace", conversationId: "conversation", runKind: "main", timestamp: "2026-10-01T00:00:00Z", actor: { id: "fixture", kind: "local_user" }, permissionMode: "unknown" })
  const output = boundary.projectCodevalancheWorkspaceChat({ defaults, events: [
    { type: "assistant_delta", data: { messageId: "answer", text: "Real " } },
    { type: "assistant_delta", data: { messageId: "answer", text: "stream" } },
    { type: "plan_ready", data: { objective: "Build", planSteps: ["Read"], mode: "write" } },
  ] })
  assert.equal(output.workspace.messages[0].text, "Real stream")
  assert.deepEqual(output.workspace.plan.planSteps, ["Read"])
})

test("ASTRA-123: a future workspace wire type preserves the legacy empty Run-OS output", async () => {
  const { projectCurrentEventLikeInputsToCodevalancheRunViewModel } = await import("../../lib/codevalanche/run-os/projectionAdapter.ts")
  const { buildCodevalancheRunAdapterDefaults } = await import("../../lib/codevalanche/run-os/projectionInputAdapter.ts")
  const defaults = buildCodevalancheRunAdapterDefaults({ runId: "run", workspaceId: "workspace", conversationId: "conversation", runKind: "main", timestamp: "2026-10-01T00:00:00Z", actor: { id: "fixture", kind: "local_user" }, permissionMode: "unknown" })
  const output = projectCurrentEventLikeInputsToCodevalancheRunViewModel({ defaults, events: [{ type: "future_workspace_frame", data: { future: true } }] })
  assert.deepEqual(output, { messages: [], tools: [], approvals: [], questions: [], errors: [], messageParts: [], droppedEvents: [] })
})

test("ASTRA-123: null and absent loose workspace payloads retain the legacy Run-OS output", async () => {
  const { projectCurrentEventLikeInputsToCodevalancheRunViewModel, projectCodevalancheRunEventsToCurrentViewModel } = await import("../../lib/codevalanche/run-os/projectionAdapter.ts")
  const { buildCodevalancheRunAdapterDefaults, adaptCurrentEventLikeInputsToCodevalancheRunEvents } = await import("../../lib/codevalanche/run-os/projectionInputAdapter.ts")
  const defaults = buildCodevalancheRunAdapterDefaults({ runId: "run", workspaceId: "workspace", conversationId: "conversation", runKind: "main", timestamp: "2026-10-01T00:00:00Z", actor: { id: "fixture", kind: "local_user" }, permissionMode: "unknown" })
  for (const type of ["session_started", "intent_parsed", "plan_ready", "tool_completed", "operation_applied", "file_updated", "preview_rerendered", "assistant_delta", "assistant_message", "final_result", "subscription_quota_paused", "error"]) {
    for (const data of [null, undefined, 1, []]) {
      const input = { defaults, events: [{ type, data }] }
      const legacy = projectCodevalancheRunEventsToCurrentViewModel({ events: adaptCurrentEventLikeInputsToCodevalancheRunEvents(input) })
      assert.deepEqual(projectCurrentEventLikeInputsToCodevalancheRunViewModel(input), legacy, `${type}, data=${String(data)}`)
    }
  }
})
