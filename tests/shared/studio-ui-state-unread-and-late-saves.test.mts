/**
 * Astra's audit 6 (23 Dec 2026), points 3 and 4.
 *
 * 3: one GET that failed at the start left the project lists empty on screen,
 * and the next pin, archive or panel move was saved WHOLE over the list the
 * account already had: every other project's row was gone.
 * 4: a page that closed sent its last change without waiting for the one on
 * its way, and the older one could arrive last and stay.
 */
import assert from "node:assert/strict"
import test from "node:test"

import { seedStaticStudioRendererPreferences } from "../../desktop/studio-static/components/staticStudioRendererPreferences.ts"
import { createEmptyStudioAppUiStateDocument } from "../../lib/codevalanche/studio/studioUiStateDocument.ts"
import { announceCodevalancheDurableRendererPreference } from "../../lib/ui/codevalancheDurableRendererPreferenceEvents.ts"
import {
  flushStudioDurableWritesBeforeQuit,
  installStudioDurableRendererPreferencesMirror,
  saveStudioAppSidebarCollapsed,
  saveStudioAppSidebarOrganizerState,
} from "../../app/studio/_components/containers/studioDurableUiStateClient.ts"
import {
  readCodevalancheStudioProjectPins,
  writeCodevalancheStudioProjectPins,
} from "../../app/studio/_components/codevalancheStudioProjectPins.ts"
import {
  readCodevalancheStudioArchivedProjects,
  writeCodevalancheStudioProjectArchived,
} from "../../app/studio/_components/project-settings/codevalancheStudioArchivedProjects.ts"
import { writeCodevalancheStudioArchivedProjectChats } from "../../app/studio/_components/project-settings/codevalancheStudioArchivedProjectChats.ts"
import { loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"

/** The panel's own store, outside a component. */
const { useCodevalancheStudioTeamPlace } = loadWholeModule("app/studio/_components/codevalancheStudioTeamPlace.ts", {
  react: { useCallback: (call: unknown) => call, useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read() },
})
const movePanel = (workspaceId: string) => useCodevalancheStudioTeamPlace(workspaceId)[1]({ destination: "results" })

const PINS = "codevalanche-studio:pinned-projects:v1"
const ARCHIVED = "codevalanche-studio:archived-projects:v1"
const CHATS = "codevalanche-studio:archived-project-chats:v1"
const PANEL = "codevalanche-studio:project-panel:v1"
const THEME = "theme"
const account = { tenantId: "acct-1", userId: "user-1" }
const other = { tenantId: "acct-2", userId: "user-2" }

type Save = { rendererPreferences?: Record<string, string | null>; sidebarOrganizerState?: string; sidebarCollapsed?: boolean
  writeOrder?: { writer: string; revisions: Record<string, number> } }

/** The engine's document of one account, as `studio_app_ui_state.rs` keeps it. */
function engine(subject: typeof account, rendererPreferences: Record<string, string>) {
  const document = { ...createEmptyStudioAppUiStateDocument(subject), rendererPreferences: { ...rendererPreferences } as Record<string, string> }
  const applied = new Map<string, { writer: string; revision: number }>()
  const newer = (name: string, order: Save["writeOrder"]) => {
    const revision = order?.revisions[name]
    if (!order || revision === undefined) return true
    const last = applied.get(name)
    if (last?.writer === order.writer && last.revision > revision) return false
    applied.set(name, { writer: order.writer, revision })
    return true
  }
  return {
    document,
    apply(save: Save) {
      for (const [key, value] of Object.entries(save.rendererPreferences ?? {})) {
        if (!newer(key, save.writeOrder)) continue
        if (value === null) delete document.rendererPreferences[key]
        else document.rendererPreferences[key] = value
      }
      if (save.sidebarOrganizerState !== undefined && newer("sidebarOrganizerState", save.writeOrder)) document.sidebarOrganizerState = save.sidebarOrganizerState
      if (save.sidebarCollapsed !== undefined && newer("sidebarCollapsed", save.writeOrder)) document.sidebarCollapsed = save.sidebarCollapsed
    },
  }
}

/** One installation: its `localStorage`, and a route that can refuse to read. */
function installation(t: test.TestContext, server: ReturnType<typeof engine>) {
  const memory = new Map<string, string>()
  const state = { readable: false, server, sent: [] as Save[], hold: null as null | ((save: Save, init: RequestInit) => Promise<void> | undefined) }
  const original = { window: globalThis.window, dispatchEvent: globalThis.dispatchEvent, fetch: globalThis.fetch }
  const target = new EventTarget()
  Object.assign(target, { localStorage: {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => void memory.set(key, value),
    removeItem: (key: string) => void memory.delete(key),
  } })
  globalThis.window = target as never
  globalThis.dispatchEvent = target.dispatchEvent.bind(target)
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    if ((init?.method ?? "GET") === "GET") {
      return state.readable ? Response.json({ ok: true, studioUiState: state.server.document }) : new Response("{}", { status: 503 })
    }
    const save = JSON.parse(String(init?.body)) as Save
    state.sent.push(save)
    await state.hold?.(save, init!)
    state.server.apply(save)
    return Response.json({ ok: true, studioUiState: state.server.document })
  }) as typeof fetch
  let uninstall = () => {}
  /** A start of the app: what the gate read, then the Studio's mirror. */
  const start = (subject = account, sole = true) => {
    uninstall()
    seedStaticStudioRendererPreferences(state.readable ? structuredClone(state.server.document) : null, subject, target.localStorage as never, sole)
    uninstall = installStudioDurableRendererPreferencesMirror()
  }
  t.after(() => { uninstall(); Object.assign(globalThis, original) })
  return { state, start, memory, close: () => uninstall() }
}

const saved = {
  [PINS]: '["A","gone"]',
  [ARCHIVED]: '{"A":1000,"back":2000}',
  [CHATS]: '{"A":["a-1"],"back":["b-1"]}',
  [PANEL]: '[["A",{"destination":"context","scope":"project","state":"all","model":null,"top":0,"row":null}]]',
}
const rows = (server: ReturnType<typeof engine>, key: string) => JSON.parse(server.document.rendererPreferences[key]!)

function changeProjects() {
  writeCodevalancheStudioProjectPins({ ...readCodevalancheStudioProjectPins(), B: true })
  writeCodevalancheStudioProjectPins({ ...readCodevalancheStudioProjectPins(), gone: true })
  const { gone: _unpinned, ...pins } = readCodevalancheStudioProjectPins()
  writeCodevalancheStudioProjectPins(pins)
  writeCodevalancheStudioProjectArchived("B", true, undefined, 3000)
  writeCodevalancheStudioProjectArchived("back", true, undefined, 3000)
  writeCodevalancheStudioProjectArchived("back", false)
  writeCodevalancheStudioArchivedProjectChats("B", ["b-9"])
  writeCodevalancheStudioArchivedProjectChats("back", ["b-1"])
  writeCodevalancheStudioArchivedProjectChats("back", null)
  movePanel("B")
}

function assertMerged(server: ReturnType<typeof engine>) {
  assert.deepEqual(rows(server, PINS), ["A", "B"])
  assert.deepEqual(rows(server, ARCHIVED), { A: 1000, B: 3000 })
  assert.deepEqual(rows(server, CHATS), { A: ["a-1"], B: ["b-9"] })
  assert.deepEqual(rows(server, PANEL).map(([id]: [string]) => id), ["A", "B"])
}

for (const sole of [true, false]) {
  test(`a start that could not read keeps every saved row, and the changes wait for the read (sole identity: ${sole})`, async (t) => {
    const server = engine(account, saved)
    const { state, start } = installation(t, server)
    start(account, sole)
    changeProjects()
    await flushStudioDurableWritesBeforeQuit()
    assert.deepEqual(state.sent, [], "nothing goes over what nobody read")
    assert.deepEqual(server.document.rendererPreferences, saved)
    assert.deepEqual(readCodevalancheStudioProjectPins(), { B: true }, "the change stays on screen")

    const shown: Array<string | null> = []
    window.addEventListener("storage", (event) => { shown.push((event as StorageEvent).key) })
    state.readable = true
    await flushStudioDurableWritesBeforeQuit()
    assertMerged(server)
    assert.deepEqual(Object.keys(readCodevalancheStudioArchivedProjects()), ["A", "B"], "this window has them too")
    assert.ok([PINS, ARCHIVED, CHATS, PANEL].every((key) => shown.includes(key)), "and its lists are told")

    // From here on it saves as usual, on top of all of them.
    writeCodevalancheStudioProjectPins({ ...readCodevalancheStudioProjectPins(), C: true })
    movePanel("C")
    await flushStudioDurableWritesBeforeQuit()
    assert.deepEqual(rows(server, PINS), ["A", "B", "C"])
    assert.deepEqual(rows(server, PANEL).map(([id]: [string]) => id), ["A", "B", "C"])
  })

  test(`the changes of a start that never could read are applied by the next one (sole identity: ${sole})`, async (t) => {
    const server = engine(account, saved)
    const { state, start } = installation(t, server)
    start(account, sole)
    changeProjects()
    // Closed, and the next start cannot read either: what was changed is still there.
    start(account, sole)
    assert.deepEqual(readCodevalancheStudioProjectPins(), { B: true })
    state.readable = true
    start(account, sole)
    await flushStudioDurableWritesBeforeQuit()
    assertMerged(server)
    // Once: a later change of the same project is not undone by the old one.
    writeCodevalancheStudioProjectArchived("B", false)
    await flushStudioDurableWritesBeforeQuit()
    start(account, sole)
    await flushStudioDurableWritesBeforeQuit()
    assert.deepEqual(rows(server, ARCHIVED), { A: 1000 })
  })
}

test("the read is asked again by itself after a failed one", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const server = engine(account, saved)
  const { state, start } = installation(t, server)
  const pass = async (ms: number) => { t.mock.timers.tick(ms); await new Promise((resolve) => setImmediate(resolve)); await new Promise((resolve) => setImmediate(resolve)) }
  start()
  changeProjects()
  await pass(1_000)
  assert.deepEqual(state.sent, [])
  state.readable = true
  await pass(3_000)
  await pass(400)
  assertMerged(server)
})

test("changes made without a read never reach another account", async (t) => {
  const mine = engine(account, saved)
  const theirs = engine(other, { [PINS]: '["theirs"]' })
  const { state, start } = installation(t, mine)
  start(account, false)
  changeProjects()
  state.server = theirs
  state.readable = true
  // The session changed hands before the read: its answer is not this account's.
  await flushStudioDurableWritesBeforeQuit()
  start(other, false)
  assert.deepEqual(readCodevalancheStudioProjectPins(), { theirs: true })
  await flushStudioDurableWritesBeforeQuit()
  assert.deepEqual(state.sent, [])
  state.server = mine
  start(account, false)
  await flushStudioDurableWritesBeforeQuit()
  assertMerged(mine)
  assert.deepEqual(theirs.document.rendererPreferences, { [PINS]: '["theirs"]' })
})

test("the appearance a start puts up by itself does not replace the saved one, a chosen one does", async (t) => {
  const server = engine(account, { ...saved, [THEME]: "dark" })
  const { state, start, memory } = installation(t, server)
  start()
  // The app starts with its default and stores it.
  memory.set(THEME, "system")
  start()
  state.readable = true
  start()
  assert.equal(memory.get(THEME), "dark")
  announceCodevalancheDurableRendererPreference(THEME, "dark")
  await flushStudioDurableWritesBeforeQuit()
  assert.equal(server.document.rendererPreferences[THEME], "dark")

  state.readable = false
  memory.clear()
  start()
  memory.set(THEME, "light")
  announceCodevalancheDurableRendererPreference(THEME, "light")
  await flushStudioDurableWritesBeforeQuit()
  assert.equal(server.document.rendererPreferences[THEME], "dark")
  state.readable = true
  await flushStudioDurableWritesBeforeQuit()
  assert.equal(server.document.rendererPreferences[THEME], "light")
})

/** Holds the first save on its way until the caller lets it arrive. */
function delayFirst(state: { hold: unknown }) {
  let release = () => {}
  let first = true
  const arrived = new Promise<void>((resolve) => { release = resolve })
  state.hold = () => {
    if (!first) return undefined
    first = false
    return arrived
  }
  return release
}
/** Lets everything that can finish without a timer finish. */
const settle = async () => { for (let turn = 0; turn < 50; turn += 1) await new Promise((resolve) => setImmediate(resolve)) }

test("an older save that arrives after the one sent at closing does not replace it", async (t) => {
  const server = engine(account, {})
  const { state, start } = installation(t, server)
  state.readable = true
  start()
  const release = delayFirst(state)
  writeCodevalancheStudioProjectPins({ A: true })
  void flushStudioDurableWritesBeforeQuit()
  writeCodevalancheStudioProjectPins({ A: true, B: true })
  window.dispatchEvent(new Event("pagehide"))
  await settle()
  assert.deepEqual(rows(server, PINS), ["A", "B"])
  release()
  await settle()
  assert.deepEqual(rows(server, PINS), ["A", "B"])
})

test("a change waiting behind another save leaves when the page closes, with the one that may not outlive it", async (t) => {
  const server = engine(account, {})
  const { state, start } = installation(t, server)
  state.readable = true
  start()
  // Does not arrive: the page took it along.
  let cancel = () => {}
  state.hold = (_save, init) => init.keepalive ? undefined : new Promise((_resolve, reject) => { cancel = () => reject(new TypeError("Failed to fetch")) })
  writeCodevalancheStudioProjectArchived("A", true, undefined, 1)
  void flushStudioDurableWritesBeforeQuit()
  writeCodevalancheStudioProjectPins({ B: true })
  void flushStudioDurableWritesBeforeQuit()
  window.dispatchEvent(new Event("pagehide"))
  await settle()
  assert.deepEqual(rows(server, PINS), ["B"])
  assert.deepEqual(rows(server, ARCHIVED), { A: 1 })
  state.hold = null
  cancel()
  await settle()
})

test("the sidebar's last order and fold leave when the page closes, and an older one never replaces them", async (t) => {
  const server = engine(account, {})
  const { state, start } = installation(t, server)
  state.readable = true
  start()
  const releases: Array<() => void> = []
  state.hold = (_save, init) => init.keepalive ? undefined : new Promise<void>((resolve) => { releases.push(resolve) })
  saveStudioAppSidebarOrganizerState("first")
  saveStudioAppSidebarOrganizerState("last")
  saveStudioAppSidebarCollapsed(true)
  saveStudioAppSidebarCollapsed(false)
  window.dispatchEvent(new Event("pagehide"))
  await settle()
  assert.deepEqual([server.document.sidebarOrganizerState, server.document.sidebarCollapsed], ["last", false])
  while (releases.length > 0) { releases.splice(0).forEach((release) => release()); await settle() }
  assert.deepEqual([server.document.sidebarOrganizerState, server.document.sidebarCollapsed], ["last", false])
})

test("a confirmed quit waits for the sidebar's saves too", async (t) => {
  const server = engine(account, {})
  const { state, start } = installation(t, server)
  state.readable = true
  start()
  state.hold = () => settle()
  saveStudioAppSidebarOrganizerState("first")
  saveStudioAppSidebarOrganizerState("last")
  await flushStudioDurableWritesBeforeQuit()
  assert.equal(server.document.sidebarOrganizerState, "last")
})

test("a change that did not arrive goes again when the page closes", async (t) => {
  const server = engine(account, {})
  const { state, start } = installation(t, server)
  state.readable = true
  start()
  state.hold = () => Promise.reject(new TypeError("Failed to fetch"))
  writeCodevalancheStudioProjectPins({ A: true })
  await flushStudioDurableWritesBeforeQuit()
  state.hold = null
  window.dispatchEvent(new Event("pagehide"))
  await settle()
  assert.deepEqual(rows(server, PINS), ["A"])
})

test("two windows: the change made last stays, whichever window's save arrives last", async (t) => {
  const server = engine(account, {})
  const { state, start, close } = installation(t, server)
  state.readable = true
  start()
  const release = delayFirst(state)
  writeCodevalancheStudioProjectPins({ A: true })
  const first = flushStudioDurableWritesBeforeQuit()
  close()
  // Another window of the same installation: its own code, the same storage.
  const second: typeof import("../../app/studio/_components/containers/studioDurableUiStateClient.ts") =
    await import(`../../app/studio/_components/containers/studioDurableUiStateClient.ts?window=${"second"}`)
  t.after(second.installStudioDurableRendererPreferencesMirror())
  writeCodevalancheStudioProjectPins({ ...readCodevalancheStudioProjectPins(), B: true })
  await second.flushStudioDurableWritesBeforeQuit()
  release()
  await first
  assert.deepEqual(rows(server, PINS), ["A", "B"])
})
