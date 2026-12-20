import "../_helpers/codevalancheTestSandboxIsolate.mts"

import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  CODEVALANCHE_WORKSPACE_PRODUCED_ATTACHMENT_MAX_BYTES,
  buildCodevalancheWorkspaceProducedAttachments,
  isSafeCodevalancheWorkspaceProducedAttachmentPath,
  resolveCodevalancheWorkspaceProducedAttachmentMimeType,
} from "../../lib/codevalanche/workspace/workspaceProducedAttachments.ts"
import { CodevalancheWorkspaceConversationMessageAttachmentSchema } from "../../lib/codevalanche/workspace/workspaceConversationMessages.ts"
import { buildProducedChatAttachmentPreviewUrl } from "../../app/studio/_components/codevalancheStudioChatPanelModel.ts"

async function stageWorkspace() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-produced-"))
  await fs.mkdir(path.join(root, "reports"), { recursive: true })
  await fs.writeFile(path.join(root, "reports", "summary.md"), "# produced by the agent\n")
  await fs.writeFile(path.join(root, "reports", "chart.png"), Buffer.from("89504e470d0a1a0a", "hex"))
  await fs.writeFile(path.join(root, "src.ts"), "export const x = 1\n")
  return root
}

test("only previewable files the run really wrote are offered", async () => {
  const root = await stageWorkspace()
  const produced = await buildCodevalancheWorkspaceProducedAttachments({
    workspaceRoot: root,
    runId: "run-1",
    changedPaths: [
      "reports/summary.md",
      "reports/chart.png",
      // Not previewable — still named by the diff, never offered as a chip.
      "src.ts",
      // Never written.
      "reports/missing.pdf",
    ],
  })
  assert.deepEqual(
    produced.map((attachment) => attachment.sourcePath),
    ["reports/summary.md", "reports/chart.png"],
  )
  assert.equal(produced[0]?.kind, "document")
  assert.equal(produced[0]?.mimeType, "text/markdown")
  assert.equal(produced[1]?.kind, "image")
  assert.equal(produced[1]?.mimeType, "image/png")
  for (const attachment of produced) {
    assert.equal(attachment.origin, "agent")
    assert.ok(attachment.sizeBytes > 0)
    // The persisted shape has to be the one the transcript schema accepts.
    assert.equal(
      CodevalancheWorkspaceConversationMessageAttachmentSchema.safeParse(attachment).success,
      true,
    )
  }
  await fs.rm(root, { recursive: true, force: true })
})

test("a produced path can never leave the project or name an absolute file", () => {
  for (const hostile of [
    "../outside.png",
    "..\\outside.png",
    "reports/../../outside.png",
    "C:\\Windows\\System32\\drivers\\etc\\hosts",
    "/etc/passwd",
    "",
    "   ",
    "./relative.png",
  ]) {
    assert.equal(isSafeCodevalancheWorkspaceProducedAttachmentPath(hostile), false, hostile)
  }
  assert.equal(isSafeCodevalancheWorkspaceProducedAttachmentPath("reports/my chart.png"), true)
})

test("the offered type comes from the file's own extension, never from a caller", () => {
  assert.equal(resolveCodevalancheWorkspaceProducedAttachmentMimeType("a/b/c.PNG"), "image/png")
  assert.equal(resolveCodevalancheWorkspaceProducedAttachmentMimeType("report.pdf"), "application/pdf")
  assert.equal(resolveCodevalancheWorkspaceProducedAttachmentMimeType("script.ts"), null)
  assert.equal(resolveCodevalancheWorkspaceProducedAttachmentMimeType("no-extension"), null)
  assert.equal(resolveCodevalancheWorkspaceProducedAttachmentMimeType("x.exe"), null)
})

test("the chip count is bounded and a too-large file is not offered", async () => {
  const root = await stageWorkspace()
  const produced = await buildCodevalancheWorkspaceProducedAttachments({
    workspaceRoot: root,
    runId: "run-1",
    changedPaths: ["reports/summary.md", "reports/chart.png"],
    maxCount: 1,
    stat: async () => ({ isFile: () => true, isSymbolicLink: () => false, size: 12 }),
  })
  assert.equal(produced.length, 1)

  const oversized = await buildCodevalancheWorkspaceProducedAttachments({
    workspaceRoot: root,
    runId: "run-1",
    changedPaths: ["reports/chart.png"],
    stat: async () => ({
      isFile: () => true,
      isSymbolicLink: () => false,
      size: CODEVALANCHE_WORKSPACE_PRODUCED_ATTACHMENT_MAX_BYTES + 1,
    }),
  })
  assert.deepEqual(oversized, [])

  const linked = await buildCodevalancheWorkspaceProducedAttachments({
    workspaceRoot: root,
    runId: "run-1",
    changedPaths: ["reports/chart.png"],
    stat: async () => ({ isFile: () => false, isSymbolicLink: () => true, size: 10 }),
  })
  assert.deepEqual(linked, [])
  await fs.rm(root, { recursive: true, force: true })
})

test("the transcript resolves an agent-produced chip to the produced-asset route", () => {
  assert.equal(
    buildProducedChatAttachmentPreviewUrl("ws 1", "reports/my chart.png"),
    "/api/codevalanche/workspaces/ws%201/chat-attachments/produced?path=reports%2Fmy%20chart.png",
  )
  assert.equal(buildProducedChatAttachmentPreviewUrl("ws", null), null)
  assert.equal(buildProducedChatAttachmentPreviewUrl("", "a.png"), null)
})

test("a message written before the outbound half existed still parses", () => {
  const legacy = CodevalancheWorkspaceConversationMessageAttachmentSchema.safeParse({
    id: "att_1",
    fileName: "a.png",
    mimeType: "image/png",
    sizeBytes: 10,
    kind: "image",
  })
  assert.equal(legacy.success, true)
  assert.equal(legacy.success ? legacy.data.origin : "unreachable", undefined)
})
