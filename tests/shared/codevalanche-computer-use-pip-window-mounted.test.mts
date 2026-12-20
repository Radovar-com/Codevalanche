import assert from "node:assert/strict"
import test, { after, before, type TestContext } from "node:test"
import { chromium, expect, type Browser } from "@playwright/test"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

// The real PiP page and browser controller live in separate renderers. Only
// synthetic responses enter these pages. No native target or input is opened.
const pipEntry = `
  import React from "react"
  import { createRoot } from "react-dom/client"
  import Pip from "@/app/studio/computer-use-pip/page"
  const pending = []
  const calls = []
  window.fetch = (url, init) => new Promise(resolve => {
    const body = JSON.parse(init.body)
    calls.push({url, method: init.method, ...body})
    pending.push({action: body.action, resolve, signal: init.signal})
  })
  window.pip = {
    calls,
    aborted: () => pending.map(item => item.signal.aborted),
    answer(action, body, newest = false) {
      const index = newest ? pending.findLastIndex(item => item.action === action) : pending.findIndex(item => item.action === action)
      if (index < 0) throw new Error("Missing " + action)
      pending.splice(index, 1)[0].resolve(Response.json(body))
    },
    visible(value) {
      Object.defineProperty(document, "visibilityState", {configurable: true, value: value ? "visible" : "hidden"})
      document.dispatchEvent(new Event("visibilitychange"))
      if (value) window.dispatchEvent(new Event("focus"))
    }
  }
  createRoot(document.getElementById("root")).render(<Pip/>)
  window.__ready = true
`

declare global {
  interface Window {
    pip: {
      calls: { url: string; method: string; action: string; request: unknown }[]
      aborted(): boolean[]
      answer(action: string, body: unknown, newest?: boolean): void
      visible(value: boolean): void
    }
  }
}

function frame(seq: number, target: string, observed = target, appliedState = "active") {
  return {
    ok: true,
    authority: { seq, authorityEpoch: 1, appliedState, preferenceEnabled: true,
      pendingAdmissions: 0, pendingApprovals: 0, inFlightEffects: 0, stopError: null },
    session: { id: "session-" + target, target: { id: target, title: "Window " + target } },
    observation: { id: "frame-" + seq, targetId: observed, capturedAtMs: seq * 1_000,
      screenshot: { mimeType: "image/png", dataBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=" } },
  }
}

let browser: Browser
let pipScript: Promise<string> | undefined
before(async () => { browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] }) })
after(async () => { await browser?.close() })

function build(entry: string) {
  return buildCodevalancheChromiumBundle({
    entry,
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
  })
}

async function mountPip(t: TestContext) {
  pipScript ??= build(pipEntry)
  const { page, errors } = await openCodevalancheChromiumBundle(t, await pipScript, { browser, fakeClock: true })
  t.after(() => page.context().close())
  const calls = () => page.evaluate(() => window.pip.calls)
  const answer = (action: string, body: unknown) => page.evaluate(([action, body]) => window.pip.answer(action, body), [action, body] as const)
  const status = page.getByTestId("codevalanche-computer-use-pip-status")
  const surface = page.getByTestId("codevalanche-computer-use-pip-surface")
  const stop = page.getByRole("button", { name: "Stop", exact: true })
  await expect.poll(calls).toHaveLength(1)
  await answer("preview", frame(1, "A"))
  await expect(surface).toContainText("Window A")
  return { page, errors, calls, answer, surface, status, stop }
}

test("PiP after a window switch rejects a mismatched capture and requires a confirmed Stop", async t => {
  const { page, errors, calls, answer, surface, status, stop } = await mountPip(t)
  await page.evaluate(() => window.pip.visible(false))
  await page.clock.fastForward(5_100)
  assert.equal((await calls()).length, 1, "a hidden PiP must not read the screen")
  await page.evaluate(() => window.pip.visible(true))
  await answer("preview", frame(2, "B", "A"))
  await expect(status).toContainText("The screen view is not available")
  await expect(surface).not.toContainText("Window B")
  await expect(surface.locator("time")).not.toHaveAttribute("datetime", new Date(2_000).toISOString())
  await page.clock.fastForward(5_100)
  await answer("preview", frame(3, "B", "B", "yielded"))
  await expect(surface).toContainText("Window B")
  await expect(surface).not.toContainText("Window A")
  await stop.click()
  await stop.click()
  await answer("stop", { ok: true, activeSessionId: "session-B" })
  await expect(status).toContainText("Computer Use did not stop")
  await page.clock.fastForward(5_100)
  await answer("preview", frame(4, "B"))
  await expect(surface.locator("time")).toHaveAttribute("datetime", new Date(4_000).toISOString())
  await expect(status).toContainText("Computer Use did not stop")
  await stop.click()
  await answer("stop", { ok: true, activeSessionId: null })
  await expect(status).toHaveText("Computer Use stopped.")
  await expect(surface.locator("img")).toHaveCount(0)
  const trace = await calls()
  assert.deepEqual(trace.map(c => c.action), ["preview", "preview", "preview", "stop", "preview", "stop"])
  for (const call of trace) {
    assert.equal(call.url, "/api/codevalanche-desktop/computer-use")
    assert.equal(call.method, "POST")
    assert.doesNotMatch(JSON.stringify(call), /tab-A|tab-B|browser-agent/)
  }
  assert.deepEqual(errors, [])
})

test("confirmed Stop rejects a late preview, even across a window change, and admits a fresh session", async t => {
  const { page, errors, calls, surface, answer, status, stop } = await mountPip(t)
  await page.clock.fastForward(5_100)
  assert.deepEqual((await calls()).map(c => c.action), ["preview", "preview"])
  await stop.click()
  await answer("stop", { ok: true, activeSessionId: null })
  await expect(status).toHaveText("Computer Use stopped.")
  await expect(surface.locator("img")).toHaveCount(0)

  const cancelled = await page.evaluate(() => window.pip.aborted())
  // This transport deliberately completes the old read even if it was aborted.
  await answer("preview", frame(2, "A"))
  await page.clock.runFor(64)
  assert.equal(await surface.locator("img").count(), 0)
  assert.equal(await status.innerText(), "Computer Use stopped.")
  assert.deepEqual(cancelled, [true])
  await page.evaluate(() => window.pip.visible(false))
  await page.clock.fastForward(5_100)
  await page.evaluate(() => window.pip.visible(true))
  await answer("preview", frame(3, "B", "A"))
  await page.clock.runFor(64)
  assert.equal(await status.innerText(), "Computer Use stopped.")
  assert.equal(await surface.locator("img").count(), 0)
  await page.clock.fastForward(5_100)
  await answer("preview", frame(4, "B"))
  await expect(surface).toContainText("Window B")
  await expect(status).toContainText("Latest screenshot")
  assert.deepEqual(errors, [])
})

test("a fresh session can reuse a stopped window while a previous preview is still in transit", async t => {
  const { page, errors, calls, surface, answer, status, stop } = await mountPip(t)
  await page.clock.fastForward(5_100)
  await stop.click()
  await answer("stop", { ok: true, activeSessionId: null })
  await expect(status).toHaveText("Computer Use stopped.")
  await page.evaluate(() => window.pip.visible(false))
  await page.clock.fastForward(5_100)
  await page.evaluate(() => window.pip.visible(true))
  await expect.poll(async () => (await calls()).map(c => c.action)).toEqual(["preview", "preview", "stop", "preview"])
  const next = frame(3, "A")
  next.session.id = "new-session"
  await page.evaluate(body => window.pip.answer("preview", body, true), next)
  await expect(surface.locator("time")).toHaveAttribute("datetime", new Date(3_000).toISOString())
  await answer("preview", frame(2, "B"))
  await page.clock.runFor(64)
  assert.match(await surface.innerText(), /Window A/)
  assert.equal(await surface.locator("time").getAttribute("datetime"), new Date(3_000).toISOString())
  assert.deepEqual(errors, [])
})

test("a refused Stop keeps an in-flight screenshot and warning, then a confirmed retry rejects replay", async t => {
  const { page, errors, calls, answer, status, stop, surface } = await mountPip(t)
  await page.clock.fastForward(5_100)
  await stop.click()
  await answer("stop", { ok: false })
  await expect(status).toContainText("Computer Use did not stop")
  assert.deepEqual(await page.evaluate(() => window.pip.aborted()), [false])
  await answer("preview", frame(2, "A"))
  await expect(surface.locator("time")).toHaveAttribute("datetime", new Date(2_000).toISOString())
  await expect(status).toContainText("Computer Use did not stop")
  await stop.click()
  await answer("stop", { ok: true, activeSessionId: null })
  await expect(status).toHaveText("Computer Use stopped.")
  await page.clock.fastForward(5_100)
  assert.deepEqual((await calls()).map(c => c.action), ["preview", "preview", "stop", "stop"], "a confirmed Stop parks polling")
  await page.evaluate(() => window.pip.visible(true))
  await answer("preview", frame(2, "A"))
  await page.clock.runFor(64)
  assert.equal(await status.innerText(), "Computer Use stopped.")
  assert.equal(await surface.locator("img").count(), 0)
  await page.clock.fastForward(5_100)
  await answer("preview", frame(3, "A"))
  await page.clock.runFor(64)
  assert.equal(await status.innerText(), "Computer Use stopped.", "a higher sequence alone is not a new session")
  assert.equal(await surface.locator("img").count(), 0)
  assert.deepEqual(errors, [])
})

const browserEntry = `
  import React from "react"
  import { createRoot } from "react-dom/client"
  import { flushSync } from "react-dom"
  import { createCodevalancheEmbeddedBrowserWorker } from "@/app/studio/_components/useCodevalancheEmbeddedBrowserAgent"
  import { codevalancheStudioBrowserAgentActivity as activity } from "@/app/studio/_components/codevalancheStudioBrowserAgentActivity"
  import { CodevalancheStudioBrowserAgentStatus } from "@/app/studio/_components/CodevalancheStudioBrowserAgentMark"
  import { useCodevalancheStudioBrowserAgentTabFocus, requestCodevalancheStudioBrowserAgentTabFocus,
    useCodevalancheStudioBrowserAgentHeldTabs, takeOverCodevalancheStudioBrowserTab, giveBackCodevalancheStudioBrowserTab
  } from "@/app/studio/_components/useCodevalancheStudioBrowserAgentActivity"

  const target = { workspaceId: "w", conversationId: "chat", tabId: "tab-A" }
  const state = { selected: [], posts: [], reads: 0, aborted: 0 }
  const fetch = async (url, init) => {
    if (init.method === "POST") {
      const { action, tabId } = JSON.parse(init.body)
      state.posts.push([url, action, tabId ?? null])
      return Response.json({ ok: true })
    }
    state.reads++
    return new Promise((_, reject) => init.signal.addEventListener("abort", () => {
      state.aborted++
      reject(new DOMException("interrupted", "AbortError"))
    }, { once: true }))
  }
  window.fetch = fetch
  const worker = createCodevalancheEmbeddedBrowserWorker({
    workspaceId: target.workspaceId, clientId: "test-client", fetch,
    agent: async request => ({ok: request.action === "list", result: { tabs: [] }}),
    openPage: () => undefined,
  })
  worker.setRunActive(true)
  activity.start({ ...target, runId: "run-A", commandId: "read-A", actor: {agentName:"A"} })
  const row = activity.getSnapshot()[0]
  const selectTab = id => state.selected.push(id)
  function Panel({ workspaceId, conversationId, tabId }) {
    useCodevalancheStudioBrowserAgentTabFocus({ workspaceId, conversationId, tabs: [{id: tabId}], selectTab })
    const held = useCodevalancheStudioBrowserAgentHeldTabs()
    if (workspaceId !== row.workspaceId || conversationId !== row.conversationId || tabId !== row.tabId) return null
    return <CodevalancheStudioBrowserAgentStatus activity={row} waiting={false}
      held={held.some(entry => entry.tabId === row.tabId && entry.workspaceId === row.workspaceId)}
      onTakeOver={() => takeOverCodevalancheStudioBrowserTab(row.workspaceId, row.tabId)}
      onGiveBack={() => giveBackCodevalancheStudioBrowserTab(row.tabId)} />
  }
  const root = createRoot(document.getElementById("root"))
  window.tabs = {
    state, worker,
    show: (props) => flushSync(() => root.render(<Panel {...target} {...props}/>)),
  }
  window.tabs.show({workspaceId: "another"})
  flushSync(() => requestCodevalancheStudioBrowserAgentTabFocus(target))
  window.__ready = true
`

declare global {
  interface Window {
    tabs: {
      state: { selected: string[]; posts: [string, string, string | null][]; reads: number; aborted: number }
      show(props: { workspaceId?: string; conversationId?: string; tabId?: string }): void
      worker: { setRunActive(value: boolean): void; dispose(): void }
    }
  }
}

test("browser takeover stays with its tab across interruption, PiP Stop and explicit give-back", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await build(browserEntry), { browser })
  t.after(() => page.context().close())
  const state = () => page.evaluate(() => window.tabs.state)
  const show = (props: Parameters<Window["tabs"]["show"]>[0]) => page.evaluate(props => window.tabs.show(props), props)
  const endpoint = "/api/codevalanche/workspaces/w/browser-agent"
  const registration = [endpoint, "register", null]
  const hold = [endpoint, "hold", "tab-A"]
  await expect.poll(async () => (await state()).reads).toBe(1)
  assert.deepEqual((await state()).selected, [], "the same tab ID in another workspace is not the target")
  await show({ conversationId: "other-chat" })
  assert.deepEqual((await state()).selected, [], "the same tab ID in another conversation is not the target")
  await show({ tabId: "tab-B" })
  assert.deepEqual((await state()).selected, [], "the visible tab cannot stand in for a missing target")
  await show({})
  await page.getByTestId("codevalanche-browser-agent-take-over").click()
  await page.getByTestId("codevalanche-browser-agent-give-back").waitFor()
  await page.evaluate(() => window.tabs.worker.setRunActive(false))
  await expect.poll(async () => (await state()).aborted).toBe(1)
  await show({ tabId: "tab-B" })
  assert.deepEqual(await state(), { selected: ["tab-A"], posts: [registration, hold], reads: 1, aborted: 1 })

  const pip = await mountPip(t)
  await pip.stop.click()
  await pip.answer("stop", { ok: true, activeSessionId: null })
  await expect(pip.status).toHaveText("Computer Use stopped.")
  await page.bringToFront()
  await page.evaluate(() => window.tabs.worker.setRunActive(true))
  await expect.poll(async () => (await state()).reads).toBe(2)
  await show({})
  assert.deepEqual((await state()).posts, [registration, hold], "returning does not give the tab back")
  await page.getByTestId("codevalanche-browser-agent-give-back").click()
  await page.getByTestId("codevalanche-browser-agent-take-over").waitFor()
  await page.evaluate(() => window.tabs.worker.dispose())
  assert.deepEqual(await state(), {
    selected: ["tab-A"], reads: 2, aborted: 2,
    posts: [registration, hold, [endpoint, "release", "tab-A"], [endpoint, "unregister", null]],
  })
  const actions = await pip.calls()
  assert.deepEqual(actions.map(c => c.action), ["preview", "stop"])
  assert.doesNotMatch(JSON.stringify(actions), /tab-A|tab-B|browser-agent/)
  assert.deepEqual([...errors, ...pip.errors], [])
})
