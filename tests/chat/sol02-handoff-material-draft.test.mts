import assert from "node:assert/strict"
import test from "node:test"
import { captureAgentChatSteerClientDraft } from "../../app/studio/_components/containers/agentChatSteerClientDraft.ts"

for (const variant of ["image-only", "document-only", "text-files"] as const) test("Sol02 CVX006 UI captures material identity without requiring text: " + variant, () => {
  const input: any = { identity: { authorityKey: "actor", tenantId: "tenant", userId: "user", workspaceId: "ws", conversationId: "conversation", intentId: "intent", runId: "run", turnId: null, harnessId: "codex", driverId: "codex", accountKey: "account", modelId: "model" }, draftRevision: "revision", message: variant === "text-files" ? "exact text" : "", bodyIdentity: "server-encoder-supplied", materials: [{ id: "accepted-ref", batchId: "accepted-batch", kind: variant === "image-only" ? "image" : "document" }], attachmentSnapshot: { refs: [{ id: "accepted-ref", batchId: "accepted-batch" }] } }
  const captured = captureAgentChatSteerClientDraft(input)
  input.identity.accountKey = "foreign-account"; input.materials[0].id = "foreign-ref"; input.attachmentSnapshot.refs[0].batchId = "foreign-batch"; input.message = "new words"
  assert.equal(captured.identity.accountKey, "account")
  assert.equal((captured.materials[0] as any).id, "accepted-ref")
  assert.equal((captured.attachmentSnapshot as any).refs[0].batchId, "accepted-batch")
  assert.equal(captured.message, variant === "text-files" ? "exact text" : "")
  assert.equal(captured.bodyIdentity, "server-encoder-supplied")
})
