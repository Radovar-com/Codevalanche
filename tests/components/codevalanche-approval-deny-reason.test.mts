import assert from "node:assert/strict"
import test from "node:test"
import { findCodevalancheAgentStudioPendingApproval } from "../../lib/agent/codevalancheAgentStudioPendingApproval.ts"
import { buildApprovalPart } from "../../app/studio/_components/codevalancheResponseTimelineModel.ts"
import { sendCodevalancheAgentApprovalAnswer } from "../../app/studio/_components/containers/agentChatHumanAnswerSend.ts"

// SPEC-DECISIONS (14 Nov 2026): "Deny" asks for the owner's words only where the agent receives them.
// The runtime marks such a card (`nativeRequest.denyReason`, Claude Code today); the chat and DECISIONS
// share the card and the send, so this covers both.
const requested = (nativeRequest: object) => ({
  state: { pendingApprovalIds: ["native_claude_r1_1"], toolCalls: [] } as never,
  events: [{ kind: "approval.requested", seq: 3, payload: { approvalId: "native_claude_r1_1", scope: "terminal.exec", nativeRequest } }] as never,
})

test("the card says the agent receives the words only when the runtime says so", () => {
  const marked = requested({ commandPreview: "rm -rf build", denyReason: true })
  const plain = requested({ commandPreview: "rm -rf build" })
  const withWords = findCodevalancheAgentStudioPendingApproval(marked.state, marked.events)
  const without = findCodevalancheAgentStudioPendingApproval(plain.state, plain.events)
  assert.equal(withWords?.denyReason, true)
  assert.equal(without && "denyReason" in without, false)
  assert.equal(buildApprovalPart(withWords, null)?.denyReason, true)
  assert.equal(buildApprovalPart(without, null)?.denyReason, false)
})

async function deny(denyReason: boolean, reason: string | undefined, choice: "deny" | "once" = "deny") {
  const calls: Array<{ kind: string; body: Record<string, unknown> }> = []
  const card = { approvalId: "a1", scope: "terminal.exec", commandPreview: "x", cwd: null, timeoutMs: null, ...(denyReason ? { denyReason: true as const } : {}) }
  await sendCodevalancheAgentApprovalAnswer({
    projection: { runId: "r1", pendingApproval: card, pendingRemoteApproval: null, pendingUserQuestion: null } as never,
    approvalId: "a1", scope: "terminal.exec", choice, reason,
    client: {
      async reject(body) { calls.push({ kind: "reject", body: body as never }); return { ok: true } as never },
      async approve(body) { calls.push({ kind: "approve", body: body as never }); return { ok: true } as never },
    },
  })
  return calls
}

test("the words leave with a Deny where the card allows them: trimmed, at most 1000 characters", async () => {
  const [sent] = await deny(true, "  scrie în src/new.ts  ")
  assert.equal(sent!.kind, "reject")
  assert.equal(sent!.body.reason, "scrie în src/new.ts")
  const [capped] = await deny(true, "x".repeat(1500))
  assert.equal((capped!.body.reason as string).length, 1000)
  const [blank] = await deny(true, "   ")
  assert.equal("reason" in blank!.body, false, "blank words are no words")
})

test("no words leave where the agent cannot receive them, nor with an Allow", async () => {
  const [plain] = await deny(false, "why")
  assert.equal("reason" in plain!.body, false)
  const [allowed] = await deny(true, "why", "once")
  assert.equal(allowed!.kind, "approve")
  assert.equal("reason" in allowed!.body, false)
})

// n10 NATIV / B2-curat 0003b (regula nativă): on "ask" a push card is the CLI's own. The command is shown
// whole, as the CLI asked it; nothing the app computed is added under it, and the CLI's "allow always" stays.
test("regula nativă: a push card on ask is the CLI's own, with its command whole and its allow always", () => {
  const preview = "git push origin main\n→ not a line the app adds"
  const pushed = requested({ commandPreview: preview, allowAlways: { scope: "session", rules: ["Bash(git push:*)"] }, denyReason: true })
  const part = buildApprovalPart(findCodevalancheAgentStudioPendingApproval(pushed.state, pushed.events), null)
  assert.equal(part?.commandPreview, preview, "regula nativă: the CLI's command, whole")
  assert.deepEqual(part?.allowAlways, { scope: "session", rules: ["Bash(git push:*)"] }, "regula nativă: the CLI's allow always stays")
})
