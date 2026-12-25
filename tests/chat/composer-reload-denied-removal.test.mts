import assert from "node:assert/strict"
import test from "node:test"
import {
  buildStudioChatComposerDraft, clearStoredComposerDraftState,
  readStoredComposerDraftState, writeStoredComposerDraftState,
} from "../../app/studio/_components/containers/studioComposerDraftStorage.ts"
import { COMPOSER_DRAFT_RELOAD_SNAPSHOT_KEY as snapshot } from "../_helpers/composerReloadSnapshotKey.mts"

const cell = Symbol.for("codevalanche.studio.composer-draft-memory")
const subject = { tenantId: "local-dev", userId: "owner" }
const workspace = "cws_reload"
const read = (chat: string) => readStoredComposerDraftState(subject, workspace, chat, "")?.body ?? null
function save(chat: string, body: string) {
  writeStoredComposerDraftState(subject, workspace, chat, buildStudioChatComposerDraft({
    body, attachments: [], attachmentBatchId: "b", workspaceRevision: "", modelId: "", reasoningEffort: null, mode: "chat",
  }))
}

class WebStore {
  readonly data = new Map<string, string>()
  refuseRemoval = false
  refuseWrite = false
  emptyWrites = 0
  get length() { return this.data.size }
  key(index: number) { return [...this.data.keys()][index] ?? null }
  getItem(key: string) { return this.data.get(key) ?? null }
  setItem(key: string, value: string) {
    if (key === snapshot && this.refuseWrite) throw new DOMException("blocked", "QuotaExceededError")
    if (key === snapshot && value === "[]") this.emptyWrites++
    this.data.set(key, value)
  }
  removeItem(key: string) {
    if (key === snapshot && this.refuseRemoval) throw new DOMException("blocked", "SecurityError")
    this.data.delete(key)
  }
}

for (const mode of ["denied", "another-chat", "write-recovers", "normal"] as const) {
  test(`two reloads around a cleared draft (${mode})`, () => {
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
    const previousMemory = Object.getOwnPropertyDescriptor(globalThis, cell)
    const sessionStorage = new WebStore()
    const localStorage = new WebStore()
    sessionStorage.refuseRemoval = mode !== "normal"
    const openPage = () => {
      // A fresh document and memory map, but the same storage for this tab.
      Reflect.deleteProperty(globalThis, cell)
      const page = Object.assign(new EventTarget(), { localStorage, sessionStorage })
      Object.defineProperty(globalThis, "window", { value: page, configurable: true })
      return page
    }
    try {
      const first = openPage()
      save("cwc_a", "first draft")
      if (mode === "another-chat") save("cwc_b", "keep this draft")
      assert.equal(sessionStorage.getItem(snapshot), null)
      first.dispatchEvent(new Event("pagehide"))
      assert.match(sessionStorage.getItem(snapshot) ?? "", /first draft/)

      sessionStorage.refuseWrite = mode === "write-recovers"
      const second = openPage()
      assert.equal(read("cwc_a"), "first draft")
      if (mode === "another-chat") assert.equal(read("cwc_b"), "keep this draft")
      const afterRestore = sessionStorage.getItem(snapshot)
      sessionStorage.refuseWrite = false
      clearStoredComposerDraftState(subject, workspace, "cwc_a")
      assert.equal(read("cwc_a"), null)
      second.dispatchEvent(new Event("pagehide"))
      const afterClear = sessionStorage.getItem(snapshot)

      openPage()
      assert.equal(read("cwc_a"), null, "an older snapshot must not bring a cleared draft back")
      assert.equal(read("cwc_b"), mode === "another-chat" ? "keep this draft" : null)
      if (mode === "normal") {
        assert.equal(afterRestore, null)
        assert.equal(afterClear, null)
        assert.equal(sessionStorage.emptyWrites, 0)
      } else {
        if (mode === "write-recovers") assert.match(afterRestore ?? "", /first draft/)
        else assert.equal(afterRestore, "[]")
        if (mode === "another-chat") {
          assert.match(afterClear ?? "", /keep this draft/)
          assert.doesNotMatch(afterClear ?? "", /first draft/)
        } else assert.equal(afterClear, "[]")
      }
      assert.equal(localStorage.length, 0)
    } finally {
      if (previousMemory) Object.defineProperty(globalThis, cell, previousMemory)
      else Reflect.deleteProperty(globalThis, cell)
      if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
      else Reflect.deleteProperty(globalThis, "window")
    }
  })
}

for (const inheritSession of [false, true]) {
  test(`switching conversations keeps new drafts separate across reloads (opener copy=${inheritSession})`, () => {
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
    const previousMemory = Object.getOwnPropertyDescriptor(globalThis, cell)
    const localStorage = new WebStore()
    const sessionA = new WebStore()
    const sessionB = new WebStore()
    sessionA.refuseRemoval = sessionB.refuseRemoval = true

    // A window owns its pagehide listener and memory. Only localStorage is
    // shared. Reload replaces the page and its map, retaining that tab's session.
    function page(sessionStorage: WebStore) {
      const host = Object.assign(new EventTarget(), { localStorage, sessionStorage })
      let memory: unknown
      function activate() {
        Object.defineProperty(globalThis, "window", { value: host, configurable: true })
        if (memory) Reflect.set(globalThis, cell, memory)
        else Reflect.deleteProperty(globalThis, cell)
      }
      return {
        visit(action: () => void) {
          activate()
          action()
          memory = Reflect.get(globalThis, cell)
        },
        hide() {
          activate()
          host.dispatchEvent(new Event("pagehide"))
        },
      }
    }

    try {
      const initial = page(sessionA)
      initial.visit(() => save("cwc_a", "old A"))
      initial.hide()
      assert.match(sessionA.getItem(snapshot) ?? "", /old A/)

      const a = page(sessionA)
      a.visit(() => {
        assert.equal(read("cwc_a"), "old A")
        clearStoredComposerDraftState(subject, workspace, "cwc_a")
        assert.equal(read("cwc_a"), null)
        save("cwc_b", "new A in conversation B")
      })
      // Model a tab opened after the previous snapshot was consumed. The
      // optional opener copy is one-time, never a shared session object.
      if (inheritSession) {
        for (const [key, value] of sessionA.data) sessionB.setItem(key, value)
      }
      const b = page(sessionB)
      let stale: string | null = null
      b.visit(() => {
        stale = read("cwc_a")
        assert.equal(read("cwc_b"), null)
        save("cwc_a", "new B in conversation A")
      })
      b.hide()
      const savedB = sessionB.getItem(snapshot)
      assert.match(savedB ?? "", /new B in conversation A/)
      a.visit(() => {
        assert.equal(read("cwc_a"), null)
        assert.equal(read("cwc_b"), "new A in conversation B")
      })
      a.hide()
      assert.equal(sessionB.getItem(snapshot), savedB)
      assert.doesNotMatch(sessionA.getItem(snapshot) ?? "", /old A|new B in conversation A/)
      page(sessionA).visit(() => {
        assert.equal(read("cwc_a"), null)
        assert.equal(read("cwc_b"), "new A in conversation B")
      })
      page(sessionB).visit(() => {
        assert.equal(read("cwc_a"), "new B in conversation A")
        assert.equal(read("cwc_b"), null)
      })
      assert.equal(localStorage.length, 0)
      assert.equal(stale, null, "a consumed snapshot must not reappear in a newly opened tab")
    } finally {
      if (previousMemory) Object.defineProperty(globalThis, cell, previousMemory)
      else Reflect.deleteProperty(globalThis, cell)
      if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
      else Reflect.deleteProperty(globalThis, "window")
    }
  })
}
