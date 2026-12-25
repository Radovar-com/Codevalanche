import assert from "node:assert/strict"
import test from "node:test"
import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentWireTypes.ts"
import { findPendingRemoteApproval } from "../../lib/agent/codevalancheAgentHumanRequestOccurrence.ts"
import { findCodevalancheAgentStudioPendingApproval, findCodevalancheAgentStudioOlderPendingApprovals,
  listCodevalancheAgentStudioPendingApprovals } from "../../lib/agent/codevalancheAgentStudioPendingApproval.ts"
import { limitApprovalReason } from "../../lib/agent/codevalancheAgentApprovalInput.ts"
import { readCodevalancheAgentElicitation, buildCodevalancheAgentElicitationContent } from "../../lib/agent/codevalancheAgentElicitation.ts"
import { describeAgentChatAnswerRefusal, describeAgentChatQuestionRefusal, isAgentChatInvalidForm,
  isAgentChatStopRefusalRunEnded } from "../../app/studio/_components/containers/agentChatRunRefusalMessage.ts"
import { isApprovalId, operationContracts } from "../../lib/generated/contracts/agent-actions/index.ts"
import { parseCodevalancheDesktopNativeApprovalDecisionInput, type CodevalancheDesktopNativeApprovalScope } from "../../lib/desktop/codevalancheDesktopNativeApprovalBridge.ts"
import type { CodevalancheStudioApprovalScope } from "../../lib/codevalanche/workspace/studioAgentLoopApprovalStore.ts"
import type { ApprovalScope as StoreAddress } from "../../lib/codevalanche/workspace/studioAgentLoopApprovalStoreTypes.ts"
import type { ApprovalScope as NativeScope } from "../../lib/generated/contracts/agent-actions/index.ts"
import { buildCodevalancheStudioDecisions } from "../../app/studio/_components/codevalancheStudioDecisionsModel.ts"
import { sendCodevalancheAgentApprovalAnswer, sendCodevalancheAgentQuestionAnswer,
  sendCodevalancheAgentElicitationAnswer } from "../../app/studio/_components/containers/agentChatHumanAnswerSend.ts"

function ask(seq: number, approvalId: string, scope: unknown): CodevalancheAgentEvent {
  return { v: 1, runId: "run", seq, ts: "", kind: "approval.requested", payloadV: 1,
    payload: { approvalId, scope, nativeRequest: { commandPreview: "example", denyReason: true, allowAlways: { scope: "session" } } } }
}

function project(pendingApprovalIds: string[], events: CodevalancheAgentEvent[]) {
  const state = { pendingApprovalIds, toolCalls: [] }
  return { runId: "run", pendingApproval: findCodevalancheAgentStudioPendingApproval(state, events),
    pendingRemoteApproval: findPendingRemoteApproval(state, events),
    olderPendingApprovals: findCodevalancheAgentStudioOlderPendingApprovals(state, events) }
}

test("unsupported requests never hide the first actionable decision of the same conversation", () => {
  const projection = project(["a", "b", "c"], [ask(1, "a", "future"), ask(2, "b", "network"), ask(3, "c", null)])
  const cards = listCodevalancheAgentStudioPendingApprovals(projection)
  assert.deepEqual(cards.map(card => [card.scope, card.expectedRequestRevision]),
    [["unsupported", 1], ["network", 2], ["unsupported", 3]])
  assert.equal(cards[0]!.commandPreview, null)
  assert.equal(cards[0]!.allowAlways, undefined)
  const { waiting } = buildCodevalancheStudioDecisions({ workspaceId: "w", conversations: [],
    running: [{ runId: "run", workspaceId: "w", conversationId: "c", needsAttention: "approval", liveness: "live" }],
    projections: new Map([["run", projection]]) })
  assert.deepEqual(waiting.map(card => card.kind === "approval" && card.approval.approvalId), ["a", "b", "c"])
})

test("neither legacy-looking ids nor an earlier remote request authorize an unknown scope", async () => {
  for (const id of ["native_codex_1", "remote_execute_2", "fs_write_3", "terminal_exec_4"]) {
    const earlier = ask(1, id, "remote.execute")
    for (const events of [[], [earlier, ask(2, id, "future")], [{ ...earlier, payload: null }]]) {
      const projection = project([id], events)
      assert.equal(projection.pendingRemoteApproval, null)
      assert.equal(projection.pendingApproval?.scope, "unsupported")
      for (const scope of ["unsupported", "future", "terminal.exec", "remote.execute"]) {
        for (const choice of ["once", "always", "deny"] as const) {
          const outcome = await sendCodevalancheAgentApprovalAnswer({ projection, approvalId: id, scope, choice,
            fetchImpl: async () => assert.fail("a read-only card must not dispatch a decision") })
          assert.equal(outcome, null)
        }
      }
    }
  }
})

test("an invalid option cannot silently turn into an approval", async () => {
  const projection = project(["a"], [ask(1, "a", "network")])
  const input = { projection, approvalId: "a", scope: "network", choice: "once" as const,
    fetchImpl: async () => assert.fail("unknown choice sent") }
  // Simulate a JavaScript caller passing a value outside the TypeScript union.
  Object.defineProperty(input, "choice", { value: "later" })
  const outcome = await sendCodevalancheAgentApprovalAnswer(input)
  assert.equal(outcome, null)
})

test("a denial counts scalar values and the id counts UTF-16 units", async () => {
  const { denyReason, approvalId } = operationContracts["runs.approve"].policy.limits
  assert.equal(denyReason.unit, "unicodeScalars")
  assert.equal(approvalId.unit, "utf16")
  const full = "😀".repeat(denyReason.value)
  const id = "a".repeat(approvalId.value - 2) + "😀"
  assert.equal(isApprovalId(id), true)
  assert.equal(isApprovalId(id + "a"), false)
  assert.equal(limitApprovalReason(full + "!"), full)
  const projection = project(["a"], [ask(1, "a", "network")])
  const passed: (string | undefined)[] = []
  const outcome = await sendCodevalancheAgentApprovalAnswer({ projection, approvalId: "a", scope: "network",
    choice: "deny", reason: " " + full + "! ", client: { reject: async body => {
      passed.push(body.reason)
      return { ok: true, requestId: "answer", runId: "run" }
    } } })
  assert.equal(outcome?.ok, true)
  assert.deepEqual(passed, [full])
})

test("the native decision accepts every engine scope and rejects storage and application selectors", () => {
  const parse = (scope: unknown) => parseCodevalancheDesktopNativeApprovalDecisionInput({ approvalId: "a", grant: "auto", scope })
  const fromEngine = (value: NativeScope): CodevalancheDesktopNativeApprovalScope => value
  const toEngine = (value: CodevalancheDesktopNativeApprovalScope): NativeScope => value
  for (const scope of operationContracts["runs.approve"].policy.values.approvalScopes) {
    const result = parse(fromEngine(scope))
    assert.ok(result.ok)
    assert.equal(toEngine(result.scope), scope)
  }
  const address: StoreAddress = { tenantId: "tenant", userId: "owner", workspaceId: "workspace" }
  const studio: CodevalancheStudioApprovalScope = address
  assert.equal(parse(studio).ok, false)
  assert.equal(parse({ grantId: "app-grant" }).ok, false)
})

test("the native bridge preserves supplied occurrence fields and rejects unknown grants and scopes", () => {
  const parse = parseCodevalancheDesktopNativeApprovalDecisionInput
  const body = { approvalId: "a", scope: "network", grant: "auto", expectedRequestEventRef: "native-request:run:1", expectedRequestRevision: 1 }
  for (const [grant, decision] of [["auto", "allow_once"], ["batch", "allow_session"], ["deny", "deny"]]) {
    assert.deepEqual(parse({ ...body, grant }), { ok: true, ...body, grant, decision })
  }
  assert.deepEqual(parse({ ...body, expectedRequestRevision: null }), { ok: true, ...body, expectedRequestRevision: null, decision: "allow_once" })
  assert.equal(parse({ ...body, scope: "future" }).ok, false)
  assert.equal(parse({ ...body, grant: "future" }).ok, false)
})

test("an unconfirmed decision is neither replayed nor treated as closed", async () => {
  const projection = { ...project(["a"], [ask(1, "a", "network")]), pendingUserQuestion: {
    requestId: "q", toolCallId: "t", providerId: "p", status: "waiting" as const, requestedAt: "", expiresAt: "", questions: [], answers: null,
  } }
  for (const error of [new DOMException("Late", "TimeoutError"), Object.assign(new Error(), { code: "native_request_timeout" })]) {
    let calls = 0
    const late = async (): Promise<never> => { calls++; throw error }
    const outcomes = [
      await sendCodevalancheAgentApprovalAnswer({ projection, approvalId: "a", scope: "network", choice: "once", client: { approve: late } }),
      await sendCodevalancheAgentQuestionAnswer({ projection, answers: {}, client: { answer: late } }),
      await sendCodevalancheAgentElicitationAnswer({ projection, answer: { action: "cancel" }, client: { elicitation: late } }),
    ]
    assert.equal(calls, outcomes.length)
    for (const outcome of outcomes) {
      assert.ok(outcome && !outcome.ok)
      assert.equal(outcome.notNeeded, false)
      assert.equal(outcome.unconfirmed, true)
      assert.deepEqual(outcome.notice, { key: "studio.composer.steer.unconfirmed" })
    }
  }
})

test("field names, enum values and links count UTF-8 bytes while text input counts scalars", () => {
  const limits = operationContracts["runs.question"].policy.limits
  const bytes = (n: number) => "😀".repeat(Math.floor(n / 4)) + "a".repeat(n % 4)
  const base = { requestId: "q", serverName: "Example", message: "Choose" }
  const read = (name: string, value: string) => readCodevalancheAgentElicitation({
    ...base, mode: "form", fields: [{ type: "enum", options: [{ value }], name }],
  })
  const name = bytes(limits.elicitationFieldName.value), option = bytes(limits.elicitationOptionValue.value)
  assert.equal(read(name, option)?.unsupported, false)
  assert.equal(read(name + "a", option)?.unsupported, true)
  assert.equal(read(name, option + "a")?.unsupported, true)
  const prefix = "https://example.invalid/"
  const url = prefix + bytes(limits.elicitationUrl.value - prefix.length)
  assert.equal(readCodevalancheAgentElicitation({ ...base, mode: "url", url })?.unsupported, false)
  assert.equal(readCodevalancheAgentElicitation({ ...base, mode: "url", url: url + "a" })?.unsupported, true)
  const text = "😀".repeat(limits.elicitationInput.value)
  const content = (s: string) => buildCodevalancheAgentElicitationContent([{ type: "string", name: "field", required: true }], { field: s })
  assert.equal(content(text).ok, true)
  assert.equal(content(text + "!").ok, false)
})

test("only known late answers are described as no longer needed", () => {
  for (const error of ["ask_user_question_identity_mismatch", "ask_user_question_already_settled", "elicitation_closed", "run_terminal:r:run.cancelled"]) {
    assert.deepEqual(describeAgentChatQuestionRefusal({ error }), { key: "studio.runRefusal.questionNotNeeded" })
  }
  for (const code of ["native_approval_expired", "native_approval_not_delivered", "codevalanche_agent_approval_not_pending"]) {
    assert.deepEqual(describeAgentChatAnswerRefusal({ code }), { key: "studio.runRefusal.answerNotNeeded" })
  }
  assert.equal(describeAgentChatAnswerRefusal({ error: "future_not_pending" }), null)
  assert.equal(describeAgentChatQuestionRefusal({ error: "elicitation_content_invalid" }), null)
})

test("each refusal group contains exactly the declared errors for that decision, in any order", () => {
  const approval = operationContracts["runs.approve"].policy
  const question = operationContracts["runs.question"].policy
  function group(policy: typeof approval | typeof question, name: string, expected: string[]) {
    const values: Readonly<Record<string, readonly string[]>> = policy.values
    const codes = values[name]
    assert.ok(codes, name)
    assert.deepEqual([...codes].sort(), expected.sort())
    for (const code of codes) assert.ok(policy.errors.some(value => value === code), code)
  }
  group(approval, "closedRequestErrors", ["codevalanche_agent_approval_not_pending", "native_approval_expired", "native_approval_not_delivered"])
  group(question, "closedRequestErrors", ["ask_user_question_identity_mismatch", "ask_user_question_already_settled", "elicitation_closed"])
  group(question, "invalidFormErrors", ["elicitation_content_invalid"])
})

test("closure, field errors and Stop stay distinct even for shared codes", () => {
  const approval = { key: "studio.runRefusal.answerNotNeeded" }
  const question = { key: "studio.runRefusal.questionNotNeeded" }
  for (const error of new Set<string>([
    ...operationContracts["runs.approve"].policy.errors, ...operationContracts["runs.question"].policy.errors,
    ...operationContracts["runs.cancel"].policy.errors, "approval_not_pending", "future_closed", "native_request_timeout",
  ])) {
    const closedApproval = ["codevalanche_agent_approval_not_pending", "approval_not_pending", "native_approval_expired", "native_approval_not_delivered"].includes(error)
    const closedQuestion = ["ask_user_question_identity_mismatch", "ask_user_question_already_settled", "elicitation_closed"].includes(error)
    assert.deepEqual(describeAgentChatAnswerRefusal({ error }), closedApproval || error === "run_terminal:" ? approval : null, error)
    assert.deepEqual(describeAgentChatAnswerRefusal({ code: error }), closedApproval ? approval : null, error)
    assert.deepEqual(describeAgentChatQuestionRefusal({ error }), closedQuestion || error === "run_terminal:" ? question : null, error)
    assert.equal(isAgentChatInvalidForm(error), error === "elicitation_content_invalid", error)
    assert.equal(isAgentChatStopRefusalRunEnded(error), error === "run_terminal:", error)
  }
  const ended = "run_terminal:run:run.finished"
  assert.equal(isAgentChatStopRefusalRunEnded(ended), true)
  assert.equal(describeAgentChatAnswerRefusal({ code: ended }), null)
  for (const code of [undefined, null, false, {}, ["native_approval_expired"]]) {
    assert.equal(describeAgentChatAnswerRefusal({ code }), null)
    assert.equal(isAgentChatInvalidForm(code), false)
  }
})

test("only invalid form content attaches a field problem to a refused submission", async () => {
  const projection = { ...project([], []), pendingUserQuestion: {
    requestId: "q", toolCallId: "t", providerId: "p", status: "waiting" as const, requestedAt: "", expiresAt: "", questions: [], answers: null,
  } }
  const details = { field: "item", rule: "required" }
  for (const error of ["elicitation_content_invalid", "elicitation_closed", "ask_user_question_answer_invalid", "native_approval_not_delivered"]) {
    const outcome = await sendCodevalancheAgentElicitationAnswer({
      projection, answer: { action: "accept", content: {} },
      client: { elicitation: async () => ({ ok: false, requestId: "q", runId: "run", error, details }) },
    })
    assert.ok(outcome && !outcome.ok)
    assert.equal(outcome.notNeeded, error === "elicitation_closed")
    assert.deepEqual(outcome.problem, error === "elicitation_content_invalid" ? details : undefined)
  }
})

test("each named group drives its own decision without changing the shared contract", async t => {
  const { readFile } = await import("node:fs/promises")
  const { default: ts } = await import("typescript")
  const actions = await import("../../lib/generated/contracts/agent-actions/index.ts")
  const messages = await import("../../lib/localization/codevalancheStudioLocalization.ts")
  const source = await readFile(new URL("../../app/studio/_components/containers/agentChatRunRefusalMessage.ts", import.meta.url), "utf8")
  const script = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  const bind = new Function("require", "exports", script + "\nreturn exports")
  function loadConsumer(copy: typeof operationContracts): typeof import("../../app/studio/_components/containers/agentChatRunRefusalMessage.ts") {
    return bind((path: string) => {
      if (path.endsWith("/agent-actions/index.ts")) return { ...actions, operationContracts: copy }
      if (path.endsWith("/codevalancheStudioLocalization.ts")) return messages
      throw new Error(path)
    }, {})
  }
  const code = "command_id_conflict"
  for (const [operation, group, expected] of [
    ["runs.approve", "closedRequestErrors", [true, false, false]],
    ["runs.question", "closedRequestErrors", [false, true, false]],
    ["runs.question", "invalidFormErrors", [false, false, true]],
  ] as const) await t.test(`${operation}.${group}`, async t => {
    const copy = structuredClone(operationContracts)
    const values: Record<string, readonly string[]> = copy[operation].policy.values
    assert.ok(values[group])
    const original = values[group]
    for (const removed of original) await t.test(`removing ${removed} changes the decision`, () => {
      values[group] = original.filter(value => value !== removed)
      const isolated = loadConsumer(copy)
      assert.deepEqual([!!isolated.describeAgentChatAnswerRefusal({ error: removed }),
        !!isolated.describeAgentChatQuestionRefusal({ error: removed }), isolated.isAgentChatInvalidForm(removed)], [false, false, false])
      assert.deepEqual([!!describeAgentChatAnswerRefusal({ error: removed }),
        !!describeAgentChatQuestionRefusal({ error: removed }), isAgentChatInvalidForm(removed)], expected)
    })
    values[group] = [code, "future_unknown"]
    const view = loadConsumer(copy)
    const classify = (error: string) => [!!view.describeAgentChatAnswerRefusal({ error }),
      !!view.describeAgentChatQuestionRefusal({ error }), view.isAgentChatInvalidForm(error)]
    assert.deepEqual(classify(code), expected)
    assert.deepEqual(classify("future_unknown"), [false, false, false])
    assert.equal(view.isAgentChatStopRefusalRunEnded(code), false)
  })
})
