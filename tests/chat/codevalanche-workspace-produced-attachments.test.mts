import "../_helpers/codevalancheTestSandboxIsolate.mts"

import assert from "node:assert/strict"
import test from "node:test"

import { buildProducedChatAttachmentPreviewUrl } from "../../app/studio/_components/codevalancheStudioChatPanelModel.ts"

test("the transcript resolves an agent-produced chip to the produced-asset route", () => {
  assert.equal(
    buildProducedChatAttachmentPreviewUrl("ws 1", "reports/my chart.png"),
    "/api/codevalanche/workspaces/ws%201/chat-attachments/produced?path=reports%2Fmy%20chart.png",
  )
  assert.equal(buildProducedChatAttachmentPreviewUrl("ws", null), null)
  assert.equal(buildProducedChatAttachmentPreviewUrl("", "a.png"), null)
})
