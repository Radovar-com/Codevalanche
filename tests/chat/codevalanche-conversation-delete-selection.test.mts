import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import ts from "typescript"
import { readProjectChatRemoval } from "../../lib/generated/contracts/workspace-routes/project-reads.ts"
import { buildStudioConversationHref, buildWorkspaceConversationApiPath } from "../../app/studio/_components/codevalancheStudioConversationData.ts"
import { DEFAULT_WORKSPACE_CONVERSATION_ID, DRAFT_WORKSPACE_CONVERSATION_ID } from "../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { resolveCodevalancheStudioConversationRoute } from "../../app/studio/codevalancheStudioRouteResolution.ts"
import { createCodevalancheStudioRequestError } from "../../app/studio/_components/codevalancheStudioFailureMessage.ts"

// Execute the shipped handler with a controlled transport/router boundary.
// Both menu variants share it (useConversationActions), so one navigation policy holds for both.
const source = ts.createSourceFile("menus.tsx", readFileSync(new URL("../../app/studio/_components/CodevalancheConversationOptionsMenu.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const handlers: string[] = []
let routeHelper = ""
function visit(node: ts.Node) {
  if (ts.isFunctionDeclaration(node) && node.name?.text === "handleDeleteConversation") handlers.push(node.getText(source))
  // The handler reads the live route through the file's shared helper (archive uses it too).
  if (ts.isFunctionDeclaration(node) && node.name?.text === "isConversationOpenInRoute") routeHelper = node.getText(source)
  ts.forEachChild(node, visit)
}
visit(source)
assert.equal(handlers.length, 1, "the '...' menu and the right-click menu share one handler")

function harness(handler: string, href: string, isActive = false) {
  const navigations: string[] = []
  let refreshes = 0
  let error: string | null = null
  let respond!: (response: Response) => void
  const receipts: unknown[] = []
  const window = { location: { href }, dispatchEvent: (event: CustomEvent) => { receipts.push(event.detail); return true } }
  const bindings = {
    readProjectChatRemoval,
    input: { workspaceId: "project", isActive, conversations: [{ id: "first" }, { id: "deleted" }, { id: "selected" }] },
    deleteConversation: { id: "deleted" }, window, URL, CustomEvent,
    fetch: () => new Promise<Response>((resolve) => { respond = resolve }),
    router: { push: (href: string) => navigations.push(href), refresh: () => { refreshes++ } },
    setIsMutating: () => {}, setDeleteError: (value: string | null) => { error = value }, setDeleteConversation: () => {},
    buildStudioConversationHref, buildWorkspaceConversationApiPath, DEFAULT_WORKSPACE_CONVERSATION_ID, DRAFT_WORKSPACE_CONVERSATION_ID,
    // #191: the failure is the reader's Studio sentence (`studio.controls.confirm.chatDeleteFailed`), not lib/ui/copy's English.
    studioT: (key: string) => key === "studio.controls.confirm.chatDeleteFailed" ? "Delete failed" : key,
    createCodevalancheStudioRequestError,
    // The handler forgets the deleted task's saved composer drafts (its own module, tested elsewhere).
    forgetDeletedConversationComposerDrafts: () => {},
    // Nothing unfinished is open here; the question itself is tested with the real menu.
    mayRemove: () => true,
  }
  // 27 Nov 2026: the menu asks its route through requestCodevalancheRoute, which answers what fetch answers.
  Object.assign(bindings, { requestCodevalancheRoute: bindings.fetch })
  const compiled = ts.transpileModule(`${routeHelper}\n${handler}`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  const run = new Function(...Object.keys(bindings), `${compiled}; return handleDeleteConversation`)(...Object.values(bindings))
  return { run, window, input: bindings.input, navigations, receipts, get refreshes() { return refreshes }, get error() { return error }, respond: (ok = true, fields = {}) => respond(new Response(JSON.stringify({ ok, ...fields }), { status: ok ? 200 : 500 })) }
}

for (const [index, handler] of handlers.entries()) {
  const menu = index === 0 ? "both menus" : `menu ${index + 1}`
  test(`${menu}: an acknowledgement for a different conversation cannot navigate or confirm removal`, async () => {
    const erased = { messageStores: 1, attachments: 0, row: true, draft: false, localSessions: 0, leftForLater: 0 }
    for (const conversationId of ["other", "deleted"]) {
      const h = harness(handler, "http://localhost/studio?workspaceId=project&conversationId=deleted", true)
      const done = h.run()
      h.respond(true, { erased, workspaceId: "project", conversationId })
      await done
      assert.equal(h.error, conversationId === "deleted" ? null : "Delete failed")
      assert.equal(h.navigations.length, conversationId === "deleted" ? 1 : 0)
      assert.equal(h.receipts.length, conversationId === "deleted" ? 1 : 0)
    }
  })
  for (const selection of ["selected", "draft-new"]) {
    test(`${menu}: deleting an inactive task preserves ${selection}`, async () => {
      const h = harness(handler, `http://localhost/studio?workspaceId=project&conversationId=${selection}`)
      const done = h.run(); h.respond(); await done
      assert.equal(h.receipts.length, 1, 'successful deletion invalidates the owning conversation cache')
      assert.equal((h.receipts[0] as {conversation:{workspaceId:string}}).conversation.workspaceId, "project")
      assert.deepEqual(h.navigations, [])
      assert.equal(h.refreshes, 1)
    })
  }
  test(`${menu}: deleting the active task opens the explicit draft, never first task or General`, async () => {
    const h = harness(handler, "http://localhost/studio?workspaceId=project&conversationId=deleted", true)
    const done = h.run(); h.respond(); await done
    assert.deepEqual(h.navigations, [buildStudioConversationHref("project", DRAFT_WORKSPACE_CONVERSATION_ID)])
  })
  test(`${menu}: navigation during deletion is preserved`, async () => {
    const h = harness(handler, "http://localhost/studio?workspaceId=project&conversationId=deleted", true)
    const done = h.run()
    h.window.location.href = "http://localhost/studio?workspaceId=other&conversationId=deleted"
    h.respond(); await done
    assert.deepEqual(h.navigations, [])
  })
  test(`${menu}: deleting the final task resolves to a draft with no persisted fallback`, async () => {
    const h = harness(handler, "http://localhost/studio?workspaceId=project&conversationId=deleted", true)
    h.input.conversations = [{ id: "deleted" }]
    const done = h.run(); h.respond(); await done
    assert.equal(h.navigations.length, 1)
    const requestedConversationId = new URL(h.navigations[0], "http://localhost").searchParams.get("conversationId")!
    assert.equal(requestedConversationId, DRAFT_WORKSPACE_CONVERSATION_ID)
    assert.equal(resolveCodevalancheStudioConversationRoute({ conversations: [], archivedConversations: [], requestedConversationId }).kind, "draft")
  })
  test(`${menu}: opening the deleted task while deletion is pending also reaches the draft`, async () => {
    const h = harness(handler, "http://localhost/studio?workspaceId=project&conversationId=selected")
    const done = h.run()
    h.window.location.href = "http://localhost/studio?workspaceId=project&conversationId=deleted"
    h.respond(); await done
    assert.deepEqual(h.navigations, [buildStudioConversationHref("project", DRAFT_WORKSPACE_CONVERSATION_ID)])
  })
  test(`${menu}: navigating away from an implicit selection during deletion is preserved`, async () => {
    const h = harness(handler, "http://localhost/studio?workspaceId=project", true)
    const done = h.run()
    h.window.location.href = "http://localhost/studio?workspaceId=other"
    h.respond(); await done
    assert.deepEqual(h.navigations, [])
  })
  test(`${menu}: implicit active selection also opens a draft after deletion`, async () => {
    const h = harness(handler, "http://localhost/studio?workspaceId=project", true)
    const done = h.run(); h.respond(); await done
    assert.deepEqual(h.navigations, [buildStudioConversationHref("project", DRAFT_WORKSPACE_CONVERSATION_ID)])
  })
  test(`${menu}: failed deletion preserves route and reports the failure`, async () => {
    const h = harness(handler, "http://localhost/studio?workspaceId=project&conversationId=deleted", true)
    const done = h.run(); h.respond(false); await done
    assert.deepEqual(h.navigations, [])
    assert.equal(h.refreshes, 0)
    assert.equal(h.error, "Delete failed")
  })
}

test("row and header menus supply their actual active selection for implicit routes", () => {
  for (const [file, expected] of [
    ["CodevalancheStudioConversationRow.tsx", ["input.isActive", "input.isActive"]],
    ["CodevalancheStudioShellChatHeader.tsx", ["true"]],
  ] as const) {
    const tree = ts.createSourceFile(file, readFileSync(new URL(`../../app/studio/_components/${file}`, import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
    const values: string[] = []
    function visit(node: ts.Node) {
      if (ts.isJsxSelfClosingElement(node) && ["CodevalancheConversationOptionsMenu", "CodevalancheConversationOptionsContextMenu"].includes(node.tagName.getText(tree))) {
        const active = node.attributes.properties.filter((attr) => ts.isJsxAttribute(attr) && attr.name.getText(tree) === "isActive") as ts.JsxAttribute[]
        assert.equal(active.length, 1)
        values.push(active[0].initializer ? (active[0].initializer as ts.JsxExpression).expression!.getText(tree) : "true")
      }
      ts.forEachChild(node, visit)
    }
    visit(tree)
    assert.deepEqual(values, expected)
  }
})
