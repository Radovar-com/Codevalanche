import assert from "node:assert/strict"
import fs from "node:fs/promises"
import test from "node:test"

test("the Node conversation import engine is no longer a product module", async () => {
  await assert.rejects(fs.access(new URL("../../lib/desktop/conversation-import/conversationImportEngine.ts", import.meta.url)), { code: "ENOENT" })
})
