import { replayCodevalancheAgentRun, type CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"

const event = (seq: number, kind: CodevalancheAgentEvent["kind"], payload: unknown): CodevalancheAgentEvent => ({
  v: 1, runId: "run_core_fixture", seq, kind, payloadV: 1, payload,
  ts: new Date(Date.UTC(2026, 8, 16, 12, 0, seq)).toISOString(),
})
const started = event(1, "run.started", {
  actor: { id: "local-user", kind: "local_user" },
  workspace: { id: "workspace-core", rootRef: "local:C:/fixture", conversationId: "conversation-core" },
  engine: { selectedModelId: "codex:gpt-5.4", source: "manual" },
  permissionSnapshot: [],
})
const requested = event(2, "tool.requested", {
  toolCallId: "external_core", capabilityId: "external_agent.run", providerId: "external-agent",
  cancelPolicy: "boundary_only", input: { prompt: "Inspect the fixture", workspaceRoot: "C:/fixture" },
})
const running = [started, requested, event(3, "tool.started", {
  toolCallId: "external_core", capabilityId: "external_agent.run", providerId: "external-agent",
})]
const resolved = event(4, "tool.resolved", {
  toolCallId: "external_core", capabilityId: "external_agent.run", providerId: "external-agent",
  output: {
    assistantMessage: "Updated fixture using OPENAI_API_KEY=sk-secret123456",
    worktreePath: "C:/fixture/worktree", evidenceCount: 1,
    diffArtifact: { artifactId: "diff_core", format: "unified_diff", content: "diff --git a/src/main.ts b/src/main.ts\n--- a/src/main.ts\n+++ b/src/main.ts\n@@ -1 +1 @@\n-old\n+new\n" },
  },
})
const diff = [...running, resolved]
const question = event(4, "user_question.requested", {
  requestId: "question_core", toolCallId: "external_core", providerId: "external-agent",
  expiresAt: "2026-09-16T15:00:00.000Z",
  questions: [{ id: "q1", header: "Pick", question: "Which option?", multiSelect: false, options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] }],
})
const child = (id: string, status: string, seq: number) => event(seq, "tool.stdout", {
  toolCallId: "external_core", capabilityId: "external_agent.run", providerId: "external-agent",
  chunk: JSON.stringify({ format: "codevalanche.child_activity.v1", source: "codex_app_server", childId: id, parentChildId: null,
    label: `Child ${id} OPENAI_API_KEY=sk-secret123456`, role: "Review OPENAI_API_KEY=sk-secret123456", status }),
})
const plan = (seq: number, title: string, state: string) => event(seq, "tool.stdout", {
  toolCallId: "external_core", capabilityId: "external_agent.run", providerId: "external-agent",
  chunk: JSON.stringify({ format: "codevalanche.agent_plan.v1", source: "codex_app_server", planId: "plan-core",
    steps: [{ id: "step1", title, state }], currentStepId: state === "in_progress" ? "step1" : null,
    activity: { kind: "read", target: "OPENAI_API_KEY=sk-secret123456" }, updatedAt: "2026-09-16T12:00:00.000Z" }),
})
const cases: Array<[string, CodevalancheAgentEvent[]]> = [
  ["idle", []],
  ["running", [started]],
  ["external-running", running],
  ["remote-approval", [...running, event(4, "approval.requested", { approvalId: "approval_remote_execute", scope: "remote.execute", grant: "ask", boundary: "run" })]],
  ["local-approval", [...running, event(4, "approval.requested", { approvalId: "approval_terminal", scope: "terminal.exec", grant: "ask", boundary: "run", commandPreview: "OPENAI_API_KEY=sk-secret123456 npm test", cwd: "C:/fixture", timeoutMs: 5000 })]],
  ["waiting-question", [...running, question]],
  ["answered-question", [...running, question, event(5, "user_question.answered", { requestId: "question_core", answers: { q1: ["a"] } })]],
  ["interrupted", [...running, event(4, "tool.failed", { toolCallId: "external_core", capabilityId: "external_agent.run", providerId: "external-agent", error: { code: "external_agent_interrupted_by_runtime_restart", message: "Worker stopped" } })]],
  ["cancelling", [...running, event(4, "run.cancel.requested", { reason: "user_cancel" })]],
  ["diff-ready", diff],
  ["diff-cancelling", [...diff, event(5, "run.cancel.requested", { reason: "user_cancel" })]],
  ["diff-decided", [...diff, event(5, "external_diff.decided", { approvalId: "external_diff_external_core", toolCallId: "external_core", artifactId: "diff_core", decision: "approve", result: "applied", applied: true, disposedSandbox: true, worktreePath: "C:/fixture/worktree", changedPaths: ["src/main.ts"], diffSha256: "a".repeat(64) })]],
  ["children-latest-24", [...running, ...Array.from({ length: 26 }, (_, i) => child(`child-${i}`, "working", i + 4)), child("child-25", "finished", 30)]],
  ["plan-updated", [...running, plan(4, "Previous", "done"), plan(5, "Inspect OPENAI_API_KEY=sk-secret123456", "in_progress")]],
  ["finished", [started, event(2, "run.finished", { reason: "completed" })]],
  ["failed", [started, event(2, "run.failed", { reason: "OPENAI_API_KEY=sk-secret123456" })]],
  ["cancelled", [...running, event(4, "run.cancelled", { reason: "user_cancel" })]],
]

/** Canonical complete replay model; no partial state casts stand in for production. */
export const studioCoreProjectionCases = cases.map(([name, events]) => ({ name, events, state: replayCodevalancheAgentRun(events) }))
