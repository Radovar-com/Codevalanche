import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

// MENIURI-24n (M4): every "..." menu of a conversation tells Delete when the chat still runs, so the
// confirmation warns "still working" from the header and the project's task pane as from the sidebar.
test("the chat header and the project worker pane pass stillWorking to the conversation menu", () => {
  const header = readFileSync("app/studio/_components/CodevalancheStudioShellChatHeader.tsx", "utf8")
  assert.match(header, /stillWorking=\{!input\.selectedConversation\.archived && \["running", "awaiting_approval"\]\.includes\(input\.conversationTransientStates\[input\.selectedConversation\.id\]/)
  const pane = readFileSync("app/studio/_components/CodevalancheStudioProjectWorkerPanel.tsx", "utf8")
  assert.match(pane, /stillWorking=\{stateOf\(menuConversation\.id\) === "working"\}/)
})
