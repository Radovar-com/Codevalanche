import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"

function actions() {
  return loadWholeModule("app/studio/_components/codevalancheStudioSidebarProjectActions.ts", {
    "next/navigation": {},
    "./codevalancheStudioProjectTabsStore.ts": {},
    "./codevalancheStudioFileExternalActions": {},
    "./codevalancheStudioProjectPins.ts": {},
  }).createCodevalancheStudioSidebarProjectActions
}

const row = (id: string) => ({
  id, lastActivityId: "run-" + id, lastActivityOrder: "2026-10-29T12:00:00.000Z|0|run-" + id, readAt: null,
})

test("project read marks only the activity observed on the initial list, with two workers", async t => {
  const conversations = [row("first"), row("second"), row("third"), { ...row("fourth"), readAt: "read" }]
  const current = new Map(conversations.map(r => [r.id, { ...r }]))
  const errors: string[] = []
  const sent: { id: string; body: unknown }[] = []
  let listed = 0, refreshed = 0, active = 0, peak = 0
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (init?.method !== "PATCH") {
      assert.equal(url, "/api/codevalanche/workspaces/demo/conversations?archived=include")
      listed++
      return Response.json({ conversations })
    }
    const id = url.split("/").at(-1)!
    const body = JSON.parse(String(init.body))
    sent.push({ id, body })
    peak = Math.max(peak, ++active)
    if (sent.length === 1) {
      // The same run finishes before the third PATCH. The fourth chat was
      // already read at list time, then receives an entirely different run.
      current.get("third")!.lastActivityOrder = "2026-10-29T12:00:01.000Z|1|run-third"
      current.set("fourth", { ...row("fresh"), id: "fourth" })
    }
    await new Promise(resolve => setImmediate(resolve))
    active--
    const now = current.get(id)!
    if (!body.readActivity || (body.readActivity.id === now.lastActivityId && body.readActivity.order === now.lastActivityOrder)) {
      now.readAt = "read"
    }
    return Response.json({ ok: true, conversation: now })
  })
  await actions()({
    router: { refresh: () => { refreshed++ } },
    setProjectActionError: (message: string | null) => { if (message) errors.push(message) },
  }).handleMarkProjectChatsRead("demo")
  assert.equal(listed, 1)
  assert.deepEqual(errors, [])
  assert.equal(refreshed, 1)
  assert.equal(peak, 2)
  assert.deepEqual([...current.values()].map(item => item.readAt), ["read", "read", null, null])
  assert.deepEqual(sent, conversations.slice(0, 3).map(item => ({
    id: item.id, body: { read: true, readActivity: { id: item.lastActivityId, order: item.lastActivityOrder } },
  })))
})

test("an incomplete activity alone leaves the list open and reports the failure", async t => {
  const errors: string[] = []
  let writes = 0
  let refreshes = 0
  t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
    if (init?.method === "PATCH") writes++
    return Response.json({ conversations: [{ ...row("missing-order"), lastActivityOrder: undefined }] })
  })
  await actions()({
    router: { refresh: () => { refreshes++ } },
    setProjectActionError: (message: string | null) => { if (message) errors.push(message) },
  }).handleMarkProjectChatsRead("demo")
  assert.equal(writes, 0)
  assert.equal(refreshes, 0)
  assert.equal(errors.length, 1)
})

test("a missing activity order cannot become an unguarded write; other mutations still settle", async t => {
  const errors: string[] = [], sent: string[] = []
  const conversations = [row("refused"), { ...row("incomplete"), lastActivityOrder: undefined }, row("valid")]
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (init?.method !== "PATCH") return Response.json({ conversations })
    const id = url.split("/").at(-1)!
    sent.push(id)
    return Response.json({ ok: id === "valid" }, { status: id === "valid" ? 200 : 409 })
  })
  await actions()({
    router: { refresh: () => assert.fail("a rejected action must report failure") },
    setProjectActionError: (message: string | null) => { if (message) errors.push(message) },
  }).handleMarkProjectChatsRead("demo")
  assert.deepEqual(sent.sort(), ["refused", "valid"])
  assert.equal(errors.length, 1)
})
