// 14 Nov 2026 (1.1.69.1, "Test 1167"): a project deleted while its tab stayed
// open. A new conversation there showed "Could not create conversation (500)".
// The native route now answers 404 `workspace_not_found` (tests/chat/fn4-conversation-http.rs);
// the reader gets the sentence, and a deleted project's tab never comes back in this window.

import assert from "node:assert/strict"
import test from "node:test"

import { createCodevalancheStudioRequestError, describeCodevalancheStudioRequestFailure } from "../../app/studio/_components/codevalancheStudioFailureMessage.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN as enStudio } from "../../lib/localization/bundles/enStudio.ts"

const translate = ((key: string, values?: Record<string, unknown>) => {
  const text = (enStudio as Record<string, string>)[key] ?? key
  return text.replace(/\{(\w+)\}/gu, (_, name: string) => String(values?.[name] ?? ""))
}) as Parameters<typeof describeCodevalancheStudioRequestFailure>[2]

// What `Response::from_error` sends for a project that is gone.
const nativeGone = { ok: false, error: "Workspace not found.", errorCode: "workspace_not_found" }

test("a native 'project not found' reads as the sentence, never as a status number", () => {
  const fallback = translate!("studio.conversation.createFailedStatus", { status: 404 })
  const failure = describeCodevalancheStudioRequestFailure(nativeGone, fallback, translate)
  assert.equal(failure.sentence, enStudio["studio.conversation.projectGone"])
  assert.equal(failure.code, "workspace_not_found")
  const error = createCodevalancheStudioRequestError(nativeGone, fallback, translate)
  assert.equal(error.message, enStudio["studio.conversation.projectGone"])
  assert.doesNotMatch(error.message, /\(\d{3}\)|workspace_not_found/u)
  // A `code` field still wins, and an unknown code keeps the caller's sentence.
  assert.equal(describeCodevalancheStudioRequestFailure({ code: "git_not_installed", errorCode: "workspace_not_found" }, fallback, translate).code, "git_not_installed")
  assert.equal(describeCodevalancheStudioRequestFailure({ error: "boom", errorCode: "something_else" }, fallback, translate).sentence, fallback)
})

test("a project deleted in this window never gets a tab back, whatever writes next", async () => {
  const storage = new Map<string, string>()
  const store = { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, v), removeItem: (k: string) => void storage.delete(k) }
  const target = new EventTarget()
  Object.assign(globalThis, {
    window: Object.assign(target, { localStorage: store, sessionStorage: store, location: { search: "" } }),
    CustomEvent: globalThis.CustomEvent,
  })
  const tabs = await import("../../app/studio/_components/codevalancheStudioProjectTabsStore.ts")
  const model = await import("../../app/studio/_components/codevalancheStudioProjectTabsModel.ts")
  tabs.updateCodevalancheStudioProjectTabs((s) => model.openCodevalancheStudioProjectTab(model.openCodevalancheStudioProjectTab(s,
    { workspaceId: "keep", name: "Keep" }), { workspaceId: "gone", name: "Test 1167", conversationId: "draft-new" }))
  assert.deepEqual(tabs.readCodevalancheStudioProjectTabs().tabs.map((t) => t.workspaceId), ["keep", "gone"])
  tabs.announceCodevalancheStudioWorkspaceRemoved("gone")
  assert.deepEqual(tabs.readCodevalancheStudioProjectTabs().tabs.map((t) => t.workspaceId), ["keep"])
  // The selection still on the old project list re-opens its tab: it stays closed.
  tabs.updateCodevalancheStudioProjectTabs((s) => model.openCodevalancheStudioProjectTab(s, { workspaceId: "gone", name: "Test 1167", conversationId: "draft-new" }))
  assert.deepEqual(tabs.readCodevalancheStudioProjectTabs().tabs.map((t) => t.workspaceId), ["keep"])
  assert.equal(tabs.readCodevalancheStudioProjectTabs().home?.workspaceId === "gone", false)
  // Other projects still open normally.
  tabs.updateCodevalancheStudioProjectTabs((s) => model.openCodevalancheStudioProjectTab(s, { workspaceId: "other", name: "Other" }))
  assert.deepEqual(tabs.readCodevalancheStudioProjectTabs().tabs.map((t) => t.workspaceId), ["keep", "other"])
})
