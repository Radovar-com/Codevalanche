// Maintainer, 24 Nov 2026 (drum-25 on 1.1.75, campanie-1175r3): 90 s after Delete
// chat, the words typed in it and never sent were back on disk in WebView2
// Local Storage. The window keeps its own copy of the composer draft; Delete
// now takes that copy too, and a save still on its way for the deleted chat
// does not put the words back. The same chat id in another project stays.
import assert from "node:assert/strict"
import test from "node:test"

class MemoryStorage {
  readonly map = new Map<string, string>()
  get length() { return this.map.size }
  key(index: number) { return [...this.map.keys()][index] ?? null }
  getItem(key: string) { return this.map.get(key) ?? null }
  setItem(key: string, value: string) { this.map.set(key, String(value)) }
  removeItem(key: string) { this.map.delete(key) }
}

const storage = new MemoryStorage()
Object.assign(globalThis, { window: { localStorage: storage, dispatchEvent: () => true } })

const drafts = await import("../../app/studio/_components/containers/studioComposerDraftStorage.ts")

const subject = { tenantId: "local-dev", userId: "owner" }
const draft = (body: string) => drafts.buildStudioChatComposerDraft({
  body, attachments: [], attachmentBatchId: "b", workspaceRevision: "", modelId: "", reasoningEffort: null, mode: "chat",
})

test("Delete takes the window's copy of the chat's unsent draft and its queue, and nothing else", () => {
  storage.map.clear()
  drafts.writeStoredComposerDraftState(subject, "cws_a", "cwc_gone", draft("ZEBRALOCALGONE"))
  drafts.writeStoredComposerDraftState({ tenantId: "local-dev", userId: "other" }, "cws_a", "cwc_gone", draft("ZEBRALOCALGONE2"))
  drafts.writeStoredComposerDraftState(subject, "cws_a", "cwc_stays", draft("ZEBRALOCALSTAYS"))
  drafts.writeStoredComposerDraftState(subject, "cws_b", "cwc_gone", draft("ZEBRAOTHERPROJECT"))
  storage.setItem(drafts.getQueuedPromptsStorageKey("cws_a", "cwc_gone"), JSON.stringify([{ body: "ZEBRAQUEUEDGONE" }]))
  const all = () => [...storage.map.values()].join("\n")
  assert.match(all(), /ZEBRALOCALGONE/)

  assert.equal(drafts.forgetDeletedConversationComposerDrafts("cws_a", "cwc_gone"), 3)
  assert.doesNotMatch(all(), /ZEBRALOCALGONE|ZEBRAQUEUEDGONE/)
  assert.match(all(), /ZEBRALOCALSTAYS/, "another chat keeps its draft")
  assert.match(all(), /ZEBRAOTHERPROJECT/, "the same chat id in another project is another chat")

  // The composer's last save, arriving after the delete, does not put the words back.
  drafts.writeStoredComposerDraftState(subject, "cws_a", "cwc_gone", draft("ZEBRALOCALGONE"))
  assert.doesNotMatch(all(), /ZEBRALOCALGONE/)
  // A live chat still saves.
  drafts.writeStoredComposerDraftState(subject, "cws_a", "cwc_stays", draft("ZEBRALOCALSTAYS2"))
  assert.match(all(), /ZEBRALOCALSTAYS2/)
})
