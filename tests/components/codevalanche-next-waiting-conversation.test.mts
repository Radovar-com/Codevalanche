// Maintainer's idea (2 Nov 2026): one shortcut opens the next conversation
// that needs the person, questions and approvals before unseen results.
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import {
  orderCodevalancheStudioWaitingConversations,
  pickNextCodevalancheStudioWaitingConversation,
  registerCodevalancheStudioNextWaitingHandler,
  requestCodevalancheStudioNextWaitingConversation,
} from "../../app/studio/_components/codevalancheStudioNextWaitingConversation.ts"
import { CODEVALANCHE_KEYBOARD_SHORTCUTS } from "../../lib/ui/keyboard-shortcuts.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const read = (relative: string) => fs.readFileSync(path.join(repoRoot, relative), "utf8").replace(/\r\n/gu, "\n")

test("questions and approvals come before unseen results, each conversation once", () => {
  const ordered = orderCodevalancheStudioWaitingConversations({
    running: [
      { workspaceId: "p1", conversationId: "working", needsAttention: null },
      { workspaceId: "p2", conversationId: "asks", needsAttention: "question" },
      { workspaceId: "p1", conversationId: null, needsAttention: "approval" },
      { workspaceId: " ", conversationId: "nowhere", needsAttention: "approval" },
    ],
    unread: [
      { workspaceId: "p1", conversationId: "done", title: "Report" },
      { workspaceId: "p2", conversationId: "asks", title: "Fix login" },
    ],
  })
  assert.deepEqual(ordered, [
    { workspaceId: "p2", conversationId: "asks", reason: "attention", title: "Fix login" },
    { workspaceId: "p1", conversationId: "done", reason: "unread", title: "Report" },
  ])
})

test("the next one follows the conversation on screen and wraps; nothing else waiting means nothing to open", () => {
  const ordered = [
    { workspaceId: "a", conversationId: "1", reason: "attention" as const, title: null },
    { workspaceId: "b", conversationId: "2", reason: "unread" as const, title: null },
  ]
  assert.equal(pickNextCodevalancheStudioWaitingConversation(ordered, { workspaceId: "x", conversationId: "y" })?.conversationId, "1")
  assert.equal(pickNextCodevalancheStudioWaitingConversation(ordered, { workspaceId: "a", conversationId: "1" })?.conversationId, "2")
  assert.equal(pickNextCodevalancheStudioWaitingConversation(ordered, { workspaceId: "b", conversationId: "2" })?.conversationId, "1")
  assert.equal(pickNextCodevalancheStudioWaitingConversation([ordered[0]!], { workspaceId: "a", conversationId: "1" }), null)
  assert.equal(pickNextCodevalancheStudioWaitingConversation([], { workspaceId: null, conversationId: null }), null)
})

test("the request reaches the mounted handler only, and a stale unregister cannot remove a newer one", () => {
  assert.equal(requestCodevalancheStudioNextWaitingConversation(), false)
  const first = registerCodevalancheStudioNextWaitingHandler(() => true)
  const second = registerCodevalancheStudioNextWaitingHandler(() => false)
  first()
  assert.equal(requestCodevalancheStudioNextWaitingConversation(), false, "the newer handler still answers")
  second()
  assert.equal(requestCodevalancheStudioNextWaitingConversation(), false)
  const throwing = registerCodevalancheStudioNextWaitingHandler(() => { throw new Error("boom") })
  assert.equal(requestCodevalancheStudioNextWaitingConversation(), false)
  throwing()
})

test("the shortcut is a rebindable Studio chord, not Ctrl+Alt, answered by the Shell and the tab bar", () => {
  const row = CODEVALANCHE_KEYBOARD_SHORTCUTS.find((candidate) => candidate.id === "next-waiting-conversation")
  assert.ok(row)
  assert.equal(row.rebind.kind, "studio")
  assert.deepEqual(row.chords, [{ modifiers: ["mod", "shift"], key: "A" }])
  assert.equal(row.chords.some((chord) => chord.modifiers.includes("alt")), false)
  assert.match(read("app/studio/_components/CodevalancheStudioShell.tsx"), /return requestCodevalancheStudioNextWaitingConversation\(\)/u)
  assert.match(read("app/studio/_components/CodevalancheStudioProjectTabBar.tsx"), /registerCodevalancheStudioNextWaitingHandler\(\(\) => nextWaitingRef\.current\(\)\)/u)
})

test("with the New bar off the shortcut still opens the next waiting conversation (bug hunt 1.1.10)", async () => {
  // Settings > Appearance turns the New bar off; the shortcut is still listed
  // on the Shortcuts page, but only the bar answered it, so Ctrl+Shift+A did
  // nothing at all. The same target rule answers with the bar on or off.
  const { resolveCodevalancheStudioNextWaitingTarget } = await import("../../app/studio/_components/codevalancheStudioNextWaitingConversation.ts")
  const workspaces = [{ id: "a", name: "A" }, { id: "b", name: "B" }]
  const target = resolveCodevalancheStudioNextWaitingTarget({
    running: [{ workspaceId: "b", conversationId: "2", needsAttention: "question" }],
    unread: [{ workspaceId: "a", conversationId: "1", title: "Reply" }],
    workspaces,
    current: { workspaceId: "a", conversationId: "1" },
  })
  assert.deepEqual(target && { workspace: target.workspace.id, conversation: target.next.conversationId }, { workspace: "b", conversation: "2" })
  // A conversation whose project this window does not know has nowhere to open.
  assert.equal(resolveCodevalancheStudioNextWaitingTarget({ running: [], unread: [{ workspaceId: "gone", conversationId: "9" }], workspaces, current: { workspaceId: null, conversationId: null } }), null)

  const bar = read("app/studio/_components/CodevalancheStudioProjectTabBar.tsx")
  assert.match(bar, /useCodevalancheStudioNewBarEnabled\(\) \? <ProjectTabBar \{\.\.\.props\} \/> : <CodevalancheStudioNextWaitingShortcut \{\.\.\.props\} \/>/u)
  const fallback = bar.slice(bar.indexOf("function CodevalancheStudioNextWaitingShortcut("))
  assert.match(fallback, /registerCodevalancheStudioNextWaitingHandler\(/u)
  // Nothing new is polled: the running list the Studio's notice already reads.
  assert.match(fallback, /useCodevalancheRunningWork\(\{ pollMs: CODEVALANCHE_RUNNING_WORK_NOTICE_POLL_MS \}\)/u)
  assert.match(fallback, /return null/u)
})

test("an unavailable project does not mask the next question or trap the current conversation", async () => {
  const { resolveCodevalancheStudioNextWaitingTarget: resolve } = await import("../../app/studio/_components/codevalancheStudioNextWaitingConversation.ts")
  const current = { workspaceId: "a", conversationId: "1" }
  const gone = { workspaceId: "missing", conversationId: "1", needsAttention: "approval" }
  const valid = { workspaceId: "b", conversationId: "1", needsAttention: "question" }
  const input = { current, workspaces: [{ id: "a" }, { id: "b" }], unread: [{ workspaceId: "a", conversationId: "2" }] }
  assert.equal(resolve({ ...input, running: [gone, valid] })?.workspace.id, "b")
  assert.equal(resolve({ ...input, running: [{ ...current, needsAttention: true }, gone, valid] })?.workspace.id, "b")
  assert.equal(resolve({ ...input, running: [gone] })?.next.conversationId, "2")
  assert.equal(resolve({ ...input, running: [gone], unread: [current] }), null)
})
