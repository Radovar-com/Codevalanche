// Maintainer, 25 Nov 2026 (drum-25 on 1.1.75 R7): after Delete chat, the words typed in it and
// never sent were still in WebView2 `Local Storage\leveldb` 90 s later; on 1.1.75.1 they were in
// `Session Storage` instead, because WebView2 writes that to LevelDB too. Removing the key is not
// enough: LevelDB keeps the removed bytes until it compacts. So the window never writes a chat's
// unsent words to either web store; it keeps them in the window's memory (the durable copy is the
// project's studio-ui-state.json, which Delete erases), and a draft an older build left in a web
// store moves to memory when it is read.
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

const local = new MemoryStorage()
const session = new MemoryStorage()
local.setItem("codevalanche-studio:workspace-model:cws_old", JSON.stringify({ modelId: "kept" }))
const pageHideListeners: Array<() => void> = []
Object.assign(globalThis, { window: {
  localStorage: local, sessionStorage: session, dispatchEvent: () => true,
  addEventListener: (type: string, listener: () => void) => { if (type === "pagehide") pageHideListeners.push(listener) },
} })

const drafts = await import("../../app/studio/_components/containers/studioComposerDraftStorage.ts")

const subject = { tenantId: "local-dev", userId: "owner" }
const draft = (body: string) => drafts.buildStudioChatComposerDraft({
  body, attachments: [], attachmentBatchId: "b", workspaceRevision: "", modelId: "", reasoningEffort: null, mode: "chat",
})
// An older build's draft, already in localStorage when this window starts.
local.setItem(drafts.getComposerDraftStorageKey(subject, "cws_old", "cwc_old"), JSON.stringify(drafts.serializeComposerDraftForStorage(draft("ZEBRAOLDBUILD"))))
const text = (storage: MemoryStorage) => [...storage.map.values()].join("\n")

test("a chat's unsent words never reach localStorage, and an older build's draft leaves it", () => {
  assert.equal(drafts.readStoredComposerDraftState(subject, "cws_old", "cwc_old", "")?.body, "ZEBRAOLDBUILD", "an older build's draft stays readable")
  assert.doesNotMatch(text(local), /ZEBRAOLDBUILD/, "and leaves localStorage when it is read")
  drafts.writeStoredComposerDraftState(subject, "cws_a", "cwc_a", draft("ZEBRAUNSENT"))
  assert.doesNotMatch(text(local), /ZEBRAUNSENT/, "localStorage is written to disk and keeps removed bytes")
  assert.match(text(local), /kept/, "model preferences stay where they were")
  assert.doesNotMatch(text(session), /ZEBRAUNSENT/, "sessionStorage is written to disk too")
  assert.equal(drafts.readStoredComposerDraftState(subject, "cws_a", "cwc_a", "")?.body, "ZEBRAUNSENT")

  drafts.writeStoredComposerRunDraftState(subject, "cws_a", "cwc_b", { ...draft("ZEBRARUNDRAFT"), modelChoice: undefined } as never)
  assert.doesNotMatch(text(local) + text(session), /ZEBRARUNDRAFT/)

  drafts.clearStoredComposerDraftState(subject, "cws_a", "cwc_a")
  assert.equal(drafts.readStoredComposerDraftState(subject, "cws_a", "cwc_a", ""), null)
})

test("Delete chat takes the words from the window's session memory too", () => {
  drafts.writeStoredComposerDraftState(subject, "cws_a", "cwc_gone", draft("ZEBRAGONE"))
  drafts.writeStoredComposerDraftState(subject, "cws_a", "cwc_stays", draft("ZEBRASTAYS"))
  assert.equal(drafts.forgetDeletedConversationComposerDrafts("cws_a", "cwc_gone"), 1)
  assert.doesNotMatch(text(session) + text(local), /ZEBRAGONE/)
  assert.equal(drafts.readStoredComposerDraftState(subject, "cws_a", "cwc_gone", ""), null)
  assert.equal(drafts.readStoredComposerDraftState(subject, "cws_a", "cwc_stays", "")?.body, "ZEBRASTAYS")
})

test("a draft 1.1.75.1 left in sessionStorage stays readable and leaves it", () => {
  session.setItem(drafts.getComposerDraftStorageKey(subject, "cws_s", "cwc_s"), JSON.stringify(drafts.serializeComposerDraftForStorage(draft("ZEBRASESSION"))))
  assert.equal(drafts.readStoredComposerDraftState(subject, "cws_s", "cwc_s", "")?.body, "ZEBRASESSION")
  assert.doesNotMatch(text(session) + text(local), /ZEBRASESSION/)
})

test("a reload inside one launch keeps the box (first-run task, attachments), and the carried copy leaves sessionStorage once read", () => {
  drafts.writeStoredComposerDraftState(subject, "cws_r", "cwc_r", draft("ZEBRARELOAD"))
  drafts.writeStoredComposerDraftState(subject, "cws_r", "cwc_deleted", draft("ZEBRADELETEDFIRST"))
  drafts.forgetDeletedConversationComposerDrafts("cws_r", "cwc_deleted")
  assert.doesNotMatch(text(session) + text(local), /ZEBRARELOAD/, "nothing in a web store while the page lives")
  for (const listener of pageHideListeners.splice(0)) listener()
  assert.match(text(session), /ZEBRARELOAD/, "the page going away carries the box over")
  assert.doesNotMatch(text(session), /ZEBRADELETEDFIRST/, "a chat deleted before the reload never reaches a web store")
  // The next page: a fresh window memory.
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("codevalanche.studio.composer-draft-memory")]
  assert.equal(drafts.readStoredComposerDraftState(subject, "cws_r", "cwc_r", "")?.body, "ZEBRARELOAD")
  assert.doesNotMatch(text(session) + text(local), /ZEBRARELOAD/, "read back, the carried copy leaves sessionStorage")
})
