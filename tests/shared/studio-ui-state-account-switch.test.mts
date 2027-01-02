import assert from "node:assert/strict"
import test from "node:test"

import { seedStaticStudioRendererPreferences } from "../../desktop/studio-static/components/staticStudioRendererPreferences.ts"
import { createEmptyStudioAppUiStateDocument } from "../../lib/codevalanche/studio/studioUiStateDocument.ts"
import {
  decideStudioSidebarOrganizerHydration,
  flushStudioDurableWritesBeforeQuit,
  installStudioDurableRendererPreferencesMirror,
  saveStudioAppSidebarOrganizerState,
  saveStudioAppSidebarOrganizerStateConfirmed,
} from "../../app/studio/_components/containers/studioDurableUiStateClient.ts"
import { CODEVALANCHE_STUDIO_SIDEBAR_ORGANIZER_DEFAULT_STATE } from "../../app/studio/_components/codevalancheStudioSidebarOrganizerModel.ts"
import {
  readCodevalancheStudioProjectPins,
  writeCodevalancheStudioProjectPins,
} from "../../app/studio/_components/codevalancheStudioProjectPins.ts"

const PINS = "codevalanche-studio:pinned-projects:v1"
const CHATS = "codevalanche-studio:archived-project-chats:v1"
const ORGANIZER = "codevalanche-studio:sidebar-organizer"
const guest = { tenantId: "local-dev", userId: "local-user" }
const account = { tenantId: "acct-1", userId: "user-1" }

const saved = (subject: typeof guest, rendererPreferences: Record<string, string>, organizer: string | null) => ({
  ...createEmptyStudioAppUiStateDocument(subject), rendererPreferences, sidebarOrganizerState: organizer,
})
const organizer = (name: string) => JSON.stringify({ version: 1, tasksHomeWorkspaceId: name })

/** One installation: one `localStorage`, and what the pages sent to the durable document. */
function installation(t: test.TestContext) {
  const memory = new Map<string, string>()
  const sent: Array<Record<string, string | null>> = []
  const organizersSent: unknown[] = []
  let quota = Number.POSITIVE_INFINITY
  const used = () => [...memory].reduce((total, [key, value]) => total + key.length + value.length, 0)
  const original = { window: globalThis.window, dispatchEvent: globalThis.dispatchEvent, fetch: globalThis.fetch }
  const target = new EventTarget()
  const storage = {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => {
      const before = memory.get(key)
      memory.set(key, value)
      if (used() <= quota) return
      if (before === undefined) memory.delete(key)
      else memory.set(key, before)
      throw new Error("QuotaExceededError")
    },
    removeItem: (key: string) => void memory.delete(key),
  }
  Object.assign(target, { localStorage: storage })
  globalThis.window = target as never
  globalThis.dispatchEvent = target.dispatchEvent.bind(target)
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const patch = JSON.parse(String(init?.body))
    if ("sidebarOrganizerState" in patch) organizersSent.push(patch.sidebarOrganizerState)
    else sent.push(patch.rendererPreferences)
    return new Response("{}")
  }) as typeof fetch
  const uninstall = installStudioDurableRendererPreferencesMirror()
  t.after(() => { uninstall(); Object.assign(globalThis, original) })
  return { memory, storage, sent, organizersSent, fill: (free: number) => { quota = used() + free } }
}

/** The page of the next start begins to listen. */
async function installAgain(t: test.TestContext) {
  t.after(installStudioDurableRendererPreferencesMirror())
}

test("pinning a project after an account switch keeps the pins the account already had", async (t) => {
  const { storage, sent } = installation(t)
  seedStaticStudioRendererPreferences(saved(guest, { [PINS]: '["guest-project"]' }, null), guest, storage)
  seedStaticStudioRendererPreferences(saved(account, { [PINS]: '["account-1","account-2"]' }, null), account, storage)
  writeCodevalancheStudioProjectPins({ ...readCodevalancheStudioProjectPins(), "account-3": true })
  await flushStudioDurableWritesBeforeQuit()
  assert.deepEqual(sent.map((patch) => patch[PINS]), ['["account-1","account-2","account-3"]'])
})

test("the sidebar organizer published after an account switch is the account's own", (t) => {
  const { storage } = installation(t)
  seedStaticStudioRendererPreferences(saved(guest, {}, organizer("guest")), guest, storage)
  storage.setItem(ORGANIZER, organizer("guest"))
  const document = saved(account, {}, organizer("account"))
  seedStaticStudioRendererPreferences(document, account, storage)
  // What the sidebar does at mount: the cache wins, and a read that succeeded lets it publish.
  const cachedEntry = storage.getItem(ORGANIZER)
  const decision = decideStudioSidebarOrganizerHydration({
    cachedEntry, serialized: document.sidebarOrganizerState, durableWritesAllowed: true,
  })
  assert.equal(decision.publishAllowed, true)
  assert.equal(decision.seed ?? cachedEntry, organizer("account"))
})

test("rows changed in a boot that could not read the account's document are not published over it", async (t) => {
  const { storage, sent } = installation(t)
  seedStaticStudioRendererPreferences(null, account, storage)
  writeCodevalancheStudioProjectPins({ "account-3": true })
  await flushStudioDurableWritesBeforeQuit()
  assert.deepEqual(sent, [])
  // The next boot reads it, and the account's rows are back and written again.
  seedStaticStudioRendererPreferences(saved(account, { [PINS]: '["account-1"]' }, null), account, storage)
  writeCodevalancheStudioProjectPins({ ...readCodevalancheStudioProjectPins(), "account-3": true })
  await flushStudioDurableWritesBeforeQuit()
  assert.deepEqual(sent.map((patch) => patch[PINS]), ['["account-1","account-3"]'])
})

test("coming back to an account returns its copy, also the rows too long for the durable document", (t) => {
  const { memory, storage } = installation(t)
  const long = JSON.stringify({ project: Array.from({ length: 1_000 }, (_, index) => `conversation-${index}-${"x".repeat(24)}`) })
  assert.ok(long.length > 32_000)
  seedStaticStudioRendererPreferences(saved(guest, {}, null), guest, storage)
  storage.setItem(CHATS, long)
  seedStaticStudioRendererPreferences(saved(account, {}, null), account, storage)
  assert.equal(storage.getItem(CHATS), null)
  // Also when the way back cannot read the document.
  seedStaticStudioRendererPreferences(null, guest, storage)
  assert.equal(storage.getItem(CHATS), long)
  const before = new Map(memory)
  seedStaticStudioRendererPreferences(saved(guest, {}, null), guest, storage)
  assert.deepEqual(memory, before)
})

/** What a build that kept no owner left behind: newer than the document, one row too long for it. */
function fillUnowned(storage: Pick<Storage, "setItem">) {
  const long = JSON.stringify({ project: ["x".repeat(33_000)] })
  storage.setItem(PINS, '["now-1","now-2"]')
  storage.setItem(CHATS, long)
  storage.setItem(ORGANIZER, organizer("now"))
  return () => [PINS, CHATS, ORGANIZER].map((key) => window.localStorage.getItem(key)?.slice(0, 80))
}

test("same Guest, document left behind: the first start of this version keeps what was on screen", async (t) => {
  const { storage, sent } = installation(t)
  const shown = fillUnowned(storage)
  const before = shown()
  const behind = saved(guest, { [PINS]: '["old"]', [CHATS]: '{"old":["chat"]}' }, organizer("old"))
  seedStaticStudioRendererPreferences(behind, guest, storage, true)
  // Nobody can tell whether the document is behind or the cache is: no row of either is lost.
  const both = ['["now-1","now-2","old"]', ...before.slice(1)]
  assert.deepEqual(shown(), both)
  // Too long for the document: this copy is the only one, and stays as it is.
  assert.deepEqual(Object.keys(JSON.parse(storage.getItem(CHATS)!)), ["project"])
  writeCodevalancheStudioProjectPins({ ...readCodevalancheStudioProjectPins(), "now-3": true })
  await flushStudioDurableWritesBeforeQuit()
  assert.deepEqual(sent.map((patch) => patch[PINS]), ['["now-1","now-2","old","now-3"]'])
  // The owner is known from here on: a second identity gets none of it, and Guest gets it back.
  seedStaticStudioRendererPreferences(saved(account, {}, null), account, storage, false)
  assert.deepEqual(shown(), [undefined, undefined, undefined])
  const since = saved(guest, { ...behind.rendererPreferences, [PINS]: sent[0]![PINS]! }, organizer("old"))
  seedStaticStudioRendererPreferences(since, guest, storage, false)
  assert.deepEqual(shown(), ['["now-1","now-2","old","now-3"]', ...both.slice(1)])
})

test("an account whose copy was set aside before its changes were noted gets that copy and what its document has", async (t) => {
  const { storage, sent } = installation(t)
  storage.setItem("codevalanche-studio:ui-state-owner:v1", JSON.stringify([guest.tenantId, guest.userId]))
  storage.setItem(PINS, '["here"]')
  // Somebody else signs in first after the update: Guest's rows are set aside without a note.
  seedStaticStudioRendererPreferences(saved(account, {}, null), account, storage, false)
  seedStaticStudioRendererPreferences(saved(guest, { [PINS]: '["saved"]' }, null), guest, storage, false)
  assert.equal(storage.getItem(PINS), '["here","saved"]')
  writeCodevalancheStudioProjectPins({ ...readCodevalancheStudioProjectPins(), next: true })
  await flushStudioDurableWritesBeforeQuit()
  assert.deepEqual(sent.map((patch) => patch[PINS]), ['["here","saved","next"]'])
})

test("a copy set aside with a change that was never saved puts only that change over the document", async (t) => {
  const { storage, sent } = installation(t)
  const answer = globalThis.fetch
  seedStaticStudioRendererPreferences(saved(guest, { [PINS]: '["first"]' }, null), guest, storage, true)
  await installAgain(t)
  globalThis.fetch = async () => new Response("{}", { status: 500 })
  writeCodevalancheStudioProjectPins({ ...readCodevalancheStudioProjectPins(), here: true })
  await flushStudioDurableWritesBeforeQuit()
  seedStaticStudioRendererPreferences(saved(account, {}, null), account, storage, false)
  globalThis.fetch = answer
  await flushStudioDurableWritesBeforeQuit()
  sent.length = 0
  // Meanwhile the document went on.
  seedStaticStudioRendererPreferences(saved(guest, { [PINS]: '["first","later"]' }, null), guest, storage, false)
  assert.equal(storage.getItem(PINS), '["first","later","here"]')
  await installAgain(t)
  await flushStudioDurableWritesBeforeQuit()
  assert.deepEqual(sent.map((patch) => patch[PINS]), ['["first","later","here"]'])
})

test("same Guest, document unreadable: the first start of this version keeps the rows and saves changes", async (t) => {
  const { storage, sent, organizersSent } = installation(t)
  const shown = fillUnowned(storage)
  const before = shown()
  seedStaticStudioRendererPreferences(null, guest, storage, true)
  assert.deepEqual(shown(), before)
  writeCodevalancheStudioProjectPins({ ...readCodevalancheStudioProjectPins(), "now-3": true })
  saveStudioAppSidebarOrganizerState(organizer("changed"))
  await flushStudioDurableWritesBeforeQuit()
  assert.deepEqual(sent.map((patch) => patch[PINS]), ['["now-1","now-2","now-3"]'])
  assert.deepEqual(organizersSent, [organizer("changed")])
})

test("the only identity's empty cached rows give way to what the document has", (t) => {
  const { storage } = installation(t)
  storage.setItem(PINS, "[]")
  storage.setItem(ORGANIZER, JSON.stringify({ ...CODEVALANCHE_STUDIO_SIDEBAR_ORGANIZER_DEFAULT_STATE, tasksHomeWorkspaceId: "tasks" }))
  const arranged = JSON.stringify({ ...CODEVALANCHE_STUDIO_SIDEBAR_ORGANIZER_DEFAULT_STATE, sortKey: "manual" })
  seedStaticStudioRendererPreferences(saved(guest, { [PINS]: '["saved"]', [CHATS]: '{"saved":["chat"]}' }, arranged), guest, storage, true)
  assert.deepEqual([PINS, CHATS, ORGANIZER].map((key) => storage.getItem(key)), ['["saved"]', '{"saved":["chat"]}', arranged])
})

test("two identities: the first start of this version shows the account's document, and the old rows are only set aside", async (t) => {
  const { memory, storage, sent } = installation(t)
  fillUnowned(storage)
  seedStaticStudioRendererPreferences(saved(account, { [PINS]: '["account-1"]' }, organizer("account")), account, storage, false)
  assert.equal(storage.getItem(ORGANIZER), organizer("account"))
  assert.equal(storage.getItem(CHATS), null)
  writeCodevalancheStudioProjectPins({ ...readCodevalancheStudioProjectPins(), "account-2": true })
  await flushStudioDurableWritesBeforeQuit()
  assert.deepEqual(sent.map((patch) => patch[PINS]), ['["account-1","account-2"]'])
  assert.ok([...memory.values()].some((value) => value.includes("now-1") && value.includes("tasksHomeWorkspaceId")))
})

test("two identities, the new one has nothing saved: it gets no row of the old cache", (t) => {
  // Also when the shell could not say how many there are.
  for (const sole of [false, undefined]) {
    const { storage } = installation(t)
    const shown = fillUnowned(storage)
    seedStaticStudioRendererPreferences(saved(account, {}, null), account, storage, sole)
    assert.deepEqual(shown(), [undefined, undefined, undefined])
  }
})

test("two identities, document unreadable: nothing is shown or sent, and the next start shows the document", async (t) => {
  const { storage, sent } = installation(t)
  const shown = fillUnowned(storage)
  seedStaticStudioRendererPreferences(null, account, storage, false)
  assert.deepEqual(shown(), [undefined, undefined, undefined])
  writeCodevalancheStudioProjectPins({ "account-3": true })
  await flushStudioDurableWritesBeforeQuit()
  assert.deepEqual(sent, [])
  seedStaticStudioRendererPreferences(saved(account, { [PINS]: '["account-1"]' }, null), account, storage, false)
  assert.deepEqual(shown(), ['["account-1"]', undefined, undefined])
})

test("an almost full storage gives up the other account's saved copy, never one that exists nowhere else", async (t) => {
  const long = (name: string) => JSON.stringify(Array.from({ length: 60 }, (_, index) => `${name}-${index}`))
  const switchWith = (chats: string) => {
    const place = installation(t)
    seedStaticStudioRendererPreferences(saved(guest, { [PINS]: long("guest") }, null), guest, place.storage)
    place.storage.setItem(CHATS, chats)
    place.fill(400)
    seedStaticStudioRendererPreferences(saved(account, { [PINS]: long("account") }, null), account, place.storage)
    return place
  }
  const saves = switchWith('{"guest":["chat"]}')
  assert.equal(saves.storage.getItem(PINS), long("account"))
  writeCodevalancheStudioProjectPins({ "account-3": true })
  await flushStudioDurableWritesBeforeQuit()
  assert.deepEqual(saves.sent.map((patch) => patch[PINS]), ['["account-3"]'])

  // Too long for the document: that row's copy is the only one, and it alone stays.
  const only = JSON.stringify({ guest: ["y".repeat(33_000)] })
  const mixed = switchWith(only)
  assert.equal(mixed.storage.getItem(PINS), long("account"))
  assert.ok([...mixed.memory.values()].some((value) => value.includes("y".repeat(33_000))))

  // Nobody knows whose it is: the whole copy stays, and nothing is sent over what could not be shown.
  const { memory, storage, sent, fill } = installation(t)
  fillUnowned(storage)
  fill(400)
  seedStaticStudioRendererPreferences(saved(account, { [PINS]: long("account") }, null), account, storage, false)
  assert.equal(storage.getItem(PINS), null)
  assert.ok([...memory.values()].some((value) => value.includes("now-1") && value.includes("x".repeat(33_000))))
  writeCodevalancheStudioProjectPins({ "account-3": true })
  await flushStudioDurableWritesBeforeQuit()
  assert.deepEqual(sent, [])
})

test("a storage that fills up half way through a switch keeps no row of the other account and publishes none", async (t) => {
  const { storage, sent, organizersSent, fill } = installation(t)
  seedStaticStudioRendererPreferences(saved(guest, { [PINS]: '["guest-project"]' }, organizer("guest")), guest, storage)
  assert.equal(storage.getItem(ORGANIZER), organizer("guest"))
  fill(40)
  const long = JSON.stringify(Array.from({ length: 60 }, (_, index) => `account-${index}`))
  seedStaticStudioRendererPreferences(saved(account, { [PINS]: long }, organizer("account")), account, storage)
  assert.notEqual(storage.getItem(PINS), '["guest-project"]')
  assert.notEqual(storage.getItem(ORGANIZER), organizer("guest"))
  saveStudioAppSidebarOrganizerState(organizer("half"))
  assert.equal(await saveStudioAppSidebarOrganizerStateConfirmed(organizer("half")), false)
  writeCodevalancheStudioProjectPins({ "account-3": true })
  await flushStudioDurableWritesBeforeQuit()
  assert.deepEqual({ sent, organizersSent }, { sent: [], organizersSent: [] })
})

test("a sidebar order changed in a start that could not read the document is not sent", async (t) => {
  const { storage, organizersSent } = installation(t)
  seedStaticStudioRendererPreferences(null, account, storage)
  saveStudioAppSidebarOrganizerState(organizer("unseen"))
  assert.equal(await saveStudioAppSidebarOrganizerStateConfirmed(organizer("unseen")), false)
  assert.deepEqual(organizersSent, [])
})

/** The sidebar's own read of the document, after the boot could not read it. */
let lateReads = 0
async function readLate(document: ReturnType<typeof saved> | null) {
  const { fetch } = globalThis
  // A renderer remembers its one successful read; each of these is another renderer.
  const { hydrateStudioAppSidebarOrganizerState }: typeof import("../../app/studio/_components/containers/studioDurableUiStateClient.ts") =
    await import(`../../app/studio/_components/containers/studioDurableUiStateClient.ts?late=${lateReads += 1}`)
  globalThis.fetch = (async () => new Response(JSON.stringify({ ok: document !== null, studioUiState: document }),
    { status: document ? 200 : 503 })) as typeof fetch
  try { return await hydrateStudioAppSidebarOrganizerState() } finally { globalThis.fetch = fetch }
}

test("a sidebar that read the document after the boot could not saves its changes, and only its own", async (t) => {
  const { storage, sent, organizersSent } = installation(t)
  seedStaticStudioRendererPreferences(null, account, storage)
  assert.equal((await readLate(null)).durableWritesAllowed, false)
  saveStudioAppSidebarOrganizerState(organizer("unseen"))
  assert.equal((await readLate(saved(account, { [PINS]: '["account-1"]' }, organizer("account")))).durableWritesAllowed, true)
  assert.equal(storage.getItem(ORGANIZER), organizer("account"))
  saveStudioAppSidebarOrganizerState(organizer("changed"))
  writeCodevalancheStudioProjectPins({ "account-3": true })
  await flushStudioDurableWritesBeforeQuit()
  assert.deepEqual({ sent, organizersSent }, { sent: [], organizersSent: [organizer("changed")] })
  // Another unread boot starts over.
  seedStaticStudioRendererPreferences(null, account, storage)
  saveStudioAppSidebarOrganizerState(organizer("unseen"))
  assert.deepEqual(organizersSent, [organizer("changed")])
})

test("a sidebar written before the late read never replaces the saved one", async (t) => {
  const { storage, organizersSent } = installation(t)
  seedStaticStudioRendererPreferences(null, account, storage)
  storage.setItem(ORGANIZER, organizer("early"))
  await readLate(saved(account, {}, organizer("account")))
  saveStudioAppSidebarOrganizerState(organizer("early"))
  assert.equal(storage.getItem(ORGANIZER), organizer("early"))
  assert.deepEqual(organizersSent, [])
})

test("a late read sends no sidebar of another identity, nor one the full storage could not take", async (t) => {
  const { storage, organizersSent, fill } = installation(t)
  seedStaticStudioRendererPreferences(null, account, storage)
  await readLate(saved(guest, {}, organizer("guest")))
  assert.equal(storage.getItem(ORGANIZER), null)
  saveStudioAppSidebarOrganizerState(organizer("changed"))
  fill(4)
  await readLate(saved(account, {}, organizer("account")))
  saveStudioAppSidebarOrganizerState(organizer("changed"))
  assert.deepEqual(organizersSent, [])
})

test("a full storage keeps the preferences seeded before it refused, and seeding says so without throwing", (t) => {
  const { memory, storage, fill } = installation(t)
  seedStaticStudioRendererPreferences(saved(guest, {}, null), guest, storage)
  fill(PINS.length + '["a"]'.length)
  const seeded = seedStaticStudioRendererPreferences(saved(guest, { [PINS]: '["a"]', [CHATS]: '["b"]' }, null), guest, storage)
  assert.equal(seeded, true, "the first preference was written before the refusal")
  assert.equal(memory.get(PINS), '["a"]')
  assert.equal(memory.has(CHATS), false, "the refused preference keeps the renderer's default")
})
