/**
 * The autosave hook over the real snapshot store, with several windows (or a
 * window and its own previous page) sharing one durable record. Only React
 * scheduling and the HTTP hop are substituted.
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { CODEVALANCHE_SESSION_AUTOSAVE_COALESCE_MS } from "../../lib/codevalanche/recovery/sessionAutosaveCoordinator.ts"
import { createCodevalancheSessionSnapshotStore, type CodevalancheSessionSnapshotSave, type CodevalancheSessionTakeOver } from "../../lib/codevalanche/recovery/sessionSnapshotStore.ts"
import { buildCodevalancheSessionSaveIndicatorView } from "../../lib/codevalanche/recovery/sessionRecoveryViewModel.ts"
import type { CodevalancheSessionSnapshot } from "../../lib/codevalanche/recovery/sessionSnapshotContract.ts"
import { createHookHost, deferred, loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"

type Put = { snapshot: CodevalancheSessionSnapshot; takeOver?: CodevalancheSessionTakeOver; keepalive: boolean }
type Answer = CodevalancheSessionSnapshotSave
type Route = (put: Put, save: () => Answer) => Answer | Response | Promise<Answer | Response>

const settle = async () => { for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve)) }

function sharedRecord(t: test.TestContext) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "codevalanche-shared-record-"))
  const store = createCodevalancheSessionSnapshotStore({ rootDir })
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }))
  const puts: Put[] = []
  const held = new Set<string>()
  const local = new Map<string,string>()
  const locks = {
    async request(name: string, _options: unknown, handler: (lock: unknown) => Promise<void>) {
      if (held.has(name)) return handler(null)
      held.add(name)
      try { await handler({ name }) } finally { held.delete(name) }
    },
    async query() { return { held: Array.from(held, name => ({ name })), pending: [] } },
  }
  const saved = () => {
    const load = store.load()
    assert.ok(load.state === "loaded", load.state)
    return { writer: load.snapshot.writerId, revision: load.snapshot.revision, chat: load.snapshot.conversationId, text: load.snapshot.draft?.body }
  }
  function openWindow(writerId: string, options: { recoveredSnapshot?: CodevalancheSessionSnapshot; route?: Route } = {}) {
    const host = createHookHost()
    const view = Object.assign(new EventTarget(), {
      navigator: { locks },
      localStorage: { getItem: (key:string) => local.get(key) ?? null, setItem: (key:string, value:string) => local.set(key,value) },
    })
    const route: Route = options.route ?? ((_put, save) => save())
    const { useCodevalancheSessionAutosave } = loadWholeModule("app/studio/_components/containers/useCodevalancheSessionAutosave.ts", {
      react: host.react,
      "../../../../lib/client-runtime/codevalancheRouteRequest.ts": {
        codevalancheRouteFetchWithin: () => async (_url: string, init: { body: string; keepalive: boolean }) => {
          const { takeOver, ...snapshot } = JSON.parse(init.body) as CodevalancheSessionSnapshot & { takeOver?: CodevalancheSessionTakeOver }
          const put = { snapshot, takeOver, keepalive: init.keepalive }
          puts.push(put)
          const outcome = await route(put, () => store.save(put.snapshot, put.takeOver))
          if (outcome instanceof Response) return outcome
          return Response.json({ ok: outcome.state !== "failed", ...outcome, ...(outcome.state === "failed" ? { error: outcome.reason } : {}) })
        },
      },
    })
    let content: unknown = null
    const inWindow = <T,>(run: () => T): T => {
      const before = Object.getOwnPropertyDescriptor(globalThis, "window")
      Object.defineProperty(globalThis, "window", { configurable: true, value: view })
      try { return run() } finally {
        if (before) Object.defineProperty(globalThis, "window", before)
        else delete (globalThis as { window?: unknown }).window
      }
    }
    const show = () => inWindow(() => host.render(() => useCodevalancheSessionAutosave({ writerId, content, recoveredSnapshot: options.recoveredSnapshot })))
    const close = () => inWindow(() => host.dispose())
    t.after(close)
    show() // Mount the holder before the first edit, even while recovery is still reading.
    return {
      show,
      close,
      state: () => show().status.state as string,
      async write(conversationId: string, body: string) {
        content = {
          project: { workspaceId: "ws", workspaceRoot: "synthetic", label: "P" }, conversationId, run: null,
          draft: { draftId: conversationId, body, updatedAt: "2026-12-23T10:00:00.000Z", modelId: "m", mode: "chat", attachmentIds: [], references: [] },
        }
        show()
        await settle()
      },
      hide: async () => { view.dispatchEvent(new Event("pagehide")); await settle() },
    }
  }
  return { store, puts, saved, openWindow }
}

const invalidReceipts: Record<string, (s: CodevalancheSessionSnapshot) => Response> = {
  "unsuccessful HTTP": s => Response.json({ ok: true, state: "saved", revision: s.revision, savedAt: s.savedAt }, { status: 503 }),
  "non-boolean ok": s => Response.json({ ok: "false", state: "saved", revision: s.revision, savedAt: s.savedAt }),
  "different revision": s => Response.json({ ok: true, state: "saved", revision: s.revision + 1, savedAt: s.savedAt }),
  "different save time": s => Response.json({ ok: true, state: "saved", revision: s.revision, savedAt: "2000-01-01T00:00:00.000Z" }),
  "another writer reported stale": s => Response.json({ ok: true, state: "stale", stored: { ...s, writerId: "other" } }),
  "older record reported stale": s => Response.json({ ok: true, state: "stale", stored: { ...s, revision: s.revision - 1 } }),
  "conflict with this writer": s => Response.json({ ok: true, state: "conflict", stored: s }),
  "conflict without revision": s => Response.json({ ok: true, state: "conflict", stored: { ...s, writerId: "other", revision: undefined } }),
  "unverified earlier run": s => Response.json({ ok: true, state: "conflict", stored: { ...s, writerId: "other" }, earlierRun: "false" }),
}

for (const [label, invalid] of Object.entries(invalidReceipts)) {
  test("autosave retains the draft for retry after " + label, async t => {
    const { openWindow, puts, saved } = sharedRecord(t)
    const page = openWindow("window-a", { route: (put, save) => puts.length === 1 ? invalid(put.snapshot) : save() })
    await page.write("chat-1", "keep this edit")
    const { status } = page.show()
    assert.deepEqual([status.state, status.hasUnsavedWork, status.lastSavedAt, puts.length], ["save_failed", true, null, 1])
    await page.show().flush({ force: true })
    assert.equal(page.state(), "saved")
    assert.equal(saved().text, "keep this edit")
  })
}

/** One reload: the page's last save is still on its way while the new page reads the record. */
async function reloadWithALateSave(t: test.TestContext, route?: Route) {
  const record = sharedRecord(t)
  const late = deferred<void>()
  const before = record.openWindow("window-a", { route: async (put, save) => { if (put.keepalive) await late.promise; return save() } })
  await before.write("chat-1", "first")
  await before.write("chat-1", "typed before the reload")
  await before.hide()
  before.close()
  // The document has gone. Its keepalive is still blocked at the HTTP port.
  await settle()
  const read = record.store.load()
  assert.ok(read.state === "loaded")
  const after = record.openWindow("window-a", { recoveredSnapshot: read.snapshot, route })
  late.resolve()
  await settle()
  assert.deepEqual(record.saved(), { writer: "window-a", revision: 2, chat: "chat-1", text: "typed before the reload" })
  return { ...record, after }
}

test("a late save from before the reload does not leave the new page unsaved", async (t) => {
  const { saved, after } = await reloadWithALateSave(t)
  await after.write("chat-2", "after the reload")
  assert.deepEqual(saved(), { writer: "window-a", revision: 3, chat: "chat-2", text: "after the reload" })
  assert.equal(after.state(), "saved")
})

test("a conversation opened while the refused save is on its way is the one that lands", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() })
  const first = deferred<void>()
  let asked = 0
  const { saved, after, puts } = await reloadWithALateSave(t, async (_put, save) => {
    const answer = save()
    asked += 1
    if (asked === 1) await first.promise
    return answer
  })
  await after.write("chat-2", "left in passing")
  await after.write("chat-3", "where the person is now")
  first.resolve()
  await settle()
  assert.equal(after.state(), "saved")
  assert.deepEqual([saved().chat, saved().text], ["chat-3", "where the person is now"])
  const sent = puts.length
  t.mock.timers.tick(CODEVALANCHE_SESSION_AUTOSAVE_COALESCE_MS)
  await settle()
  assert.equal(puts.length, sent, "a settled save is not sent again")
})

test("a record that stays ahead stops after a few tries and says the session is not saved", async (t) => {
  const { puts, after } = await reloadWithALateSave(t, (put) => ({ state: "stale", stored: { ...put.snapshot, revision: put.snapshot.revision + 5 } }))
  const before = puts.length
  await after.write("chat-2", "still only here")
  assert.equal(puts.length - before, 4, "the save and three more tries")
  const { status } = after.show()
  assert.equal(status.hasUnsavedWork, true)
  assert.equal(status.state, "save_failed")
  assert.equal(buildCodevalancheSessionSaveIndicatorView({ status }).showsRetry, true)
})

/** Two live windows, each having explicitly taken over once: A holds the record, B is told so. */
async function twoWindows(t: test.TestContext, routeB?: Route) {
  const record = sharedRecord(t)
  const a = record.openWindow("window-a")
  const b = record.openWindow("window-b", { route: routeB })
  await a.write("chat-a", "A 1")
  await b.write("chat-b", "B 1")
  assert.equal(b.state(), "conflict")
  await b.show().takeOver()
  await a.write("chat-a2", "A 2")
  assert.equal(a.state(), "conflict")
  await a.show().takeOver()
  await b.write("chat-b2", "B 2")
  assert.equal(b.state(), "conflict")
  assert.deepEqual(record.saved(), { writer: "window-a", revision: 3, chat: "chat-a2", text: "A 2" })
  return { ...record, a, b }
}

test("closing, changing conversation or typing never takes the record from the other window", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() })
  const { saved, b } = await twoWindows(t)
  const held = saved()
  await b.hide()
  assert.deepEqual(saved(), held, "closing")
  await b.write("chat-b3", "B 3")
  assert.deepEqual(saved(), held, "another conversation")
  await b.write("chat-b3", "B 3 and more")
  assert.equal(b.state(), "conflict", "the notice stays up while the save waits")
  t.mock.timers.tick(CODEVALANCHE_SESSION_AUTOSAVE_COALESCE_MS)
  await settle()
  assert.deepEqual(saved(), held, "typing")
  const { status } = b.show()
  assert.deepEqual([status.state, status.hasUnsavedWork], ["conflict", true], "B still says so, and holds its own words")
})

test("taking over saves the newest words, on the record that was seen", async (t) => {
  const { saved, a, b } = await twoWindows(t)
  await b.write("chat-b2", "B 2 and more")
  await a.write("chat-a3", "A 3, which B has not seen")
  await b.show().takeOver()
  assert.equal(saved().writer, "window-a", "the record moved on since B was told")
  assert.equal(b.state(), "conflict")
  await b.show().takeOver()
  assert.equal(b.state(), "saved")
  assert.deepEqual(saved(), { writer: "window-b", revision: 5, chat: "chat-b2", text: "B 2 and more" })
  await b.write("chat-b4", "B 4")
  assert.deepEqual([saved().writer, saved().text], ["window-b", "B 4"], "B saves on its own again")
})

test("a takeover that did not reach the record is asked again, never applied by the next autosave", async (t) => {
  let offline = false
  const { saved, b } = await twoWindows(t, (_put, save) => offline ? { state: "failed", reason: "fetch failed" } : save())
  offline = true
  await b.show().takeOver()
  assert.equal(b.state(), "save_failed")
  offline = false
  await b.write("chat-b3", "B 3")
  assert.equal(saved().writer, "window-a")
  assert.equal(b.state(), "conflict")
})

test("a record whose window has been silent for long is still adopted without asking", async (t) => {
  const { store, saved, a, b } = await twoWindows(t)
  a.close()
  await settle()
  const load = store.load()
  assert.ok(load.state === "loaded")
  const silentSince = new Date(Date.now() - 120_000).toISOString()
  assert.equal(store.save({ ...load.snapshot, revision: 4, savedAt: silentSince }).state, "saved")
  await b.write("chat-b3", "B 3")
  assert.deepEqual([saved().writer, saved().text, b.state()], ["window-b", "B 3", "saved"])
})

test("a takeover that landed while its answer was lost is picked up by Try again", async (t) => {
  let loseAnswer = false
  const { saved, b } = await twoWindows(t, (_put, save) => {
    const answer = save()
    return loseAnswer ? { state: "failed", reason: "fetch failed" } : answer
  })
  loseAnswer = true
  await b.show().takeOver()
  assert.equal(b.state(), "save_failed")
  loseAnswer = false
  b.show().retry()
  await settle()
  assert.equal(b.state(), "saved")
  assert.deepEqual([saved().writer, saved().text], ["window-b", "B 2"])
})

test("a save made while the claim after a restart is on its way lands, whichever arrives first", async (t) => {
  const { saved, openWindow } = sharedRecord(t)
  const before = openWindow("window-a")
  await before.write("chat-a", "before the restart")
  before.close()
  const claim = deferred<void>()
  let asked = 0
  const after = openWindow("window-b", { route: async (_put, save) => { asked += 1; if (asked === 2) await claim.promise; return save() } })
  await after.write("chat-b", "left in passing")
  await after.write("chat-c", "where the person is now")
  claim.resolve()
  await settle()
  assert.equal(after.state(), "saved")
  assert.deepEqual([saved().writer, saved().text], ["window-b", "where the person is now"])
})

test("saves already on their way do not take the record back from the window that took over", async (t) => {
  let delayed: ReturnType<typeof deferred<void>> | null = null
  const record = sharedRecord(t)
  const a = record.openWindow("window-a", { route: async (_put, save) => { await delayed?.promise; return save() } })
  const b = record.openWindow("window-b")
  await a.write("chat-a", "A 1")
  await b.write("chat-b", "B 1")
  assert.equal(b.state(), "conflict")
  await b.show().takeOver()
  await a.write("chat-a2", "A 2")
  assert.equal(a.state(), "conflict")
  await a.show().takeOver()
  await b.write("chat-b2", "B 2")
  assert.deepEqual([record.saved().writer, b.state()], ["window-a", "conflict"])
  // A keeps counting while its saves are held up, so their revisions run ahead.
  delayed = deferred<void>()
  await a.write("chat-a3", "A 3")
  await a.write("chat-a4", "A 4")
  await b.show().takeOver()
  assert.deepEqual([record.saved().writer, record.saved().text], ["window-b", "B 2"])
  delayed.resolve()
  await settle()
  assert.deepEqual([record.saved().writer, record.saved().text], ["window-b", "B 2"], "nobody asked for it back")
  const { status } = a.show()
  assert.deepEqual([status.state, status.hasUnsavedWork], ["conflict", true])
  await a.show().takeOver()
  assert.deepEqual([record.saved().writer, record.saved().text, a.state()], ["window-a", "A 4", "saved"])
})

test("the first conflict between two live writers waits for consent on every edit", async (t) => {
  const { saved, openWindow, puts } = sharedRecord(t)
  const a = openWindow("window-a")
  const b = openWindow("window-b")
  const owners: string[] = []
  for (const [view, name] of [[a, "A1"], [b, "B1"], [a, "A2"], [b, "B2"]] as const) {
    await view.write("chat-" + name, name)
    owners.push(saved().writer)
  }
  assert.deepEqual(owners, ["window-a", "window-a", "window-a", "window-a"])
  assert.equal(puts.some(put => put.takeOver), false)
  assert.equal(b.state(), "conflict")
  assert.equal(saved().text, "A2")
  await b.show().takeOver()
  assert.deepEqual([saved().writer, saved().text], ["window-b", "B2"])
})

test("two minutes of silence do not transfer the session from a live window", async (t) => {
  const { store, saved, b } = await twoWindows(t)
  const load = store.load()
  assert.ok(load.state === "loaded")
  const silentSince = new Date(Date.now() - 120_000).toISOString()
  assert.equal(store.save({ ...load.snapshot, revision: 4, savedAt: silentSince }).state, "saved")
  await b.write("chat-b3", "B 3")
  assert.deepEqual([saved().writer, saved().text, b.state()], ["window-a", "A 2", "conflict"])
  await b.show().takeOver()
  assert.deepEqual([saved().writer, saved().text, b.state()], ["window-b", "B 3", "saved"])
})

test("g1: the first launch after an update from a version without the marker is not told another window has the conversation", async (t) => {
  const { store, saved, openWindow } = sharedRecord(t)
  // What 1.1.90 left on disk when it closed for the update: a record of its own window id.
  // 1.1.90 never wrote the "confirmed writer" marker, so this profile has none.
  assert.equal(store.save({
    schemaVersion: 1, revision: 41, savedAt: new Date(Date.now() - 3_600_000).toISOString(), writerId: "window-1190",
    project: { workspaceId: "ws", workspaceRoot: "synthetic", label: "P" }, conversationId: "chat-old", draft: null, run: null,
  } as never).state, "saved")
  const load = store.load()
  assert.ok(load.state === "loaded")
  const b = openWindow("window-1191", { recoveredSnapshot: load.snapshot })
  await b.write("chat-new", "first words after the update")
  assert.deepEqual([b.state(), saved().writer, saved().chat], ["saved", "window-1191", "chat-new"])
})
