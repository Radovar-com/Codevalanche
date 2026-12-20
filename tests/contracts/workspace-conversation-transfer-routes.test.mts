import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { buildWorkspaceRoutes } from "../../scripts/contracts/workspace-routes-gen.mjs"

const root = new URL("../../", import.meta.url)
const rust = "desktop/native/rust/codevalanche-conversations/src/routes.rs"
const client = "lib/desktop/conversation-transfer/conversationTransferClient.ts"
const exportPath = "/api/codevalanche/workspaces/:param/conversations/:param/export"
const previewPath = "/api/codevalanche/workspaces/:param/conversations/transfer/preview"
const importPath = "/api/codevalanche/workspaces/:param/conversations/transfer/import"

function nativeOnly(changeRust = (source: string) => source) {
  return buildWorkspaceRoutes(fileURLToPath(root), (file: string) => {
    if (file === client) return ""
    try {
      const source = readFileSync(new URL(file, root), "utf8")
      return file === rust ? changeRust(source) : source
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
      throw error
    }
  })
}

function routesFrom(contract: string) {
  const { routes } = JSON.parse(contract) as { routes: Array<{ path: string; rust: string }> }
  return new Map(routes.map(route => [route.path, route.rust]))
}

async function loadGeneratedModule(types: string) {
  return import("data:text/javascript," + encodeURIComponent(stripTypeScriptTypes(types)))
}

test("the three transfer operations are generated from Rust without the renderer client", async () => {
  const { contract, types } = await nativeOnly()
  const routes = routesFrom(contract)
  for (const path of [exportPath, previewPath, importPath]) assert.equal(routes.get(path), rust, path)
  const generated = await loadGeneratedModule(types)
  assert.deepEqual(generated.codevalancheExportWorkspaceConversationRequest("project/one", "chat?#"), {
    path: "/api/codevalanche/workspaces/project%2Fone/conversations/chat%3F%23/export", method: "GET",
  })
  assert.deepEqual(generated.codevalanchePreviewWorkspaceConversationImportRequest("project one"), {
    path: "/api/codevalanche/workspaces/project%20one/conversations/transfer/preview", method: "POST",
  })
  assert.deepEqual(generated.codevalancheImportWorkspaceConversationRequest("project one"), {
    path: "/api/codevalanche/workspaces/project%20one/conversations/transfer/import", method: "POST",
  })
})

test("a change to the Rust preview path and method invalidates the old generated request", async () => {
  const renamed = previewPath.replace(/preview$/u, "fixture-preview")
  const { contract, types } = await nativeOnly(source => {
    const changed = source.replace(
      /(:RouteId::ConversationImportPreview,path:"[^"]*\/transfer\/)preview(",methods:&\[)"POST"\]/u,
      '$1fixture-preview$2"PUT"]',
    )
    assert.notEqual(changed, source, "the native fixture must actually change")
    return changed
  })
  const routes = routesFrom(contract)
  assert.equal(routes.has(previewPath), false)
  assert.equal(routes.get(renamed), rust)
  const generated = await loadGeneratedModule(types)
  assert.deepEqual(generated.codevalanchePreviewWorkspaceConversationImportRequest("owner"), {
    path: "/api/codevalanche/workspaces/owner/conversations/transfer/fixture-preview", method: "PUT",
  })
})
