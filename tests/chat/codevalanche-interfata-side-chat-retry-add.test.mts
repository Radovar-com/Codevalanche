import "../_helpers/declareTestRuntime.mts"
/**
 * Audit interfață, Chat lateral > „+” (tab nou) > eroare > „Încearcă din nou”:
 * când crearea unui tab nou eșua, panoul arăta eroarea cu „Încearcă din nou”,
 * dar butonul doar recitea tabul vechi și ascundea eroarea. Tabul cerut nu se
 * mai crea niciodată, iar omul credea că a reușit. Acum „Încearcă din nou”
 * reîncearcă exact ce a eșuat: crearea tabului nou.
 */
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
const report = (id: string) => Response.json({ ok: true, report: { conversationId: id, entries: [] }, agentLoopHistory: [] })

function harness(t: TestContext, failingCreates: number, faults: { stallFirstRead?: boolean; stallFirstCreateBody?: boolean } = {}) {
  const values = new Map<string, string>()
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) },
  }
  writeCodevalancheStudioSideChatTabs("w1", addCodevalancheStudioSideChatTab(EMPTY, "c1", "side-a"), storage as Storage)
  const previousWindow = (globalThis as { window?: unknown }).window
  const previousFetch = globalThis.fetch
  ;(globalThis as { window?: unknown }).window = { localStorage: storage, addEventListener: () => {}, removeEventListener: () => {} }
  const creates: string[] = []
  const reads: string[] = []
  let failures = failingCreates
  ;(globalThis as { fetch: unknown }).fetch = async (url: unknown, init?: RequestInit) => {
    if (init?.method === "POST") {
      creates.push(String(url))
      if (faults.stallFirstCreateBody && creates.length === 1) {
        const signal = init.signal
        return new Response(new ReadableStream({
          start(controller) {
            signal?.addEventListener("abort", () => controller.error(signal.reason), { once: true })
          },
        }), { headers: { "content-type": "application/json" } })
      }
      if (failures > 0) { failures -= 1; return Response.json({ ok: false, error: "disk_busy" }, { status: 503 }) }
      return Response.json({ ok: true, conversation: { id: "side-b" } })
    }
    reads.push(String(url))
    if (faults.stallFirstRead && reads.length === 1) {
      const signal = init?.signal
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true })
      })
    }
    return report(String(url).includes("side-b") ? "side-b" : "side-a")
  }
  const host = createHookHost()
  // The hook's cleanups read window: dispose them before window goes back.
  t.after(() => {
    host.dispose()
    ;(globalThis as { window?: unknown }).window = previousWindow
    ;(globalThis as { fetch: unknown }).fetch = previousFetch
  })
  const module = loadWholeModule("app/studio/_components/containers/useCodevalancheStudioSideChat.ts", {
    react: { ...React, ...host.react },
  })
  const selected: Array<string | null> = []
  let activeTabId: string | null = "side-a"
  const render = () => host.render(() => module.useCodevalancheStudioSideChat({
    workspaceId: "w1", isActive: true, activeTabId, conversationId: "c1", conversations: [{ id: "c1" }],
    onActiveTabChange: (id: string | null) => { selected.push(id); activeTabId = id },
  }))
  const cycle = async () => { let controller = render(); for (let index = 0; index < 6; index += 1) { await settle(); controller = render() } return controller }
  return { cycle, creates, reads, selected }
}

test("„Încearcă din nou” după un „+” eșuat creează tabul cerut", async (t) => {
  const h = harness(t, 1)
  let controller = await h.cycle()
  assert.equal(controller.conversationId, "side-a", "tabul existent e pe ecran")
  controller.addTab()
  controller = await h.cycle()
  assert.equal(h.creates.length, 1)
  assert.ok(controller.error, "eroarea se vede")
  controller.activate()
  controller = await h.cycle()
  assert.equal(h.creates.length, 2, "„Încearcă din nou” reîncearcă crearea, nu doar recitește tabul vechi")
  assert.deepEqual(h.selected.at(-1), "side-b", "tabul nou ajunge pe ecran")
  assert.equal(controller.error, null)
})

test("o eroare la citirea tabului se reîncearcă tot prin recitire, ca înainte", async (t) => {
  const h = harness(t, 0)
  let controller = await h.cycle()
  controller.activate()
  controller = await h.cycle()
  assert.equal(h.creates.length, 0, "fără eșec la creare, „Încearcă din nou” nu creează nimic")
  assert.equal(controller.conversationId, "side-a")
})

test("o citire fără răspuns eliberează panoul și Reîncearcă recitește același tab", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const h = harness(t, 0, { stallFirstRead: true })
  let controller = await h.cycle()
  assert.deepEqual(h.reads, ["/api/codevalanche/workspaces/w1/conversations/side-a/report"])
  assert.equal(controller.isLoading, true)

  t.mock.timers.tick(60_000)
  controller = await h.cycle()
  assert.equal(controller.isLoading, false)
  assert.equal(controller.error, "Codevalanche was too busy to answer in time. Wait a moment, then try again.")

  controller.activate()
  controller = await h.cycle()
  assert.deepEqual(h.reads, Array(2).fill("/api/codevalanche/workspaces/w1/conversations/side-a/report"))
  assert.equal(h.creates.length, 0)
  assert.equal(controller.conversationId, "side-a")
  assert.equal(controller.error, null)
})

test("un răspuns de creare blocat eliberează panoul și reîncearcă numai la cerere", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const h = harness(t, 0, { stallFirstCreateBody: true })
  let controller = await h.cycle()
  controller.addTab()
  controller = await h.cycle()
  assert.equal(controller.isLoading, true)
  assert.deepEqual(h.creates, ["/api/codevalanche/workspaces/w1/conversations/c1/fork"])

  t.mock.timers.tick(300_000)
  controller = await h.cycle()
  assert.equal(controller.isLoading, false)
  assert.equal(controller.error, "Codevalanche was too busy to answer in time. Wait a moment, then try again.")
  assert.equal(h.creates.length, 1)
  assert.ok(!h.selected.includes("side-b"))

  controller.activate()
  controller = await h.cycle()
  assert.deepEqual(h.creates, Array(2).fill("/api/codevalanche/workspaces/w1/conversations/c1/fork"))
  assert.equal(h.selected.at(-1), "side-b")
  assert.equal(controller.error, null)
})
