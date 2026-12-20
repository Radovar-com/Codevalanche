import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { buildWorkspaceRoutes } from "../../scripts/contracts/workspace-routes-gen.mjs"

const root = new URL("../../", import.meta.url)
const rust = "desktop/native/rust/codevalanche-conversations/src/routes.rs"
const workspaceConversation = "/api/codevalanche/workspaces/:param/conversations/:param"

async function buildWithoutUiLiterals(changeRust = (source: string) => source) {
  const { contract, types } = await buildWorkspaceRoutes(fileURLToPath(root), (file: string) => {
    try {
      const source = readFileSync(new URL(file, root), "utf8")
      if (file === rust) return changeRust(source)
      return file.endsWith(".rs") ? source : source
        .replaceAll("/messages", "/fixture-hidden-messages")
        .replaceAll("/activity-context", "/fixture-hidden-context")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
      throw error
    }
  })
  const { routes } = JSON.parse(contract) as { routes: Array<{ path: string; rust: string }> }
  const generated = await import("data:text/javascript," + encodeURIComponent(stripTypeScriptTypes(types)))
  return {
    routes: new Map(routes.map(route => [route.path, route.rust])),
    messages: generated.codevalancheWorkspaceConversationMessagesRequests,
    activity: generated.codevalancheWorkspaceConversationActivityContextRequests,
  }
}

test("the native conversation registry keeps messages and activity context after UI literals disappear", async () => {
  const { routes, messages, activity } = await buildWithoutUiLiterals()
  assert.equal(routes.get(`${workspaceConversation}/messages`), rust)
  assert.equal(routes.get(`${workspaceConversation}/activity-context`), rust)
  const path = "/api/codevalanche/workspaces/project%2Fone/conversations/chat%3F%23"
  assert.deepEqual(Object.keys(messages), ["DELETE", "POST"])
  assert.deepEqual(Object.keys(activity), ["GET", "PATCH"])
  for (const method of ["DELETE", "POST"]) {
    assert.deepEqual(messages[method]("project/one", "chat?#"), { path: `${path}/messages`, method })
  }
  for (const method of ["GET", "PATCH"]) {
    assert.deepEqual(activity[method]("project/one", "chat?#"), { path: `${path}/activity-context`, method })
  }
})

test("a removed native method and an unselected native route do not become generated requests", async () => {
  const { routes, messages, activity } = await buildWithoutUiLiterals(source => {
    const changed = source.replace(
      /^(Definition\{id:RouteId::Messages,path:"[^"]+",methods:&\["DELETE"), "POST"(\]\},)$/mu,
      '$1$2\nDefinition{id:RouteId::UnusedFixture,path:"/api/codevalanche/workspaces/[workspaceId]/conversations/[conversationId]/fixture-unused",methods:&["POST"]},',
    )
    assert.notEqual(changed, source, "the native fixture must actually change")
    return changed
  })
  assert.deepEqual(Object.keys(messages), ["DELETE"])
  assert.deepEqual(Object.keys(activity), ["GET", "PATCH"])
  assert.equal(routes.has(`${workspaceConversation}/fixture-unused`), false)
})
