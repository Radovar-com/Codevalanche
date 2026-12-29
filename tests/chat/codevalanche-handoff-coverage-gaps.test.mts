import assert from "node:assert/strict"
import test from "node:test"
import { normalizeCodevalancheConversationHandoffDelivery } from "../../lib/agent/codevalancheConversationHandoffDelivery.ts"

test("a forged coverage payload cannot enter the delivery schema", () => {
  assert.equal(normalizeCodevalancheConversationHandoffDelivery({ format: "codevalanche.conversation_handoff_delivery.v2",
    nativeSessionId: "a".repeat(64), through: null, coveredMessageIds: ["a", "a"], prompt: "invented authority" }), null)
})
