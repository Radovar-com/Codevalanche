import assert from "node:assert/strict"

// The examples describe observable behavior at consumers. Their identifiers
// remain independent of field names in generated transport declarations.
const studio = "app/studio/_components/"
const attention = "lib/projects/codevalancheProjectsAttentionView.ts"
const pending = "lib/agent/codevalancheAgentStudioPendingApproval.ts"

async function prompt(send, choice, commandPreview) {
  const calls = []
  const capture = async input => {
    calls.push(input)
    return { ok: true }
  }
  const card = { approvalId: "a1", scope: "terminal.exec", commandPreview, cwd: null, timeoutMs: null }
  const result = await send({
    projection: { runId: "r1", pendingApproval: card, pendingRemoteApproval: null, pendingUserQuestion: null },
    approvalId: card.approvalId, scope: card.scope, choice,
    client: { [choice === "deny" ? "reject" : "approve"]: capture },
    fetchImpl: async () => { throw new Error("unexpected transport") },
  })
  assert.equal(result?.ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].approvalId, card.approvalId)
  assert.equal(typeof calls[0].resumePrompt, "string")
  return calls[0].resumePrompt
}

async function approvalText({ sendCodevalancheAgentApprovalAnswer: send }) {
  const failures = []
  for (const choice of ["once", "deny"]) {
    // Derive the available space from the localized action label.
    const reference = await prompt(send, choice, "echo " + "x".repeat(120))
    const prefix = reference.match(/echo x+(?=…)/u)?.[0]
    assert.ok(prefix && prefix.length > 6, "missing truncated command")
    const head = prefix.slice(0, -1)
    const result = await prompt(send, choice, head + "😀 tail")
    if (result === reference.replace(prefix, head + "\ud83d")) failures.push(choice)
    else assert.equal(result, reference.replace(prefix, head), "unexpected approval preview")
    const whole = head.slice(0, -1) + "😀"
    assert.equal(await prompt(send, choice, whole + " tail"), reference.replace(prefix, whole))
  }
  return failures.length ? "split-surrogate:" + failures.join(",") : null
}

function approvalRule({ describeCodevalancheStudioApprovalRule: describe }) {
  const label = rule => describe(rule, "Accept edits")
  assert.equal(label("Edit(/src/a_b (1).ts)"), "/src/a_b (1).ts")
  assert.equal(label("mode acceptEdits"), "Accept edits")
  const path = "D:\\Example_Set (2024)"
  const shown = label(path)
  if (shown === "2024") return "folder-reduced-to-parentheses"
  assert.equal(shown, path)
  assert.equal(label("/tmp/one_two"), "/tmp/one_two")
  return null
}

function networkCard({ findCodevalancheAgentStudioPendingApproval: find }) {
  function card(approvalId, scope, harnessId) {
    const method = harnessId === "codex" ? "item/permissions/requestApproval" : "interaction/requestPermission"
    const nativeRequest = { harnessId, method, commandPreview: "Access" }
    const payload = { approvalId, scope, nativeRequest, boundary: "run", toolCallId: "t1",
      capabilityId: "external_agent.run", providerId: "external-agent" }
    const event = { v: 1, runId: "r1", seq: 4, ts: "2026-01-01T00:00:00Z",
      kind: "approval.requested", payloadV: 1, payload }
    return find({ pendingApprovalIds: [approvalId], toolCalls: [] }, [event])
  }
  assert.equal(card("a2", "fs.write", "zcode")?.scope, "fs.write")
  const plain = card("approval_9", "network", "zcode")
  const native = card("native_codex_r1_7", "network", "codex")
  assert.equal(plain?.approvalId, "approval_9")
  assert.equal(native?.approvalId, "native_codex_r1_7")
  if (plain.scope === "unsupported" && native.scope === "unsupported") return "network-card-unsupported"
  for (const item of [plain, native]) assert.equal(item.commandPreview, "Access")
  if (plain.scope === "terminal.exec" && native.scope === "terminal.exec") return "network-relabelled-terminal"
  for (const item of [plain, native]) assert.equal(item.scope, "network")
  return null
}

function attentionView(count) {
  const block = (id, request) => ({
    blockRef: id, messageId: "m_" + id, conversationId: "coordinator", publicationReceiptRef: id,
    items: [{ itemId: id, requestRevision: 1, requestReceiptRef: id, itemRevision: 1, status: "unresolved",
      label: "Pending", threadId: id, conversationId: id, request }],
  })
  const options = Array.from({ length: count }, (_, i) => ({ id: "o" + i, label: "Choice " + i }))
  return { registryRevision: 1, materializationRevision: 1, blocks: [
    block("a", { kind: "question", runId: "r1", requestId: "q1", complete: true, expiresAt: "",
      questions: [{ id: "q1", prompt: "Choose", multiSelect: false, allowOther: true, options }] }),
    block("b", { kind: "approval", runId: "r2", approvalId: "a1", scope: "terminal.exec",
      command: "echo example", cwd: null, complete: true, risk: "benign" }),
  ] }
}

function questionOptions({ ProjectsAttentionViewSchema: schema, readProjectsAttentionView: read }) {
  for (const count of [2, 12, 13, 19, 20, 21]) {
    const input = attentionView(count)
    const parsed = schema.safeParse(input)
    const displayed = read(structuredClone(input))
    assert.equal(displayed.blocks[1]?.items[0]?.request?.approvalId, "a1", "lost neighboring approval")
    if (parsed.success) {
      assert.ok(count <= 20, "accepted an oversized question")
      assert.deepEqual(parsed.data, input, "lost a choice or a neighboring approval")
      assert.deepEqual(displayed.blocks[0]?.items[0]?.request, input.blocks[0].items[0].request)
      continue
    }
    assert.equal(displayed.blocks[0]?.items[0]?.request, undefined, "invalid question still actionable")
    const issues = parsed.error.issues
    assert.equal(issues.length, 1)
    const [issue] = issues
    assert.equal(issue.code, "too_big")
    assert.equal(issue.origin, "array")
    assert.deepEqual(issue.path, ["blocks", 0, "items", 0, "request", "questions", 0, "options"])
    assert.equal(issue.maximum, count - 1)
    if (count !== 21) return "options-rejected-at-" + count
  }
  return null
}

export const regressions = Object.freeze([
  { id: "approval-preview-boundary", operation: "runs.approve", file: studio + "containers/agentChatHumanAnswerSend.ts",
    before: "truncateCodevalancheText(line, limit.value - 1)", after: "line.slice(0, limit.value - 1)",
    observe: approvalText, expected: "split-surrogate:once,deny" },
  { id: "approval-session-folder", operation: "runs.approve", file: studio + "codevalancheStudioApprovalRuleLabel.ts",
    before: "if (!TOOL_NAME.test(tool)) return text", after: "",
    observe: approvalRule, expected: "folder-reduced-to-parentheses" },
  { id: "approval-network-scope", operation: "runs.approve", file: pending,
    before: "scope: payload.scope,", after: 'scope: payload.scope === "network" ? "terminal.exec" : payload.scope,',
    observe: networkCard, expected: "network-relabelled-terminal" },
  { id: "approval-network-card", operation: "runs.approve", file: pending,
    before: "if (!isApprovalScope(payload.scope)) return unsupported()",
    after: 'if (!isApprovalScope(payload.scope) || payload.scope === "network") return unsupported()',
    observe: networkCard, expected: "network-card-unsupported" },
  { id: "question-last-choice", operation: "runs.question", file: attention,
    before: ".max(questionOptions.value)", after: ".max(questionOptions.value - 1)",
    observe: questionOptions, expected: "options-rejected-at-20" },
  { id: "question-long-list", operation: "runs.question", file: attention,
    before: ".max(questionOptions.value)", after: ".max(12)",
    observe: questionOptions, expected: "options-rejected-at-13" },
].map(row => Object.freeze(row)))
