// PICKER-24n (24 Nov 2026, drum-18): the model menu opened right after New task
// shut by itself. Any settings write or CLI update moves the model-authority
// epoch at any moment, and the epoch transition rebuilt the chat state with the
// menu closed. Now an open menu stays open while its list empties and refills;
// a change of account or workspace (identity) still closes it.
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"

import type { CodevalancheChatModelOption } from "../../app/studio/_components/CodevalancheStudioModelPicker.tsx"
import { resolveConversationModelAuthorityTransition } from "../../app/studio/_components/containers/useStudioConversationChatStates.ts"
import { createInitialStudioState, studioReducer } from "../../app/studio/_state/studioReducer.ts"

const HAIKU = { id: "claude:claude-haiku-5-5", label: "Haiku 5.5", provider: "claude", providerStatus: "ready" } as unknown as CodevalancheChatModelOption
const IDENTITY = JSON.stringify(["tenant", "user", "workspace"])

function openMenuOnLiveList() {
  const base = createInitialStudioState({ previewSession: null, chatModelOptions: [HAIKU], selectedChatModelId: HAIKU.id })
  let state = studioReducer(base, { type: "chat/setModelDiscovery", models: [HAIKU], status: "live", fallbackReason: null, defaultModelId: HAIKU.id })
  state = studioReducer(state, { type: "chat/setModelPickerOpen", open: true })
  return { ...state.chat, chatModelPickerView: "models" as const }
}

test("an open model menu stays open when a settings write moves the epoch; only its list reloads", () => {
  const open = openMenuOnLiveList()
  assert.equal(open.chatModelPickerOpen, true)
  const transition = resolveConversationModelAuthorityTransition({
    currentChat: open, conversationId: "draft-new", workspaceId: "workspace",
    previousModelAuthorityIdentity: IDENTITY, nextModelAuthorityIdentity: IDENTITY,
    previousModelAuthorityEpoch: `${IDENTITY}:0`, nextModelAuthorityEpoch: `${IDENTITY}:1`,
  })
  assert.equal(transition.kind, "epoch-changed")
  assert.equal(transition.chat.chatModelPickerOpen, true, "the menu under the person's pointer does not shut")
  assert.equal(transition.chat.chatModelPickerView, "models")
  // No row of the old list survives to be clicked; the new epoch refills it.
  assert.deepEqual(transition.chat.chatModelOptions, [])
  assert.equal(transition.chat.chatModelsStatus, "loading")
  assert.equal(transition.chat.selectedChatModelId, "")
})

test("a change of account or workspace still closes the model menu", () => {
  const open = openMenuOnLiveList()
  const other = JSON.stringify(["tenant", "other-user", "workspace"])
  const transition = resolveConversationModelAuthorityTransition({
    currentChat: open, conversationId: "draft-new", workspaceId: "workspace",
    previousModelAuthorityIdentity: IDENTITY, nextModelAuthorityIdentity: other,
    previousModelAuthorityEpoch: `${IDENTITY}:0`, nextModelAuthorityEpoch: `${other}:0`,
  })
  assert.equal(transition.kind, "identity-changed")
  assert.equal(transition.chat.chatModelPickerOpen, false)
})

test("while the open menu's list refills it says it is loading, never the connect-a-provider routes", async () => {
  const source = await readFile(new URL("../../app/studio/_components/CodevalancheStudioModelPicker.tsx", import.meta.url), "utf8")
  // Carbon (25 Nov 2026): the "nothing to run" branch checks loading first, then the routes.
  const loading = source.indexOf(`if (input.status === "loading") return`)
  const routes = source.indexOf("<CodevalancheChatModelEmptyStateRoutes")
  assert.ok(loading > 0 && loading < routes, "the loading line is checked before the empty-state routes")
  assert.match(source.slice(loading, routes), /studioT\("studio\.composer\.modelPicker\.loadingTitle"\)/u)
})
