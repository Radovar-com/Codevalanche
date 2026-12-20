import assert from "node:assert/strict"
import test from "node:test"

import {
  createCodevalancheUserBrowserNativeSurfaceSession,
  createCodevalancheUserBrowserVisibilityCoordinator,
  type CodevalancheDesktopUserBrowserBridge,
} from "../../lib/codevalanche/browser/codevalancheUserBrowserContracts.ts"
import type { CodevalancheDesktopHostUserBrowserEvent } from "../../lib/desktop/host-contract/codevalancheDesktopHostUserBrowserSchemas.ts"
import type { CodevalancheBrowserAction, CodevalancheBrowserToolResult } from "../../lib/desktop/codevalancheDesktopBrowserTools.ts"
import { createCodevalancheStudioBrowserConversationTabs } from "../../app/studio/_components/codevalancheStudioBrowserConversationTabs.ts"
import { createCodevalancheEmbeddedBrowserWorker } from "../../app/studio/_components/useCodevalancheEmbeddedBrowserAgent.ts"
import { createCodevalancheStudioBrowserAgentActivity } from "../../app/studio/_components/codevalancheStudioBrowserAgentActivity.ts"

/**
 * Owner, 12 Oct 2026: each conversation keeps its own live tabs, and its run
 * keeps browsing in them while another conversation is on screen. The native
 * half (a hidden WebView2 read, typed in, clicked and pictured; the owner
 * gate) is proven on real WebView2 by desktop/src-tauri/tests/native_user_browser.rs
 * and owner.rs; this is the Studio half, against a desktop browser that
 * keeps the same gate: a request naming an owner sees that owner's tabs
 * only, hidden ones included; one naming none sees unowned tabs, on screen.
 */

const settle = () => new Promise<void>((resolve) => setImmediate(resolve))

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error("condition not met in time")
}

type NativeTab = { workspaceId: string; url: string; visible: boolean; owner: string | null }
type AgentRequest = CodevalancheBrowserAction & { workspaceId: string; owner?: string }

function createDesktop() {
  const tabs = new Map<string, NativeTab>()
  const listeners = new Set<(event: CodevalancheDesktopHostUserBrowserEvent) => void>()
  const calls: Array<{ method: string; args: unknown[] }> = []
  const agentRequests: AgentRequest[] = []
  const emit = (event: CodevalancheDesktopHostUserBrowserEvent) => { for (const listener of listeners) listener(event) }
  const bridge: CodevalancheDesktopUserBrowserBridge = {
    async createTab(...args) {
      const [workspaceId, tabId, url, , visible, owner] = args
      calls.push({ method: "createTab", args })
      if (tabs.has(tabId)) return { ok: false, error: "user_browser_tab_already_exists" }
      tabs.set(tabId, { workspaceId, url, visible, owner: owner ?? null })
      // The page loads, then names itself, as a WebView2 does.
      setImmediate(() => {
        if (!tabs.has(tabId)) return
        emit({ type: "loadFinished", tabId, url })
        emit({ type: "titleChanged", tabId, url, title: `Page at ${new URL(url).pathname}` })
      })
      return { ok: true }
    },
    async navigateTab(...args) { calls.push({ method: "navigateTab", args }); return { ok: true } },
    async setTabBounds(...args) {
      calls.push({ method: "setTabBounds", args })
      return tabs.has(args[0]) ? { ok: true } : { ok: false, error: "user_browser_tab_not_found" }
    },
    async setTabVisibility(...args) {
      calls.push({ method: "setTabVisibility", args })
      const tab = tabs.get(args[0])
      if (!tab) return { ok: false, error: "user_browser_tab_not_found" }
      tab.visible = args[1]
      return { ok: true }
    },
    async closeTab(...args) {
      calls.push({ method: "closeTab", args })
      if (!tabs.delete(args[0])) return { ok: false, error: "user_browser_tab_not_found" }
      emit({ type: "closed", tabId: args[0] })
      return { ok: true }
    },
    onUserBrowserEvent(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  // The native owner gate (owner.rs), restated.
  async function agent(request: AgentRequest): Promise<CodevalancheBrowserToolResult> {
    agentRequests.push(structuredClone(request))
    const owner = request.owner ?? null
    if (request.action === "list") {
      return { ok: true, result: { screenshotSupported: true, tabs: Array.from(tabs)
        .filter(([, tab]) => tab.workspaceId === request.workspaceId && tab.owner === owner)
        .map(([tabId, tab]) => ({ tabId, url: tab.url, visible: tab.visible })) } }
    }
    const tab = request.tabId ? tabs.get(request.tabId) : undefined
    if (!tab || tab.owner !== owner) return { ok: false, error: "user_browser_tab_not_found" }
    if (owner === null && !tab.visible) return { ok: false, error: "user_browser_agent_tab_hidden" }
    if (request.action === "screenshot") {
      return { ok: true, result: { tabId: request.tabId, url: tab.url, width: 1280, height: 800 }, screenshot: { mimeType: "image/png", dataBase64: "iVBORw0KGgo=" } }
    }
    return { ok: true, result: { tabId: request.tabId, url: tab.url, text: `${request.action} of ${tab.url}` } }
  }
  return { bridge, agent, tabs, calls, agentRequests, emit, listeners }
}

/** A worker of project `w`, driven one command at a time like the server does (the C6 held ask). */
function driveWorker(input: Omit<Parameters<typeof createCodevalancheEmbeddedBrowserWorker>[0], "workspaceId" | "fetch" | "clientId">) {
  const answers = new Map<string, CodevalancheBrowserToolResult>()
  const route: { held: ((response: Response) => void) | null } = { held: null }
  const fetch = async (_url: string, init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { action: string; commandId?: string; response?: CodevalancheBrowserToolResult }
      if (body.action === "complete") answers.set(body.commandId!, body.response!)
      return Response.json({ ok: true })
    }
    return new Promise<Response>((resolve, reject) => {
      route.held = (response) => { route.held = null; resolve(response) }
      init?.signal?.addEventListener("abort", () => { route.held = null; reject(new DOMException("let go", "AbortError")) }, { once: true })
    })
  }
  const worker = createCodevalancheEmbeddedBrowserWorker({ ...input, workspaceId: "w", clientId: `client-${Math.random()}`, fetch, waitMs: 25_000, retryMs: 50 })
  worker.setRunActive(true)
  let serial = 0
  return {
    async send(runId: string, request: Record<string, unknown>): Promise<CodevalancheBrowserToolResult> {
      const id = `command-${++serial}`
      await waitFor(() => route.held !== null)
      route.held!(Response.json({ ok: true, commands: [{ id, workspaceId: "w", runId, request }] }))
      await waitFor(() => answers.has(id), 5_000)
      return answers.get(id)!
    },
    dispose: () => worker.dispose(),
  }
}

function createFixture(options: { keptMax?: number } = {}) {
  const desktop = createDesktop()
  let clock = 1_000_000
  const timers: Array<{ at: number; callback: () => void; cleared: boolean }> = []
  const visits: Array<{ url: string; origin: string }> = []
  const titles: Array<{ tabId: string; title: string }> = []
  let owners = 0
  let tabIds = 0
  const pool = createCodevalancheStudioBrowserConversationTabs({
    bridge: () => desktop.bridge,
    now: () => clock,
    // Load waits run on the real clock; the idle let-go on this one.
    setTimer: (callback, delayMs) => {
      if (delayMs >= 60_000) {
        const timer = { at: clock + delayMs, callback, cleared: false }
        timers.push(timer)
        return timer
      }
      return setTimeout(callback, delayMs)
    },
    clearTimer: (timer) => {
      if (timer && typeof timer === "object" && "cleared" in timer) (timer as { cleared: boolean }).cleared = true
      else clearTimeout(timer as ReturnType<typeof setTimeout>)
    },
    createOwner: () => `cvo-test-${++owners}`,
    createTabId: () => `agent-tab-${++tabIds}`,
    recordVisit: ({ url, origin }) => visits.push({ url, origin }),
    recordTitle: ({ visits: tabVisits, tabId, url, title }) => { tabVisits.noteTitle(tabId, url, title); titles.push({ tabId, title }) },
    ...(options.keptMax ? { keptMax: options.keptMax } : {}),
  })
  const scopes: Record<string, string> = { "conv-a": "w\u0000conv-a", "conv-b": "w\u0000conv-b" }
  const runs: Record<string, string> = { "run-a": "conv-a", "run-b": "conv-b" }
  const backgroundOpens: string[] = []
  const onScreen = "conv-b"
  const conversations = {
    of: async (runId: string) => runs[runId] ?? null,
    onScreen: () => onScreen,
    tabsOf: (conversationId: string | null) => {
      const id = conversationId ?? onScreen
      return pool.forConversation(scopes[id]!, "w", () => backgroundOpens.push(id))
    },
  }
  const advance = (ms: number) => {
    clock += ms
    for (const timer of timers.splice(0)) {
      if (timer.cleared) continue
      if (timer.at <= clock) timer.callback()
      else timers.push(timer)
    }
  }
  return { desktop, pool, conversations, scopes, visits, titles, backgroundOpens, advance }
}

test("browser agent activity follows the real hidden tab, immutable model and in-flight read, with no page data", async () => {
  const { desktop, conversations } = createFixture()
  const activity = createCodevalancheStudioBrowserAgentActivity({
    readRunIdentities: () => [{ runId: "run-a", engineLabel: "old-label", runModelId: "bound-model", runProviderDriverId: "anthropic-cli" }],
  })
  let release: (() => void) | null = null
  const worker = driveWorker({ activity, agent: async (request) => {
    if (request.action === "snapshot") await new Promise<void>(resolve => { release = resolve })
    return desktop.agent(request)
  }, tabEvents: listener => desktop.bridge.onUserBrowserEvent(listener), openPage: () => undefined, conversations: () => conversations })
  try {
    const opened = await worker.send("run-a", { action: "open", url: "https://a.example.test/private-page" })
    const tabId = String(opened.result?.tabId)
    assert.equal(activity.getSnapshot()[0]?.tabId, tabId, "only the native result can identify a newly opened tab")
    assert.equal(activity.getSnapshot()[0]?.actor.modelName, "bound-model")
    assert.equal(activity.getSnapshot()[0]?.actor.providerId, "anthropic")
    const reading = worker.send("run-a", { action: "snapshot", tabId })
    await waitFor(() => release !== null)
    assert.equal(activity.getSnapshot()[0]?.status, "acting")
    assert.equal(activity.getSnapshot()[0]?.conversationId, "conv-a", "the background conversation owns the activity")
    assert.doesNotMatch(JSON.stringify(activity.getSnapshot()), /private-page|https:|screenshot|pageText/u)
    release!()
    await reading
    assert.equal(activity.getSnapshot()[0]?.status, "recent")
  } finally { release?.(); worker.dispose() }
  assert.equal(activity.getSnapshot()[0]?.status, "idle")
})

test("a refused foreign-tab request cannot claim or erase another run's real activity", async () => {
  const { desktop, conversations } = createFixture()
  const activity = createCodevalancheStudioBrowserAgentActivity()
  const worker = driveWorker({ activity, agent: desktop.agent, tabEvents: listener => desktop.bridge.onUserBrowserEvent(listener), openPage: () => undefined, conversations: () => conversations })
  try {
    const opened = await worker.send("run-a", { action: "open", url: "https://a.example.test/owned" })
    const tabId = String(opened.result?.tabId)
    assert.equal(activity.getSnapshot()[0]?.status, "recent")
    const refused = await worker.send("run-b", { action: "snapshot", tabId })
    assert.equal(refused.ok, false)
    assert.equal(activity.getSnapshot()[0]?.runId, "run-a")
    assert.equal(activity.getSnapshot()[0]?.status, "recent")
  } finally { worker.dispose() }
})

test("owner 12 Oct 2026: a background run opens, reads and takes a picture in its own hidden conversation while another conversation is on screen", async () => {
  const { desktop, pool, conversations, scopes, visits, titles, backgroundOpens } = createFixture()
  // Conversation B is on screen, its page shown in its Browser.
  await desktop.bridge.createTab("w", "tab-b", "https://b.example.test/", { x: 0, y: 80, width: 800, height: 500 }, true, pool.ownerOf(scopes["conv-b"]!))
  const worker = driveWorker({ agent: desktop.agent, tabEvents: (listener) => desktop.bridge.onUserBrowserEvent(listener), openPage: () => undefined, conversations: () => conversations })
  try {
    const opened = await worker.send("run-a", { action: "open", url: "https://a.example.test/report" })
    assert.equal(opened.ok, true, JSON.stringify(opened))
    const tabId = String(opened.result?.tabId)
    const ownerA = pool.ownerOf(scopes["conv-a"]!)
    assert.deepEqual(desktop.calls.find((call) => call.method === "createTab" && call.args[1] === tabId)?.args,
      ["w", tabId, "https://a.example.test/report", { x: 0, y: 0, width: 1280, height: 800 }, false, ownerA],
      "A's page is a hidden tab of A's own")
    assert.deepEqual(backgroundOpens, ["conv-a"], "A's Browser opens on it for when the person comes back to A")
    assert.deepEqual(pool.remembered(scopes["conv-a"]!)?.tabs.map((tab) => [tab.id, tab.url]), [[tabId, "https://a.example.test/report"]])
    assert.equal(pool.remembered(scopes["conv-a"]!)?.activeTabId, tabId)

    const listed = await worker.send("run-a", { action: "list" })
    assert.deepEqual(listed.result?.tabs, [{ tabId, url: "https://a.example.test/report", visible: false }], "A's run lists A's hidden tab, and only it")
    const read = await worker.send("run-a", { action: "snapshot", tabId })
    assert.equal(read.ok, true)
    assert.equal(read.result?.text, "snapshot of https://a.example.test/report")
    const clicked = await worker.send("run-a", { action: "click", tabId, snapshotId: "s1", ref: "e1" })
    assert.equal(clicked.ok, true)
    const picture = await worker.send("run-a", { action: "screenshot", tabId })
    assert.equal(picture.ok, true)
    assert.equal(picture.screenshot?.dataBase64, "iVBORw0KGgo=")

    assert.equal(desktop.tabs.get(tabId)?.visible, false, "the page was never shown: B stays on screen")
    assert.equal(desktop.tabs.get("tab-b")?.visible, true)
    assert.equal(desktop.calls.some((call) => call.method === "setTabVisibility"), false)
    // H2: the page the agent opened is recorded as the agent's, with its title.
    assert.deepEqual(visits, [{ url: "https://a.example.test/report", origin: "agent" }])
    assert.deepEqual(titles, [{ tabId, title: "Page at /report" }])
    assert.equal(pool.visitsOf(scopes["conv-a"]!).originOf(tabId), "agent")
  } finally {
    worker.dispose()
  }
})

test("owner 12 Oct 2026: a run never reads or touches another conversation's tabs, the one on screen included, whatever owner its command names", async () => {
  const { desktop, pool, conversations, scopes } = createFixture()
  const ownerA = pool.ownerOf(scopes["conv-a"]!)
  const ownerB = pool.ownerOf(scopes["conv-b"]!)
  await desktop.bridge.createTab("w", "tab-b", "https://b.example.test/", { x: 0, y: 80, width: 800, height: 500 }, true, ownerB)
  const worker = driveWorker({ agent: desktop.agent, tabEvents: (listener) => desktop.bridge.onUserBrowserEvent(listener), openPage: () => undefined, conversations: () => conversations })
  try {
    const opened = await worker.send("run-a", { action: "open", url: "https://a.example.test/" })
    const tabA = String(opened.result?.tabId)
    const before = desktop.agentRequests.length
    assert.equal((await worker.send("run-a", { action: "snapshot", tabId: "tab-b" })).error, "user_browser_tab_not_found", "A never reads B's page on screen")
    assert.equal((await worker.send("run-a", { action: "click", tabId: "tab-b", snapshotId: "s", ref: "e", owner: ownerB })).error,
      "user_browser_tab_not_found", "an owner in the command is never the one used")
    assert.equal((await worker.send("run-a", { action: "screenshot", tabId: "tab-b" })).error, "user_browser_tab_not_found")
    assert.deepEqual((await worker.send("run-b", { action: "list" })).result?.tabs, [{ tabId: "tab-b", url: "https://b.example.test/", visible: true }],
      "B's run never sees A's hidden tab")
    assert.equal((await worker.send("run-b", { action: "snapshot", tabId: tabA })).error, "user_browser_tab_not_found", "B never reads A's tab")
    assert.equal((await worker.send("run-b", { action: "snapshot", tabId: "tab-b" })).ok, true, "B works its own tab")
    assert.equal((await worker.send("run-unknown", { action: "snapshot", tabId: "tab-b" })).error, "embedded_browser_conversation_unknown")
    const after = desktop.agentRequests.slice(before)
    assert.deepEqual(after.filter((request) => request.tabId === "tab-b" && request.owner !== ownerB).map((request) => request.owner), [ownerA, ownerA, ownerA],
      "A's requests name A, every one")
    assert.equal(after.some((request) => request.tabId === tabA && request.owner === ownerA && request.action !== "list"), false)
    assert.equal(desktop.tabs.get("tab-b")?.visible, true)
  } finally {
    worker.dispose()
  }
})

test("owner 12 Oct 2026: kept tabs are bounded; a tab let go keeps its record and is re-opened, hidden, at its address before the run acts: the run never fails", async () => {
  const { desktop, pool, conversations, scopes, advance } = createFixture({ keptMax: 1 })
  const worker = driveWorker({ agent: desktop.agent, tabEvents: (listener) => desktop.bridge.onUserBrowserEvent(listener), openPage: () => undefined, conversations: () => conversations })
  try {
    const first = String((await worker.send("run-a", { action: "open", url: "https://a.example.test/one" })).result?.tabId)
    advance(1_000)
    const second = String((await worker.send("run-a", { action: "open", url: "https://a.example.test/two" })).result?.tabId)
    await waitFor(() => !desktop.tabs.has(first))
    assert.equal(desktop.calls.filter((call) => call.method === "closeTab" && call.args[0] === first).length, 1, "past the bound, the least recently used is let go")
    assert.equal(desktop.tabs.has(second), true)
    assert.deepEqual(pool.remembered(scopes["conv-a"]!)?.tabs.map((tab) => tab.url), ["https://a.example.test/one", "https://a.example.test/two"], "its record stays")
    const listed = await worker.send("run-a", { action: "list" })
    assert.deepEqual(listed.result?.tabs, [
      { tabId: second, url: "https://a.example.test/two", visible: false },
      { tabId: first, url: "https://a.example.test/one", visible: false },
    ], "a tab let go is still the run's")

    advance(1_000)
    const read = await worker.send("run-a", { action: "snapshot", tabId: first })
    assert.equal(read.ok, true, JSON.stringify(read))
    assert.equal(read.result?.text, "snapshot of https://a.example.test/one")
    assert.deepEqual(desktop.calls.filter((call) => call.method === "createTab" && call.args[1] === first).map((call) => call.args.slice(2)),
      [["https://a.example.test/one", { x: 0, y: 0, width: 1280, height: 800 }, false, pool.ownerOf(scopes["conv-a"]!)],
        ["https://a.example.test/one", { x: 0, y: 0, width: 1280, height: 800 }, false, pool.ownerOf(scopes["conv-a"]!)]],
      "re-opened hidden, at its address, as A's")
    await waitFor(() => !desktop.tabs.has(second))

    // Idle: a kept tab nobody used for 15 minutes is let go (one timer, no poll); used again, it comes back.
    advance(15 * 60_000)
    await waitFor(() => !desktop.tabs.has(first))
    const picture = await worker.send("run-a", { action: "screenshot", tabId: first })
    assert.equal(picture.ok, true)
    assert.equal(desktop.tabs.get(first)?.visible, false)
    // Not the conversation's tab: nothing is re-opened, and the desktop browser refuses.
    assert.equal((await worker.send("run-a", { action: "snapshot", tabId: "nobody-tab" })).error, "user_browser_tab_not_found")
    assert.equal(desktop.calls.some((call) => call.method === "createTab" && call.args[1] === "nobody-tab"), false)
  } finally {
    worker.dispose()
  }
})

test("owner 12 Oct 2026: leaving a conversation hides its tab and keeps it live; coming back takes it over as it is; a tab the person closed is closed", async () => {
  const { desktop, pool, scopes } = createFixture()
  const scope = scopes["conv-a"]!
  const keeper = pool.keeper(scope, "w")
  const coordinator = createCodevalancheUserBrowserVisibilityCoordinator()
  const mount = () => createCodevalancheUserBrowserNativeSurfaceSession({
    bridge: desktop.bridge,
    workspaceId: "w",
    tabId: "person-tab",
    initialUrl: "https://a.example.test/kept",
    initialVisible: true,
    surface: { getBoundingClientRect: () => ({ x: 0, y: 80, width: 800, height: 500 }) },
    getViewportRectangle: () => ({ x: 0, y: 0, width: 1_000, height: 800 }),
    getContainingRectangle: () => null,
    createResizeObserver: () => ({ observe: () => undefined, disconnect: () => undefined }),
    addGeometryListener: () => () => undefined,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => undefined,
    visibilityCoordinator: coordinator,
    owner: pool.ownerOf(scope),
    keeper,
  })
  const first = mount()
  await waitFor(() => desktop.tabs.get("person-tab")?.visible === true)
  assert.deepEqual(desktop.calls.find((call) => call.method === "createTab")?.args.slice(4), [false, pool.ownerOf(scope)])
  first.dispose()
  await waitFor(() => desktop.tabs.get("person-tab")?.visible === false)
  await settle()
  assert.equal(desktop.tabs.has("person-tab"), true, "hidden and kept, not closed")
  assert.equal(desktop.calls.some((call) => call.method === "closeTab"), false)
  assert.equal(pool.liveTabsForTesting().get("person-tab")?.holders, 0)

  const second = mount()
  await waitFor(() => desktop.tabs.get("person-tab")?.visible === true)
  assert.equal(desktop.calls.filter((call) => call.method === "createTab").length, 1, "taken over, never created again")
  assert.equal(pool.liveTabsForTesting().get("person-tab")?.holders, 1)

  pool.forget("person-tab")
  second.dispose()
  await waitFor(() => !desktop.tabs.has("person-tab"))
  assert.equal(pool.liveTabsForTesting().has("person-tab"), false, "the tab the person closed is closed")
})

test("agent strip lookup reads real foreign tab records without creating a scope or granting ownership", async () => {
  const { desktop, pool, scopes } = createFixture()
  const tabsA = pool.forConversation(scopes["conv-a"]!, "w")
  const tabsB = pool.forConversation(scopes["conv-b"]!, "w")
  assert.equal(pool.readTab("unknown"), null)
  const opened = await tabsA.openHidden("https://a.example.test/strip", { signal: new AbortController().signal, timeoutMs: 1_000 })
  assert.ok(opened)
  const record = pool.readTab(opened.tabId)
  assert.equal(record?.workspaceId, "w")
  assert.equal(record?.scope, scopes["conv-a"])
  assert.equal(record?.tab.url, "https://a.example.test/strip")
  assert.equal(tabsB.owns?.(opened.tabId), false, "display metadata never transfers native ownership")
  assert.equal(desktop.tabs.get(opened.tabId)?.visible, false)
  pool.closeTab(opened.tabId)
  await waitFor(() => !desktop.tabs.has(opened.tabId))
  assert.equal(pool.readTab(opened.tabId), null)
  assert.equal(pool.remembered(scopes["conv-a"]!)?.tabs.length, 0)
  assert.equal(pool.visitsOf(scopes["conv-a"]!).originOf(opened.tabId), "person", "closing also clears agent provenance")
})

test("closing a foreign tab also removes its remembered record after its native host was let go", async () => {
  const { desktop, pool, scopes, advance } = createFixture()
  const opened = await pool.forConversation(scopes["conv-a"]!, "w").openHidden("https://a.example.test/idle", { signal: new AbortController().signal, timeoutMs: 1_000 })
  assert.ok(opened)
  advance(15 * 60_000)
  await waitFor(() => !desktop.tabs.has(opened.tabId))
  assert.ok(pool.readTab(opened.tabId), "a host retired by the keeper retains the real tab record")
  pool.closeTab(opened.tabId)
  assert.equal(pool.readTab(opened.tabId), null)
  assert.equal(pool.remembered(scopes["conv-a"]!)?.tabs.length, 0)
  pool.closeTab("unknown")
})

test("B-BROW-01: Close during native creation wins over the late create reply", async () => {
  const { desktop, pool, scopes } = createFixture()
  const create = desktop.bridge.createTab.bind(desktop.bridge)
  let entered = false
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  desktop.bridge.createTab = async (...args) => {
    entered = true
    await gate
    return create(...args)
  }
  const scope = scopes["conv-a"]!
  const pending = pool.forConversation(scope, "w").openHidden("https://example.test/page", { signal: new AbortController().signal, timeoutMs: 100 })
  await waitFor(() => entered)
  const tabId = pool.remembered(scope)!.tabs.find((tab) => tab.url === "https://example.test/page")!.id
  pool.forget(tabId)
  release()
  assert.equal(await pending, null, "the agent may not report a successfully opened closed tab")
  await settle()
  assert.equal(desktop.tabs.has(tabId), false, "late native page must be closed")
  assert.equal(pool.liveTabsForTesting().has(tabId), false, "closed page must not remain in the keeper")
  assert.equal(pool.remembered(scope)?.tabs.some((tab) => tab.id === tabId), false)
  assert.equal(desktop.calls.filter((call) => call.method === "closeTab" && call.args[0] === tabId).length, 1)
})

test("a second account is not a blank tab for an agent, an owned page or a restorable target", async () => {
  const { desktop, pool, scopes } = createFixture()
  const scope = scopes["conv-a"]!
  const tabs = pool.forConversation(scope, "w")
  const id = "cv2-secondary"
  const secondary = { id, kind: "web" as const, url: "", title: "", faviconUrl: null }
  pool.remember(scope, { activeTabId: id, tabs: [secondary], version: 1 })
  const options = { signal: new AbortController().signal, timeoutMs: 1_000 }
  const opened = await tabs.openHidden("https://a.example.test/login", options)
  assert.ok(opened)
  assert.notEqual(opened.tabId, id)
  assert.ok(pool.remembered(scope)?.tabs.some(tab => tab.id === id))
  pool.remember(scope, { activeTabId: id, tabs: [{ ...secondary, url: "https://a.example.test/account" }], version: 3 })
  assert.equal(tabs.owns?.(id), false)
  assert.deepEqual(tabs.letGo?.(), [])
  assert.equal(await tabs.ensureLive?.(id, options), false)
  assert.ok(!desktop.tabs.has(id))
  desktop.emit({ type: "openUrlRequested", tabId: id, url: "https://a.example.test/details" })
  const popup = pool.remembered(scope)?.tabs.find(tab => tab.url.endsWith("/details"))
  assert.ok(popup?.id.startsWith("cv2-"))
  assert.equal(tabs.owns?.(popup.id), false)
})
