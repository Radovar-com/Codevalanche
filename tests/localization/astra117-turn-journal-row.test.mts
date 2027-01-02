import assert from "node:assert/strict"
import test from "node:test"
import { readFile } from "node:fs/promises"
import { build } from "esbuild"
import { chromium, type Page } from "@playwright/test"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../helpers/localizedTexts.mts"
import { CODEVALANCHE_STUDIO_MESSAGES_RO } from "../helpers/localizedTexts.mts"
import { scriptLiteral } from "../_helpers/scriptLiteral.mts"

const turn = { id: "raw-run-id-hidden", status: "complete", createdAtMs: 1, updatedAtMs: 2, changes: [
  { path: "imagine binară.bin", kind: "modified" }, { path: "fișier nou.txt", kind: "created" }, { path: "mutat.txt", kind: "renamed", fromPath: "vechi.txt" },
] }

async function mount(t: { after: (fn: () => Promise<void>) => void }, persisted: unknown = turn, running = false, options: { secondRow?: boolean; locale?: "en" | "ro"; readStatus?: number; controlledClock?: boolean; summary?: unknown; undoBlockedByOverlap?: boolean; commandsWithoutUndo?: boolean; undoUnavailable?: string; needsRestore?: boolean; posted?: (body: unknown) => { status?: number; json: unknown } } = {}): Promise<Page> {
  const locale = options.locale ?? "en"
  const messages = locale === "ro" ? CODEVALANCHE_STUDIO_MESSAGES_RO : CODEVALANCHE_STUDIO_MESSAGES_EN
  const bundle = await build({ stdin: { contents: `import React from 'react';import {createRoot} from 'react-dom/client';import {flushSync} from 'react-dom';globalThis.__journalFlush=()=>flushSync(()=>{});import {CodevalancheStudioAgentTurnJournalRow} from './app/studio/_components/CodevalancheStudioAgentTurnJournalRow.tsx';import {TimelineSurface} from './app/studio/_components/CodevalancheResponseTimelinePrimitives.tsx';createRoot(document.getElementById('root')).render(<><div data-testid="shared-timeline-reference"><TimelineSurface tone="neutral" align="center"><span>Reference</span></TimelineSurface></div><CodevalancheStudioAgentTurnJournalRow workspaceId="w" runId="selected-run" running={${scriptLiteral(running)}}>{available => available ? null : <button>Legacy undo</button>}</CodevalancheStudioAgentTurnJournalRow>{${!!options.secondRow} && <CodevalancheStudioAgentTurnJournalRow workspaceId="w" runId="other-run" />}</>);`, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, charset: "utf8", write: false, format: "iife", jsx: "automatic", plugins: [{ name: "fixture-localization", setup(build) {
    build.onLoad({ filter: /agentTurnJournalClient\.ts$/ }, async args => {
      const source = (await readFile(args.path, "utf8")).replace("export async function readAgentTurnJournal(", "async function readAgentTurnJournalOriginal(")
      assert.ok(source.includes("async function readAgentTurnJournalOriginal("))
      return { loader: "ts", contents: source + `
        export async function readAgentTurnJournal(...args: Parameters<typeof readAgentTurnJournalOriginal>) {
          try {
            return await readAgentTurnJournalOriginal(...args)
          } finally {
            globalThis.__journalReadsCompleted = (globalThis.__journalReadsCompleted ?? 0) + 1
          }
        }
      ` }
    })
    build.onResolve({ filter: /codevalancheStudioLocalization/ }, () => ({ path: "localization", namespace: "fixture" }))
    build.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: `const messages=${scriptLiteral(messages)};export const translateCodevalancheStudio=(key,values={})=>{let text=messages[key]??key;if(typeof text==='object')text=text[new Intl.PluralRules(${scriptLiteral(locale)}).select(Number(values.count??0))]??text.other;return String(text).replace(/\\{(\\w+)\\}/g,(_,name)=>String(values[name]??'{'+name+'}'))};export const useCodevalancheStudioLocalization=()=>({translator:{formattingLocale:${scriptLiteral(locale)}},t:translateCodevalancheStudio});` }))
  }}] })
  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.route("http://127.0.0.1/fixture", route => route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }))
  await page.route("**/agent-turns?*", route => route.fulfill({ status: options.readStatus ?? 200, json: "summary" in options ? { ok: true, summary: options.summary, needsRestore: options.needsRestore ?? false, undoBlockedByOverlap: options.undoBlockedByOverlap, commandsWithoutUndo: options.commandsWithoutUndo, undoUnavailable: options.undoUnavailable } : { ok: true, turn: typeof persisted === "function" ? persisted() : persisted } }))
  const { posted } = options
  if (posted) await page.route("**/agent-turns", route => route.fulfill(posted(route.request().postDataJSON())))
  await page.goto("http://127.0.0.1/fixture")
  if (options.controlledClock) {
    const now = new Date("2026-11-27T10:00:00Z")
    await page.clock.install({ time: now })
    await page.clock.pauseAt(now)
    await page.evaluate(() => {
      const original = window.setTimeout
      window.setTimeout = ((callback: TimerHandler, delay?: number, ...args: unknown[]) => {
        if (delay === 5000) (window as any).__journalRetryScheduled = ((window as any).__journalRetryScheduled ?? 0) + 1
        return original(callback, delay, ...args)
      }) as typeof window.setTimeout
    })
  }
  if (options.undoBlockedByOverlap) await page.evaluate(() => {
    new MutationObserver(() => {
      if (document.querySelector("button")) (window as any).__transientUndo = true
    }).observe(document.body, { childList: true, subtree: true })
  })
  await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
  return page
}

test("one persisted row covers binary and rename changes and undo/redo use the selected turn", async t => {
  const page = await mount(t)
  const row = page.getByTestId("agent-turn-journal")
  await row.waitFor()
  assert.equal(await row.count(), 1)
  // 16 Nov 2026 (conversation contract): what the app notes about a turn is a line in the note voice, not a boxed
  // surface. The reference surface stays mounted to prove the row no longer wears it.
  const surfaceClass = await page.getByTestId("shared-timeline-reference").locator(":scope > div > div").getAttribute("class")
  assert.ok(surfaceClass, "the reference surface rendered")
  assert.equal(await row.evaluate((element, boxed) => [...element.querySelectorAll("div")].some(node => node.getAttribute("class") === boxed), surfaceClass), false, "the turn row is a note line, not a boxed surface")
  assert.match((await row.getAttribute("class")) ?? "", /text-platform-caption/u, "in the note voice")
  assert.equal(await page.getByRole("button", { name: "Legacy undo" }).count(), 0)
  assert.equal((await row.innerText()).includes(turn.id), false)
  assert.equal(await row.locator("details,button[disabled]").count(), 0)
  assert.match(await row.innerText(), /Modified: 1/u)
  await page.evaluate(() => {
    const observed: unknown[] = []
    ;(window as Window & { journalRefreshes?: unknown[] }).journalRefreshes = observed
    window.addEventListener("codevalanche:studio-workspace-files-changed", event => observed.push((event as CustomEvent).detail))
  })
  const requests: unknown[] = []
  let releaseRedo!: () => void
  const redoResponse = new Promise<void>(resolve => { releaseRedo = resolve })
  t.after(() => releaseRedo())
  let observeRedo!: () => void
  const redoRequested = new Promise<void>(resolve => { observeRedo = resolve })
  await page.route("**/agent-turns", async route => {
    const body = route.request().postDataJSON(); requests.push(body)
    if (body.action === "redo") { observeRedo(); await redoResponse }
    await route.fulfill({ json: { ok: true, turn: { ...turn, status: body.action === "undo" ? "undone" : "complete" } } })
  })
  await row.getByRole("button", { name: "Undo this turn’s changes" }).click()
  await row.getByRole("button", { name: "Redo" }).click()
  await redoRequested
  assert.deepEqual(requests, [{ runId: "selected-run", action: "undo" }, { runId: "selected-run", action: "redo" }])
  assert.deepEqual(await page.evaluate(() => (window as Window & { journalRefreshes?: unknown[] }).journalRefreshes), [{ workspaceId: "w" }], "a requested redo is not a completed persisted mutation")
  assert.equal(await row.getByRole("button").count(), 0, "the pending redo shows progress without a disabled action")
  releaseRedo()
  await row.getByRole("button", { name: "Undo this turn’s changes" }).waitFor()
  assert.deepEqual(await page.evaluate(() => (window as Window & { journalRefreshes?: unknown[] }).journalRefreshes), [{ workspaceId: "w" }, { workspaceId: "w" }])
})

test("conflicting human edits show paths and never claim an undo completed", async t => {
  const page = await mount(t)
  await page.route("**/agent-turns", route => route.fulfill({ status: 409, json: { ok: false, error: "private raw diagnostic", conflicts: ["fișier editat.txt"] } }))
  await page.getByRole("button", { name: "Undo this turn’s changes" }).click()
  const alert = page.getByRole("alert")
  await alert.waitFor()
  assert.match(await alert.innerText(), /fișier editat.txt/u)
  assert.equal((await page.locator("body").innerText()).includes("private raw diagnostic"), false)
  assert.equal(await page.getByRole("button", { name: "Redo", exact: true }).count(), 0)
})

test("undoing four journal changes asks first; Escape writes nothing and confirmation applies once", async t => {
  const four = { ...turn, changes: [...turn.changes, { path: "fourth.txt", kind: "modified" }] }
  const page = await mount(t, four)
  const requests: unknown[] = []
  await page.route("**/agent-turns", async route => {
    requests.push(route.request().postDataJSON())
    await route.fulfill({ json: { ok: true, turn: { ...four, status: "undone" } } })
  })
  const undo = page.getByRole("button", { name: "Undo this turn’s changes" })
  await undo.click()
  const confirmation = page.getByTestId("codevalanche-changed-files-undo-confirm")
  await confirmation.waitFor({ timeout: 1500 })
  assert.equal(requests.length, 0)
  await confirmation.press("Escape")
  assert.equal(await confirmation.count(), 0)
  assert.equal(requests.length, 0)
  await undo.click()
  await confirmation.getByTestId("codevalanche-changed-files-undo-confirm-confirm").click()
  await page.getByRole("button", { name: "Redo", exact: true }).waitFor()
  assert.deepEqual(requests, [{ runId: "selected-run", action: "undo" }])
})

for (const holder of [true, false]) for (const running of [true, false]) {
  test("overlap explains missing Undo for " + (holder ? "holder" : "second writer") + (running ? " while running" : " after completion"), async t => {
    const summary = holder ? { status: running ? "active" : "complete", counts: { created: 0, modified: 0, renamed: 0, deleted: 0 } } : null
    const page = await mount(t, null, running, { locale: "ro", summary, undoBlockedByOverlap: true })
    const note = page.getByRole("status")
    await note.waitFor({ timeout: 3000 })
    assert.match(await note.innerText(), /simultan.*folder/iu)
    assert.match(await note.innerText(), /nu pot fi anulate separat/iu)
    assert.equal(await page.evaluate(() => Boolean((window as any).__transientUndo)), false, "no transient legacy Undo")
    assert.equal(await page.getByRole("button").count(), 0)
  })
}

for (const summary of [null, { status: "unavailable", counts: { created: 0, modified: 0, renamed: 0, deleted: 0 } }]) {
  test("a command's changes without a snapshot are said, and a tool's card keeps its own Undo" + (summary ? " (snapshot lost)" : ""), async t => {
    const page = await mount(t, null, false, { locale: "ro", summary, commandsWithoutUndo: true })
    const note = page.getByRole("status")
    await note.waitFor({ timeout: 3000 })
    assert.equal(await note.innerText(), "Modificările făcute de comenzi în această tură nu pot fi anulate de aici.")
    assert.equal(await page.getByRole("button", { name: "Legacy undo" }).count(), 1)
    assert.equal(await page.getByRole("button").count(), 1)
  })
}

for (const [reason, said] of [
  ["copy_late", /nu a putut fi copiat la timp/u],
  ["copy_none", /nu există o copie/u],
  ["copy_pending", /prima copie a folderului nu este încă gata/u],
  ["lost", /nu a putut termina înregistrarea/u],
] as const) {
  test("a turn that changed files and has no Undo says why: " + reason, async t => {
    const summary = reason === "lost" ? { status: "unavailable", counts: { created: 0, modified: 0, renamed: 0, deleted: 0 } } : null
    const page = await mount(t, null, false, { locale: "ro", summary, undoUnavailable: reason, commandsWithoutUndo: true })
    const note = page.getByRole("status")
    await note.waitFor({ timeout: 3000 })
    assert.match(await note.innerText(), /^Modificările din această tură nu pot fi anulate de aici: /u)
    assert.match(await note.innerText(), said)
    assert.equal(await note.count(), 1)
    // Without a copy there is nothing the card's own Undo could put back.
    assert.equal(await page.getByRole("button", { name: "Legacy undo" }).count(), 0)
  })
}

test("while the first copy still goes on, later turns do not say it again and offer no Undo", async t => {
  const page = await mount(t, null, false, { locale: "ro", summary: null, undoUnavailable: "copy_waiting", commandsWithoutUndo: true })
  await page.waitForFunction(() => (globalThis as any).__journalReadsCompleted === 1)
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
  assert.equal(await page.getByRole("status").count(), 0)
  assert.equal(await page.getByRole("button", { name: "Legacy undo" }).count(), 0)
})

for (const [body, said] of [
  [{ ok: false, error: "-", agentWorking: true }, "Un agent lucrează acum în acest proiect. Poți încerca din nou după ce termină."],
  [{ ok: false, error: "-" }, "Modificarea nu a putut fi aplicată."],
] as const) {
  test("a refused undo says " + ("agentWorking" in body ? "that an agent is working" : "only that it failed when nothing more is known"), async t => {
    const page = await mount(t, turn, false, { locale: "ro", posted: () => ({ status: 409, json: body }) })
    await page.getByTestId("codevalanche-changed-files-undo").click()
    const alert = page.getByRole("alert")
    await alert.waitFor({ timeout: 3000 })
    assert.equal(await alert.innerText(), said)
    assert.equal(await page.getByTestId("codevalanche-changed-files-undo").count(), 1, "it can be tried again")
  })
}

test("no persisted snapshot produces no invented row or undo", async t => {
  const page = await mount(t, null)
  await page.waitForFunction(() => (globalThis as any).__journalReadsCompleted === 1)
  await page.evaluate(() => (globalThis as any).__journalFlush())
  assert.equal(await page.getByTestId("agent-turn-journal").count(), 0)
  assert.equal(await page.getByRole("button", { name: "Legacy undo" }).count(), 1)
})

test("a turn that changed no file shows no row, and no legacy undo either", async t => {
  const page = await mount(t, { ...turn, changes: [] })
  await page.waitForFunction(() => (globalThis as any).__journalReadsCompleted === 1)
  assert.equal(await page.getByRole("status").count(), 0)
  await page.getByRole("button", { name: "Legacy undo" }).waitFor({ state: "detached" })
  assert.equal(await page.getByTestId("agent-turn-journal").count(), 0)
  assert.equal(await page.getByRole("button", { name: "Legacy undo" }).count(), 0)
})

test("an interrupted recovered turn reports recovery without offering a second undo", async t => {
  const page = await mount(t, { ...turn, status: "interrupted" })
  const row = page.getByTestId("agent-turn-journal"); await row.waitFor()
  assert.match(await row.innerText(), /Interrupted turn recovered/u)
  assert.equal(await row.getByRole("button").count(), 0)
})

test("unavailable finished capture keeps the legacy review and offers no journal undo", async t => {
  const page = await mount(t, { ...turn, status: "unavailable" })
  const row = page.getByTestId("agent-turn-journal"); await row.waitFor()
  assert.match(await row.innerText(), /Turn history unavailable/u)
  assert.equal(await row.getByRole("button").count(), 0)
  assert.equal(await page.getByRole("button", { name: "Legacy undo" }).count(), 1)
})

// R4: a 503 (the journal host not bound yet after a restart) is asked again for about two minutes first (n10_r4_08).
for (const readStatus of [200, 500]) test(`a ${readStatus === 200 ? "malformed" : "failed"} journal read shows localized unavailable copy without diagnostics`, async t => {
  const page = await mount(t, { ...turn, status: "private raw diagnostic" }, false, { locale: "ro", readStatus })
  const row = page.getByTestId("agent-turn-journal"); await row.waitFor()
  assert.match(await row.innerText(), /Istoricul turei nu este disponibil/u)
  assert.equal(await row.getByRole("button", { name: "Reîncearcă", exact: true }).count(), 1)
  assert.equal(await page.getByRole("button", { name: "Legacy undo" }).count(), 1)
  const text = await page.locator("body").innerText()
  for (const diagnostic of ["private raw diagnostic", "Invalid turn journal", "Turn journal unavailable", "studio.turnJournal.unavailable"]) {
    assert.equal(text.includes(diagnostic), false)
  }
})

for (const status of [200, 500]) test(`a ${status === 200 ? "malformed" : "failed"} journal mutation shows localized failure without exposing its diagnostic or claiming an undo`, async t => {
  const page = await mount(t, turn, false, { locale: "ro" })
  await page.route("**/agent-turns", route => route.fulfill({ status, json: status === 200
    ? { ok: true, turn: { ...turn, changes: [{ path: "/private/raw diagnostic", kind: "created" }] } }
    : { ok: false, error: "private raw diagnostic" } }))
  const row = page.getByTestId("agent-turn-journal"); await row.waitFor()
  await row.getByRole("button").click()
  const alert = page.getByRole("alert"); await alert.waitFor()
  assert.equal(await alert.innerText(), "Modificarea nu a putut fi aplicată.")
  assert.equal((await page.locator("body").innerText()).includes("private raw diagnostic"), false)
  assert.equal(await row.getByRole("button", { name: "Refă", exact: true }).count(), 0)
})


test("a running turn whose capture is not published yet refreshes into the persisted row", async t => {
  let reads = 0
  const page = await mount(t, () => ++reads === 1 ? null : turn, true, { controlledClock: true })
  await page.waitForFunction(() => (globalThis as any).__journalRetryScheduled === 1)
  assert.equal(await page.getByRole("button").count(), 0)
  await page.clock.runFor(5000)
  const row = page.getByTestId("agent-turn-journal")
  await row.waitFor({ timeout: 7000 })
  assert.equal(reads, 2)
  assert.equal(await row.getByRole("button", { name: "Undo this turn’s changes" }).count(), 1)
})

// 3 Nov 2026 (Maintainer): while a turn runs the journal is often busy saving a large
// folder; that is not a failure to show under a reply that has only started.
test("a running turn whose journal read fails shows no row at all", async t => {
  const page = await mount(t, turn, true, { readStatus: 503, controlledClock: true })
  await page.waitForFunction(() => (globalThis as any).__journalRetryScheduled === 1)
  await page.clock.runFor(1500)
  assert.equal(await page.evaluate(() => (globalThis as any).__journalReadsCompleted), 1)
  assert.equal(await page.getByTestId("agent-turn-journal").count(), 0)
  assert.equal((await page.locator("body").innerText()).includes("CV-TURN"), false)
  await page.clock.runFor(3500)
  await page.waitForFunction(() => (globalThis as any).__journalRetryScheduled === 2)
  await page.evaluate(() => (globalThis as any).__journalFlush())
  assert.equal(await page.evaluate(() => (globalThis as any).__journalReadsCompleted), 2)
  assert.equal(await page.getByTestId("agent-turn-journal").count(), 0)
  assert.equal((await page.locator("body").innerText()).includes("CV-TURN"), false)
})

test("a hidden running row pauses its retries and reconciles exactly once when visible again", async t => {
  let reads = 0
  const page = await mount(t, () => ++reads === 1 ? null : turn, true, { controlledClock: true })
  await page.waitForFunction(() => (globalThis as any).__journalRetryScheduled === 1)
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" })
    document.dispatchEvent(new Event("visibilitychange"))
  })
  await page.clock.runFor(60_000)
  await page.evaluate(() => (globalThis as any).__journalFlush())
  assert.equal(await page.evaluate(() => (globalThis as any).__journalRetryScheduled), 1)
  assert.equal(reads, 1)
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })
    document.dispatchEvent(new Event("visibilitychange"))
    document.dispatchEvent(new Event("visibilitychange"))
  })
  await page.getByTestId("agent-turn-journal").waitFor({ timeout: 3500 })
  assert.equal(reads, 2)
})

test("compact counts retain the large undo confirmation and the full result supplies redo", async t => {
  const page = await mount(t, null, false, { summary: { status: "complete", counts: { created: 1, modified: 494, renamed: 3, deleted: 2 } } })
  const requests: unknown[] = []
  await page.route("**/agent-turns", route => {
    requests.push(route.request().postDataJSON())
    return route.fulfill({ json: { ok: true, turn: { ...turn, status: "undone" } } })
  })
  const row = page.getByTestId("agent-turn-journal")
  await row.waitFor()
  assert.match(await row.innerText(), /Modified: 494/u)
  await row.getByRole("button", { name: "Undo this turn’s changes" }).click()
  const confirmation = page.getByTestId("codevalanche-changed-files-undo-confirm")
  await confirmation.waitFor()
  assert.deepEqual(requests, [])
  await confirmation.getByTestId("codevalanche-changed-files-undo-confirm-confirm").click()
  await row.getByRole("button", { name: "Redo" }).waitFor()
  assert.deepEqual(requests, [{ runId: "selected-run", action: "undo" }])
})

test("selective Undo reads paths only on demand and submits only the checked indices from this revision", async t => {
  const page = await mount(t, null, false, { summary: { status:"complete", canSelect:true, counts:{ created:1, modified:1, renamed:1, deleted:0 } } })
  const choose = page.getByRole("button", { name: "Choose files to undo" })
  await choose.waitFor({ timeout: 8000 })
  const revision = "a".repeat(64)
  const posts: unknown[] = []
  let reads = 0
  await page.route("**/agent-turns?*", route => {
    reads++
    assert.equal(new URL(route.request().url()).searchParams.get("view"), "selection")
    return route.fulfill({ json: { ok: true, selection: { revision, changes:turn.changes, selectable:[0,1,2] } } })
  })
  await page.route("**/agent-turns", route => {
    const data = route.request().postDataJSON()
    posts.push(data)
    return route.fulfill({ json: { ok: true, turn: data.action === "redo" ? turn : { ...turn, status:"undone", undoneSelection:["mutat.txt"] } } })
  })
  await choose.click()
  const modal = page.getByRole("alertdialog")
  await modal.getByRole("checkbox").first().waitFor()
  assert.equal(await modal.getByRole("checkbox").count(), 3)
  assert.equal(await modal.getByRole("button", { name:/Undo selected changes/u }).isDisabled(), true)
  await modal.getByRole("checkbox").first().check()
  await page.keyboard.press("Escape")
  assert.equal(posts.length,0)
  await choose.click()
  const rename = modal.getByRole("checkbox", { name:/vechi\.txt.*mutat\.txt/u })
  await rename.check()
  assert.equal(await modal.getByRole("checkbox",{checked:true}).count(),1)
  await modal.getByRole("button", { name:/Undo selected changes/u }).click()
  const row = page.getByTestId("agent-turn-journal")
  await row.getByText(/Selected changes undone/u).waitFor()
  assert.doesNotMatch(await row.innerText(),/Modified: 1/u)
  assert.deepEqual(posts,[{runId:"selected-run",action:"undoSelected",revision,indices:[2]}])
  await row.getByRole("button",{name:"Redo"}).click()
  await choose.waitFor()
  assert.equal(reads,2)
  assert.deepEqual(posts[1],{runId:"selected-run",action:"redo"})
})

test("a malformed file selection never submits a whole-turn Undo", async t => {
  const page = await mount(t, null, false, { summary: { status:"complete", canSelect:true, counts:{ created:1, modified:1, renamed:1, deleted:0 } } })
  const choose = page.getByRole("button",{name:"Choose files to undo"})
  await choose.waitFor({ timeout:8000 })
  await page.route("**/agent-turns?*", route => route.fulfill({ json:{ ok:true, selection:{ revision:"a".repeat(64), changes:[{path:"../unsafe",kind:"modified"}],selectable:[0] } } }))
  let posts = 0
  await page.route("**/agent-turns", route => { posts++;return route.abort() })
  await choose.click()
  const modal = page.getByRole("alertdialog")
  await modal.getByRole("alert").waitFor()
  assert.equal(await modal.getByRole("checkbox").count(),0)
  assert.doesNotMatch(await modal.innerText(), /unsafe/u)
  await page.keyboard.press("Escape")
  assert.equal(posts,0)
})

test("the Romanian picker filters a long list without losing selection or submitting hidden rows twice", async t => {
  const page = await mount(t, null, false, { locale: "ro", summary: { status:"complete", canSelect:true, counts:{ created:0, modified:52, renamed:0, deleted:0 } } })
  const choose = page.getByRole("button",{name:"Alege fișierele"})
  await choose.waitFor()
  const changes = Array.from({length:52}, (_, i) => ({ path: "docs/fișier-" + i + ".md", kind:"modified" }))
  const revision = "f".repeat(64)
  await page.route("**/agent-turns?*", route => route.fulfill({ json:{ ok:true, selection:{ revision, changes, selectable: changes.map((_,i) => i) } } }))
  const posts: unknown[] = []
  await page.route("**/agent-turns", route => {
    posts.push(route.request().postDataJSON())
    return route.fulfill({ status:409, json:{ok:false, conflicts:["docs/fișier-51.md"]} })
  })
  await choose.click()
  const modal = page.getByRole("alertdialog")
  const search = modal.getByRole("searchbox")
  await search.waitFor()
  assert.equal(await modal.getByRole("checkbox").count(),40)
  await modal.getByRole("checkbox").first().check()
  await search.fill("FIȘIER-51")
  await modal.getByRole("checkbox", { name: /fișier-51/u }).check()
  await modal.getByRole("button",{name:/Anulează modificările alese \(2\)/u}).click()
  await page.getByRole("alert").getByText("docs/fișier-51.md").waitFor()
  assert.deepEqual(posts,[{runId:"selected-run",action:"undoSelected",revision,indices:[0,51]}])
  await choose.waitFor()
})

const halfway = (status: string) => ({ summary: { status, counts: { created: 0, modified: 3, renamed: 0, deleted: 0 } }, needsRestore: true })

test("an Undo cut off when the app closed ends by itself when its conversation is opened again", async t => {
  const posts: unknown[] = []
  const page = await mount(t, null, false, { ...halfway("complete"), posted: body => {
    posts.push(body)
    return { json: { ok: true, turn: { ...turn, status: "undone" } } }
  } })
  const row = page.getByTestId("agent-turn-journal")
  await row.getByRole("button", { name: "Redo" }).waitFor()
  assert.match(await row.innerText(), /Undone/u)
  assert.deepEqual(posts, [{ runId: "selected-run", action: "restore" }], "asked once, without a press")
})

test("an interrupted Undo that cannot end now says so and can be pressed again", async t => {
  let tries = 0
  const page = await mount(t, null, false, { ...halfway("complete"), posted: () => {
    tries += 1
    return tries === 1 ? { status: 503, json: { ok: false, error: "private" } } : { json: { ok: true, turn: { ...turn, status: "undone" } } }
  } })
  await page.getByRole("alert").waitFor()
  await page.getByRole("button", { name: "Restore files?" }).click()
  await page.getByRole("button", { name: "Redo" }).waitFor()
  assert.equal(tries, 2)
})

test("a turn that itself stopped halfway still waits for the person", async t => {
  const posts: unknown[] = []
  const page = await mount(t, null, false, { ...halfway("active"), posted: body => { posts.push(body); return { json: { ok: true, turn } } } })
  await page.getByRole("button", { name: "Restore files?" }).waitFor()
  // Two painted frames: the row's effects have run, so a request of its own would be out.
  await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
  assert.deepEqual(posts, [])
})

test("a later turn seals only its interrupted predecessor and offers Undo without a restore click", async t => {
  const posts: unknown[] = []
  const page = await mount(t, null, false, {
    ...halfway("active"), locale: "ro", secondRow: true,
    posted: body => { posts.push(body); return { json: { ok: true, turn: { ...turn, status: "undone" } } } },
  })
  const restore = page.getByRole("button", { name: "Restaurezi fișierele?", exact: true })
  await restore.nth(1).waitFor()
  const reads: string[] = []
  await page.route("**/agent-turns?*", route => {
    const run = new URL(route.request().url()).searchParams.get("runId")!
    reads.push(run)
    const snapshot = run === "selected-run"
      ? { summary: { status: "complete", counts: { created: 0, modified: 15, renamed: 0, deleted: 0 } }, needsRestore: false }
      : halfway("active")
    return route.fulfill({ json: { ok: true, ...snapshot } })
  })
  const changed = (workspaceId: string | null) => page.evaluate(id => {
    window.dispatchEvent(new CustomEvent("codevalanche:studio-workspace-files-changed", { detail: { workspaceId: id } }))
    return new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  }, workspaceId)
  await changed("another-workspace")
  assert.deepEqual(reads, [])
  await changed(null)
  const undo = page.getByRole("button", { name: "Anulează modificările acestei ture", exact: true })
  await undo.waitFor({ timeout: 5000 })
  await restore.waitFor()
  assert.deepEqual(reads.sort(), ["other-run", "selected-run"])
  assert.deepEqual(posts, [])
  await undo.click()
  const confirmation = page.getByTestId("codevalanche-changed-files-undo-confirm-confirm")
  await confirmation.waitFor()
  assert.deepEqual(posts, [])
  await confirmation.click()
  await page.getByRole("button", { name: "Refă", exact: true }).waitFor()
  assert.deepEqual(posts, [{ runId: "selected-run", action: "undo" }])
  await restore.waitFor()
  assert.equal(await restore.count(), 1)
})
