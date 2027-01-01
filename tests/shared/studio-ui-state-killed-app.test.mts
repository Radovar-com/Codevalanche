import assert from "node:assert/strict"
import test from "node:test"

import { seedStaticStudioRendererPreferences } from "../../desktop/studio-static/components/staticStudioRendererPreferences.ts"
import { createEmptyStudioAppUiStateDocument } from "../../lib/codevalanche/studio/studioUiStateDocument.ts"
import {
  flushStudioDurableWritesBeforeQuit,
  installStudioDurableRendererPreferencesMirror,
} from "../../app/studio/_components/containers/studioDurableUiStateClient.ts"
import { createCodevalancheStudioHub } from "../../app/studio/_components/codevalancheStudioNewHub.ts"
import { writeCodevalancheStudioProjectSetup } from "../../app/studio/_components/codevalancheStudioProjectKind.ts"
import {
  readCodevalancheStudioProjectPins,
  writeCodevalancheStudioProjectPins,
} from "../../app/studio/_components/codevalancheStudioProjectPins.ts"

/**
 * The browser engine puts `localStorage` on disk seconds after a change; the
 * document is written at once. A killed app starts from the older of the two.
 */
const KINDS = "codevalanche-studio:project-kinds:v1"
const PINS = "codevalanche-studio:pinned-projects:v1"
const LISTS = [
  "codevalanche-studio:project-icons:v1", "codevalanche-studio:project-folders:v1", "codevalanche-studio:archived-projects:v1",
  "codevalanche-studio:archived-project-chats:v1", "codevalanche-studio:project-tabs:v1", "codevalanche-studio:sidebar-tab:v1",
]
const subject = { tenantId: "local-dev", userId: "local-user" }

function computer(t: test.TestContext) {
  let memory = new Map<string, string>()
  const saved: Record<string, string> = {}
  let answer = () => new Response("{}")
  let uninstall = () => {}
  const original = { window: globalThis.window, dispatchEvent: globalThis.dispatchEvent, fetch: globalThis.fetch }
  const target = new EventTarget()
  const storage = {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => void memory.set(key, value),
    removeItem: (key: string) => void memory.delete(key),
  }
  Object.assign(target, { localStorage: storage })
  globalThis.window = target as never
  globalThis.dispatchEvent = target.dispatchEvent.bind(target)
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const reply = answer()
    if (init?.method === "GET") return reply.ok
      ? Response.json({ ok: true, studioUiState: { ...createEmptyStudioAppUiStateDocument(subject), rendererPreferences: { ...saved } } }) : reply
    if (reply.ok) for (const [key, value] of Object.entries(JSON.parse(String(init?.body)).rendererPreferences as Record<string, string | null>)) {
      if (value === null) delete saved[key]
      else saved[key] = value
    }
    return reply
  }) as typeof fetch
  t.after(() => { uninstall(); Object.assign(globalThis, original) })
  return {
    storage, saved,
    refuse: (status: number | null) => { answer = () => new Response("{}", { status: status ?? 200 }) },
    boot: (beforeListening = () => {}, readable = true) => {
      const document = !readable ? null : { ...createEmptyStudioAppUiStateDocument(subject), rendererPreferences: { ...saved } }
      seedStaticStudioRendererPreferences(document, subject, storage, true)
      beforeListening()
      uninstall = installStudioDurableRendererPreferencesMirror()
    },
    onDisk: () => new Map(memory),
    // Nothing the page would do on its way out happens; the disk holds what it held at `disk`.
    kill: async (disk: Map<string, string>) => {
      const kept = { ...saved }
      uninstall()
      uninstall = () => {}
      await flushStudioDurableWritesBeforeQuit()
      for (const key of Object.keys(saved)) delete saved[key]
      Object.assign(saved, kept)
      memory = new Map(disk)
    },
  }
}
const kinds = (raw: string | null | undefined) => Object.fromEntries(Object.entries(JSON.parse(raw ?? "{}") as Record<string, { kind: string }>).map(([id, { kind }]) => [id, kind]))

test("closing New project does not leave its type in the preference debounce timer", async (t) => {
  const pc = computer(t)
  pc.boot()
  const disk = pc.onDisk()
  const made = await createCodevalancheStudioHub({
    name: "Film", goal: "", icon: null, context: { kind: "none" }, coordinator: false,
    setup: { kind: "video", tools: ["video"] },
  }, {
    subject, openCoordinator: async () => assert.fail("no coordinator"),
    fetch: async () => Response.json({ workspace: { id: "film", name: "Film" } }),
  })
  assert.equal(made.workspaceId, "film")
  // The process dies before WebView has put localStorage on disk.
  await pc.kill(disk)
  pc.boot()
  assert.deepEqual(kinds(pc.storage.getItem(KINDS)), { film: "video" })
})

test("a project made just before the app was killed keeps what it makes, and its pin", async (t) => {
  const pc = computer(t)
  pc.boot()
  writeCodevalancheStudioProjectSetup("first", { kind: "code", tools: [] })
  writeCodevalancheStudioProjectPins({ first: true })
  await flushStudioDurableWritesBeforeQuit()
  const disk = pc.onDisk()
  writeCodevalancheStudioProjectSetup("second", { kind: "video", tools: [] })
  writeCodevalancheStudioProjectPins({ ...readCodevalancheStudioProjectPins(), second: true })
  await flushStudioDurableWritesBeforeQuit()
  await pc.kill(disk)
  pc.boot()
  assert.deepEqual(kinds(pc.storage.getItem(KINDS)), { first: "code", second: "video" })
  assert.equal(pc.storage.getItem(PINS), '["first","second"]')
  // The next change publishes both.
  writeCodevalancheStudioProjectSetup("third", { kind: "game", tools: [] })
  await flushStudioDurableWritesBeforeQuit()
  assert.deepEqual(kinds(pc.saved[KINDS]), { first: "code", second: "video", third: "game" })
})

test("icons, folders, archived projects and tabs come back from what was saved", async (t) => {
  const pc = computer(t)
  for (const key of LISTS) pc.saved[key] = '{"first":"old"}'
  pc.boot()
  const disk = pc.onDisk()
  for (const key of LISTS) pc.saved[key] = '{"first":"new","second":"x"}'
  await pc.kill(disk)
  pc.boot()
  for (const key of LISTS) assert.equal(pc.storage.getItem(key), '{"first":"new","second":"x"}', key)
})

test("a change the document never took is not lost to an older saved value", async (t) => {
  const pc = computer(t)
  pc.boot()
  writeCodevalancheStudioProjectSetup("first", { kind: "code", tools: [] })
  await flushStudioDurableWritesBeforeQuit()
  pc.refuse(500)
  writeCodevalancheStudioProjectSetup("second", { kind: "video", tools: [] })
  await flushStudioDurableWritesBeforeQuit()
  pc.refuse(null)
  await pc.kill(pc.onDisk())
  // Meanwhile the document went on without it.
  pc.saved[KINDS] = JSON.stringify({ first: { kind: "code", tools: [] }, other: { kind: "game", tools: [] } })
  pc.boot()
  assert.deepEqual(kinds(pc.storage.getItem(KINDS)), { first: "code", other: "game", second: "video" })
})

test("a disk that caught a change on its way still takes the later ones from the document", async (t) => {
  const pc = computer(t)
  pc.boot()
  writeCodevalancheStudioProjectSetup("first", { kind: "code", tools: [] })
  const disk = pc.onDisk()
  writeCodevalancheStudioProjectSetup("second", { kind: "video", tools: [] })
  await flushStudioDurableWritesBeforeQuit()
  await pc.kill(disk)
  pc.boot()
  assert.deepEqual(kinds(pc.storage.getItem(KINDS)), { first: "code", second: "video" })
})

test("a change made before the page listens is sent, and the first start of this version trusts the cache", async (t) => {
  const pc = computer(t)
  pc.storage.setItem("codevalanche-studio:ui-state-owner:v1", JSON.stringify([subject.tenantId, subject.userId]))
  pc.storage.setItem(PINS, '["only-here"]')
  pc.saved[PINS] = '["older"]'
  pc.boot(() => writeCodevalancheStudioProjectSetup("early", { kind: "document", tools: [] }))
  assert.equal(pc.storage.getItem(PINS), '["only-here"]')
  await flushStudioDurableWritesBeforeQuit()
  assert.deepEqual(kinds(pc.saved[KINDS]), { early: "document" })
})

for (const status of [null, 500]) test(`what only the cache holds at the first start of this version is still there at the second (${status ?? "saved"})`, async (t) => {
  const pc = computer(t)
  pc.storage.setItem("codevalanche-studio:ui-state-owner:v1", JSON.stringify([subject.tenantId, subject.userId]))
  pc.storage.setItem(PINS, '["only-here"]')
  pc.saved[PINS] = '["older"]'
  pc.refuse(status)
  pc.boot()
  await flushStudioDurableWritesBeforeQuit()
  assert.equal(pc.saved[PINS], status ? '["older"]' : '["only-here"]')
  await pc.kill(pc.onDisk())
  pc.boot()
  assert.ok(readCodevalancheStudioProjectPins()["only-here"])
})

/** What a build before 1.1.91 left: lists, and no word about whose they are. */
for (const readable of [true, false]) for (const status of [null, 500]) {
  test(`an update from a build without an owner keeps what only the cache holds (${readable ? "read" : "unread"}, ${status ?? "saved"})`, async (t) => {
    const pc = computer(t)
    pc.storage.setItem(PINS, '["only-here"]')
    pc.saved[PINS] = '["older"]'
    pc.refuse(status)
    pc.boot(undefined, readable)
    await flushStudioDurableWritesBeforeQuit()
    await pc.kill(pc.onDisk())
    pc.refuse(null)
    pc.boot()
    assert.ok(readCodevalancheStudioProjectPins()["only-here"])
  })
}

const pin = (id: string) => writeCodevalancheStudioProjectPins({ ...readCodevalancheStudioProjectPins(), [id]: true })

test("a pin made while the document could not be read is still there at the next start", async (t) => {
  const pc = computer(t)
  pc.boot()
  pin("first")
  await flushStudioDurableWritesBeforeQuit()
  await pc.kill(pc.onDisk())
  pc.refuse(500)
  pc.boot(undefined, false)
  pin("second")
  await flushStudioDurableWritesBeforeQuit()
  await pc.kill(pc.onDisk())
  pc.refuse(null)
  pc.boot()
  assert.deepEqual(readCodevalancheStudioProjectPins(), { first: true, second: true })
})

test("a change after a late read that the document did not take is kept, an unpin too", async (t) => {
  for (const empty of [true, false]) {
    const pc = computer(t)
    if (!empty) pc.boot()
    pc.saved[PINS] = '["first","gone"]'
    if (!empty) await pc.kill(pc.onDisk())
    pc.boot(undefined, false)
    // Before the page closes it asks again, and this time it is answered.
    await flushStudioDurableWritesBeforeQuit()
    assert.deepEqual(readCodevalancheStudioProjectPins(), { first: true, gone: true })
    pc.refuse(500)
    writeCodevalancheStudioProjectPins({ first: true, second: true })
    await flushStudioDurableWritesBeforeQuit()
    await pc.kill(pc.onDisk())
    pc.refuse(null)
    pc.boot()
    assert.deepEqual(readCodevalancheStudioProjectPins(), { first: true, second: true }, String(empty))
  }
})
