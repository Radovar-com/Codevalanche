import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import { normalizeWorkspaceConversationArchiveRecord } from "../../lib/codevalanche/workspace/workspaceConversationArchiveRecord.ts"
import { CodevalancheWorkspaceConversationSummarySchema } from "../../lib/codevalanche/workspace/workspaceConversations.ts"

const workspace = new URL("../../lib/codevalanche/workspace/", import.meta.url)
const read = (file: string) => readFileSync(new URL(file, workspace), "utf8")

test("archive record and reason derive from the schema used by the conversation ledger", () => {
  const producer = read("workspaceConversations.ts")
  const browser = read("workspaceConversationArchiveRecord.ts")
  const schema = read("schemas/workspaceConversationArchiveSchema.ts")
  assert.match(producer, /import \{ CodevalancheWorkspaceArchivedConversationProvenanceSchema \} from "\.\/schemas\/workspaceConversationArchiveSchema\.ts"/)
  assert.match(schema, /type ArchivedConversationProvenance = Readonly<z\.output<typeof CodevalancheWorkspaceArchivedConversationProvenanceSchema>>/)
  assert.match(schema, /type ArchiveReason = ArchivedConversationProvenance\["reason"\]/)
  assert.match(browser, /export type \{\s*CodevalancheWorkspaceConversationArchiveReason,\s*CodevalancheWorkspaceConversationArchiveRecord,?\s*\} from "\.\/schemas\/workspaceConversationArchiveSchema\.ts"/)
})

test("the public archive record keeps the origin snapshot and the legacy fallback", () => {
  const at = "2026-12-02T00:00:00.000Z"
  const row = { id: "archive-fixture", workspaceId: "current-project", title: "Archived conversation", archived: true, createdAt: at, updatedAt: at }
  const provenance = { archivedAt: at, reason: "auto_inactive", inactiveDays: 30, originWorkspaceId: "origin-project" }
  assert.equal(CodevalancheWorkspaceConversationSummarySchema.parse(row).archiveRecord, null)
  const parsed = CodevalancheWorkspaceConversationSummarySchema.parse({ ...row, archiveRecord: provenance }).archiveRecord
  assert.deepEqual(parsed, { ...provenance, originWorkspaceName: "", originWorkspaceRootDir: "", originProjectless: false })
  assert.deepEqual(normalizeWorkspaceConversationArchiveRecord(provenance), parsed)

  const unknownReason = { ...provenance, reason: "older-client-reason" }
  assert.equal(CodevalancheWorkspaceConversationSummarySchema.safeParse({ ...row, archiveRecord: unknownReason }).success, false)
  assert.deepEqual(normalizeWorkspaceConversationArchiveRecord(unknownReason), { ...parsed, reason: "manual", inactiveDays: null })
})
