// "What's new" from codevalanche.com (25 Nov 2026): a wording fix without a new
// build. Asked only while the window is open, plain text only, and any failure
// keeps the installer's text without saying anything.

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS } from "../../lib/client-runtime/codevalancheRouteRequest.ts"

import {
  CODEVALANCHE_DESKTOP_WHATS_NEW_ONLINE_PATH,
  fetchCodevalancheDesktopWhatsNewOnline,
  parseCodevalancheDesktopWhatsNewOnline,
  selectCodevalancheDesktopWhatsNewOnlineNotes,
} from "../../lib/desktop/codevalancheDesktopWhatsNewOnline.ts"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../../lib/localization/codevalancheLocaleCatalog.ts"

const ROOT = path.resolve(import.meta.dirname, "../..")
const copy = (headline: string) => ({
  headline,
  summary: "Short line.",
  sections: [{ title: "Faster", body: "Answers appear sooner." }, { title: "Stop", body: "Stop stops.", detail: "Also for agents." }],
})
const answer = (notes: unknown) => ({ ok: true, notes })

test("the shell's answer becomes notes; this version is picked, also written as a test build", () => {
  const notes = parseCodevalancheDesktopWhatsNewOnline(answer([
    { version: "1.1.76", copy: { en: copy("New"), ro: copy("Nou") } },
    { version: "1.1.75.3", copy: { en: copy("Test build") } },
  ]))
  assert.equal(notes.length, 2)
  assert.equal(selectCodevalancheDesktopWhatsNewOnlineNotes(notes, "1.1.76")?.copy.ro?.headline, "Nou")
  assert.equal(selectCodevalancheDesktopWhatsNewOnlineNotes(notes, "1.1.75+3")?.copy.en.headline, "Test build")
  assert.equal(selectCodevalancheDesktopWhatsNewOnlineNotes(notes, "1.1.74"), null)
})

test("anything off the plain-text shape is dropped whole", () => {
  for (const body of [
    null,
    { ok: false },
    answer("x"),
    answer([{ version: "1.1.76", copy: { ro: copy("no English") } }]),
    answer([{ version: "1.1.76", copy: { en: copy("<a href='x'>link</a>") } }]),
    answer([{ version: "1.1.76", copy: { en: copy("two\nlines") } }]),
    answer([{ version: "1.1.76", copy: { en: copy("x".repeat(121)) } }]),
    answer([{ version: "1.1.76", copy: { en: { headline: "x", summary: "y", sections: [] } } }]),
  ]) assert.deepEqual(parseCodevalancheDesktopWhatsNewOnline(body), [], JSON.stringify(body))
})

test("one request to the shell route only; failures and other versions give null", async () => {
  const asked: string[] = []
  const reply = (status: number, body: unknown) => (async (url: string | URL | Request) => {
    asked.push(String(url))
    return new Response(JSON.stringify(body), { status })
  }) as typeof fetch
  const signal = new AbortController().signal
  assert.equal((await fetchCodevalancheDesktopWhatsNewOnline("1.1.76", signal, reply(200, answer([{ version: "1.1.76", copy: { en: copy("New") } }]))))?.copy.en.headline, "New")
  assert.equal(await fetchCodevalancheDesktopWhatsNewOnline("1.1.77", signal, reply(200, answer([{ version: "1.1.76", copy: { en: copy("New") } }]))), null)
  assert.equal(await fetchCodevalancheDesktopWhatsNewOnline("1.1.76", signal, reply(503, { ok: false })), null)
  assert.equal(await fetchCodevalancheDesktopWhatsNewOnline("1.1.76", signal, (async () => { throw new Error("offline") }) as typeof fetch), null)
  assert.deepEqual([...new Set(asked)], [CODEVALANCHE_DESKTOP_WHATS_NEW_ONLINE_PATH])
})

for (const end of ["deadline", "dialog close"] as const) {
  test("silent native notes keep the bundled copy after " + end, async t => {
    const calls: Array<{ path: string; init?: RequestInit }> = []
    t.mock.method(globalThis, "fetch", (path: string, init?: RequestInit) => {
      calls.push({ path, init })
      const signal = init?.signal
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true })
      })
    })
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const caller = new AbortController()
    const outcomes: unknown[] = []
    void fetchCodevalancheDesktopWhatsNewOnline("1.1.76", caller.signal).then(result => outcomes.push(result))
    assert.equal(calls[0]?.path, CODEVALANCHE_DESKTOP_WHATS_NEW_ONLINE_PATH)
    assert.equal(calls[0]?.init?.cache, "no-store")
    const transportSignal = calls[0]?.init?.signal
    assert.ok(transportSignal)
    t.mock.timers.tick(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS - 1)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(outcomes, [])
    assert.equal(transportSignal.aborted, false)

    if (end === "deadline") t.mock.timers.tick(1)
    else caller.abort()
    await new Promise<void>(resolve => setImmediate(resolve))

    assert.deepEqual(outcomes, [null], "the existing bundled-copy fallback receives a settled result")
    assert.equal(transportSignal.aborted, true)
    assert.equal(caller.signal.aborted, end === "dialog close")
    assert.equal(calls.length, 1)
  })
}

test("the gate asks only while What's new is open and renders the text through the same dialog", () => {
  const gate = readFileSync(path.join(ROOT, "app/studio/settings/_components/CodevalancheDesktopWhatsNewGate.tsx"), "utf8")
  assert.match(gate, /const onlineVersion = visibleRelease\?\.kind === "card"\s*\? \(notesOpen \? visibleRelease\.notes\.version : null\)/u)
  assert.equal(gate.match(/fetchCodevalancheDesktopWhatsNewOnline\(/gu)?.length, 1)
  assert.match(gate, /selectCodevalancheDesktopWhatsNewCopy\(online \?\? visibleRelease\.notes/u)
  assert.doesNotMatch(gate, /dangerouslySetInnerHTML/u)
  const card = readFileSync(path.join(ROOT, "app/studio/settings/_components/CodevalancheDesktopWhatsNewCard.tsx"), "utf8")
  assert.doesNotMatch(card, /dangerouslySetInnerHTML|href=\{[^}]*copy/u)
})

test("the shell route knows the same languages and the one site address", () => {
  const route = readFileSync(path.join(ROOT, "desktop/src-tauri/src/native_route_whats_new_online.rs"), "utf8")
  // The shell reads the list written from the texts' one home, so it cannot fall behind.
  assert.match(route, /pub const LOCALES: &\[&str\] = include!\("\.\.\/\.\.\/\.\.\/lib\/localization\/generated\/ui_locales\.rs"\);/u)
  const list = readFileSync(path.join(ROOT, "lib/localization/generated/ui_locales.rs"), "utf8")
  assert.deepEqual([...list.matchAll(/"([^"]+)"/gu)].map((m) => m[1]).sort(), [...CODEVALANCHE_UI_LOCALE_TAGS].sort())
  assert.match(route, /pub const SOURCE_URL: &str = "https:\/\/codevalanche\.com\/desktop\/whats-new\.json";/u)
  assert.match(route, /bearer: "",\s*\n\s*apikey: "",/u)
})
