// Bug 9 (Maintainer, 5 Dec 2026, 1.1.78.2): he deleted the project "Catalog Web",
// refreshed, and it was back in Projects; it left only on a later read. A list
// read that started before the delete (the boot read ahead, a refresh, another
// window) answered after it and put the project back. A deleted project now
// leaves every list at once and never comes back: the window remembers it in
// storage every window shares, and the server's marker keeps it out of every
// later answer (desktop/native/rust/codevalanche-projects/tests/http_flow.rs).

import assert from "node:assert/strict"
import test from "node:test"

const storage = new Map<string, string>()
const store = { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, v), removeItem: (k: string) => void storage.delete(k) }
Object.assign(globalThis, {
  window: Object.assign(new EventTarget(), { localStorage: store, sessionStorage: store, location: { search: "" } }),
})

const { loadCodevalancheStudioBootstrap: load } = await import("../../app/studio/_components/boot/loadCodevalancheStudioBootstrap.ts")
const { announceCodevalancheStudioWorkspaceRemoved } = await import("../../app/studio/_components/codevalancheStudioProjectTabsStore.ts")

const subject = { tenantId: "tenant-a", userId: "user-a" }
const workspace = (id: string) => ({ id, name: id, slug: id, templateId: "nextjs-starter", brief: "", rootDir: `/projects/${id}` })

/** The server as it was when the read left: the project is still listed. */
function server(list: () => Promise<unknown[]>) {
  return async (url: string) => {
    const path = new URL(url, "http://localhost").pathname
    if (path === "/api/codevalanche/auth/session") return Response.json({ ok: true, session: subject })
    if (path === "/api/codevalanche/workspaces") return Response.json({ ok: true, workspaces: await list() })
    if (path === "/api/codevalanche-desktop/session-recovery") return Response.json({ ok: true, configured: false })
    return Response.json({ ok: false }, { status: 404 })
  }
}
async function listed(fetcher: ReturnType<typeof server>) {
  const result = await load({ searchParams: new URLSearchParams(""), fetcher, now: () => "2026-12-05T12:00:00.000Z" })
  assert.equal(result.kind, "ready")
  return (result as { props: { workspaces: { id: string }[] } }).props.workspaces.map((w) => w.id)
}

test("a slow list read started before the delete does not bring the project back", async () => {
  let answer!: () => void
  const held = new Promise<void>((resolve) => { answer = resolve })
  const reading = listed(server(async () => { await held; return [workspace("cws_catalog_web"), workspace("cws_live")] }))
  // The delete answers while that read is still on its way.
  announceCodevalancheStudioWorkspaceRemoved("cws_catalog_web")
  answer()
  assert.deepEqual(await reading, ["cws_live"])
})

test("after a refresh the stale answer still cannot show it", async () => {
  // A refresh loses the window's memory; what the window wrote to storage stays.
  const kept = JSON.parse(storage.get("codevalanche-studio:removed-workspaces:v1") ?? "[]")
  assert.deepEqual(kept, ["cws_catalog_web"])
  assert.deepEqual(await listed(server(async () => [workspace("cws_catalog_web"), workspace("cws_live")])), ["cws_live"])
})

test("a project deleted in another window leaves this window's list too", async () => {
  const { subscribeCodevalancheStudioRemovedWorkspaces } = await import("../../app/studio/_components/codevalancheStudioRemovedWorkspaces.ts")
  let heard = 0
  const stop = subscribeCodevalancheStudioRemovedWorkspaces(() => { heard += 1 })
  // The other window writes the shared storage; this one hears the `storage` event.
  storage.set("codevalanche-studio:removed-workspaces:v1", JSON.stringify(["cws_catalog_web", "cws_other_window"]))
  const event = Object.assign(new Event("storage"), { key: "codevalanche-studio:removed-workspaces:v1" })
  window.dispatchEvent(event)
  stop()
  assert.equal(heard, 1, "the list re-renders without it")
  assert.deepEqual(await listed(server(async () => [workspace("cws_other_window"), workspace("cws_live")])), ["cws_live"])
})
