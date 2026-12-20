import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import test from "node:test"

const root = new URL("../../", import.meta.url)
const read = (file: string) => readFileSync(new URL(file, root), "utf8")

test("the unread notification contract has no executable Node reader", () => {
  const contract = read("lib/codevalanche/workspace/workspaceUnreadNotifications.ts")
  assert.match(stripTypeScriptTypes(contract, { mode: "transform" }).trim(), /^(?:export\s*\{\s*\};?)?$/u)
})

test("the unread badge and next waiting action use the Workspace notification's conversation target", () => {
  const contract = read("lib/codevalanche/workspace/workspaceUnreadNotifications.ts")
  assert.match(contract, /type CodevalancheUnreadConversationTarget = Pick<CodevalancheUnreadNotification, "workspaceId" \| "conversationId">/)

  const seen = read("app/studio/_components/codevalancheAppIconBadgeSeen.ts")
  assert.match(seen, /type CodevalancheSeenConversation = Readonly<CodevalancheUnreadConversationTarget> \| null/)
  assert.match(seen, /export type \{[^}]*\bCodevalancheSeenConversation\b[^}]*\}/)

  const waiting = read("app/studio/_components/codevalancheStudioNextWaitingConversation.ts")
  assert.match(waiting, /type CodevalancheStudioWaitingConversation = CodevalancheUnreadConversationTarget & \{/)
  assert.match(waiting, /title: CodevalancheUnreadNotification\["title"\] \| null/)
  assert.match(waiting, /type UnreadInput = CodevalancheUnreadConversationTarget & /)
  assert.match(waiting, /export type \{ CodevalancheStudioWaitingConversation \}/)
})
