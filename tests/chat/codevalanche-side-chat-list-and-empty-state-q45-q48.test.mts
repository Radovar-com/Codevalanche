/**
 * Q45 / Q48 (QA night, 25 Sep 2026) — Side chat.
 *
 * Q45: the side chat's empty state said "Create a workspace or select one, then
 * chat with the agent here." while a project was selected.
 * Q48: merely opening Side chat put an empty "Side chat" conversation in the
 * project's list. The owner's rule: the conversation appears with its first
 * message.
 */
import { localizedSource } from "../helpers/localizedTexts.mts"
import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { registerRepositoryImportResolution, withEnv, withLocalDevSession } from "../_helpers/sessionTestHelpers.mts"
import { readCodevalancheStudioChatPanelSource } from "../helpers/readCodevalancheStudioChatPanelSource.mts"

import {
  buildCodevalancheStudioSideChatStorageKey,
  hideCodevalancheStudioUnusedSideChatConversation,
  hideCodevalancheStudioUnusedSideChatConversations,
  readCodevalancheStudioSideChatConversationId,
} from "../../app/studio/_components/codevalancheStudioSideChatVisibility.ts"

const ROOT = path.resolve(import.meta.dirname, "../..")
const read = (relative: string) => readFileSync(path.join(ROOT, relative), "utf8")

function row(id: string, lastRunId: string | null = null, lastActivityId: string | null = null) {
  return { id, lastRunId, lastActivityId }
}

test("the side chat's conversation stays out of the list until its first message", () => {
  const list = [row("general", "run-1", "a-1"), row("side"), row("empty-by-hand")]
  assert.deepEqual(
    hideCodevalancheStudioUnusedSideChatConversation(list, "side").map((entry) => entry.id),
    ["general", "empty-by-hand"],
    "only the side panel's own record is held back; any other empty conversation is untouched",
  )
  assert.deepEqual(
    hideCodevalancheStudioUnusedSideChatConversation([row("general"), row("side", "run-9", null)], "side").map((entry) => entry.id),
    ["general", "side"],
    "after its first run it is an ordinary conversation in the list",
  )
  assert.deepEqual(
    hideCodevalancheStudioUnusedSideChatConversation([row("side", null, "activity-1")], "side").map((entry) => entry.id),
    ["side"],
  )
  assert.deepEqual(hideCodevalancheStudioUnusedSideChatConversation(list, null).map((entry) => entry.id), ["general", "side", "empty-by-hand"])
})
test("an empty side chat from before the mark stays out of the list without this computer's memory", () => {
  const legacy = { id: "legacy", lastRunId: null, lastActivityId: null, title: "Side chat" }
  const used = { id: "used", lastRunId: "run-1", lastActivityId: "a-1", title: "Side chat" }
  const named = { id: "named", lastRunId: null, lastActivityId: null, title: "Plan" }
  const plainNoTitle = row("plain")
  assert.deepEqual(
    hideCodevalancheStudioUnusedSideChatConversation([legacy, used, named, plainNoTitle], null).map((entry) => entry.id),
    ["used", "named", "plain"],
    "only the never-used row with the pane's own title is held back",
  )
  const forked = { ...legacy, id: "forked", forkedFromConversationId: "src" }
  assert.deepEqual(hideCodevalancheStudioUnusedSideChatConversation([forked], null).map((entry) => entry.id), ["forked"])
  const explicitlyPlain = { ...legacy, id: "explicit", sideChat: false }
  assert.deepEqual(hideCodevalancheStudioUnusedSideChatConversation([explicitlyPlain], null).map((entry) => entry.id), ["explicit"])
})
test("the ledger keeps the side chat mark, and only on side chats", async () => {
  registerRepositoryImportResolution()
  const { createCodevalancheWorkspace } = await import("../../lib/codevalanche/workspace/workspaceStore.ts")
  const { createWorkspaceConversation, listWorkspaceConversations } = await import("../../lib/codevalanche/workspace/workspaceConversations.ts")
  const root = await mkdtemp(path.join(os.tmpdir(), "codevalanche-side-chat-mark-"))
  try {
    await withLocalDevSession(() => withEnv({
      CODEVALANCHE_WORKSPACE_ROOT: path.join(root, "registry"),
      CODEVALANCHE_WORKSPACE_GIT_INIT: "0",
    }, async () => {
      const workspace = await createCodevalancheWorkspace({ name: "Side chat mark", templateId: "general_code_project" })
      const side = await createWorkspaceConversation({ workspaceId: workspace.id, title: "Side chat", sideChat: true })
      const plain = await createWorkspaceConversation({ workspaceId: workspace.id, title: "Plain" })
      const listed = await listWorkspaceConversations({ workspaceId: workspace.id })
      assert.equal(listed.find((entry) => entry.id === side.id)?.sideChat, true)
      assert.equal("sideChat" in listed.find((entry) => entry.id === plain.id)!, false, "every other row reads exactly as before")
      assert.deepEqual(hideCodevalancheStudioUnusedSideChatConversation(listed, null).map((entry) => entry.id), [plain.id])
    }))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("every project list uses the side chat the panel remembers for that project", () => {
  const stored: Record<string, string> = {
    [buildCodevalancheStudioSideChatStorageKey("ws-a")]: "side-a",
  }
  const storage = { getItem: (key: string) => stored[key] ?? null }
  assert.equal(readCodevalancheStudioSideChatConversationId("ws-a", storage), "side-a")
  assert.equal(readCodevalancheStudioSideChatConversationId("ws-b", storage), null)
  assert.equal(readCodevalancheStudioSideChatConversationId("ws-a", { getItem: () => { throw new Error("denied") } }), null)

  const lists = hideCodevalancheStudioUnusedSideChatConversations(
    { "ws-a": [row("side-a"), row("chat-a", "r")], "ws-b": [row("side-a")] },
    (workspaceId) => readCodevalancheStudioSideChatConversationId(workspaceId, storage),
  )
  assert.deepEqual(lists["ws-a"].map((entry) => entry.id), ["chat-a"])
  assert.deepEqual(lists["ws-b"].map((entry) => entry.id), ["side-a"], "another project's id is not this project's side chat")
})

test("the hook, the sidebar and the organizer lists share one storage key and one rule", () => {
  // Side chat tabs (owner, 14 Oct 2026): the hook keeps them through the tabs
  // module, which also keeps the first tab under the one-side-chat key; the
  // sidebar reads every tab back through the same module.
  const hook = read("app/studio/_components/containers/useCodevalancheStudioSideChat.ts")
  assert.match(hook, /readCodevalancheStudioSideChatTabs\(/)
  assert.match(hook, /writeCodevalancheStudioSideChatTabs\(/)
  const visibility = read("app/studio/_components/codevalancheStudioSideChatVisibility.ts")
  assert.match(visibility, /listCodevalancheStudioSideChatConversationIds\(readCodevalancheStudioSideChatTabs\(workspaceId, storage\)\)/)
  const sidebar = read("app/studio/_components/CodevalancheStudioConversationSidebar.tsx")
  assert.match(sidebar, /const visibleOrganizerConversations = useMemo\(\s*\(\) => hideCodevalancheStudioUnusedSideChatConversations\(organizerConversations\),/)
  // Every read of the organizer lists after that point reads the visible one.
  const afterFilter = sidebar.slice(sidebar.indexOf("const visibleOrganizerConversations = useMemo("))
  assert.doesNotMatch(afterFilter.slice(afterFilter.indexOf("[organizerConversations],") + 1), /[^.\w]organizerConversations\[/)
  assert.match(sidebar, /conversations: conversationsFromServer,/)
  assert.match(sidebar, /hideCodevalancheStudioUnusedSideChatConversation\(\s*conversationsFromServer,/)
})

test("with a project selected, the empty chat no longer asks to create or select one", () => {
  const panel = readCodevalancheStudioChatPanelSource()
  assert.match(panel, /input\.selectedWorkspace\s*\? studioT\("studio\.core\.askTheAgentAnythingAboutThisProject"\)\s*: studioT\("studio\.core\.createAWorkspaceOrSelectOneThenChatWithTheAgentHere"\)/)
  const english = localizedSource("enStudio")
  assert.match(english, /"studio\.core\.askTheAgentAnythingAboutThisProject": "Ask the agent anything about this project\."/)
})
