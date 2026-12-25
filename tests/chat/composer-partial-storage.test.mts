import assert from "node:assert/strict"
import test from "node:test"
import {
  buildStudioChatComposerDraft, forgetDeletedConversationComposerDrafts,
  getQueuedPromptsStorageKey, readStoredComposerDraftState, writeStoredComposerDraftState,
} from "../../app/studio/_components/containers/studioComposerDraftStorage.ts"
import { resolveComposerDraftWebStorage } from "../../app/studio/_components/containers/studioComposerRunDraftStorage.ts"
import { COMPOSER_DRAFT_RELOAD_SNAPSHOT_KEY } from "../_helpers/composerReloadSnapshotKey.mts"

test("denied local storage cannot hide the session snapshot or prevent an in-memory edit and delete", () => {
  const old = Object.getOwnPropertyDescriptor(globalThis, "window")
  const data = new Map([[COMPOSER_DRAFT_RELOAD_SNAPSHOT_KEY, JSON.stringify([["saved", "private-reload"]])]])
  const sessionStorage = {
    get length() { return data.size },
    key(index: number) { return [...data.keys()][index] ?? null },
    getItem(key: string) { return data.get(key) ?? null },
    removeItem(key: string) {
      if (key === COMPOSER_DRAFT_RELOAD_SNAPSHOT_KEY) throw new Error("private-remove")
      data.delete(key)
    },
    setItem(key: string, value: string) { data.set(key, value) },
  }
  let notifications = 0
  const host = {
    sessionStorage,
    get localStorage(): Storage { throw new Error("private-local") },
    dispatchEvent() { notifications++; throw new Error("private-notify") },
  }
  Object.defineProperty(globalThis, "window", { value: host, configurable: true })
  try {
    assert.equal(resolveComposerDraftWebStorage()?.getItem("saved"), "private-reload")
    const subject = { tenantId: "local-dev", userId: "owner" }
    const draft = buildStudioChatComposerDraft({
      body: "private-body", attachments: [], attachmentBatchId: "b", workspaceRevision: "",
      modelId: "", reasoningEffort: null, mode: "chat",
    })
    writeStoredComposerDraftState(subject, "cws_a", "cwc_a", draft)
    assert.equal(notifications, 1)
    assert.equal(readStoredComposerDraftState(subject, "cws_a", "cwc_a", "")?.body, draft.body)
    const queueKey = getQueuedPromptsStorageKey("cws_a", "cwc_a")
    data.set(queueKey, "private-queued")
    assert.equal(forgetDeletedConversationComposerDrafts("cws_a", "cwc_a"), 2)
    assert.equal(data.has(queueKey), false)
    writeStoredComposerDraftState(subject, "cws_a", "cwc_a", draft)
    assert.equal(readStoredComposerDraftState(subject, "cws_a", "cwc_a", ""), null)
    assert.equal(notifications, 1)
    for (const op of ["draft.purge", "draft.notify", "draft.clear"]) {
      assert.equal(performance.getEntriesByName("codevalanche.fallback." + op).length, 1)
    }
    assert.equal(performance.getEntriesByName("codevalanche.fallback.draft.write").length, 0)
    assert.doesNotMatch(JSON.stringify(performance.getEntriesByType("mark")), /private-|cws_a/)
  } finally {
    if (old) Object.defineProperty(globalThis, "window", old)
    else Reflect.deleteProperty(globalThis, "window")
  }
})
