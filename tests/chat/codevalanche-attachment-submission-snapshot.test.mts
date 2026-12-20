import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { selectAgentChatFollowUpAttachments, planAgentChatFollowUpQueuedAttachments } from "../../app/studio/_components/containers/agentChatFollowUpAttachments.ts"
import type { StudioChatPendingAttachment } from "../../app/studio/_state/studioReducer.ts"

const chip = (): StudioChatPendingAttachment => ({ localId: "chip", id: "accepted-id", batchId: "accepted-batch", fileName: "original.png", mimeType: "image/png", sizeBytes: 10, kind: "image", previewUrl: null, status: "ready", error: null })

for (const isRunning of [false, true]) test(`captured attachments survive mutable picker changes during await, running=${isRunning}`, async () => {
  const selected = chip(), pending = [selected]
  const captured = selectAgentChatFollowUpAttachments({ isRunning, pendingChatAttachments: pending, runningPrompt: null })
  let resume!: () => void
  const permission = new Promise<void>((resolve) => { resume = resolve })
  const send = permission.then(() => captured.map((file) => ({ id: file.id, batchId: file.batchId, fileName: file.fileName })))
  selected.id = "replacement-id"; selected.batchId = "replacement-batch"; selected.fileName = "replacement.png"
  pending.splice(0, 1)
  resume()
  assert.deepEqual(await send, [{ id: "accepted-id", batchId: "accepted-batch", fileName: "original.png" }])
})

test("queued attachment projection is already detached from mutable chip records", () => {
  const selected = chip(), plan = planAgentChatFollowUpQueuedAttachments([selected])
  selected.id = "replacement-id"
  assert.equal(plan.kind, "ready")
  if (plan.kind === "ready") assert.equal(plan.attachments[0]!.id, "accepted-id")
})
