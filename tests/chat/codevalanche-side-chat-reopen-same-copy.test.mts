/**
 * Owner, 3 Nov 2026: opening the Side chat pane again on the same
 * conversation brings back the side chat it had, instead of copying the
 * conversation once more at every opening. "+" still makes a new copy.
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import test from "node:test"
import vm from "node:vm"
import ts from "typescript"

import {
  CODEVALANCHE_STUDIO_SIDE_CHAT_TABS_EMPTY as NO_SIDE_CHATS,
  addCodevalancheStudioSideChatTab,
  closeCodevalancheStudioSideChatTab,
  dropCodevalancheStudioSideChatSpare,
  forgetCodevalancheStudioSideChatConversation,
  listCodevalancheStudioSideChatConversationIds,
  peekCodevalancheStudioSideChatClosed,
  peekCodevalancheStudioSideChatSpare,
  readCodevalancheStudioSideChatTabs,
  selectCodevalancheStudioSideChatConversationTabs as sideChatsOf,
  writeCodevalancheStudioSideChatTabs,
  type CodevalancheStudioSideChatTabs,
} from "../../app/studio/_components/codevalancheStudioSideChatTabs.ts"
import { DRAFT_WORKSPACE_CONVERSATION_ID as DRAFT } from "../../lib/codevalanche/workspace/workspaceConversationTypes.ts"

const HOOK = "app/studio/_components/containers/useCodevalancheStudioSideChat.ts"

function memoryStorage() {
  const values = new Map<string, string>()
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) },
  }
}

test("closing a conversation's last tab remembers its side chat for that conversation, across reloads", () => {
  let state = addCodevalancheStudioSideChatTab(NO_SIDE_CHATS, "c1", "copy1")
  state = closeCodevalancheStudioSideChatTab(state, "c1", "copy1")
  assert.deepEqual(sideChatsOf(state, "c1"), [])
  assert.equal(peekCodevalancheStudioSideChatClosed(state, "c1"), "copy1")
  assert.equal(peekCodevalancheStudioSideChatClosed(state, "c2"), null, "another conversation has its own, or none")
  assert.equal(listCodevalancheStudioSideChatConversationIds(state).includes("copy1"), true, "still a side chat, so still out of the list")

  const storage = memoryStorage()
  writeCodevalancheStudioSideChatTabs("w1", state, storage)
  assert.equal(peekCodevalancheStudioSideChatClosed(readCodevalancheStudioSideChatTabs("w1", storage), "c1"), "copy1")

  // Brought back: a tab again, no longer closed; closing it again remembers it again.
  state = addCodevalancheStudioSideChatTab(state, "c1", "copy1")
  assert.equal(peekCodevalancheStudioSideChatClosed(state, "c1"), null)
  state = closeCodevalancheStudioSideChatTab(addCodevalancheStudioSideChatTab(state, "c1", "copy2"), "c1", "copy2")
  assert.equal(peekCodevalancheStudioSideChatClosed(state, "c1"), "copy2", "the tab closed last is the one that comes back")

  // Deleted elsewhere: forgotten.
  assert.equal(peekCodevalancheStudioSideChatClosed(forgetCodevalancheStudioSideChatConversation(state, "copy2"), "c1"), null)
  // A New task has nothing to copy: its closed tab is only a spare one.
  const draft = closeCodevalancheStudioSideChatTab(addCodevalancheStudioSideChatTab(NO_SIDE_CHATS, DRAFT, "s9"), DRAFT, "s9")
  assert.equal(peekCodevalancheStudioSideChatClosed(draft, DRAFT), null)
  assert.equal(peekCodevalancheStudioSideChatSpare(draft), "s9")
})

test("a New task's \"+\" that skips a used copy keeps it for the conversation it came from", () => {
  const state = closeCodevalancheStudioSideChatTab(addCodevalancheStudioSideChatTab(NO_SIDE_CHATS, "c1", "copy1"), "c1", "copy1")
  assert.equal(peekCodevalancheStudioSideChatSpare(state), "copy1")
  const dropped = dropCodevalancheStudioSideChatSpare(state, "copy1")
  assert.equal(peekCodevalancheStudioSideChatSpare(dropped), null)
  assert.equal(peekCodevalancheStudioSideChatClosed(dropped, "c1"), "copy1")
  const hook = fs.readFileSync(HOOK, "utf8")
  assert.match(hook, /outcome === "missing" \? forgetCodevalancheStudioSideChatConversation : dropCodevalancheStudioSideChatSpare/)
})

// The hook's own callback, run against a fake server.
function callbackSource(name: string): string {
  const tree = ts.createSourceFile(HOOK, fs.readFileSync(HOOK, "utf8"), ts.ScriptTarget.Latest, true)
  let result = ""
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(tree) === name && node.initializer && ts.isCallExpression(node.initializer)) {
      result = node.initializer.arguments[0]!.getText(tree)
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  assert.ok(result, `the hook has a ${name} callback`)
  return result
}

async function reopen(state: CodevalancheStudioSideChatTabs, owner: string, report: "ok" | "used" | "missing" | "failed") {
  const calls = { forks: 0, loads: [] as string[], active: [] as (string | null)[] }
  let tabs = state
  const context = {
    ownerRef: { current: owner },
    projectTabsRef: { current: state },
    resolveGenerationRef: { current: 0 },
    failedAddRef: { current: null },
    onActiveTabChangeRef: { current: (id: string | null) => { calls.active.push(id) } },
    peekCodevalancheStudioSideChatClosed,
    forgetCodevalancheStudioSideChatConversation,
    addCodevalancheStudioSideChatTab,
    addSideChat: async () => { calls.forks += 1 },
    loadReport: async (_workspace: string, id: string) => { calls.loads.push(id); return report },
    commitTabs: (_workspace: string, update: (current: CodevalancheStudioSideChatTabs) => CodevalancheStudioSideChatTabs) => { tabs = update(tabs) },
    setIsLoading: () => {}, setError: () => {},
    presentCodevalancheStudioSideChatError: () => "error",
    exports: {} as { callback?: (workspaceId: string) => Promise<unknown> },
  }
  const compiled = ts.transpileModule(`exports.callback = ${callbackSource("reopenSideChat")};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText
  vm.runInNewContext(compiled, context)
  await context.exports.callback!("w1")
  return { calls, tabs }
}

test("opening the pane again shows the same side chat instead of copying the conversation again", async () => {
  const closed = closeCodevalancheStudioSideChatTab(addCodevalancheStudioSideChatTab(NO_SIDE_CHATS, "c1", "copy1"), "c1", "copy1")
  for (const report of ["ok", "used"] as const) {
    const { calls, tabs } = await reopen(closed, "c1", report)
    assert.equal(calls.forks, 0, `a ${report} copy is brought back, not copied again`)
    assert.deepEqual(calls.loads, ["copy1"])
    assert.deepEqual(sideChatsOf(tabs, "c1"), ["copy1"])
    assert.deepEqual(calls.active, ["copy1"])
  }
  // Deleted since: forgotten, and only then a new copy.
  const gone = await reopen(closed, "c1", "missing")
  assert.equal(gone.calls.forks, 1)
  assert.equal(peekCodevalancheStudioSideChatClosed(gone.tabs, "c1"), null)
  // A conversation that never had one gets its first copy, as before.
  const fresh = await reopen(closed, "c2", "ok")
  assert.equal(fresh.calls.forks, 1)
  assert.deepEqual(fresh.calls.loads, [])
})

test("wiring: opening the pane reopens; \"+\" and \"Side chat from here\" still copy", () => {
  const hook = fs.readFileSync(HOOK, "utf8")
  assert.match(hook, /if \(plan === "resolve"\) void reopenSideChat\(workspaceId\)/)
  assert.match(callbackSource("addTab"), /addSideChat\(workspaceId\)/)
  assert.match(callbackSource("addTabFromMessage"), /addSideChat\(workspaceId, messageId\.trim\(\)\)/)
})
