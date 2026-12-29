import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import { mapStoredChatAttachmentsToPendingAttachments } from "../../app/studio/_components/containers/studioChatAttachmentModel.ts"

const containers = new URL("../../app/studio/_components/containers/", import.meta.url)
const read = (file: string) => readFileSync(new URL(file, containers), "utf8")

test("preparation and upload responses share Workspace attachment metadata", () => {
  const model = read("studioChatAttachmentModel.ts")
  const upload = read("useStudioChatAttachments.ts")
  assert.match(model, /type PreparedStudioChatAttachment = Pick<\s*NonNullable<CodevalancheWorkspaceConversationEntry\["attachments"\]>\[number\],\s*"fileName" \| "mimeType" \| "sizeBytes" \| "kind"/)
  assert.doesNotMatch(upload, /type CodevalancheChatAttachmentUploadResponse|\.json\(/)
  assert.equal(upload.match(/const payload = await uploadWorkspaceAttachment\(requestRouteWithin, input.workspaceId, \w+, prepared/g)?.length, 2)
  const generated = readFileSync(new URL("../../lib/agent/codevalancheChatAttachments.ts", import.meta.url), "utf8")
  assert.match(generated, /type Attachment = (?:Pick<)?AgentScreenData<"chatAttachments.upload">\["attachment"\]/)
  assert.match(generated, /return \{ ok: true, attachment: \{ id, batchId, fileName, mimeType, sizeBytes, kind \} \}/)
})

test("the composer reconstructs only stored attachments with both identifiers", () => {
  const common = { fileName: "brief.md", mimeType: "text/markdown", sizeBytes: 47, kind: "document" as const }
  const restored = mapStoredChatAttachmentsToPendingAttachments([
    { ...common, id: null, batchId: "batch-fixture" },
    { ...common, id: "missing-batch" },
    { ...common, id: "attachment-fixture", batchId: "batch-fixture" },
  ], "workspace-fixture")
  assert.deepEqual(restored, [{
    ...common,
    localId: "attachment-fixture",
    id: "attachment-fixture",
    batchId: "batch-fixture",
    status: "ready",
    error: null,
    previewUrl: "/api/codevalanche/workspaces/workspace-fixture/chat-attachments?attachmentId=attachment-fixture",
    previewText: null,
  }])
})
