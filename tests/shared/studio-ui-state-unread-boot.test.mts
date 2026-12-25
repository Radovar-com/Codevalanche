import assert from "node:assert/strict"
import test from "node:test"

import { readStaticStudioRendererPreferences, seedStaticStudioRendererPreferences } from "../../desktop/studio-static/components/staticStudioRendererPreferences.ts"
import { createEmptyStudioAppUiStateDocument } from "../../lib/codevalanche/studio/studioUiStateDocument.ts"
import {
  flushStudioDurableWritesBeforeQuit,
  installStudioDurableRendererPreferencesMirror,
} from "../../app/studio/_components/containers/studioDurableUiStateClient.ts"
import {
  readCodevalancheStudioProjectPins,
  writeCodevalancheStudioProjectPins,
} from "../../app/studio/_components/codevalancheStudioProjectPins.ts"
import {
  CODEVALANCHE_STUDIO_PANE_LAYOUT_CONVERSATIONS_MAX,
  readCodevalancheStudioPaneLayout,
  writeCodevalancheStudioPaneLayout,
} from "../../app/studio/_components/codevalancheStudioPaneLayoutStorage.ts"
import {
  createEmptyCodevalanchePaneLayout,
  openCodevalanchePane,
  setCodevalanchePaneActiveTab,
} from "../../app/studio/_components/codevalancheStudioPaneLayout.ts"
import { listCodevalancheStudioPaneKinds } from "../../app/studio/_components/codevalancheStudioPaneRegistry.ts"

const PINS = "codevalanche-studio:pinned-projects:v1"
const guest = { tenantId: "local-dev", userId: "local-user" }

/** One `localStorage`, and a saved document that takes the page's changes as the desktop's route does. */
function installation(t: test.TestContext, saved: Record<string, string>) {
  const memory = new Map<string, string>()
  const original = { window: globalThis.window, dispatchEvent: globalThis.dispatchEvent, fetch: globalThis.fetch }
  const target = new EventTarget()
  const storage = {
    get length() { return memory.size },
    key: (index: number) => [...memory.keys()][index] ?? null,
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => void memory.set(key, value),
    removeItem: (key: string) => void memory.delete(key),
  }
  Object.assign(target, { localStorage: storage })
  globalThis.window = target as never
  globalThis.dispatchEvent = target.dispatchEvent.bind(target)
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    for (const [key, value] of Object.entries(JSON.parse(String(init?.body)).rendererPreferences as Record<string, string | null>)) {
      if (value === null) delete saved[key]
      else saved[key] = value
    }
    return new Response("{}")
  }) as typeof fetch
  const uninstall = installStudioDurableRendererPreferencesMirror()
  t.after(() => { uninstall(); Object.assign(globalThis, original) })
  const document = (subject: typeof guest) => ({ ...createEmptyStudioAppUiStateDocument(subject), rendererPreferences: { ...saved } })
  return { storage, saved, document }
}

test("one identity with an empty cache and an unread document: pinning a project keeps the saved pins", async (t) => {
  const { storage, saved, document } = installation(t, { [PINS]: '["a","b","c"]' })
  seedStaticStudioRendererPreferences(null, guest, storage, true)
  writeCodevalancheStudioProjectPins({ ...readCodevalancheStudioProjectPins(), d: true })
  await flushStudioDurableWritesBeforeQuit()
  assert.equal(saved[PINS], '["a","b","c"]')
  // The next start reads the document: its pins are back, and changes are saved again.
  seedStaticStudioRendererPreferences(document(guest), guest, storage, true)
  writeCodevalancheStudioProjectPins({ ...readCodevalancheStudioProjectPins(), d: true })
  await flushStudioDurableWritesBeforeQuit()
  assert.equal(saved[PINS], '["a","b","c","d"]')
})

test("opening a pane in an unread start after an identity change forgets no saved panes", async (t) => {
  const { storage, saved } = installation(t, {})
  const account = { tenantId: "acct-1", userId: "user-1" }
  const kind = listCodevalancheStudioPaneKinds()[0]!
  const open = openCodevalanchePane(createEmptyCodevalanchePaneLayout<typeof kind>(), kind, null)
  const layout = (tab: string) => setCodevalanchePaneActiveTab(open, kind, tab)
  const scope = (index: number) => ({ workspaceId: "project", conversationId: `conversation-${index}` })
  // What a build that kept no owner left: the bound reached, and the first conversation stored is the one arranged last.
  for (let index = 0; index < CODEVALANCHE_STUDIO_PANE_LAYOUT_CONVERSATIONS_MAX; index += 1) writeCodevalancheStudioPaneLayout(scope(index), layout("old"))
  writeCodevalancheStudioPaneLayout(scope(0), layout("latest"))
  await flushStudioDurableWritesBeforeQuit()
  const before = Object.keys(saved)

  // Two identities, so the unread start empties the rows, the index among them.
  seedStaticStudioRendererPreferences(null, account, storage, false)
  writeCodevalancheStudioPaneLayout({ workspaceId: "project", conversationId: "new" }, layout("new"))
  await flushStudioDurableWritesBeforeQuit()
  assert.deepEqual(before.filter((key) => !(key in saved)), [])
  assert.deepEqual(readCodevalancheStudioPaneLayout(scope(0)).activeTabs, { [kind]: "latest" })
})

/** The desktop's route, which answers the first `failures` reads with `failure`. */
function route(document: unknown, failures: number, failure: () => Response | Promise<Response>) {
  let reads = 0
  const read = (async () => {
    reads += 1
    return reads <= failures ? failure() : Response.json({ ok: true, studioUiState: document })
  }) as typeof fetch
  return { read, reads: () => reads }
}
const busy = () => new Response("{}", { status: 503 })

test("one refused read at start is asked again, and what is arranged in that start is saved", async (t) => {
  for (const failure of [busy, () => Promise.reject(new TypeError("Failed to fetch"))]) {
    const { storage, saved, document } = installation(t, { [PINS]: '["a"]' })
    const { read } = route(document(guest), 1, failure)
    const value = await readStaticStudioRendererPreferences({ signal: new AbortController().signal, fetch: read })
    seedStaticStudioRendererPreferences(value, guest, storage, false)
    writeCodevalancheStudioProjectPins({ ...readCodevalancheStudioProjectPins(), b: true })
    await flushStudioDurableWritesBeforeQuit()
    assert.equal(saved[PINS], '["a","b"]')
  }
})

test("the start's read is asked again once only, never past its limit, and never after a refusal that will not change", async () => {
  const signal = new AbortController().signal
  const down = route({}, 9, busy)
  assert.equal(await readStaticStudioRendererPreferences({ signal, fetch: down.read }), null)
  assert.equal(down.reads(), 2)
  const late = route({}, 9, busy)
  const started = performance.now()
  assert.equal(await readStaticStudioRendererPreferences({ signal, fetch: late.read, deadlineMs: 20 }), null)
  assert.ok(performance.now() - started < 200)
  const signedOut = route({}, 9, () => new Response("{}", { status: 401 }))
  assert.equal(await readStaticStudioRendererPreferences({ signal, fetch: signedOut.read }), null)
  assert.equal(signedOut.reads(), 1)
})
