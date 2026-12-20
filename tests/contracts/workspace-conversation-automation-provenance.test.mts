import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import { CodevalancheWorkspaceConversationSummarySchema } from "../../lib/codevalanche/workspace/workspaceConversations.ts"
import { projectCodevalancheAutomationProvenanceOwnership } from "../../lib/desktop/automations/codevalancheDesktopAutomationVisibility.ts"

const workspace = new URL("../../lib/codevalanche/workspace/", import.meta.url)
const read = (file: string) => readFileSync(new URL(file, workspace), "utf8")

test("the public automation provenance and ownership kind come from the schema used by the conversation ledger", () => {
  const producer = read("workspaceConversations.ts")
  const types = read("workspaceConversationTypes.ts")
  const schemaModule = "./schemas/workspaceConversationAutomationSchema.ts"
  const schema = read("schemas/workspaceConversationAutomationSchema.ts")
  assert.ok(producer.includes(`import { CodevalancheWorkspaceConversationAutomationProvenanceSchema } from "${schemaModule}"`))
  assert.match(schema, /type CodevalancheWorkspaceConversationAutomationProvenance = Readonly<z\.output<typeof CodevalancheWorkspaceConversationAutomationProvenanceSchema>>/)
  assert.match(schema, /type CodevalancheWorkspaceConversationAutomationOwnershipKind = CodevalancheWorkspaceConversationAutomationProvenance\["kind"\]/)
  assert.match(types, /export type \{\s*CodevalancheWorkspaceConversationAutomationOwnershipKind,\s*CodevalancheWorkspaceConversationAutomationProvenance,?\s*\} from "\.\/schemas\/workspaceConversationAutomationSchema\.ts"/)
})

test("conversation ledger provenance preserves visibility semantics and rejects an unknown owner", () => {
  const now = "2026-12-02T00:00:00.000Z"
  const row = { id: "conversation-fixture", workspaceId: "workspace-fixture", title: "Conversation", createdAt: now, updatedAt: now }
  assert.equal(CodevalancheWorkspaceConversationSummarySchema.parse(row).automationProvenance, null)

  for (const [kind, visibility] of [["standalone", "run"], ["dedicated", "dedicated"], ["heartbeat", "internal"]] as const) {
    const provenance = CodevalancheWorkspaceConversationSummarySchema.parse({
      ...row,
      automationProvenance: { version: 1, automationId: " fixture ", kind },
    }).automationProvenance
    assert.ok(provenance)
    assert.deepEqual(provenance, { version: 1, automationId: "fixture", kind })
    assert.deepEqual(projectCodevalancheAutomationProvenanceOwnership(provenance), { kind: visibility, automationId: "fixture" })
  }

  for (const provenance of [
    { version: 2, automationId: "fixture", kind: "dedicated" },
    { version: 1, automationId: "fixture", kind: "future-owner" },
    { version: 1, automationId: " ", kind: "dedicated" },
  ]) {
    assert.equal(CodevalancheWorkspaceConversationSummarySchema.safeParse({ ...row, automationProvenance: provenance }).success, false)
  }
})
