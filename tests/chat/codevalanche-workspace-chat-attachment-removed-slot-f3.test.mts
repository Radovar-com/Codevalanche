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
 * The cap itself is proven in Rust: codevalanche-conversations/tests/chat_attachment_uploads.rs.
 */
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import test from "node:test"
import ts from "typescript"

test("a removed slot survives an upload in another conversation before returning to its batch", async () => {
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

  removedInBatch("batch_f3").attachmentIds.add("removed-shot")
  input.conversationKey = "conversation-b"
  removedInBatch("batch_b") // An upload in conversation B uses this other batch.
  input.conversationKey = "conversation-a"
  assert.deepEqual([...removedInBatch("batch_f3").attachmentIds], ["removed-shot"], "the replacement's upload still names the removed file")
  assert.equal(removedInBatch("batch_a_next").attachmentIds.size, 0, "a new batch in A clears A's old removals")
})
