/**
 * Lot G — G1 (UI-11 🟡): "ARCHIVE CHATS" ASKS FIRST.
 *
 * `_build/audit-cod-20260926/UI/FINDINGS.txt` UI-11. The project menu's
 * "Archive chats" listed the project's chats and archived every one of them at
 * once, with no question -- while archiving ONE chat asks, and removing the
 * project asks. One misclick hid a project's whole history; a partial failure
 * (one request refused) stopped nothing and said only "could not archive".
 *
 * THE RULE NOW. The menu item opens the same confirmation the project's Remove
 * uses, naming the project; nothing is sent before Confirm. The archive itself
 * archives every chat -- a legacy "General" (`default`) row included, since
 * there is no General logic any more (owner, 11 Oct 2026) -- lets each request finish,
 * and says how many could not be archived.
 *
 * The sidebar reaches 37 import sources and a router, so its wiring is pinned
 * here on its syntax (as `codevalanche-sidebar-roving-focus` pins its tab
 * stops), and the archive is tested as the module it now is.
 */
import assert from "node:assert/strict"
import test from "node:test"
import { readCodevalancheStudioSidebarSource } from "./helpers/readCodevalancheStudioSidebarSource.mts"

import ts from "typescript"

import { archiveCodevalancheStudioProjectChats } from "../app/studio/_components/codevalancheStudioProjectChatsArchive.ts"
import { DEFAULT_WORKSPACE_CONVERSATION_ID } from "../lib/codevalanche/workspace/workspaceConversationTypes.ts"

const SIDEBAR = "app/studio/_components/CodevalancheStudioConversationSidebar.tsx"

test("the archive archives every chat, a legacy General included, lets each request finish, and counts what failed", async () => {
  const archived: string[] = []
  const result = await archiveCodevalancheStudioProjectChats({
    workspaceId: "ws_1",
    listConversations: async (workspaceId) => {
      assert.equal(workspaceId, "ws_1")
      return [{ id: DEFAULT_WORKSPACE_CONVERSATION_ID }, { id: "c_1" }, { id: "c_2" }, { id: "c_3" }]
    },
    archiveConversation: async (conversationId) => {
      if (conversationId === "c_2") throw new Error("refused")
      archived.push(conversationId)
    },
  })
  assert.deepEqual(archived.sort(), ["c_1", "c_3", DEFAULT_WORKSPACE_CONVERSATION_ID].sort(), "one refusal does not stop the others")
  assert.deepEqual(result, { archived: 3, failed: 1 })
})

function readSidebar() {
  const text = readCodevalancheStudioSidebarSource()
  return ts.createSourceFile(SIDEBAR, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
}

function callNames(node: ts.Node, source: ts.SourceFile): string[] {
  const names: string[] = []
  const visit = (inner: ts.Node): void => {
    if (ts.isCallExpression(inner)) names.push(inner.expression.getText(source))
    ts.forEachChild(inner, visit)
  }
  visit(node)
  return names
}

function jsxAttribute(element: ts.JsxOpeningLikeElement, name: string): ts.JsxAttribute | undefined {
  return element.attributes.properties.find((property): property is ts.JsxAttribute =>
    ts.isJsxAttribute(property) && property.name.getText() === name)
}

test("the menu's Archive chats only opens the question; the archive runs from its Confirm", () => {
  const source = readSidebar()
  let menuArchive: ts.JsxAttribute | undefined
  let confirmDialog: ts.JsxOpeningLikeElement | undefined
  const archiveCallers: string[] = []
  const visit = (node: ts.Node): void => {
    if ((ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node))) {
      const tag = node.tagName.getText(source)
      if (tag === "ProjectOptionsMenu") menuArchive = jsxAttribute(node, "onArchiveChats")
      const testId = jsxAttribute(node, "testId")?.initializer
      if (tag === "ConfirmDialog" && testId && ts.isStringLiteral(testId) && testId.text === "archive-project-chats-confirm-dialog") {
        confirmDialog = node
      }
    }
    if (ts.isCallExpression(node) && node.expression.getText(source) === "archiveCodevalancheStudioProjectChats") {
      let owner: ts.Node | undefined = node.parent
      while (owner && !ts.isFunctionDeclaration(owner)) owner = owner.parent
      archiveCallers.push(owner && ts.isFunctionDeclaration(owner) ? owner.name?.text ?? "?" : "?")
    }
    ts.forEachChild(node, visit)
  }
  visit(source)

  assert.ok(menuArchive, "the project menu has its Archive chats handler")
  assert.deepEqual(callNames(menuArchive!, source), ["setProjectPendingArchive"], "the menu item only asks: nothing is sent from it")
  assert.ok(confirmDialog, "the question is the Remove confirmation's dialog, with its own test id")
  const onConfirm = jsxAttribute(confirmDialog!, "onConfirm")
  assert.ok(onConfirm)
  assert.ok(callNames(onConfirm!, source).includes("handleArchiveProjectChats"), "Confirm runs the archive")
  assert.deepEqual(archiveCallers, ["handleArchiveProjectChats"], "the archive runs from nowhere else")
  for (const attribute of ["title", "description", "confirmLabel", "pendingLabel"]) {
    const value = jsxAttribute(confirmDialog!, attribute)?.initializer
    assert.ok(value && ts.isJsxExpression(value) && /studioT\("studio\.controls\.projectMenu\./u.test(value.getText(source)), `${attribute} is in the reader's language`)
  }
})

test("opening Remove or Archive clears a previous Rename refusal before showing its confirmation", () => {
  const source = readSidebar()
  let menu: ts.JsxOpeningLikeElement | undefined
  const visit = (node: ts.Node): void => {
    if ((ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node))
      && node.tagName.getText(source) === "ProjectOptionsMenu") menu = node
    ts.forEachChild(node, visit)
  }
  visit(source)
  assert.ok(menu)

  for (const action of ["onArchiveChats", "onRemove"] as const) {
    const attribute = jsxAttribute(menu, action)?.initializer
    assert.ok(attribute && ts.isJsxExpression(attribute) && attribute.expression)
    const workspace = { id: "ws", name: "Shop" }
    let error: string | null = "Could not rename the project. Reason: name taken."
    let pending: unknown = null
    const setterName = action === "onArchiveChats" ? "setProjectPendingArchive" : "setProjectPendingRemoval"
    const stateSetterName = action === "onArchiveChats" ? "setProjectPendingArchiveState" : "setProjectPendingRemovalState"
    const setError = (value: string | null) => { error = value }
    const setPending = (value: unknown) => { pending = value }
    let opener: (value: unknown) => void = setPending
    const findOpener = (node: ts.Node): void => {
      if (ts.isFunctionDeclaration(node) && node.name?.text === setterName) {
        const compiled = ts.transpileModule(node.getText(source), {
          compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
        }).outputText
        opener = Function("setProjectActionError", stateSetterName, `${compiled}; return ${setterName}`)(setError, setPending)
      }
      ts.forEachChild(node, findOpener)
    }
    findOpener(source)
    const callback = Function(
      "workspace", "setProjectPendingArchive", "setProjectPendingRemoval",
      `return (${attribute.expression.getText(source)})`,
    )(
      workspace,
      action === "onArchiveChats" ? opener : setPending,
      action === "onRemove" ? opener : setPending,
    ) as () => void
    callback()
    assert.equal(error, null, `${action} must not inherit Rename's error`)
    assert.equal(pending, workspace, `${action} must still open its confirmation`)
  }
})
