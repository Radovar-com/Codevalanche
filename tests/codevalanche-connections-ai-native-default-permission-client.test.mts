import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import ts from "typescript"
import { fetchCodevalancheStudioNativePermissionCatalog, buildCodevalancheStudioNativePermissionScopeKey } from "../app/studio/_components/codevalancheStudioNativePermissionModel.ts"
import { registerRepositoryImportResolution } from "./_helpers/sessionTestHelpers.mts"
registerRepositoryImportResolution()
const { resolveCodevalancheStudioPanelComposerModelState } = await import("../app/studio/_components/codevalancheStudioComposerNoModelNotice.ts")

const { resolveWorkspaceNativePermissionPreference } = await import("../app/studio/_components/containers/studioComposerDraftStorage.ts")

const choice = { kind: "agent_default", connectionId: "cvconn_65487525-1420-43ac-8bc3-909a53dad001", driverId: "codex", harnessId: "codex" } as const

test("5 Automatic picker and Send share the captured harness and permission refusal stays visible", () => {
  const input = { selectedChatRunModelChoice: choice, selectedChatModel: null, nativePermissionDiscoveryStatus: "loading" }
  const panel = readFileSync(new URL("../app/studio/_components/CodevalancheStudioChatPanel.tsx", import.meta.url), "utf8")
  assert.match(panel, /resolveCodevalancheStudioPanelComposerModelState\(input, hasSelectedRunnableModel, resolvedModelSelection\.reason\)/u)
  const harness = resolveCodevalancheStudioPanelComposerModelState(input, true, null).selectedPermissionHarnessId
  assert.equal(harness, "codex")
  const text = readFileSync(new URL("../app/studio/_components/CodevalancheStudioChatComposerView.tsx", import.meta.url), "utf8")
  const tree = ts.createSourceFile("view.tsx", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let expression = ""
  const visit = (node: ts.Node) => { if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(tree) === "CodevalancheStudioNativePermissionPicker") {
    const attribute = node.attributes.properties.find(item => ts.isJsxAttribute(item) && item.name.getText(tree) === "harnessId") as ts.JsxAttribute
    expression = (attribute.initializer as ts.JsxExpression).expression!.getText(tree)
  }; ts.forEachChild(node, visit) }
  visit(tree)
  assert.equal(new Function("input", "selectedPermissionHarnessId", "return " + expression)(input, harness), "codex")
  // With nothing picked by hand the composer carries the harness default until the catalog is read.
  const permission = resolveWorkspaceNativePermissionPreference({ harnessId: harness, explicitlySelected: null, stored: null, catalog: null })
  assert.ok(permission)
  const reason = input => resolveCodevalancheStudioPanelComposerModelState(input, true, null).composerModelReason
  assert.equal(reason({ ...input, nativePermission: permission }), null, "a pending or failed permission read never refuses Send")
  assert.equal(reason({ ...input, nativePermission: permission, nativePermissionDiscoveryStatus: "error" }), null)
  // A mode picked by hand that could not be confirmed leaves no permission: Send says why it waits.
  assert.equal(reason({ ...input, nativePermission: null })?.message.key, "studio.permission.status.checking.description")
  assert.equal(reason({ ...input, nativePermission: null, nativePermissionDiscoveryStatus: "error" })?.message.key, "studio.permission.status.unavailable.description")
})

test("Automatic requests the permission catalog by harness and connection without a model or configuration proof", async () => {
  const requests: URL[] = []
  await fetchCodevalancheStudioNativePermissionCatalog({
    workspaceId: "workspace", workspaceRoot: "own-fixture", harnessId: choice.harnessId, connectionId: choice.connectionId,
    fetchImpl: async url => {
      requests.push(new URL(String(url), "http://fixture"))
      return Response.json({ ok: false }, { status: 400 })
    },
  })
  assert.equal(requests.length, 1)
  assert.equal(requests[0]!.pathname, "/api/codevalanche-desktop/permissions")
  assert.deepEqual(Object.fromEntries(requests[0]!.searchParams), {
    workspaceId: "workspace", workspaceRoot: "own-fixture", harnessId: "codex", connectionId: choice.connectionId,
  })
})

test("permission vocabulary keeps stable Automatic intent and separates connection and harness scopes", () => {
  const scope = { tenantId: "tenant", userId: "user", workspaceId: "workspace", workspaceRoot: "own",
    harnessId: choice.harnessId, connectionId: choice.connectionId, authorityEpoch: "epoch", modelChoice: choice }
  const key = buildCodevalancheStudioNativePermissionScopeKey(scope)
  assert.equal(key, buildCodevalancheStudioNativePermissionScopeKey({ ...scope, modelChoice: { ...choice } }))
  const siblingConnectionId = "cvconn_65487525-1420-43ac-8bc3-909a53dad002"
  assert.notEqual(key, buildCodevalancheStudioNativePermissionScopeKey({ ...scope, connectionId: siblingConnectionId,
    modelChoice: { ...choice, connectionId: siblingConnectionId } }))
  assert.notEqual(key, buildCodevalancheStudioNativePermissionScopeKey({ ...scope, harnessId: "claude-code" }))
})
