// The expected identity is fixed independently of the answer, including mutations.
import assert from "node:assert/strict"

import { createSteerClientHttpReceiptPort, computeSteerClientBodyIdentity } from "../../../lib/agent/codevalancheSteerClientReceipt.ts"
import { lookupCodevalancheAgentSendReceipt } from "../../../lib/agent/codevalancheAgentProtocolClient.ts"
import { agentMessageRoutes } from "../../../lib/generated/contracts/agent-message/index.ts"

// controls/steer_reply_tests.rs, evidence() and projected()
const identity = {
  tenantId: "tenant_1", userId: "user_1", workspaceId: "workspace_1", conversationId: "conversation_1",
  runId: "run_1", intentId: "intent_1", harnessId: "codex",
}
const message = "Keep this line"
const bodyIdentity = await computeSteerClientBodyIdentity(message, [])

// admission_receipt/tests.rs, samples() delivered facts. The client must use
// the registered root and derived conversation to bind these exact facts.
const scope = {
  admissionKey: "sent", workspaceId: "w2", workspaceRoot: "/canonical",
  conversationId: "derived", incidentId: "inc_2",
}

export async function consume(id, { status, body }) {
  if (id !== "runs.steer" && id !== "admissions.receipt") throw new RangeError("Unsupported operation " + id)
  const route = agentMessageRoutes[id]
  const calls = []
  const fetchImpl = async (url, init) => {
    assert.equal(url, id === "runs.steer" ? route.path(identity.runId) : route.path)
    assert.equal(init.method, route.method)
    calls.push(JSON.parse(init.body))
    return Response.json(body, { status })
  }
  if (id === "admissions.receipt") {
    const result = await lookupCodevalancheAgentSendReceipt({ ...scope }, fetchImpl, new AbortController().signal)
    const { incidentId, ...expected } = scope
    assert.deepEqual(calls, [expected])
    // Even phase "unknown" is a returned runId. No distinct refusal is exposed by this client.
    return result === null ? "invalid" : "ok"
  }
  const port = createSteerClientHttpReceiptPort({ isCurrent: () => true, fetchImpl })
  const record = { message, materials: [], bodyIdentity, identity: { ...identity }, attachmentSnapshot: null }
  const sent = await port.inspect(await port.send(record), record)
  const lookedUp = await port.inspect(await port.lookup(record), record)
  assert.deepEqual(calls, ["deliver", "reconcile"].map(action => ({
    message, materials: [], messageId: identity.intentId, action,
  })))
  assert.deepEqual(sent, lookedUp)
  if (sent.kind === "accepted") return "ok"
  if (sent.kind === "refused") return "refusal"
  assert.equal(sent.kind, "unknown")
  return "invalid"
}
