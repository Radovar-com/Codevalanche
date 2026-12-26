// This PC's load (18 Dec 2026, brief "Resursele PC-ului", part B): the sidebar notice that
// the PC works too hard, with Force stop through the existing Stop and a "Hide" remembered per
// machine, and the Activity panel's Machine load card, which watches the PC only while shown.
// The real components mount in Chromium against a fake source shaped like HostLoadSnapshot v1.
import assert from "node:assert/strict"
import test from "node:test"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../../lib/localization/bundles/enStudio.ts"
import {
  buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB,
  CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {
  hideCodevalancheHostPressure, nextCodevalancheLocalMidnight, resolveCodevalancheHostPressureHidden,
} from "../../app/studio/_components/codevalancheHostLoadModel.ts"
import { resolveCodevalancheHostLoadStopTarget } from "../../app/studio/_components/codevalancheHostLoadStopTarget.ts"

const GB = 1024 ** 3
function snapshot(overall: "none" | "elevated" | "severe", extra: Record<string, unknown> = {}) {
  const signal = (level: string) => ({ level, since: level === "none" ? null : 1 })
  return {
    v: 1, sampledAt: 1, hostName: "PC-ONE",
    pressure: { overall, memory: signal(overall), cpu: signal("none"), disk: signal("none"), io: signal(overall === "severe" ? "elevated" : "none") },
    cpu: { usedPercent: 37 },
    memory: { availableBytes: 2 * GB, totalBytes: 32 * GB, commitPercent: null },
    drives: [
      { mount: "C:", freeBytes: 400 * GB, totalBytes: 953 * GB, usedByCodevalanche: false, level: "none" },
      { mount: "E:", freeBytes: 12 * GB, totalBytes: 1863 * GB, usedByCodevalanche: true, level: "elevated" },
    ],
    heaviest: [
      { conversationId: "c1", runId: "run-1", kind: "agent", label: "Fix the login page", cpuPercent: 41, memoryBytes: 2 * GB },
      { conversationId: "c2", runId: "run-2", kind: "cli", label: "Translate the docs", cpuPercent: 20, memoryBytes: GB },
      { conversationId: null, runId: null, kind: "other", label: "Indexer", cpuPercent: 5, memoryBytes: GB / 2 },
    ],
    ...extra,
  }
}

const FAKE_SOURCE = `
  window.watchers = 0
  window.watchCalls = 0
  const listeners = new Set()
  window.hostLoadSource = { watch(listener) {
    window.watchers += 1; window.watchCalls += 1; listeners.add(listener)
    if (window.lastSnapshot) listener(window.lastSnapshot)
    return () => { window.watchers -= 1; listeners.delete(listener) }
  } }
  window.emit = snapshot => { window.lastSnapshot = snapshot; for (const listener of [...listeners]) listener(snapshot) }
`

async function mountNotice(t: test.TestContext, translator = CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB) {
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioSidebarHostPressureNotice } from "@/app/studio/_components/CodevalancheStudioSidebarHostPressureNotice"
      import { CodevalancheHostLoadSourceContext } from "@/app/studio/_components/codevalancheHostLoadSource"
      ${FAKE_SOURCE}
      window.stopped = []
      const forceStop = async runId => { window.stopped.push(runId); return window.stopResult ?? "stopping" }
      createRoot(document.getElementById("root")).render(
        <CodevalancheHostLoadSourceContext.Provider value={window.hostLoadSource}>
          <div style={{ width: 240 }}><CodevalancheStudioSidebarHostPressureNotice forceStop={forceStop} storage={window.localStorage} /></div>
        </CodevalancheHostLoadSourceContext.Provider>)
      window.__ready = true
    `,
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": translator },
  })
  return openCodevalancheChromiumBundle(t, script)
}

test("the notice shows only under pressure, names the worst signal and stops a run through Stop", async t => {
  const { page, errors } = await mountNotice(t)
  await page.waitForFunction("window.watchers === 1")
  const notice = page.getByTestId("codevalanche-sidebar-host-pressure")
  await page.evaluate(s => (window as any).emit(s), snapshot("none"))
  await page.waitForTimeout(50)
  assert.equal(await notice.count(), 0, "no notice while the pressure is none")

  await page.evaluate(s => (window as any).emit(s), snapshot("severe"))
  await notice.waitFor()
  const text = await notice.innerText()
  // The worst signal first, the others under it, in plain words.
  assert.match(text, /^This PC is out of memory\n+This PC's disk is very busy/u)
  assert.match(text, /Fix the login page/u)
  assert.match(text, /Processor 41% · 2\sGB/u)
  // Only runs the existing Stop can reach get the button; the indexer has none.
  const stops = page.getByTestId("codevalanche-host-pressure-force-stop")
  assert.equal(await stops.count(), 2)
  await page.getByRole("button", { name: "Force stop Fix the login page" }).click()
  await page.waitForFunction("window.stopped.length === 1")
  assert.deepEqual(await page.evaluate("window.stopped"), ["run-1"])
  await page.getByText("Stopping…").waitFor()
  assert.equal(await stops.count(), 1)
  assert.deepEqual(errors.filter(error => !error.includes("/api/codevalanche-desktop/settings")), [])
})

test("\"until it clears\" hides the notice until the pressure drops to none and rises again", async t => {
  const { page, errors } = await mountNotice(t)
  await page.waitForFunction("window.watchers === 1")
  const notice = page.getByTestId("codevalanche-sidebar-host-pressure")
  await page.evaluate(s => (window as any).emit(s), snapshot("elevated"))
  await notice.waitFor()
  assert.match(await notice.innerText(), /^This PC's memory is almost full/u)
  await page.getByRole("button", { name: "Hide this notice" }).click()
  await page.getByRole("menuitem", { name: "Until it clears" }).click()
  await notice.waitFor({ state: "detached" })
  assert.deepEqual(JSON.parse(await page.evaluate("localStorage.getItem('codevalanche.studio.host-pressure-hidden.v1')") as string), { "PC-ONE": { mode: "untilClear" } })
  // Still watching: it must see the pressure clear.
  assert.equal(await page.evaluate("window.watchers"), 1)
  await page.evaluate(s => (window as any).emit(s), snapshot("severe"))
  await page.waitForTimeout(50)
  assert.equal(await notice.count(), 0, "still hidden while the pressure lasts")
  await page.evaluate(s => (window as any).emit(s), snapshot("none"))
  await page.waitForFunction("JSON.parse(localStorage.getItem('codevalanche.studio.host-pressure-hidden.v1')||'{}')['PC-ONE'] === undefined")
  await page.evaluate(s => (window as any).emit(s), snapshot("elevated"))
  await notice.waitFor()
  assert.deepEqual(errors.filter(error => !error.includes("/api/codevalanche-desktop/settings")), [])
})

test("a timed hide lets go of the measurement and is kept per machine", async t => {
  const { page, errors } = await mountNotice(t)
  await page.waitForFunction("window.watchers === 1")
  const notice = page.getByTestId("codevalanche-sidebar-host-pressure")
  await page.evaluate(s => (window as any).emit(s), snapshot("elevated"))
  await notice.waitFor()
  await page.getByRole("button", { name: "Hide this notice" }).click()
  await page.getByRole("menuitem", { name: "For 1 hour" }).click()
  await notice.waitFor({ state: "detached" })
  await page.waitForFunction("window.watchers === 0")
  const stored = JSON.parse(await page.evaluate("localStorage.getItem('codevalanche.studio.host-pressure-hidden.v1')") as string)
  assert.equal(stored["PC-ONE"].mode, "until")
  const leftMs = stored["PC-ONE"].until - await page.evaluate("Date.now()") as number
  assert.ok(leftMs > 59 * 60_000 && leftMs <= 60 * 60_000, `about an hour, got ${leftMs}`)
  assert.deepEqual(errors.filter(error => !error.includes("/api/codevalanche-desktop/settings")), [])
})

test("the notice speaks the reader's language", async t => {
  const { page, errors } = await mountNotice(t, CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB)
  await page.waitForFunction("window.watchers === 1")
  await page.evaluate(s => (window as any).emit(s), snapshot("elevated"))
  const notice = page.getByTestId("codevalanche-sidebar-host-pressure")
  await notice.waitFor()
  assert.match(await notice.innerText(), /^Acest PC are memoria aproape plină/u)
  assert.equal(await page.getByRole("button", { name: "Oprește forțat Fix the login page" }).count(), 1)
  assert.deepEqual(errors.filter(error => !error.includes("/api/codevalanche-desktop/settings")), [])
})

test("the Machine load card watches only while the panel shows it", async t => {
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioActivityMachineLoadSection } from "@/app/studio/_components/CodevalancheStudioActivityMachineLoadSection"
      import { CodevalancheHostLoadSourceContext } from "@/app/studio/_components/codevalancheHostLoadSource"
      ${FAKE_SOURCE}
      const root = createRoot(document.getElementById("root"))
      window.show = (open, visible) => root.render(
        <CodevalancheHostLoadSourceContext.Provider value={window.hostLoadSource}>
          <div style={{ width: 320 }}><CodevalancheStudioActivityMachineLoadSection open={open} visible={visible} /></div>
        </CodevalancheHostLoadSourceContext.Provider>)
      window.show(false, true)
      window.__ready = true
    `,
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/ui/activity-inbox-copy": `exports.getCodevalancheActivityInboxModuleCopy = id => ({ label: id === "machine_load" ? "Machine load" : id, description: "" })`,
    },
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  await page.waitForTimeout(50)
  assert.equal(await page.evaluate("window.watchCalls"), 0, "a closed panel measures nothing")
  await page.evaluate("window.show(true, true)")
  await page.waitForFunction("window.watchers === 1")
  await page.evaluate(s => (window as any).emit(s), snapshot("elevated"))
  const card = page.getByTestId("activity-machine-load")
  await card.waitFor()
  const text = await card.innerText()
  assert.match(text, /Processor\s*37%/u)
  assert.match(text, /Memory\s*High\s*2\sGB free of 32\sGB/u)
  // The drive Codevalanche works on comes first and carries the badge.
  const meters = page.locator('[data-slot="load-meter"]')
  assert.equal(await meters.count(), 4)
  assert.match(await meters.nth(2).innerText(), /^E:\s*Codevalanche/u)
  assert.equal(await page.getByTestId("activity-machine-load-codevalanche-drive").count(), 1)
  assert.equal(await meters.nth(2).getAttribute("data-level"), "elevated")
  // A drive row says what is wrong with it, not a generic "High" next to its free space.
  assert.match(await meters.nth(2).innerText(), /Low space\s*12\sGB free/u)
  assert.doesNotMatch(await meters.nth(2).innerText(), /High/u)
  // Hidden module, then closed panel: both let go at once.
  await page.evaluate("window.show(true, false)")
  await page.waitForFunction("window.watchers === 0")
  assert.equal(await card.count(), 0)
  await page.evaluate("window.show(true, true)")
  await page.waitForFunction("window.watchers === 1")
  await page.evaluate("window.show(false, true)")
  await page.waitForFunction("window.watchers === 0")
  assert.deepEqual(errors.filter(error => !error.includes("/api/codevalanche-desktop/settings")), [])
})

test("hide rules", () => {
  const now = new Date(2026, 11, 18, 22, 15).getTime()
  assert.equal(nextCodevalancheLocalMidnight(now), new Date(2026, 11, 19, 0, 0).getTime())
  const tomorrow = hideCodevalancheHostPressure("tomorrow", now)
  assert.deepEqual(resolveCodevalancheHostPressureHidden(tomorrow, "none", now), { hidden: true, keep: tomorrow })
  assert.deepEqual(resolveCodevalancheHostPressureHidden(tomorrow, "severe", new Date(2026, 11, 19, 0, 1).getTime()), { hidden: false, keep: null })
  assert.deepEqual(resolveCodevalancheHostPressureHidden({ mode: "untilClear" }, null, now), { hidden: true, keep: { mode: "untilClear" } })
  assert.deepEqual(resolveCodevalancheHostPressureHidden({ mode: "untilClear" }, "none", now), { hidden: false, keep: null })
})

test("Force stop aims at the conversation's live run, not the turn that started the process", () => {
  const item = (runId: string, conversationId: string, status: string, extra: Record<string, unknown> = {}) =>
    ({ runId, conversationId, status, liveness: "live", cancelRequested: false, ...extra }) as never
  const heavy = { conversationId: "c1", runId: "turn-1", kind: "agent" as const, label: "Fix", cpuPercent: 40, memoryBytes: GB }
  // The agent is kept alive between turns: the process was started by turn-1, the live turn is turn-3.
  assert.equal(resolveCodevalancheHostLoadStopTarget([item("turn-3", "c1", "running")], heavy), "turn-3")
  // Nothing live in the conversation: nothing to stop, so no button.
  assert.equal(resolveCodevalancheHostLoadStopTarget([item("turn-3", "c1", "finished")], heavy), null)
  assert.equal(resolveCodevalancheHostLoadStopTarget([item("turn-3", "c1", "running", { cancelRequested: true })], heavy), null)
  assert.equal(resolveCodevalancheHostLoadStopTarget([item("turn-3", "c1", "running", { liveness: "stale" })], heavy), null)
  // Without a conversation, the sampled run itself if it is still live.
  assert.equal(resolveCodevalancheHostLoadStopTarget([item("turn-1", "c9", "waiting_approval")], { ...heavy, conversationId: null }), "turn-1")
})

test("without a provided source the screens watch the shell's bridge, and give the lease back", async t => {
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioActivityMachineLoadSection } from "@/app/studio/_components/CodevalancheStudioActivityMachineLoadSection"
      window.calls = []
      let send = null
      window.codevalancheDesktop = { hostLoad: {
        watch: async id => { window.calls.push(["watch", id ?? null]); return { ok: true, watcherId: "w1", snapshot: null } },
        unwatch: async id => { window.calls.push(["unwatch", id]); return { ok: true } },
        snapshot: async () => ({ ok: true, snapshot: null }),
        onSnapshot: callback => { send = callback; return () => { send = null } },
      } }
      window.emit = snapshot => send && send(snapshot)
      const root = createRoot(document.getElementById("root"))
      window.show = open => root.render(<div style={{ width: 320 }}><CodevalancheStudioActivityMachineLoadSection open={open} visible /></div>)
      window.show(true)
      window.__ready = true
    `,
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/ui/activity-inbox-copy": `exports.getCodevalancheActivityInboxModuleCopy = () => ({ label: "Machine load", description: "" })`,
    },
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  await page.waitForFunction("window.calls.length === 1")
  assert.deepEqual(await page.evaluate("window.calls"), [["watch", null]])
  await page.getByTestId("activity-machine-load-loading").waitFor({ state: "attached" })
  await page.evaluate(s => (window as any).emit(s), snapshot("none"))
  await page.getByTestId("activity-machine-load").waitFor()
  await page.evaluate("window.show(false)")
  await page.waitForFunction("window.calls.some(call => call[0] === 'unwatch')")
  assert.deepEqual(await page.evaluate("window.calls"), [["watch", null], ["unwatch", "w1"]])
  assert.deepEqual(errors.filter(error => !error.includes("/api/codevalanche-desktop/settings")), [])
})

test("the card and notice share one lease and discard stale readings across hide and freeze", async t => {
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioActivityMachineLoadSection } from "@/app/studio/_components/CodevalancheStudioActivityMachineLoadSection"
      import { CodevalancheStudioSidebarHostPressureNotice } from "@/app/studio/_components/CodevalancheStudioSidebarHostPressureNotice"
      const listeners = new Set()
      const leases = new Set()
      let started = 0
      let renewed = 0
      let cached = null
      window.counts = () => [started, renewed, leases.size, listeners.size]
      window.codevalancheDesktop = { hostLoad: {
        watch: async id => {
          if (id) renewed++
          else id = "watch-" + (++started)
          leases.add(id)
          return { ok: true, watcherId: id, snapshot: cached }
        },
        unwatch: async id => { leases.delete(id) },
        snapshot: async () => { throw new Error("unexpected poll") },
        onSnapshot: fn => { listeners.add(fn); return () => listeners.delete(fn) },
      } }
      window.emit = s => {
        cached = s
        for (const fn of listeners) fn(s)
      }
      window.visibility = state => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: state })
        document.dispatchEvent(new Event("visibilitychange"))
      }
      const root = createRoot(document.getElementById("root"))
      window.show = open => root.render(<>
        <CodevalancheStudioSidebarHostPressureNotice />
        <CodevalancheStudioActivityMachineLoadSection open={open} visible />
      </>)
      window.show(true)
      window.__ready = true
    `,
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/ui/activity-inbox-copy": `exports.getCodevalancheActivityInboxModuleCopy = () => ({ label: "Machine load", description: "" })`,
    },
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { fakeClock: true })
  const counts = () => page.evaluate("window.counts()")
  const card = page.getByTestId("activity-machine-load")
  const notice = page.getByTestId("codevalanche-sidebar-host-pressure")
  await page.waitForFunction("window.counts()[0] > 0")
  await page.evaluate(s => (window as any).emit({ ...s, sampledAt: Date.now() }), snapshot("severe"))
  await card.waitFor()
  await notice.waitFor()
  await page.clock.runFor(10_010)
  const watching = await counts()
  await page.evaluate("window.visibility('hidden')")
  await page.clock.runFor(40_000)
  const hidden = await counts()
  await page.evaluate("document.dispatchEvent(new Event('freeze')); window.visibility('visible')")
  await page.clock.runFor(100)
  const frozen = await counts()
  await page.evaluate("document.dispatchEvent(new Event('resume')); window.visibility('visible')")
  await page.clock.runFor(100)
  const resumed = await counts()
  const stale = [await card.count(), await notice.count()]
  t.diagnostic(JSON.stringify({ watching, hidden, frozen, resumed, stale }))
  assert.deepEqual(watching, [1, 1, 1, 1])
  assert.deepEqual(hidden, [1, 1, 0, 0])
  assert.deepEqual(frozen, hidden)
  assert.deepEqual(resumed, [2, 1, 1, 1])
  assert.deepEqual(stale, [0, 0])
  await page.evaluate(s => (window as any).emit(s), snapshot("severe"))
  await page.clock.runFor(100)
  assert.equal(await notice.count(), 0, "queued pressure from before suspension stays hidden")
  await page.getByTestId("activity-machine-load-loading").waitFor({ state: "attached" })
  await page.evaluate(s => (window as any).emit({ ...s, sampledAt: Date.now() }), snapshot("none", { cpu: { usedPercent: 12 } }))
  await card.waitFor()
  assert.match(await card.innerText(), /Processor\s*12%/u)
  assert.equal(await notice.count(), 0)
  await page.evaluate("window.show(false)")
  await card.waitFor({ state: "detached" })
  assert.deepEqual(await counts(), resumed)
  await page.evaluate("window.show(true)")
  await card.waitFor()
  assert.deepEqual(await counts(), resumed)
  await page.evaluate("document.dispatchEvent(new Event('freeze'))")
  await page.waitForFunction("window.counts()[2] === 0")
  await page.evaluate("document.dispatchEvent(new Event('resume'))")
  await page.clock.runFor(100)
  assert.deepEqual(await counts(), [3, 1, 1, 1])
  assert.equal(await card.count(), 0, "even a short suspension invalidates the previous reading")
  await page.evaluate(s => (window as any).emit({ ...s, sampledAt: Date.now() }), snapshot("none"))
  await card.waitFor()
  assert.match(await card.innerText(), /Processor\s*37%/u)
  assert.deepEqual(errors.filter(error => !error.includes("/api/codevalanche-desktop/settings")), [])
})

test("the pressure notice leaves an unconfirmed Stop actionable without claiming failure", async t => {
  const { page, errors } = await mountNotice(t)
  await page.waitForFunction("window.watchers === 1")
  await page.route("**/api/codevalanche-desktop/settings", route => route.fulfill({ json: { ok: true, settings: {} } }))
  await page.evaluate(s => {
    const fixture = Object.assign(window, { stopResult: "unconfirmed" })
    if (!("emit" in fixture) || typeof fixture.emit !== "function") throw new Error("Missing host load source")
    fixture.emit(s)
  }, snapshot("severe"))
  const stop = page.getByRole("button", { name: "Force stop Fix the login page" })
  await stop.click()
  const message = CODEVALANCHE_STUDIO_MESSAGES_EN["studio.core.agentBackgroundWorkStoppedUnconfirmed"]
  await page.getByText(String(message), { exact: true }).waitFor()
  assert.equal(await stop.isEnabled(), true)
  assert.deepEqual(await page.evaluate("window.stopped"), ["run-1"])
  assert.equal(await page.getByText("Stopping…", { exact: true }).count(), 0)
  assert.deepEqual(errors, [])
})
