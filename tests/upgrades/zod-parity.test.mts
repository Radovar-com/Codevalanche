import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import test from "node:test"
import * as account from "../../lib/desktop/host-contract/codevalancheDesktopHostAccountAuthSchemas.ts"
import * as settings from "../../lib/codevalanche/studio/studioUiStateDocument.ts"
import * as workspace from "../../lib/codevalanche/workspace/schemas/manifest.ts"
import * as conversations from "../../lib/codevalanche/workspace/workspaceConversations.ts"
import * as operations from "../../lib/codevalanche/workspace/operations/types.ts"
import * as model from "../../lib/codevalanche/workspace/codevalancheModelChoiceSchema.ts"
import { CodevalancheWorkspaceAgentLoopRequestSchema } from "../../lib/codevalanche/workspace/workspaceAgentLoopRequest.ts"
import * as intake from "../../lib/codevalanche/intake/ProjectIntake.ts"

const now = "2026-10-25T00:00:00.000Z"
const definitions = [
  ["account sign in", account.CodevalancheDesktopHostAccountAuthStartRequestSchema, ["signin", "signup", "google", "apple", "github", "other", "", null, {}, 0]],
  ["account switch", account.CodevalancheDesktopHostAccountAuthSwitchAccountRequestSchema, [{ accountRef: `acct_${"a".repeat(43)}` }, { accountRef: "a" }, { accountRef: `acct_${"a".repeat(43)}`, extra: true }]],
  ["settings app", settings.StudioAppUiStateDocumentSchema, [{ schemaVersion: 1, tenantId: "tenant", userId: "user", updatedAt: now }]],
  ["settings workspace", settings.StudioWorkspaceUiStateDocumentSchema, [{ schemaVersion: 1, workspaceId: "ws", updatedAt: now }, { schemaVersion: 1, workspaceId: "ws", updatedAt: now, composerDraftClearedAt: "bad" }, { schemaVersion: 1, workspaceId: "ws", updatedAt: now, composerDrafts: { conversation: { body: "draft", updatedAt: now } } }]],
  ["workspace create", workspace.CreateCodevalancheWorkspaceRequestSchema, [{ name: "Workspace" }, { name: "  Workspace  " }, { name: "Workspace", templateId: "invalid" }]],
  ["workspace manifest", workspace.CodevalancheWorkspaceManifestSchema, [{ id: "ws", name: "Workspace", slug: "workspace", createdAt: now, updatedAt: now, rootDir: "workspace", gitInitialized: false }, { id: "ws", name: "Workspace", slug: "workspace", createdAt: now, updatedAt: now, rootDir: "workspace", gitInitialized: false, templateId: "legacy", gitManagement: "creator" }]],
  ["conversation summary", conversations.CodevalancheWorkspaceConversationSummarySchema, [{ id: "conversation", workspaceId: "ws", title: "New conversation", createdAt: now, updatedAt: now }, { id: "conversation", workspaceId: "ws", title: "My conversation", createdAt: now, updatedAt: now, automationProvenance: { automationId: "a", kind: "dedicated" } }]],
  ["conversation document", conversations.CodevalancheWorkspaceConversationsDocumentSchema, [{ workspaceId: "ws", conversations: [] }]],
  ["model options record", model.CodevalancheModelChoiceSchema, [{ connectionId: "connection", driverId: "codex", modelId: "model", options: { temperature: 0, nested: { enabled: true } } }]],
  ["agent defaults and catch", CodevalancheWorkspaceAgentLoopRequestSchema, [{ prompt: "Hello" }, { prompt: "Hello", mode: "invalid" }]],
  ["operation record", operations.CodevalancheOperationSchema, [{ kind: "EditProps", path: "app/page.tsx", nodeSelector: "id:main", props: { title: "Hello", count: 2, disabled: false, value: null } }]],
] as const
// Exercise exported intake and operation schemas as well as the critical persisted documents.
const extraSchemas = [...Object.entries(operations), ...Object.entries(intake)].filter((entry): entry is [string, { safeParse: (value: unknown) => unknown }] => typeof (entry[1] as { safeParse?: unknown })?.safeParse === "function")
const cases: { name: string; result: unknown }[] = []
function normalize(schema: { safeParse: (value: unknown) => unknown }, value: unknown) {
  const parsed = schema.safeParse(value) as { success: boolean; data?: unknown; error?: { issues: { path: PropertyKey[] }[] } }
  return parsed.success ? { success: true, data: parsed.data } : { success: false, paths: [...new Set(parsed.error!.issues.map(issue => issue.path.map(String).join(".")))].sort() }
}
for (const [name, schema, seeds] of definitions) {
  const values: unknown[] = [undefined, null, false, 1, "", [], {}, ...seeds]
  for (const seed of seeds) {
    if (!seed || typeof seed !== "object" || Array.isArray(seed)) continue
    for (const key of Object.keys(seed)) {
      const omitted = { ...seed }; delete omitted[key as keyof typeof omitted]
      values.push(omitted)
      for (const bad of [null, false, -1, "", "invalid", [], {}]) values.push({ ...seed, [key]: bad })
    }
  }
  values.forEach((value, index) => cases.push({ name: `${name}/${index}`, result: normalize(schema, value) }))
}
for (const [name, schema] of extraSchemas) for (const value of [undefined, null, {}, { props: {} }, { sourceConfidence: {} }]) cases.push({ name: `${name}/${JSON.stringify(value)}`, result: normalize(schema, value) })
const fixture = new URL("./zod3-baseline.json", import.meta.url)
if (process.env.RECORD_ZOD3_BASELINE === "1") writeFileSync(fixture, `${JSON.stringify(cases, null, 2)}\n`)
const expected = JSON.parse(readFileSync(fixture, "utf8")) as typeof cases
for (const item of expected) { const result = item.result as { paths?: string[] }; if (result.paths) result.paths = [...new Set(result.paths)].sort() }
for (const [index, item] of cases.entries()) test(`Zod 3 acceptance and parsed output: ${item.name}`, () => assert.deepEqual(item, expected[index]))
test("the baseline covers exactly the same cases", () => assert.equal(cases.length, expected.length))

for (const [name] of definitions) test(`corpus exercises accepted and refused ${name} inputs`, () => {
  const group = expected.filter(item => item.name.startsWith(`${name}/`))
  assert.ok(group.some(item => (item.result as { success: boolean }).success), name)
  assert.ok(group.some(item => !(item.result as { success: boolean }).success), name)
})
