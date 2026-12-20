import assert from "node:assert/strict"
import test from "node:test"

import {
  applyCodevalancheStudioConversationChangeToTabs as apply,
  type CodevalancheStudioProjectTabsState,
} from "../../app/studio/_components/codevalancheStudioProjectTabsModel.ts"

// MENIURI-24n (T2/T3): what a deleted, archived or renamed task does to the top bar.
const state: CodevalancheStudioProjectTabsState = {
  tabs: [
    { workspaceId: "p", name: "Project", conversationId: "c1" },
    { workspaceId: "tasks", kind: "task", name: "Old name", conversationId: "t1" },
    { workspaceId: "tasks", kind: "task", name: "Other", conversationId: "t2" },
  ],
  closed: [{ workspaceId: "tasks", kind: "task", name: "Old name", conversationId: "t1" }],
  home: { workspaceId: "tasks", conversationId: "t1" },
}

test("a deleted or archived task leaves the bar, the reopen history and Home's memory", () => {
  {
    const gone = true
    const next = apply(state, { workspaceId: "tasks", conversationId: "t1", gone, title: "Old name" })
    assert.deepEqual(next.tabs.map(tab => tab.conversationId), ["c1", "t2"])
    assert.deepEqual(next.closed, [])
    assert.equal(next.home, null)
  }
})

test("a project's own tab is never removed for one of its conversations", () => {
  const next = apply(state, { workspaceId: "p", conversationId: "c1", gone: true, title: null })
  assert.equal(next, state)
})

test("a rename reaches the inactive task tab at once; same name or blank changes nothing", () => {
  const next = apply(state, { workspaceId: "tasks", conversationId: "t1", gone: false, title: "  New name " })
  assert.equal(next.tabs[1]!.name, "New name")
  assert.equal(next.tabs[2]!.name, "Other")
  assert.equal(apply(state, { workspaceId: "tasks", conversationId: "t1", gone: false, title: "Old name" }), state)
  assert.equal(apply(state, { workspaceId: "tasks", conversationId: "t1", gone: false, title: "  " }), state)
  assert.equal(apply(state, { workspaceId: "tasks", conversationId: "nope", gone: true, title: null }), state)
})
