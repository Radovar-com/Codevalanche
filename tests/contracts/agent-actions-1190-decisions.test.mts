import assert from "node:assert/strict"
import test from "node:test"
import {
  sendCodevalancheAgentApprovalAnswer,
  sendCodevalancheAgentElicitationAnswer,
  sendCodevalancheAgentQuestionAnswer,
} from "../../app/studio/_components/containers/agentChatHumanAnswerSend.ts"
import { agentMessageRoutes } from "../../lib/generated/contracts/agent-message/index.ts"

const runId = "run_fixture"
const occurrence = { expectedRequestEventRef: "native-request:run_fixture:3", expectedRequestRevision: 3 }
const approval = {
  approvalId: "approval_network_1", scope: "network" as const, commandPreview: null,
  cwd: null, timeoutMs: null, ...occurrence,
}
const question = {
  requestId: "question_fixture", toolCallId: "tool_fixture", providerId: "fixture",
  status: "waiting" as const, requestedAt: "2026-01-01T00:00:02.000Z", expiresAt: "2125-12-08T00:00:02.000Z",
  questions: [{ id: "question_1", prompt: "Choose an option", multiSelect: false,
    allowOther: true, options: [{ id: "option_1", label: "First" }] }],
  answers: null, ...occurrence,
}
const form = {
  ...question, requestId: "form_fixture",
  questions: [{ id: "question_1", prompt: "Choose", multiSelect: false, allowOther: true, options: [] }],
  elicitation: { requestId: "form_fixture", harnessId: "codex", serverName: "fixture", message: "Choose",
    mode: "form", fields: [{ name: "choice", required: true, type: "string" }] },
}
const base = { runId, pendingRemoteApproval: null, pendingApproval: null, pendingUserQuestion: null }
const expected = {
  ok: false, runId, notNeeded: false, unconfirmed: true,
  message: { key: "studio.failure.appBusy" }, notice: { key: "studio.composer.steer.unconfirmed" },
}

// A late reply must not silently dismiss a card or repeat a decision. Exercise
// the actual Studio senders and protocol client with a local transport only.
for (const [source, timeout] of [
  ["browser", new DOMException("Expired", "TimeoutError")],
  ["native", Object.assign(new Error("Expired"), { code: "native_request_timeout" })],
  ["native body", Object.assign(new Error("Expired"), { code: "native_request_timeout" })],
  ["cross-realm body", { name: "TimeoutError" }],
] as const) {
  for (const action of ["once", "always", "deny", "question", "form"] as const) {
    test(`1.1.90 ${action} card remains unconfirmed after a ${source} timeout`, async () => {
      const calls: unknown[] = []
      const fetchImpl: typeof fetch = async (path, init) => {
        calls.push([init?.method, String(path)])
        if (source.endsWith("body")) return Object.assign(Response.json({}), { json: async () => { throw timeout } })
        throw timeout
      }
      const outcome = action === "question"
        ? await sendCodevalancheAgentQuestionAnswer({
          projection: { ...base, pendingUserQuestion: structuredClone(question) },
          answers: { question_1: { selectedOptionIds: ["option_1"] } }, fetchImpl,
        })
        : action === "form"
          ? await sendCodevalancheAgentElicitationAnswer({
            projection: { ...base, pendingUserQuestion: structuredClone(form) },
            answer: { action: "decline" }, fetchImpl,
          })
          : await sendCodevalancheAgentApprovalAnswer({
            projection: { ...base, pendingApproval: structuredClone(approval) }, scope: approval.scope,
            approvalId: approval.approvalId, choice: action, fetchImpl,
          })
      const requestId = action === "question" ? question.requestId : action === "form" ? form.requestId : null
      const operation = requestId ? "runs.question" : "runs.approve"
      assert.deepEqual(calls, [["POST", agentMessageRoutes[operation].path(runId)]])
      assert.deepEqual(outcome, requestId ? { ...expected, requestId } : expected)
    })
  }
}
