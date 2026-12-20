import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

const workspace = new URL("../../lib/codevalanche/workspace/", import.meta.url)
const read = (file: string) => readFileSync(new URL(file, workspace), "utf8")

test("the legacy message ledger exposes the output of the parser that reads it", () => {
  const messages = read("workspaceConversationMessages.ts")
  const migration = read("workspaceConversationMessageMigration.ts")
  assert.match(messages, /parseLegacyDocument: \(value\) => CodevalancheWorkspaceConversationMessagesDocumentSchema\.parse\(value\)/)
  assert.match(messages, /type LegacyMessageLedgerDocument = z\.output<typeof CodevalancheWorkspaceConversationMessagesDocumentSchema>/)
  assert.match(migration, /export type \{ LegacyConversationMessagesDocument \} from "\.\/workspaceConversationMessages\.ts"/)
})

test("the legacy reader and the current message ledger share the store input scope", () => {
  const messages = read("workspaceConversationMessages.ts")
  const migration = read("workspaceConversationMessageMigration.ts")
  assert.match(migration, /type LegacyMessageLedgerLocation = Pick<ConversationMessageStoreInput, "workspaceId" \| "workspaceRoot">/)
  assert.match(messages, /function openConversationMessageStore\(input: ConversationMessageStoreInput\)/)
  assert.match(migration, /async function read\(workspace: LegacyMessageLedgerLocation\)/)
})
