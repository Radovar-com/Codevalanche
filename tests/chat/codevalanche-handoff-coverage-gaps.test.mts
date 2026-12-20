import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheConversationHandoff, bindCodevalancheConversationHandoffPlan, readCodevalancheConversationHandoffPrompt,
  markCodevalancheConversationHandoffAccepted, withCodevalancheConversationHandoffDelivery, readCodevalancheConversationHandoffMaterialization,
} from "../../lib/desktop/chat/codevalancheConversationHandoff.ts"
import { normalizeCodevalancheConversationHandoffDelivery } from "../../lib/agent/codevalancheConversationHandoffDelivery.ts"

const foreign = { harnessId: "cloud", connectionId: "cloud", driverId: "cloud" }
const local = { harnessId: "codex", connectionId: "local", driverId: "lmstudio" }
const message = (id: string, body: string, time: number) => ({ id, body, runId: id, createdAt: new Date(time).toISOString(),
  role: "user" as const, destination: foreign, nativeAccepted: true })

test("an omitted older instruction remains recoverable while delivered newer messages are not repeated", () => {
  const messages = [message("large-a", "a".repeat(5000), 1000), message("small-b", "keep-b", 2000)]
  const first = buildCodevalancheConversationHandoff({ messages, destination: local, currentRunId: "first", currentPrompt: "continue", windowTokens: 8192 })
  assert.equal(first.omittedMessages, 1)
  assert.match(first.context, /keep-b/)
  const receipt = normalizeCodevalancheConversationHandoffDelivery({ format: "codevalanche.conversation_handoff_delivery.v2",
    nativeSessionId: "a".repeat(64), through: first.through, coveredMessageIds: ["small-b"] })
  assert.ok(receipt, "the bounded native receipt must retain per-message coverage")
  const accepted = { ...message("local-turn", "continue", 3000), destination: local, delivery: receipt! }
  const retry = buildCodevalancheConversationHandoff({ messages: [...messages, accepted], destination: local,
    currentRunId: "second", currentPrompt: "continue", windowTokens: 65536 })
  assert.match(retry.context, /aaaaa/)
  assert.doesNotMatch(retry.context, /keep-b/)
  assert.deepEqual(retry.coveredMessageIds, ["large-a"])
})

test("a forged coverage payload cannot enter the delivery schema", () => {
  assert.equal(normalizeCodevalancheConversationHandoffDelivery({ format: "codevalanche.conversation_handoff_delivery.v2",
    nativeSessionId: "a".repeat(64), through: null, coveredMessageIds: ["a", "a"], prompt: "invented authority" }), null)
})

test("accepted partial coverage survives receipt serialization and a session restart", () => {
  const request = {} as Parameters<typeof bindCodevalancheConversationHandoffPlan>[0]
  const messages = [message("large-a", "a".repeat(5000), 1000), message("small-b", "keep-b", 2000)]
  bindCodevalancheConversationHandoffPlan(request, { messages, destination: local, currentRunId: "first", currentPrompt: "continue", windowTokens: 8192 })
  const prompt = readCodevalancheConversationHandoffPrompt(request, "continue", { nativeSessionId: "fixture-session" })
  assert.match(prompt, /keep-b/)
  assert.deepEqual(readCodevalancheConversationHandoffMaterialization(request)?.omittedMessageIds, ["large-a"])
  assert.doesNotMatch(prompt, /omitted|budget|coveredMessageIds/)
  markCodevalancheConversationHandoffAccepted(request)
  const result = withCodevalancheConversationHandoffDelivery(request, { ok: true, output: {} })
  const receipt = normalizeCodevalancheConversationHandoffDelivery(JSON.parse(JSON.stringify(
    (result.output as { conversationHandoffDelivery: unknown }).conversationHandoffDelivery)))
  assert.equal(receipt?.format, "codevalanche.conversation_handoff_delivery.v2")
  const accepted = { ...message("local-turn", "continue", 3000), destination: local, delivery: receipt! }
  const smallRetry = buildCodevalancheConversationHandoff({ messages: [...messages, accepted], destination: local,
    currentRunId: "second", currentPrompt: "continue", windowTokens: 8192, nativeSessionId: "fixture-session" })
  assert.equal(smallRetry.context, "")
  assert.deepEqual(smallRetry.coveredMessageIds, [])
  const recovered = buildCodevalancheConversationHandoff({ messages: [...messages, accepted], destination: local,
    currentRunId: "second", currentPrompt: "continue", windowTokens: 65536, nativeSessionId: "fixture-session" })
  assert.deepEqual(recovered.coveredMessageIds, ["large-a"])
  assert.doesNotMatch(recovered.context, /keep-b|local-turn/)
})
