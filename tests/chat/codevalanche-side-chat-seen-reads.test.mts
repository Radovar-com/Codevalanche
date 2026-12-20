/**
 * A side chat on screen is read like the conversation beside it (bug hunt
 * 1.1.10, 2 Nov 2026): its own reply, shown in the Side chat pane, stayed
 * unread, so the project tab, the app icon and Ctrl+Shift+A kept pointing at
 * it.
 */
import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import {
  selectCodevalancheSeenUnreadItems,
  setCodevalancheSeenConversation,
} from "../../app/studio/_components/codevalancheAppIconBadgeSeen.ts"

const ROOT = path.resolve(import.meta.dirname, "../..")
const read = (relative: string) => readFileSync(path.join(ROOT, relative), "utf8")

test("every conversation on screen reads: the main one and the side chat beside it", () => {
  const items = [
    { workspaceId: "w", conversationId: "main" },
    { workspaceId: "w", conversationId: "side" },
    { workspaceId: "w", conversationId: "elsewhere" },
    { workspaceId: "other", conversationId: "side" },
  ]
  let seen = setCodevalancheSeenConversation({}, "main", { workspaceId: "w", conversationId: "main" })
  assert.deepEqual(selectCodevalancheSeenUnreadItems(items, seen).map((item) => item.conversationId), ["main"])
  seen = setCodevalancheSeenConversation(seen, "side-chat", { workspaceId: "w", conversationId: "side" })
  assert.deepEqual(selectCodevalancheSeenUnreadItems(items, seen), items.slice(0, 2))
  // The pane closes: only the main one reads again.
  seen = setCodevalancheSeenConversation(seen, "side-chat", null)
  assert.deepEqual(selectCodevalancheSeenUnreadItems(items, seen).map((item) => item.conversationId), ["main"])
  assert.deepEqual(selectCodevalancheSeenUnreadItems(null, seen), [])
  assert.deepEqual(selectCodevalancheSeenUnreadItems(items, {}), [])
  // The same value keeps the same map, so nobody re-renders for nothing.
  assert.equal(setCodevalancheSeenConversation(seen, "main", { workspaceId: "w", conversationId: "main" }), seen)
})

test("wiring: the badge reads every slot, the shell holds main, the side chat pane holds its tab", () => {
  const badge = read("app/studio/_components/CodevalancheAppIconBadge.tsx")
  assert.match(badge, /selectCodevalancheSeenUnreadItems\(report\?\.items, current\)/)
  const shell = read("app/studio/_components/CodevalancheStudioShell.tsx")
  assert.match(shell, /useAppIconBadgeCurrentConversation\(\s*isOpeningWorkspace/)
  const panel = read("app/studio/_components/CodevalancheStudioSideChatPanel.tsx")
  assert.match(panel, /useAppIconBadgeCurrentConversation\(input\.selectedWorkspace\.id, controller\.conversationId, "side-chat"\)/)
})

test("a Projects worker reads independently beside main and Side chat, and closing it preserves both", () => {
  const items = [{ workspaceId: "w", conversationId: "main" }, { workspaceId: "w", conversationId: "side" }, { workspaceId: "w", conversationId: "worker" }]
  let seen = setCodevalancheSeenConversation({}, "main", items[0])
  seen = setCodevalancheSeenConversation(seen, "side-chat", items[1])
  seen = setCodevalancheSeenConversation(seen, "project-worker", items[2])
  assert.deepEqual(selectCodevalancheSeenUnreadItems(items, seen), items)
  seen = setCodevalancheSeenConversation(seen, "project-worker", null)
  assert.deepEqual(selectCodevalancheSeenUnreadItems(items, seen), items.slice(0, 2))
})
