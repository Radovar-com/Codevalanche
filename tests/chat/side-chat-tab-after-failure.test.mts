import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import * as React from "react"
import { loadCodevalancheLocaleBundle } from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"
import {
  CODEVALANCHE_STUDIO_SIDE_CHAT_TABS_EMPTY as EMPTY,
  addCodevalancheStudioSideChatTab,
  writeCodevalancheStudioSideChatTabs,
} from "../../app/studio/_components/codevalancheStudioSideChatTabs.ts"
import { createHookHost, loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"

await loadCodevalancheLocaleBundle("en")

const settle = async () => { for (let index = 0; index < 6; index += 1) await new Promise<void>((resolve) => setImmediate(resolve)) }

/** Two side chat tabs, A and B; the route refuses what `refuse` names, as the engine does (conversation_http.rs `failure`). */
function harness(t: TestContext, refuse: { readA?: boolean; create?: boolean }) {
  const values = new Map<string, string>()
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) }, removeItem: (key: string) => { values.delete(key) } }
  writeCodevalancheStudioSideChatTabs("w1", addCodevalancheStudioSideChatTab(addCodevalancheStudioSideChatTab(EMPTY, "c1", "side-a"), "c1", "side-b"), storage as Storage)
  const previousWindow = (globalThis as { window?: unknown }).window
  const previousFetch = globalThis.fetch
  ;(globalThis as { window?: unknown }).window = { localStorage: storage, addEventListener: () => {}, removeEventListener: () => {} }
  const creates: string[] = []
  ;(globalThis as { fetch: unknown }).fetch = async (url: unknown, init?: RequestInit) => {
    if (init?.method === "POST") {
      creates.push(String(url))
      return refuse.create ? Response.json({ ok: false, error: "disk_busy" }, { status: 503 }) : Response.json({ ok: true, conversation: { id: "side-c" } })
    }
    const id = /side-[abc]/u.exec(String(url))![0]
    if (id === "side-a" && refuse.readA) return Response.json({ ok: false, error: "disk_busy" }, { status: 503 })
    return Response.json({ ok: true, report: { conversationId: id, entries: [], entryTotal: 0 }, agentLoopHistory: [] })
  }
  const host = createHookHost()
  t.after(() => {
    host.dispose()
    ;(globalThis as { window?: unknown }).window = previousWindow
    ;(globalThis as { fetch: unknown }).fetch = previousFetch
  })
  const module = loadWholeModule("app/studio/_components/containers/useCodevalancheStudioSideChat.ts", { react: { ...React, ...host.react } })
  let activeTabId: string | null = "side-a"
  const render = () => host.render(() => module.useCodevalancheStudioSideChat({
    workspaceId: "w1", isActive: true, activeTabId, conversationId: "c1", conversations: [{ id: "c1" }],
    onActiveTabChange: (id: string | null) => { activeTabId = id },
  }))
  const cycle = async () => { let controller = render(); for (let index = 0; index < 6; index += 1) { await settle(); controller = render() } return controller }
  return { cycle, creates }
}

test("a tab that could not be read does not keep the next tab closed", async (t) => {
  const h = harness(t, { readA: true })
  let controller = await h.cycle()
  assert.ok(controller.error)
  controller.selectTab("side-b")
  controller = await h.cycle()
  assert.equal(controller.conversationId, "side-b")
  assert.equal(controller.error, null)
})

test("after a failed +, the other tab opens, and Try again there never adds a chat", async (t) => {
  const h = harness(t, { create: true })
  let controller = await h.cycle()
  controller.addTab()
  controller = await h.cycle()
  assert.ok(controller.error)
  assert.equal(h.creates.length, 1)
  controller.selectTab("side-b")
  controller = await h.cycle()
  assert.equal(controller.conversationId, "side-b")
  controller.activate()
  controller = await h.cycle()
  assert.equal(h.creates.length, 1)
})

test("choosing the failed tab again reads it again, and its failure is still told", async (t) => {
  const h = harness(t, { readA: true })
  let controller = await h.cycle()
  controller.selectTab("side-a")
  controller = await h.cycle()
  assert.ok(controller.error)
  assert.equal(controller.isLoading, false)
})
