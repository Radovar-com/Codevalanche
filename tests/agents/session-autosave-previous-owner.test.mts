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

import { chromium } from "@playwright/test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { createCodevalancheSessionSnapshotStore, type CodevalancheSessionSnapshotSave, type CodevalancheSessionTakeOver } from "../../lib/codevalanche/recovery/sessionSnapshotStore.ts"
import { buildCodevalancheSessionSaveIndicatorView } from "../../lib/codevalanche/recovery/sessionRecoveryViewModel.ts"
import type { CodevalancheSessionSnapshot } from "../../lib/codevalanche/recovery/sessionSnapshotContract.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN as en } from "../../lib/localization/bundles/enStudio.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_RO as ro } from "../../lib/localization/bundles/roStudio.ts"
import { createHookHost, loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"

type Put = { snapshot: CodevalancheSessionSnapshot; takeOver?: CodevalancheSessionTakeOver; keepalive: boolean }
type Answer = CodevalancheSessionSnapshotSave
type Route = (put: Put, save: () => Answer) => Answer | Promise<Answer>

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
  function openWindow(writerId: string, options: { recoveredSnapshot?: CodevalancheSessionSnapshot; route?: Route; withoutLocks?: boolean } = {}) {
    const host = createHookHost()
    const view = Object.assign(new EventTarget(), {
      navigator: { locks: options.withoutLocks ? undefined : locks },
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
  return { store, puts, saved, openWindow, local }
}

test("an unconfirmed session explains paused autosave and resumes after explicit takeover", async (t) => {
  const { store, saved, puts, openWindow } = sharedRecord(t)
  // The marker is missing but the first window still holds the record.
  openWindow("window_previous")
  assert.equal(store.save({
    schemaVersion: 1, revision: 7, writerId: "window_previous", tenantId: null,
    savedAt: "2025-01-01T10:00:00.000Z",
    project: { workspaceId: "ws", workspaceRoot: "synthetic", label: "P" },
    conversationId: "previous", draft: null, run: null,
  }).state, "saved")
  const prior = store.load()
  assert.ok(prior.state === "loaded")
  const current = openWindow("window_current", { recoveredSnapshot: prior.snapshot })
  await current.write("new", "first draft")
  const { status } = current.show()
  assert.deepEqual([status.state, status.hasUnsavedWork], ["conflict", true])
  assert.deepEqual(store.load(), prior)
  assert.equal(puts.some(put => put.takeOver), false)
  const key = buildCodevalancheSessionSaveIndicatorView({ status }).label?.key
  assert.equal(key, "studio.session.save.openElsewhere")
  await current.show().takeOver()
  assert.deepEqual(puts.at(-1)?.takeOver, { writerId: "window_previous", revision: 7 })
  assert.deepEqual(saved(), { writer: "window_current", revision: 8, chat: "new", text: "first draft" })
  await current.write("next", "second draft")
  assert.deepEqual(saved(), { writer: "window_current", revision: 9, chat: "next", text: "second draft" })
  assert.equal(current.state(), "saved")
  assert.equal(en[key], "Session autosave is paused here. Take over only if you’re not working in another window.")
  assert.equal(ro[key], "Salvarea automată a sesiunii e suspendată aici. Preia controlul doar dacă nu lucrezi în altă fereastră.")
})

test("a live window without a browser lock keeps its draft until explicit takeover", async (t) => {
  const { store, saved, puts, openWindow } = sharedRecord(t)
  const owner = openWindow("window_first", { withoutLocks: true })
  await owner.write("original", "still editing")
  const prior = store.load()
  assert.ok(prior.state === "loaded")
  assert.notEqual(prior.snapshot.writerId, "window_first")
  const other = openWindow("window_second", { recoveredSnapshot: prior.snapshot })
  await other.write("different", "other draft")
  assert.deepEqual(store.load(), prior)
  assert.equal(other.state(), "conflict")
  assert.equal(puts.some(put => put.takeOver), false)
  await owner.write("continued", "still in control")
  assert.deepEqual(saved(), { writer: prior.snapshot.writerId, revision: 2, chat: "continued", text: "still in control" })
})

test("a previous owner requires an informed takeover in the mounted session indicator", { timeout:60_000 }, async t => {
  const { store, saved } = sharedRecord(t)
  const prior = {
    schemaVersion: 1, revision: 7, writerId: "window_previous", tenantId: null,
    savedAt: "2025-01-01T10:00:00.000Z",
    project: { workspaceId: "ws", workspaceRoot: "synthetic", label: "P" },
    conversationId: "previous", draft: null, run: null,
  } as const
  assert.equal(store.save(prior).state, "saved")
  const browser = await chromium.launch({ headless:true })
  t.after(() => browser.close())
  const page = await browser.newPage({ offline:true, serviceWorkers:"block" })
  page.setDefaultTimeout(8000)
  const writes: Array<CodevalancheSessionTakeOver | undefined> = []
  await page.route("**/*", route => route.abort())
  await page.route("**/session-recovery/snapshot", route => {
    assert.equal(route.request().method(), "PUT")
    const { takeOver, ...snapshot } = route.request().postDataJSON()
    writes.push(takeOver)
    const result = store.save(snapshot as CodevalancheSessionSnapshot, takeOver)
    return route.fulfill({ json:{ ok:true, ...result } })
  })
  const bundle = await buildCodevalancheChromiumBundle({
    stubsBySpec:{ "lucide-react":CODEVALANCHE_ICON_STUB },
    stubsByModule:{ "lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB },
    entry:`
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {useCodevalancheSessionAutosave} from "@/app/studio/_components/containers/useCodevalancheSessionAutosave"
      import {CodevalancheSessionSaveIndicator} from "@/app/studio/_components/CodevalancheSessionSaveIndicator"
      const recoveredSnapshot = ${JSON.stringify(prior)}
      const content = { project:recoveredSnapshot.project, conversationId:"new", run:null, draft:null }
      function App(){
        const control=useCodevalancheSessionAutosave({ writerId:"window_current", content, recoveredSnapshot })
        window.__ready = true
        return <><output>{control.status.state}</output><CodevalancheSessionSaveIndicator status={control.status}
          onRetry={control.retry} onTakeOver={control.takeOver}/></>
      }
      // Keep the previous writer alive while exercising the manual action.
      void navigator.locks.request("codevalanche-studio:writer:" + recoveredSnapshot.writerId, async () => {
        createRoot(document.getElementById("root")).render(<App/>)
        await new Promise(() => {})
      })
    `,
  })
  const { errors } = await openCodevalancheChromiumBundle(t, bundle, { page, origin:"http://127.0.0.1:45148" })
  const label = page.getByTestId("codevalanche-session-save-label")
  await label.waitFor()
  const message = await label.innerText()
  assert.equal(await page.locator("output").innerText(), "conflict")
  assert.equal(saved().writer, prior.writerId)
  assert.deepEqual(writes, [undefined])
  const button = page.getByTestId("codevalanche-session-save-take-over")
  assert.equal(await button.innerText(), ro["studio.session.takeOver"])
  await button.click()
  await page.locator("output").filter({ hasText:/^saved$/u }).waitFor()
  assert.deepEqual(writes.at(-1), { writerId:prior.writerId, revision:prior.revision })
  assert.equal(saved().writer, "window_current")
  assert.equal(await label.count(), 0)
  assert.deepEqual(errors, [])
  assert.equal(message, "Salvarea automată a sesiunii e suspendată aici. Preia controlul doar dacă nu lucrezi în altă fereastră.")
})

test("an unmarked upgrade cannot take a revision that changed since recovery", async t => {
  const { store, puts, openWindow } = sharedRecord(t)
  const prior = {
    schemaVersion: 1, revision: 7, writerId: "window_previous", tenantId: null,
    savedAt: "2025-01-01T10:00:00.000Z",
    project: { workspaceId: "ws", workspaceRoot: "synthetic", label: "P" },
    conversationId: "previous", draft: null, run: null,
  } as const
  assert.equal(store.save(prior).state, "saved")
  const current = openWindow("window_current", { recoveredSnapshot: prior })
  assert.equal(store.save({ ...prior, revision: 8, conversationId: "newer" }).state, "saved")
  const newer = store.load()
  await current.write("new", "first draft")
  assert.equal(current.state(), "conflict")
  assert.deepEqual(store.load(), newer)
  assert.equal(puts.some(put => put.takeOver), false)
})

test("an absent marker needs one verifiable window for the entire check", async () => {
  const { observeSessionWriter } = await import("../../lib/codevalanche/recovery/sessionWriterIdentity.ts")
  const own = { name: "codevalanche-studio:writer:window_current" }
  const other = { name: "codevalanche-studio:writer:window_third" }
  for (const mode of ["missing", "pending", "other", "changed", "different", "blocked", "unrelated"]) {
    let marker: string | null = mode === "different" ? "window_unrelated" : null
    const view = {
      navigator: { locks: {
        request: (_name: string, _opts: unknown, run: (lock: unknown) => Promise<void>) => run(own),
        query: async () => {
          if (mode === "changed") marker = "window_changed"
          const held = mode === "missing" ? [] : mode === "other" ? [own, other] : [own]
          return { held, pending: mode === "pending" ? [other] : [{ name: "unrelated" }] }
        },
      } },
      localStorage: { getItem() { if (mode === "blocked") throw new Error("storage disabled"); return marker } },
    } as unknown as Window
    let close = () => {}
    const lease = await new Promise<import("../../lib/codevalanche/recovery/sessionWriterIdentity.ts").SessionWriterLease>(resolve => {
      close = observeSessionWriter(view, "window_current", resolve)
    })
    try {
      assert.equal(await lease.released("window_previous", true), mode === "unrelated", mode)
      assert.equal(await lease.released("window_previous", false), false)
    } finally { close() }
  }
})

const MARKER = "codevalanche-studio:confirmed-writer:v1"
/** The engine names a record written before it started: every window of that run closed with it. */
const afterRestart: Route = (_put, save) => {
  const outcome = save()
  return outcome.state === "conflict" ? { ...outcome, earlierRun: true } : outcome
}

for (const marker of ["never reached the disk", "still names an older window"]) {
  test(`one window after a restart keeps saving when the marker ${marker}`, async t => {
    const { store, saved, local, openWindow } = sharedRecord(t)
    const before = openWindow("window_v2_before")
    await before.write("chat", "last words")
    before.close()
    if (marker === "never reached the disk") local.delete(MARKER)
    else local.set(MARKER, "window_v2_older")
    const prior = store.load()
    assert.ok(prior.state === "loaded")
    const after = openWindow("window_v2_after", { recoveredSnapshot: prior.snapshot, route: afterRestart })
    await after.write("chat", "first words")
    assert.equal(after.state(), "saved")
    assert.deepEqual(saved(), { writer: "window_v2_after", revision: 2, chat: "chat", text: "first words" })
    assert.equal(local.get(MARKER), "window_v2_after")
  })
}

test("a record from an earlier run changes hands once, then two open windows keep the pause", async t => {
  const { store, saved, puts, local, openWindow } = sharedRecord(t)
  const before = openWindow("window_v2_before")
  await before.write("chat", "last words")
  before.close()
  local.delete(MARKER)
  const prior = store.load()
  assert.ok(prior.state === "loaded")
  let savedHere = false
  const route: Route = (_put, save) => {
    const outcome = save()
    if (outcome.state === "saved") savedHere = true
    return outcome.state === "conflict" ? { ...outcome, earlierRun: !savedHere } : outcome
  }
  const first = openWindow("window_v2_first", { recoveredSnapshot: prior.snapshot, route })
  const second = openWindow("window_v2_second", { recoveredSnapshot: prior.snapshot, route })
  await first.write("first", "first draft")
  local.delete(MARKER)
  await second.write("second", "second draft")
  assert.equal(second.state(), "conflict")
  assert.deepEqual(saved(), { writer: "window_v2_first", revision: 2, chat: "first", text: "first draft" })
  assert.equal(puts.filter(put => put.takeOver).length, 1)
})

test("a writer still holding its lock keeps the record whatever the engine says", async t => {
  const { store, openWindow } = sharedRecord(t)
  const owner = openWindow("window_v2_owner")
  await owner.write("chat", "still open")
  const prior = store.load()
  assert.ok(prior.state === "loaded")
  const other = openWindow("window_v2_other", { recoveredSnapshot: prior.snapshot, route: afterRestart })
  await other.write("other", "other draft")
  assert.equal(other.state(), "conflict")
  assert.deepEqual(store.load(), prior)
})
