// PICKER-24n 0004 (25 Nov 2026, drum-18): the diagnostic build named the path that
// shut the model menu right after New task: "replace-conversation" in all 8 failing
// rounds. The shell's selected conversation settles a moment after the URL, and that
// late switch rebuilt the chat state with the menu closed. An open menu now survives
// the switch, with its view and anchor; a closed one stays closed.
import assert from "node:assert/strict"
import test from "node:test"

import type { CodevalancheChatModelOption } from "../../app/studio/_components/CodevalancheStudioModelPicker.tsx"
import { resolveConversationSwitchChatState } from "../../app/studio/_components/containers/useStudioConversationChatStates.ts"
import { createInitialStudioState, studioReducer } from "../../app/studio/_state/studioReducer.ts"

const HAIKU = { id: "claude:claude-haiku-5-5", label: "Haiku 5.5", provider: "claude", providerStatus: "ready" } as unknown as CodevalancheChatModelOption
const ANCHOR = { rootLeft: 20, submenuLeft: 380, top: 20, maxHeight: 460, placement: "top", direction: "ltr" } as never

function chatWithMenu(open: boolean) {
  const base = createInitialStudioState({ previewSession: null, chatModelOptions: [HAIKU], selectedChatModelId: HAIKU.id })
  let state = studioReducer(base, { type: "chat/setModelDiscovery", models: [HAIKU], status: "live", fallbackReason: null, defaultModelId: HAIKU.id })
  state = studioReducer(state, { type: "chat/setModelPickerOpen", open })
  return { ...state.chat, chatModelPickerView: "models" as const, chatModelPickerAnchor: open ? ANCHOR : null }
}

test("an open model menu survives the late conversation switch after New task, with its view and anchor", () => {
  for (const savedChat of [undefined, chatWithMenu(false)]) {
    const next = resolveConversationSwitchChatState({
      baseChat: chatWithMenu(true), conversationId: "draft-new", workspaceId: "workspace", savedChat,
    })
    assert.equal(next.chatModelPickerOpen, true, `the menu under the person's pointer stays open (${savedChat ? "saved" : "fresh"} draft)`)
    assert.equal(next.chatModelPickerView, "models")
    assert.deepEqual(next.chatModelPickerAnchor, ANCHOR, "it keeps its place, so it is still drawn")
  }
})

test("a closed model menu stays closed across a conversation switch", () => {
  const next = resolveConversationSwitchChatState({
    baseChat: chatWithMenu(false), conversationId: "draft-new", workspaceId: "workspace", savedChat: chatWithMenu(true),
  })
  assert.equal(next.chatModelPickerOpen, false)
  assert.equal(next.chatModelPickerAnchor, null)
})
