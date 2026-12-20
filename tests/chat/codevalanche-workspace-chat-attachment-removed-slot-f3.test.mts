/**
 * Audit F3 (Astra, 25 Sep 2026): a removed attachment gives its slot back.
 *
 * Removing a chip only changed the composer. The upload stayed in the batch,
 * and the server's cap of 12 counted every unconsumed upload of the batch, so
 * with 11 chips showing, a replacement was refused: "A chat prompt can include
 * at most 12 attachments." Nothing released that slot for 24 hours.
 *
 * The upload now names the attachments the composer explicitly removed, and
 * the cap counts all other unconsumed uploads. Nothing is deleted: a removed upload may still belong to a
 * queued message being edited, and the 24-hour collection stays the only
 * deletion. The run's own cap (at most 12 ids per prompt) is unchanged.
 */
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import ts from "typescript"

import {
  createCodevalancheWorkspaceChatAttachmentWithWorkspaceResolver,
} from "../../lib/codevalanche/workspace/workspaceChatAttachmentsCore.ts"
import { CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT } from "../../lib/codevalanche/workspace/schemas/shared.ts"

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lcB6WQAAAABJRU5ErkJggg=="

async function workspace(t: { after: (fn: () => Promise<void>) => void }) {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "cv-attachments-f3-"))
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }))
  return {
    upload: (name: string, removedAttachmentIds?: string[]) =>
      createCodevalancheWorkspaceChatAttachmentWithWorkspaceResolver({
        resolveWorkspace: async () => ({ id: "ws_f3", rootDir }),
        workspaceId: "ws_f3",
        batchId: "batch_f3",
        fileName: `${name}.png`,
        mimeType: "image/png",
        contentBase64: PNG,
        ...(removedAttachmentIds ? { removedAttachmentIds } : {}),
      }),
  }
}

test("with one chip removed from a full batch, its replacement is accepted", async (t) => {
  const { upload } = await workspace(t)
  const ids: string[] = []
  for (let index = 0; index < CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT; index += 1) {
    ids.push((await upload(`shot-${index}`, [])).id)
  }
  const replacement = await upload("replacement", [ids[0]!])
  assert.ok(replacement.id)
})

test("the chips still shown keep the cap: a thirteenth is refused", async (t) => {
  const { upload } = await workspace(t)
  const ids: string[] = []
  for (let index = 0; index < CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT; index += 1) {
    ids.push((await upload(`shot-${index}`, [])).id)
  }
  await assert.rejects(upload("thirteenth", []), /at most 12 attachments/)
})

test("an upload that names nothing keeps the old count of the whole batch", async (t) => {
  const { upload } = await workspace(t)
  for (let index = 0; index < CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT; index += 1) {
    await upload(`shot-${index}`)
  }
  await assert.rejects(upload("thirteenth"), /at most 12 attachments/)
})

test("overlapping uploads at eleven attachments admit only one more", async (t) => {
  const { upload } = await workspace(t)
  for (let index = 0; index < CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT - 1; index += 1) {
    await upload(`shot-${index}`)
  }

  const results = await Promise.allSettled([
    upload("overlap-a", []),
    upload("overlap-b", []),
  ])
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1)
  assert.equal(results.filter((result) => result.status === "rejected").length, 1)
})

test("uploads through two copies of the attachment module never lose an index row", async (t) => {
  // Next gives route handlers and the instrumentation layer their own copy of
  // a module. The index lock must be shared by both, or the later full-index
  // write drops the other copy's new row.
  const secondCopy = await import(
    new URL("../../lib/codevalanche/workspace/workspaceChatAttachmentsCore.ts?second-module-copy", import.meta.url).href
  ) as typeof import("../../lib/codevalanche/workspace/workspaceChatAttachmentsCore.ts")
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "cv-attachments-copies-"))
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }))
  const upload = (create: typeof createCodevalancheWorkspaceChatAttachmentWithWorkspaceResolver, batchId: string) =>
    create({
      resolveWorkspace: async () => ({ id: "ws_copies", rootDir }),
      workspaceId: "ws_copies",
      batchId,
      fileName: `${batchId}.png`,
      mimeType: "image/png",
      contentBase64: PNG,
    })

  const ids: string[] = []
  for (let round = 0; round < 4; round += 1) {
    const uploaded = await Promise.all([
      upload(createCodevalancheWorkspaceChatAttachmentWithWorkspaceResolver, `batch_a_${round}`),
      upload(secondCopy.createCodevalancheWorkspaceChatAttachmentWithWorkspaceResolver, `batch_b_${round}`),
    ])
    ids.push(...uploaded.map((attachment) => attachment.id))
  }
  const index = JSON.parse(await fs.readFile(path.join(rootDir, ".creator/chat-attachments/index.json"), "utf8")) as {
    attachments: Array<{ id: string }>
  }
  assert.deepEqual(index.attachments.map((attachment) => attachment.id).sort(), [...ids].sort())
})

test("a removed slot survives an upload in another conversation before returning to its batch", async (t) => {
  const sourcePath = path.resolve(import.meta.dirname, "../..", "app/studio/_components/containers/useStudioChatAttachments.ts")
  const source = await fs.readFile(sourcePath, "utf8")
  const tree = ts.createSourceFile(sourcePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const hook = tree.statements.find((statement) =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === "useStudioChatAttachments")
  assert.ok(hook && ts.isFunctionDeclaration(hook))
  const helper = hook.body?.statements.find((statement) =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === "removedInBatch")
  assert.ok(helper)
  const compiled = ts.transpileModule(helper.getText(tree), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const removedInBatchRef: { current: Map<string, unknown> } = { current: new Map() }
  const input = { conversationKey: "conversation-a" }
  const removedInBatch = Function("removedInBatchRef", "input", `${compiled}; return removedInBatch`)(removedInBatchRef, input) as
    (batchId: string) => { attachmentIds: Set<string> }

  const { upload } = await workspace(t)
  const ids: string[] = []
  for (let index = 0; index < CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT; index += 1) {
    ids.push((await upload(`shot-${index}`)).id)
  }
  removedInBatch("batch_f3").attachmentIds.add(ids[0]!)
  input.conversationKey = "conversation-b"
  removedInBatch("batch_b") // An upload in conversation B uses this other batch.
  input.conversationKey = "conversation-a"
  const replacement = await upload("replacement-after-return", [...removedInBatch("batch_f3").attachmentIds])
  assert.ok(replacement.id)
  assert.equal(removedInBatch("batch_a_next").attachmentIds.size, 0, "a new batch in A clears A's old removals")
})
