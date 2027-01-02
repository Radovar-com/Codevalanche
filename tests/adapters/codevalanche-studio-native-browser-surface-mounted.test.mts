import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import path from "node:path"
import test from "node:test"
import { buildCodevalancheChromiumBundle, readCommittedSource } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { codevalancheSharedSurfaceStandIns } from "../_helpers/codevalancheSharedSurfaceStandIns.mts"
import { rewriteCommonJsModuleRequests } from "../_helpers/astra135CommonJsImports.mts"

const REPO_ROOT = path.resolve(import.meta.dirname, "../..")
const SOURCE_PATHS = {
  panel: path.join(REPO_ROOT, "app/studio/_components/CodevalancheStudioBrowserPanel.tsx"),
  view: path.join(REPO_ROOT, "app/studio/_components/CodevalancheStudioBrowserPanelView.tsx"),
  addressSuggestions: path.join(REPO_ROOT, "app/studio/_components/CodevalancheStudioBrowserAddressSuggestions.tsx"),
  nativeEvents: path.join(REPO_ROOT, "app/studio/_components/codevalancheStudioBrowserNativeEvents.ts"),
  browserNavigation: path.join(REPO_ROOT, "app/studio/_components/useCodevalancheStudioBrowserNavigation.ts"),
  contracts: path.join(REPO_ROOT, "lib/codevalanche/browser/codevalancheUserBrowserContracts.ts"),
  tabs: path.join(REPO_ROOT, "app/studio/_components/codevalancheStudioUserBrowserTabsModel.ts"),
  suggestions: path.join(REPO_ROOT, "app/studio/_components/codevalancheStudioUserBrowserSuggestions.ts"),
  // Exported class-name constants with no imports of their own; compiled from
  // the real file so the mounted view carries the real focus ring.
  interactionStyles: path.join(REPO_ROOT, "lib/ui/interaction-styles.ts"),
  embeddedAgent: path.join(REPO_ROOT, "app/studio/_components/useCodevalancheEmbeddedBrowserAgent.ts"),
  // The consent list the panel shares with the conversation (lane B,
  // 2026-09-23). Compiled from the real module: it reads the stubbed data
  // client and poll timer below, so the banner is still driven by the harness.
  consentWatch: path.join(REPO_ROOT, "app/studio/_components/codevalancheStudioBrowserConsentWatch.ts"),
  consentWatchStore: path.join(REPO_ROOT, "lib/desktop/codevalancheDesktopBrowserConsentWatch.ts"),
  heldAsks: path.join(REPO_ROOT, "lib/client-runtime/codevalancheHeldAsks.ts"),
  // The typed send verdict the panel reads (lane N, D3). Dependency-free, so
  // the real module is compiled rather than restated.
  submissionVerdict: path.join(REPO_ROOT, "app/studio/_components/containers/agentChatPreviewEvidenceSubmission.ts"),
  // Q14 / Q10: the "open this address in the built-in browser" requests the
  // panel takes. Dependency-free, so the real module is compiled.
  browserOpenRequest: path.join(REPO_ROOT, "app/studio/_components/codevalancheStudioBrowserOpenRequest.ts"),
  // Report 16: the problems drawer and the native page's end inset; reads only
  // the stubbed controls, copy and protocol above.
  panelOverlays: path.join(REPO_ROOT, "app/studio/_components/CodevalancheStudioBrowserPanelOverlays.tsx"),
  tabChrome: path.join(REPO_ROOT, "app/studio/_components/CodevalancheStudioBrowserTabChrome.tsx"),
  // Owner, 12 Oct 2026: who opened each page, and the titles pages report.
  // Real modules; they reach the server only through the stubbed data client.
  visitRecorder: path.join(REPO_ROOT, "app/studio/_components/codevalancheStudioBrowserVisitRecorder.ts"),
  historyOrigin: path.join(REPO_ROOT, "lib/desktop/codevalancheDesktopBrowserHistoryOrigin.ts"),
  // B3 (owner, 12 Oct 2026): each conversation's live tabs, kept hidden while it is not on screen.
  conversationTabs: path.join(REPO_ROOT, "app/studio/_components/codevalancheStudioBrowserConversationTabs.ts"),
  // Owner, 14 Oct 2026: a floating layer shows over a native page.
  // Real modules; they reach the shell only through the harness bridge.
  floatingCover: path.join(REPO_ROOT, "lib/codevalanche/browser/codevalancheUserBrowserFloatingCover.ts"),
  floatingCoverHook: path.join(REPO_ROOT, "app/studio/_components/useCodevalancheUserBrowserFloatingCover.ts"),
  // Compile browser behaviour as implemented; only the endpoint response is a fixture.
  nativeReachability: path.join(REPO_ROOT, "app/studio/_components/useCodevalancheStudioNativeServerReachability.ts"),
  reachabilityTarget: path.join(REPO_ROOT, "lib/codevalanche/browser/codevalancheLocalBrowserReachability.ts"),
  browserTimer: path.join(REPO_ROOT, "lib/ui/browserTimer.ts"),
  failureMessage: path.join(REPO_ROOT, "app/studio/_components/codevalancheStudioBrowserFailureMessage.ts"),
} as const

type TypeScriptRuntime = typeof import("typescript")
type CompiledModule = { readonly code: string }

// bb6825b63: the tab's close button carries the same data-native-tab-id; the tab itself is the other button.
const NOT_TAB_CLOSE = ':not([data-testid="playlist-browser-tab-close"])'

test("mounted native browser survives StrictMode, workspace rotation, history, geometry, reload-close, and subscription cleanup", async () => {
  const sharedModules = process.env.CODEVALANCHE_SHARED_NODE_MODULES?.trim() || path.join(REPO_ROOT, "node_modules")
  const sharedRequire = createRequire(path.join(sharedModules, "task-4-mounted-runtime.cjs"))
  const typescript = sharedRequire("typescript") as TypeScriptRuntime
  const { chromium } = sharedRequire("playwright") as typeof import("playwright")
  const bundle = await buildBrowserBundle(sharedModules, typescript, false)
  const server = createServer((request, response) => {
    if (respondToNativeReachability(request.url, response)) return
    if (request.url === "/bundle.js") {
      response.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" })
      response.end(bundle)
      return
    }
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
    response.end('<!doctype html><html><body><div id="root"></div><script src="/bundle.js"></script></body></html>')
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  assert.ok(address && typeof address === "object")

  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 700 } })
    // The consent poll runs every 2s in the panel; the harness answers on the
    // first tick, so the banner is on screen well before the assertions below.
    await page.addInitScript(() => {
      globalThis.__task4PendingConsentSeed = [{
        id: "consent-1", kind: "open_website", workspaceId: "workspace-a",
        origin: "http://127.0.0.1:5173", url: "http://127.0.0.1:5173/", filename: "",
        requestedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 120_000).toISOString(),
        askWhereToSave: false, defaultDirectory: "", runKey: null,
      }]
    })
    const startupError = new Promise<never>((_resolve, reject) => page.once("pageerror", reject))
    void startupError.catch(() => undefined)
    await page.goto(`http://127.0.0.1:${address.port}/`)
    await Promise.race([
      page.waitForFunction(() => globalThis.__task4BrowserHarness?.calls().some((call) => call.method === "createTab")),
      startupError,
    ])

    // A consent prompt the agent's browser is waiting on renders as a banner
    // and one click answers it through the client seam.
    await page.evaluate(() => { globalThis.__task4Browser.pendingConsents = globalThis.__task4PendingConsentSeed })
    await page.waitForSelector('[data-testid="codevalanche-browser-consent-banner"]')
    await page.getByTestId("codevalanche-browser-consent-allow-once").click()
    await page.waitForFunction(() => globalThis.__task4Browser.decisions.length === 1)
    assert.deepEqual(
      await page.evaluate(() => globalThis.__task4Browser.decisions),
      [{ requestId: "consent-1", decision: "allow_once", saveDirectory: null }],
    )
    await page.waitForSelector('[data-testid="codevalanche-browser-consent-banner"]', { state: "detached" })

    await page.getByTestId("codevalanche-browser-history-test-trigger").click()
    for (const clearAll of [false, true]) {
      const forgottenUrl = `https://forgotten.example/${clearAll ? "clear" : "remove"}`
      const keptUrl = "https://kept.example/concurrent"
      await page.evaluate((url) => globalThis.__task4BrowserHarness.emit({
        type: "loadFinished", tabId: globalThis.__task4BrowserHarness.activeTabId(), url,
      }), forgottenUrl)
      await page.getByTestId("codevalanche-browser-history-row").filter({ hasText: forgottenUrl }).waitFor()
      await page.evaluate(({ forgottenUrl, keptUrl, clearAll }) => {
        globalThis.__task4Browser.deferHistory = true
        const tabId = globalThis.__task4BrowserHarness.activeTabId()
        globalThis.__task4BrowserHarness.emit({ type: "loadFinished", tabId, url: forgottenUrl })
        if (!clearAll) globalThis.__task4BrowserHarness.emit({ type: "loadFinished", tabId, url: keptUrl })
      }, { forgottenUrl, keptUrl, clearAll })
      await page.waitForFunction((count) => globalThis.__task4Browser.pendingHistoryVisits.length === count, clearAll ? 1 : 2)
      if (clearAll) {
        await page.evaluate(() => window.dispatchEvent(new CustomEvent("codevalanche:user-browser-history-forgotten", {
          detail: { workspaceId: null, url: null },
        })))
      } else {
        await page.getByTestId("codevalanche-browser-history-row").filter({ hasText: forgottenUrl }).getByRole("button").last().click()
      }
      await page.getByTestId("codevalanche-browser-history-row").filter({ hasText: forgottenUrl }).waitFor({ state: "detached" })
      await page.evaluate(async () => {
        globalThis.__task4Browser.deferHistory = false
        globalThis.__task4Browser.pendingHistoryVisits.splice(0).forEach((visit) => visit.resolve(true))
        await new Promise((resolve) => setTimeout(resolve, 50))
      })
      assert.equal(await page.getByTestId("codevalanche-browser-history-row").filter({ hasText: forgottenUrl }).count(), 0,
        "a pre-forget visit callback must not put a forgotten row back")
      if (!clearAll) assert.equal(await page.getByTestId("codevalanche-browser-history-row").filter({ hasText: keptUrl }).count(), 1,
        "forgetting one URL must preserve unrelated visits already in flight")
    }
    await page.getByTestId("codevalanche-browser-history-test-trigger").click()
    const popupSourceTab = await page.evaluate(() => globalThis.__task4BrowserHarness.activeTabId())
    const tabCountBeforePopup = await page.getByTestId("codevalanche-browser-tab").count()
    await page.evaluate((tabId) => globalThis.__task4BrowserHarness.emit({
      type: "popupDenied", tabId, url: "file:///C:/secret.txt",
    }), popupSourceTab)
    await page.getByText("Popup refused: file:///C:/secret.txt", { exact: true }).waitFor()
    assert.equal(await page.getByTestId("codevalanche-browser-tab").count(), tabCountBeforePopup,
      "a blocked popup must not create a browser tab")
    await page.evaluate((tabId) => globalThis.__task4BrowserHarness.emit({
      type: "popupDenied", tabId, url: "https://popup.example/new",
    }), popupSourceTab)
    await page.getByText("Popup refused: https://popup.example/new", { exact: true }).waitFor()
    await page.evaluate((tabId) => globalThis.__task4BrowserHarness.emit({
      type: "openUrlRequested", tabId, url: "https://popup.example/new",
    }), popupSourceTab)
    await page.waitForFunction((before) => document.querySelectorAll('[data-testid="codevalanche-browser-tab"]').length === before + 1, tabCountBeforePopup)
    assert.equal(await page.getByText("Popup refused: https://popup.example/new", { exact: true }).count(), 0,
      "a safe popup routed to a browser tab must not retain its refusal notice")
    await page.getByText("Opened in a new browser tab: https://popup.example/new", { exact: true }).waitFor()

    const downloadTab = await page.evaluate(() => globalThis.__task4BrowserHarness.activeTabId())
    const refusedDownloadUrl = "https://cdn.example.test/report.csv?session_token=private-download-token"
    await page.evaluate(({ tabId, url }) => globalThis.__task4BrowserHarness.emit({
      type: "downloadRefused", tabId, url,
    }), { tabId: downloadTab, url: refusedDownloadUrl })
    await page.getByText("Download refused.", { exact: true }).waitFor()
    assert.doesNotMatch(await page.locator("body").innerText(), /private-download-token|report\.csv/,
      "a download refusal must not surface its possibly secret URL or query string")

    const deniedNavigationUrl = "https://navigation.example.test/blocked"
    await page.evaluate(({ tabId, url }) => globalThis.__task4BrowserHarness.emit({
      type: "navigationDenied", tabId, url,
    }), { tabId: downloadTab, url: deniedNavigationUrl })
    await page.getByText(`Navigation refused: ${deniedNavigationUrl}`, { exact: true }).waitFor()

    await page.evaluate(() => {
      globalThis.__task4Browser.deferHistory = true
      globalThis.__task4Browser.deferHistoryReads = true
      globalThis.__task4BrowserHarness.emit({
        type: "loadFinished", tabId: globalThis.__task4BrowserHarness.activeTabId(), url: "https://old-project.example/",
      })
    })
    await page.waitForFunction(() => globalThis.__task4Browser.pendingHistoryVisits.length === 1)

    let calls = await page.evaluate(() => globalThis.__task4BrowserHarness.calls())
    const workspaceACreates = calls.filter((call) => call.method === "createTab" && call.args[0] === "workspace-a")
    assert.ok(workspaceACreates.length >= 1)
    assert.ok(workspaceACreates.every((call) => call.args[4] === false), "native children must always create hidden")
    const workspaceAIds = new Set(workspaceACreates.map((call) => String(call.args[1])))

    await page.evaluate(() => {
      globalThis.__task4BrowserHarness.setAllNativeGeometryZero(true)
      globalThis.__task4BrowserHarness.rotateWorkspace("workspace-b")
    })
    await page.waitForTimeout(200)
    await page.waitForFunction(() => globalThis.__task4Browser.pendingHistoryReads.length >= 1)
    await page.evaluate(async () => {
      window.dispatchEvent(new CustomEvent("codevalanche:user-browser-history-forgotten", {
        detail: { workspaceId: "workspace-b", url: "https://forgotten-read.example/" },
      }))
      globalThis.__task4Browser.deferHistory = false
      globalThis.__task4Browser.deferHistoryReads = false
      globalThis.__task4Browser.pendingHistoryVisits.splice(0).forEach((visit) => visit.resolve(true))
      globalThis.__task4Browser.pendingHistoryReads.splice(0).forEach((read) => read.resolve([{
        workspaceId: "workspace-b", url: "https://forgotten-read.example/", title: "Forgotten", visitedAt: new Date().toISOString(), visitCount: 1,
      }]))
      await new Promise((resolve) => setTimeout(resolve, 50))
    })
    await page.getByTestId("codevalanche-browser-history-test-trigger").click()
    assert.equal(await page.getByTestId("codevalanche-browser-history-row").count(), 0,
      "old project visit callbacks and pre-forget history reads must not populate the new project's drawer")
    await page.getByTestId("codevalanche-browser-history-test-trigger").click()
    calls = await page.evaluate(() => globalThis.__task4BrowserHarness.calls())
    assert.equal(calls.filter((call) => call.method === "createTab" && call.args[0] === "workspace-b").length, 0)
    assert.equal(await page.evaluate(() => globalThis.__task4BrowserHarness.listenerCount()), 1)

    const addressInput = page.getByRole("textbox", { name: "Browser URL" })
    assert.equal(await addressInput.getAttribute("data-slot"), "input")
    assert.equal(await addressInput.getAttribute("data-codevalanche-pane-focus"), "browser-address")
    assert.equal(await addressInput.evaluate((element) => element.classList.contains("text-left")), true)
    assert.equal(await page.getByRole("button", { name: "Back", exact: true }).count(), 0)
    assert.equal(await page.getByRole("button", { name: "Forward", exact: true }).count(), 0)
    assert.equal(await page.getByTestId("codevalanche-browser-open-externally").count(), 0,
      "an empty tab must not offer to open an external page")
    await addressInput.fill("example.com/start")
    assert.equal(await page.getByTestId("codevalanche-browser-open-externally").count(), 0,
      "an unsubmitted address draft must not appear to be the current page")
    await addressInput.press("Enter")
    await page.waitForTimeout(100)
    assert.equal((await page.evaluate(() => globalThis.__task4BrowserHarness.calls())).filter(
      (call) => call.method === "navigateTab" && call.args[1] === "https://example.com/start",
    ).length, 0)
    const workspaceBTabId = await page.evaluate(() => globalThis.__task4BrowserHarness.activeTabId())
    await page.evaluate((tabId) => {
      globalThis.__task4BrowserHarness.setRect(tabId, { x: 0, y: 80, width: 800, height: 500 })
      globalThis.__task4BrowserHarness.setAllNativeGeometryZero(false)
      globalThis.__task4BrowserHarness.triggerGeometry()
    }, workspaceBTabId)
    await page.waitForFunction(() => globalThis.__task4BrowserHarness.calls().some(
      (call) => call.method === "navigateTab" && call.args[1] === "https://example.com/start",
    ))
    calls = await page.evaluate(() => globalThis.__task4BrowserHarness.calls())
    const workspaceBCreates = calls.filter((call) => call.method === "createTab" && call.args[0] === "workspace-b")
    assert.ok(workspaceBCreates.length >= 1, JSON.stringify(calls))
    assert.ok(workspaceBCreates.every((call) => !workspaceAIds.has(String(call.args[1]))))
    const activeTabId = String((await page.evaluate(() => globalThis.__task4BrowserHarness.calls().filter(
      (call) => call.method === "navigateTab",
    ).at(-1)?.args[0])))
    const navigateCountBeforeCommit = await page.evaluate(() => globalThis.__task4BrowserHarness.calls().filter(
      (call) => call.method === "navigateTab",
    ).length)
    assert.equal(await page.getByTestId("codevalanche-browser-open-externally").count(), 0,
      "a requested destination must not be exposed before the native page confirms it")
    await page.evaluate(({ tabId }) => globalThis.__task4BrowserHarness.emit({
      type: "loadFinished",
      tabId,
      url: "https://example.com/redirected",
    }), { tabId: activeTabId })
    await page.waitForTimeout(200)
    assert.equal(
      await page.evaluate(() => globalThis.__task4BrowserHarness.addressValue()),
      "example.com/redirected",
      JSON.stringify(await page.evaluate(() => ({
        calls: globalThis.__task4BrowserHarness.calls(),
        activeTabId: globalThis.__task4BrowserHarness.activeTabId(),
        listenerCount: globalThis.__task4BrowserHarness.listenerCount(),
      }))),
    )
    assert.equal(await page.getByTestId("codevalanche-browser-open-externally").count(), 1,
      "the action appears when the active page confirms its URL")
    assert.equal(await page.evaluate(() => globalThis.__task4BrowserHarness.calls().filter(
      (call) => call.method === "navigateTab",
    ).length), navigateCountBeforeCommit, "redirect commit must not feed back into navigateTab")
    assert.equal(await page.getByRole("button", { name: "Back", exact: true }).count(), 0)
    await page.evaluate(() => globalThis.__task4BrowserHarness.failNextNavigation())
    await addressInput.fill("example.com/denied")
    assert.equal(await page.getByTestId("codevalanche-browser-open-externally").count(), 1,
      "editing an address must keep the action for the last confirmed page")
    await addressInput.press("Enter")
    await page.waitForFunction(() => globalThis.__task4BrowserHarness.calls().some(
      (call) => call.method === "navigateTab" && call.args[1] === "https://example.com/denied",
    ))
    await page.waitForFunction(() => globalThis.__task4BrowserHarness.addressValue() === "example.com/redirected")
    assert.equal(await page.getByRole("button", { name: "Back", exact: true }).count(), 0,
      "a rejected destination must not enter the committed history")
    await page.waitForFunction(() => globalThis.__task4BrowserHarness.calls().some(
      (call) => call.method === "navigateTab" && call.args[1] === "https://example.com/redirected",
    ))
    await page.evaluate(({ tabId }) => globalThis.__task4BrowserHarness.emit({
      type: "loadFinished", tabId, url: "https://example.com/redirected",
    }), { tabId: activeTabId })
    // 23 Dec 2026: the notice outlived the page. Going back to the old page keeps it; the next page that opens ends it.
    const addressNotice = page.getByText("studio.browser.nativeNavigationFailed")
    assert.equal(await addressNotice.count(), 1, "the page the tab went back to does not answer a refused address")
    await page.evaluate((tabId) => globalThis.__task4BrowserHarness.emit({ type: "historyChanged", tabId, canGoBack: false, canGoForward: true }), activeTabId)
    await page.waitForFunction(() => globalThis.__task4Browser.historyPosts.filter(
      (entry) => entry.url === "https://example.com/redirected",
    ).length >= 2)

    await page.evaluate(({ tabId }) => globalThis.__task4BrowserHarness.emit({
      type: "loadFinished",
      tabId,
      url: "https://example.com/native-link",
    }), { tabId: activeTabId })
    await addressNotice.waitFor({ state: "detached" })
    await page.evaluate((tabId) => globalThis.__task4BrowserHarness.emit({ type: "historyChanged", tabId, canGoBack: true, canGoForward: false }), activeTabId)
    await page.waitForFunction(() => {
      const back = document.querySelector('button[aria-label="Back"]')
      return back instanceof HTMLButtonElement && !back.disabled
    }, undefined, { polling: 50 })
    assert.equal(await page.getByRole("button", { name: "Back", exact: true }).isEnabled(), true)
    assert.equal(await page.getByRole("button", { name: "Forward", exact: true }).count(), 0)
    await page.evaluate(() => {
      globalThis.__task4Browser.measureSuggestions = true
      globalThis.__task4Browser.suggestionBottom = 244
    })
    await addressInput.fill("example")
    await page.getByTestId("codevalanche-browser-address-suggestions").waitFor()
    assert.equal(await page.getByTestId("codevalanche-browser-address-suggestions-space").count(), 1,
      "address suggestions need reserved renderer space above the native child")
    assert.equal(await page.getByTestId("codevalanche-browser-address-suggestions-space").evaluate((element) => element.style.height), "164px")
    await page.evaluate(() => globalThis.__task4BrowserHarness.triggerGeometry())
    await page.waitForFunction((tabId) => globalThis.__task4BrowserHarness.calls().some((call) =>
      call.method === "setTabBounds" && call.args[0] === tabId && (call.args[1] as { y: number }).y === 244), activeTabId)
    assert.equal(await addressInput.evaluate((element) => document.activeElement === element), true,
      "reserving native space must preserve address focus")
    assert.equal(await page.evaluate(() => globalThis.__task4BrowserHarness.visibleTabIds().includes(globalThis.__task4BrowserHarness.activeTabId())), true,
      "suggestions must resize the page rather than blank it")
    await page.evaluate(() => {
      globalThis.__task4Browser.suggestionBottom = 304
      globalThis.__task4BrowserHarness.triggerGeometry()
    })
    await page.waitForFunction(() => (document.querySelector('[data-testid="codevalanche-browser-address-suggestions-space"]') as HTMLElement)?.style.height === "224px")
    await page.evaluate(() => globalThis.__task4BrowserHarness.triggerGeometry())
    await page.waitForFunction((tabId) => globalThis.__task4BrowserHarness.calls().some((call) =>
      call.method === "setTabBounds" && call.args[0] === tabId && (call.args[1] as { y: number }).y === 304), activeTabId)
    await addressInput.press("Escape")
    await page.getByTestId("codevalanche-browser-address-suggestions-space").waitFor({ state: "detached" })
    await page.evaluate(() => globalThis.__task4BrowserHarness.triggerGeometry())
    await page.waitForFunction((tabId) => {
      const last = globalThis.__task4BrowserHarness.calls().filter((call) => call.method === "setTabBounds" && call.args[0] === tabId).at(-1)
      return (last?.args[1] as { y: number })?.y === 80
    }, activeTabId)
    await page.evaluate(() => { globalThis.__task4Browser.measureSuggestions = false })
    assert.equal(await page.getByRole("button", { name: "studio.remaining.openExternally" }).isEnabled(), true)
    assert.equal(await page.getByTestId("codevalanche-browser-open-externally").evaluate((button) =>
      button.parentElement?.querySelector('input[aria-label="Browser URL"]') !== null), true,
    "open externally should live inside the address field")
    // One scale (16 Nov 2026): the field reserves 32 px (pr-8) for an action that is the 24 px control, 4 px from the
    // field's end edge: 4 + 24 + 4. (It was a 32 px button 6 px from the edge on a 44 px reserve.)
    assert.equal(await addressInput.evaluate((element) => element.classList.contains("pr-8")), true,
      "the address must reserve room for its inline action")
    assert.deepEqual(await page.getByTestId("codevalanche-browser-open-externally").evaluate((button) =>
      ["size-[var(--cv-control-sm)]", "right-1", "h-8", "w-8"].map((token) => button.classList.contains(token))), [true, true, false, false],
    "the inline action must be the small control at the 4 px inset, or the address runs under it")
    await page.getByTestId("codevalanche-browser-open-externally").click()
    await page.waitForFunction(() => globalThis.__task4BrowserHarness.calls().some(
      (call) => call.method === "openExternal" && call.args[0] === "https://example.com/native-link",
    ))
    // Owner, 23 Dec 2026: a menu over a native page (the app menu beside
    // Minimize, the page's own More menu) shows through an opening in the page's
    // window. The page is never hidden, resized or pictured for it: hiding it and
    // laying its picture in its place was the flicker around every menu.
    const nativeSurface = page.locator(`[data-testid="codevalanche-browser-native-surface"][data-tab-id="${activeTabId}"]`)
    const cutoutsNow = () => page.evaluate(() => globalThis.__task4BrowserHarness.calls().filter((call) => call.method === "setTabCutouts").at(-1)?.args)
    const callsBeforeMenu = await page.evaluate(() => globalThis.__task4BrowserHarness.calls().length)
    const openMenu = (left: number) => page.evaluate(async (x) => {
      const wrapper = document.createElement("div")
      wrapper.setAttribute("data-radix-popper-content-wrapper", "")
      wrapper.id = "menu-over-page"
      wrapper.style.cssText = `position:fixed;left:${x}px;top:36px;width:256px;height:300px`
      wrapper.innerHTML = '<div data-state="open" style="border-radius:12px;height:100%"></div>'
      document.body.append(wrapper)
      await Promise.resolve()
      globalThis.__task4BrowserHarness.triggerGeometry()
    }, left)
    const closeMenu = () => page.evaluate(() => {
      document.getElementById("menu-over-page")?.remove()
      globalThis.__task4BrowserHarness.triggerGeometry()
    })
    await openMenu(500)
    await page.waitForFunction(() => globalThis.__task4BrowserHarness.calls().some((call) => call.method === "setTabCutouts"), undefined, { polling: 50 })
    assert.deepEqual(await cutoutsNow(), [activeTabId, [{ x: 500, y: 36, width: 256, height: 300, radius: 12 }]])
    // A press in the page only takes the keyboard from the Studio; a layer that closes on an outside press hears of it.
    assert.equal(await page.evaluate(() => {
      let presses = 0
      const count = () => { presses += 1 }
      document.addEventListener("pointerdown", count)
      window.dispatchEvent(new Event("blur"))
      document.documentElement.dispatchEvent(new PointerEvent("pointerleave"))
      window.dispatchEvent(new Event("blur"))
      document.removeEventListener("pointerdown", count)
      return presses
    }), 1, "only a blur with the pointer out of the Studio's page is a press in the Browser page")
    await closeMenu()
    await page.waitForFunction(() => {
      const args = globalThis.__task4BrowserHarness.calls().filter((call) => call.method === "setTabCutouts").at(-1)?.args
      return (args?.[1] as unknown[]).length === 0
    }, undefined, { polling: 50 })
    assert.deepEqual((await page.evaluate((count) => globalThis.__task4BrowserHarness.calls().slice(count).map((call) => call.method), callsBeforeMenu)),
      ["setTabCutouts", "setTabCutouts"], "the page is opened and closed, nothing else")
    assert.equal(await nativeSurface.getAttribute("data-floating-cover"), null)
    assert.equal(await nativeSurface.evaluate((element) => element.style.insetInlineEnd), "", "the page keeps its width")
    // A shell that refuses the opening still shows the menu: the page steps aside, as it did before.
    await page.evaluate(() => globalThis.__task4BrowserHarness.failNextCutouts())
    await openMenu(500)
    await page.waitForFunction((tabId) => {
      globalThis.__task4BrowserHarness.triggerGeometry()
      return !globalThis.__task4BrowserHarness.visibleTabIds().includes(tabId)
    }, activeTabId, { polling: 50 })
    await closeMenu()
    await page.waitForFunction((tabId) => {
      globalThis.__task4BrowserHarness.triggerGeometry()
      return globalThis.__task4BrowserHarness.visibleTabIds().includes(tabId)
    }, activeTabId, { polling: 50 })

    // Report 15 (2026-10-07): a person's local link lands in ONE working page
    // tab; the same address asked for again focuses that tab rather than
    // opening a second copy (or the preview tab, while page tabs exist).
    const openRequests = () => page.evaluate(() => globalThis.__task4BrowserHarness.calls().filter((call) => call.method === "createTab").length)
    const createsBeforeLink = await openRequests()
    await page.evaluate(() => globalThis.__task4BrowserHarness
      .requestCodevalancheStudioBrowserOpen({ url: "http://127.0.0.1:3403", workspaceId: null, source: "link" }))
    await page.waitForFunction((count) => globalThis.__task4BrowserHarness.calls().filter((call) => call.method === "createTab").length === count + 1, createsBeforeLink, { polling: 50 })
    const linkTabId = String(await page.evaluate(() => globalThis.__task4BrowserHarness.calls().filter((call) => call.method === "createTab").at(-1)?.args[1]))
    assert.equal(await page.evaluate(() => globalThis.__task4BrowserHarness.calls().filter((call) => call.method === "createTab").at(-1)?.args[2]), "http://127.0.0.1:3403/")
    await page.waitForFunction((tabId) => globalThis.__task4BrowserHarness.activeTabId() === tabId, linkTabId, { polling: 50 })
    await page.locator(`button[data-native-tab-id="${activeTabId}"]${NOT_TAB_CLOSE}`).click()
    await page.waitForFunction((tabId) => globalThis.__task4BrowserHarness.activeTabId() === tabId, activeTabId, { polling: 50 })
    await page.evaluate(() => globalThis.__task4BrowserHarness
      .requestCodevalancheStudioBrowserOpen({ url: "http://127.0.0.1:3403/", workspaceId: null, source: "link" }))
    await page.waitForFunction((tabId) => globalThis.__task4BrowserHarness.activeTabId() === tabId, linkTabId, { polling: 50 })
    assert.equal(await openRequests(), createsBeforeLink + 1, "the same address focuses its tab instead of opening another")
    // Review 10b: a link to a fragment of that page takes its tab there, in the
    // same tab (the fragment used to be dropped, so the page never scrolled).
    await page.locator(`button[data-native-tab-id="${activeTabId}"]${NOT_TAB_CLOSE}`).click()
    await page.waitForFunction((tabId) => globalThis.__task4BrowserHarness.activeTabId() === tabId, activeTabId, { polling: 50 })
    await page.evaluate(() => globalThis.__task4BrowserHarness
      .requestCodevalancheStudioBrowserOpen({ url: "http://127.0.0.1:3403/#accounts", workspaceId: null, source: "link" }))
    await page.waitForFunction((tabId) => globalThis.__task4BrowserHarness.calls().some(
      (call) => call.method === "navigateTab" && call.args[0] === tabId && call.args[1] === "http://127.0.0.1:3403/#accounts"), linkTabId, { polling: 50 })
    await page.waitForFunction((tabId) => globalThis.__task4BrowserHarness.activeTabId() === tabId, linkTabId, { polling: 50 })
    assert.equal(await openRequests(), createsBeforeLink + 1, "the fragment opens in the same tab")
    await page.locator(`button[data-native-tab-id="${activeTabId}"]${NOT_TAB_CLOSE}`).click()
    await page.waitForFunction((tabId) => globalThis.__task4BrowserHarness.activeTabId() === tabId, activeTabId, { polling: 50 })
    // The rest of this walk expects the strip it had before the link.
    await page.locator('[data-testid="codevalanche-browser-tab"]')
      .filter({ has: page.locator(`button[data-native-tab-id="${linkTabId}"]${NOT_TAB_CLOSE}`) }).locator("button[aria-label]").click()
    await page.waitForFunction((tabId) => globalThis.__task4BrowserHarness.calls().some(
      (call) => call.method === "closeTab" && call.args[0] === tabId), linkTabId, { polling: 50 })

    // Owner, 12 Oct 2026: the page the agent opened, and every page its tab
    // then commits, is recorded as the agent's, and so is a popup from it;
    // once the person sends that tab somewhere, its next pages are the
    // person's. A title the page reports renames its entry; a title that only
    // spells the address says nothing.
    const createdTabIdsNow = () => page.evaluate(() => globalThis.__task4BrowserHarness.calls()
      .filter((call) => call.method === "createTab").map((call) => String(call.args[1])))
    const originsPosted = (url: string) => page.evaluate((url) => globalThis.__task4Browser.historyPosts
      .filter((post) => post.url === url).map((post) => post.origin), url)
    const agentUrl = "https://agent.example.test/start"
    const tabsBeforeAgent = (await createdTabIdsNow()).length
    await page.evaluate((url) => globalThis.__task4BrowserHarness
      .requestCodevalancheStudioBrowserOpen({ url, workspaceId: null, source: "agent" }), agentUrl)
    await page.waitForFunction((count) => globalThis.__task4BrowserHarness.calls().filter((call) => call.method === "createTab").length === count + 1, tabsBeforeAgent, { polling: 50 })
    const agentTabId = (await createdTabIdsNow()).at(-1)!
    await page.evaluate(({ tabId, url }) => globalThis.__task4BrowserHarness.emit({ type: "loadFinished", tabId, url }), { tabId: agentTabId, url: `${agentUrl}?step=2` })
    await page.waitForFunction((url) => globalThis.__task4Browser.historyPosts.some((post) => post.url === url), `${agentUrl}?step=2`, { polling: 50 })
    assert.deepEqual(await originsPosted(agentUrl), ["agent"], "the agent's browser_open is the agent's visit")
    assert.deepEqual(await originsPosted(`${agentUrl}?step=2`), ["agent"], "a page committed in the agent's tab is the agent's")
    await page.evaluate(({ tabId, url }) => {
      globalThis.__task4BrowserHarness.emit({ type: "titleChanged", tabId, url, title: "agent.example.test/start?step=2" })
      globalThis.__task4BrowserHarness.emit({ type: "titleChanged", tabId, url, title: "  Step two  " })
    }, { tabId: agentTabId, url: `${agentUrl}?step=2` })
    await page.waitForFunction(() => globalThis.__task4Browser.titlePosts.length > 0, undefined, { polling: 50 })
    await page.waitForTimeout(50)
    assert.deepEqual(await page.evaluate(() => globalThis.__task4Browser.titlePosts.map(({ url, title }) => ({ url, title }))),
      [{ url: `${agentUrl}?step=2`, title: "Step two" }], "only the title that names the page renames its entry")
    await page.evaluate(({ tabId }) => globalThis.__task4BrowserHarness.emit({ type: "openUrlRequested", tabId, url: "https://agent.example.test/popup" }), { tabId: agentTabId })
    await page.waitForFunction((count) => globalThis.__task4BrowserHarness.calls().filter((call) => call.method === "createTab").length === count + 2, tabsBeforeAgent, { polling: 50 })
    const popupTabId = (await createdTabIdsNow()).at(-1)!
    await page.evaluate(({ tabId }) => globalThis.__task4BrowserHarness.emit({ type: "loadFinished", tabId, url: "https://agent.example.test/popup" }), { tabId: popupTabId })
    await page.waitForFunction(() => globalThis.__task4Browser.historyPosts.some((post) => post.url === "https://agent.example.test/popup"), undefined, { polling: 50 })
    assert.deepEqual(await originsPosted("https://agent.example.test/popup"), ["agent"], "a popup of the agent's tab is the agent's")
    await page.evaluate((url) => globalThis.__task4BrowserHarness
      .requestCodevalancheStudioBrowserOpen({ url, workspaceId: null, source: "link" }), `${agentUrl}?step=2#later`)
    await page.waitForFunction(({ tabId, url }) => globalThis.__task4BrowserHarness.calls().some(
      (call) => call.method === "navigateTab" && call.args[0] === tabId && call.args[1] === url), { tabId: agentTabId, url: `${agentUrl}?step=2#later` }, { polling: 50 })
    await page.evaluate(({ tabId, url }) => globalThis.__task4BrowserHarness.emit({ type: "sameDocumentNavigation", tabId, url }), { tabId: agentTabId, url: `${agentUrl}?step=2#later` })
    await page.waitForFunction((url) => globalThis.__task4Browser.historyPosts.some((post) => post.url === url), `${agentUrl}?step=2#later`, { polling: 50 })
    assert.deepEqual(await originsPosted(`${agentUrl}?step=2#later`), ["person"], "the person took the agent's tab: the next page is theirs")
    await page.locator(`button[data-native-tab-id="${activeTabId}"]${NOT_TAB_CLOSE}`).click()
    await page.waitForFunction((tabId) => globalThis.__task4BrowserHarness.activeTabId() === tabId, activeTabId, { polling: 50 })
    for (const tabId of [popupTabId, agentTabId]) {
      await page.locator('[data-testid="codevalanche-browser-tab"]')
        .filter({ has: page.locator(`button[data-native-tab-id="${tabId}"]${NOT_TAB_CLOSE}`) }).locator("button[aria-label]").click()
      await page.waitForFunction((tabId) => globalThis.__task4BrowserHarness.calls().some(
        (call) => call.method === "closeTab" && call.args[0] === tabId), tabId, { polling: 50 })
    }
    const navigationsBeforeBack = await page.evaluate(() => globalThis.__task4BrowserHarness.calls().filter((call) => call.method === "navigateTab").length)
    await page.getByRole("button", { name: "Back", exact: true }).click()
    await page.waitForTimeout(50)
    assert.equal(await page.evaluate((tabId) => globalThis.__task4BrowserHarness.calls().some((call) =>
      call.method === "traverseHistory" && call.args[0] === tabId && call.args[1] === "back"), activeTabId), true,
      "native Back must traverse the live native history instead of reloading a remembered URL")
    assert.equal(await page.evaluate(() => globalThis.__task4BrowserHarness.calls().filter((call) => call.method === "navigateTab").length), navigationsBeforeBack)
    await page.evaluate(({ tabId }) => globalThis.__task4BrowserHarness.emit({
      type: "loadFinished", tabId, url: "https://example.com/redirected",
    }), { tabId: activeTabId })
    await page.evaluate((tabId) => globalThis.__task4BrowserHarness.emit({ type: "historyChanged", tabId, canGoBack: false, canGoForward: true }), activeTabId)
    await page.waitForFunction(() => {
      const forward = document.querySelector('button[aria-label="Forward"]')
      return forward instanceof HTMLButtonElement && !forward.disabled
    }, undefined, { polling: 50 })
    assert.equal(await page.getByRole("button", { name: "Forward", exact: true }).isEnabled(), true)
    assert.equal(await page.getByRole("button", { name: "Back", exact: true }).count(), 0)
    await page.getByRole("button", { name: "Forward", exact: true }).click()
    await page.waitForFunction((tabId) => globalThis.__task4BrowserHarness.calls().some((call) =>
      call.method === "traverseHistory" && call.args[0] === tabId && call.args[1] === "forward"), activeTabId, { polling: 50 })
    await addressInput.fill("draft kept while page changes")
    await page.evaluate((tabId) => {
      globalThis.__task4BrowserHarness.emit({ type: "sameDocumentNavigation", tabId, url: "https://example.com/spa#route" })
      globalThis.__task4BrowserHarness.emit({ type: "historyChanged", tabId, canGoBack: true, canGoForward: false })
    }, activeTabId)
    await page.waitForTimeout(50)
    assert.equal(await addressInput.inputValue(), "draft kept while page changes", "native observation must preserve a typed draft")
    await addressInput.press("Escape")
    assert.equal(await addressInput.inputValue(), "example.com/spa#route")
    assert.equal(await page.evaluate(() => globalThis.__task4BrowserHarness.calls().filter((call) => call.method === "navigateTab").length), navigationsBeforeBack,
      "SPA observation must not feed back into native URL navigation")
    await page.evaluate((tabId) => globalThis.__task4BrowserHarness.emit({ type: "historyChanged", tabId, canGoBack: true, canGoForward: true }), activeTabId)
    await page.waitForFunction(() => document.querySelector('button[aria-label="Forward"]') instanceof HTMLButtonElement, undefined, { polling: 50, timeout: 5_000 }).catch(async (error) => {
      throw new Error(`${error}\n${JSON.stringify(await page.evaluate(() => ({
        active: globalThis.__task4BrowserHarness.activeTabId(), listeners: globalThis.__task4BrowserHarness.listenerCount(),
        address: globalThis.__task4BrowserHarness.addressValue(), calls: globalThis.__task4BrowserHarness.calls().slice(-8),
        support: typeof (globalThis as typeof globalThis & { codevalancheDesktop: { userBrowser: { traverseHistory?: unknown } } }).codevalancheDesktop.userBrowser.traverseHistory,
        action: globalThis.__task4BrowserHarness.resolveCodevalancheUserBrowserNativeEventAction({ type: "historyChanged", tabId: globalThis.__task4BrowserHarness.activeTabId(), canGoBack: true, canGoForward: true }, new Set([globalThis.__task4BrowserHarness.activeTabId()])),
      })))}`)
    })
    await page.evaluate(() => globalThis.__task4BrowserHarness.emit({ type: "historyChanged", tabId: "stale-tab", canGoBack: false, canGoForward: false }))
    assert.equal(await page.getByRole("button", { name: "Back", exact: true }).isEnabled(), true)
    await page.evaluate((tabId) => {
      globalThis.__task4BrowserHarness.setHistorySupported(false)
      globalThis.__task4BrowserHarness.emit({ type: "historyChanged", tabId, canGoBack: true, canGoForward: true })
    }, activeTabId)
    await page.waitForFunction(() => !document.querySelector('button[aria-label="Back"]'), undefined, { polling: 50 })
    assert.equal(await page.getByRole("button", { name: "Forward", exact: true }).count(), 0, "old shells must not advertise URL-reload history")
    await page.evaluate((tabId) => {
      globalThis.__task4BrowserHarness.setHistorySupported(true)
      globalThis.__task4BrowserHarness.failNextHistory()
      globalThis.__task4BrowserHarness.emit({ type: "historyChanged", tabId, canGoBack: true, canGoForward: false })
    }, activeTabId)
    await page.waitForFunction(() => document.querySelector('button[aria-label="Back"]') instanceof HTMLButtonElement, undefined, { polling: 50 })
    await page.getByRole("button", { name: "Back", exact: true }).click()
    await page.waitForTimeout(50)
    assert.equal(await addressInput.inputValue(), "example.com/spa#route", "failed native traversal must not optimistically replace the address")

    const forwardSelectionStart = await page.evaluate(() => globalThis.__task4BrowserHarness.calls().length)
    // Figma tab (22 Oct 2026): + opens a small menu; "New tab" is its first entry.
    await page.getByTestId("codevalanche-browser-new-tab").click()
    await page.getByTestId("codevalanche-browser-new-tab-menu-new-tab").click()
    await page.waitForFunction((priorTabId) => globalThis.__task4BrowserHarness.calls().some(
      (call) => call.method === "createTab" && call.args[1] !== priorTabId && call.args[0] === "workspace-b",
    ), activeTabId)
    const secondTabId = String((await page.evaluate((priorTabId) => globalThis.__task4BrowserHarness.calls().filter(
      (call) => call.method === "createTab" && call.args[1] !== priorTabId && call.args[0] === "workspace-b",
    ).at(-1)?.args[1], activeTabId)))
    await addressInput.fill("example.com/second")
    await addressInput.press("Enter")
    await page.waitForFunction((tabId) => globalThis.__task4BrowserHarness.calls().some(
      (call) => call.method === "setTabVisibility" && call.args[0] === tabId && call.args[1] === true,
    ), secondTabId)
    calls = await page.evaluate(() => globalThis.__task4BrowserHarness.calls())
    assert.ok(calls.some((call) => call.method === "setTabVisibility" && call.args[0] === activeTabId && call.args[1] === false))
    const forwardVisibility = calls.slice(forwardSelectionStart).filter((call) => call.method === "setTabVisibility")
    const forwardHideIndex = forwardVisibility.findIndex(
      (call) => call.args[0] === activeTabId && call.args[1] === false,
    )
    const forwardShowIndex = forwardVisibility.findIndex(
      (call) => call.args[0] === secondTabId && call.args[1] === true,
    )
    assert.ok(forwardHideIndex >= 0 && forwardShowIndex >= 0 && forwardHideIndex < forwardShowIndex)

    const reverseSelectionStart = calls.length
    await page.locator(`[data-native-tab-id="${activeTabId}"]${NOT_TAB_CLOSE}`).click()
    await page.waitForFunction(({ tabId, start }) => globalThis.__task4BrowserHarness.calls().slice(start).some(
      (call) => call.method === "setTabVisibility" && call.args[0] === tabId && call.args[1] === true,
    ), { tabId: activeTabId, start: reverseSelectionStart })
    calls = await page.evaluate(() => globalThis.__task4BrowserHarness.calls())
    const reverseVisibility = calls.slice(reverseSelectionStart).filter((call) => call.method === "setTabVisibility")
    assert.deepEqual(reverseVisibility.slice(0, 2), [
      { method: "setTabVisibility", args: [secondTabId, false] },
      { method: "setTabVisibility", args: [activeTabId, true] },
    ])

    const forwardReselectStart = calls.length
    await page.locator(`[data-native-tab-id="${secondTabId}"]${NOT_TAB_CLOSE}`).click()
    await page.waitForFunction(({ tabId, start }) => globalThis.__task4BrowserHarness.calls().slice(start).some(
      (call) => call.method === "setTabVisibility" && call.args[0] === tabId && call.args[1] === true,
    ), { tabId: secondTabId, start: forwardReselectStart })
    assert.equal(await page.evaluate(() => globalThis.__task4BrowserHarness.overlapViolations()), 0)

    await page.evaluate(({ tabId }) => {
      globalThis.__task4BrowserHarness.setRect(tabId, { x: 30, y: 120, width: 500, height: 300 })
      globalThis.__task4BrowserHarness.triggerGeometry()
    }, { tabId: secondTabId })
    await page.waitForFunction((tabId) => globalThis.__task4BrowserHarness.calls().some(
      (call) => call.method === "setTabBounds" && call.args[0] === tabId && (call.args[1] as { x: number }).x === 30,
    ), secondTabId)

    await page.evaluate(() => globalThis.__task4BrowserHarness.deferNextNavigation())
    await page.getByRole("button", { name: "Refresh", exact: true }).click()
    await page.waitForFunction(() => globalThis.__task4BrowserHarness.hasDeferredNavigation())
    await page.locator('[data-testid="codevalanche-browser-tab"][data-active="true"] button[aria-label]').click()
    await page.evaluate(() => globalThis.__task4BrowserHarness.finishDeferredNavigation())
    await page.waitForFunction((tabId) => globalThis.__task4BrowserHarness.calls().some(
      (call) => call.method === "closeTab" && call.args[0] === tabId,
    ), secondTabId)
    assert.equal(await page.getByText("user_browser_operation_failed", { exact: true }).count(), 0)

    const workspaceBOldTabId = activeTabId
    await page.waitForFunction((tabId) => globalThis.__task4BrowserHarness.visibleTabIds().includes(tabId), workspaceBOldTabId)
    await page.evaluate((tabId) => {
      globalThis.__task4BrowserHarness.deferNextHide(tabId, true)
      globalThis.__task4BrowserHarness.rotateWorkspace("workspace-c")
    }, workspaceBOldTabId)
    await page.waitForTimeout(200)
    assert.equal(
      await page.evaluate(() => globalThis.__task4BrowserHarness.hasDeferredHide()),
      true,
      JSON.stringify(await page.evaluate(() => ({
        calls: globalThis.__task4BrowserHarness.calls().slice(-20),
        visible: globalThis.__task4BrowserHarness.visibleTabIds(),
      }))),
    )
    await page.waitForFunction(() => globalThis.__task4BrowserHarness.calls().some(
      (call) => call.method === "createTab" && call.args[0] === "workspace-c",
    ))
    calls = await page.evaluate(() => globalThis.__task4BrowserHarness.calls())
    const workspaceCTabId = String(calls.filter(
      (call) => call.method === "createTab" && call.args[0] === "workspace-c",
    ).at(-1)?.args[1])
    await addressInput.fill("example.com/workspace-c")
    await addressInput.press("Enter")
    await page.waitForFunction((tabId) => globalThis.__task4BrowserHarness.calls().some(
      (call) => call.method === "navigateTab" && call.args[0] === tabId,
    ), workspaceCTabId)
    calls = await page.evaluate(() => globalThis.__task4BrowserHarness.calls())
    assert.equal(calls.some(
      (call) => call.method === "setTabVisibility" && call.args[0] === workspaceCTabId && call.args[1] === true,
    ), false)
    await page.evaluate(() => globalThis.__task4BrowserHarness.finishDeferredHide())
    await page.waitForFunction((tabId) => globalThis.__task4BrowserHarness.calls().some(
      (call) => call.method === "setTabVisibility" && call.args[0] === tabId && call.args[1] === true,
    ), workspaceCTabId)

    await page.evaluate((tabId) => {
      globalThis.__task4BrowserHarness.deferNextHide(tabId, false)
      globalThis.__task4BrowserHarness.deferNextClose(tabId)
      globalThis.__task4BrowserHarness.rotateWorkspace("workspace-d")
    }, workspaceCTabId)
    await page.waitForTimeout(200)
    assert.equal(
      await page.evaluate(() => globalThis.__task4BrowserHarness.hasDeferredHide()),
      true,
      JSON.stringify(await page.evaluate(() => ({
        calls: globalThis.__task4BrowserHarness.calls().slice(-20),
        visible: globalThis.__task4BrowserHarness.visibleTabIds(),
      }))),
    )
    await page.evaluate(() => globalThis.__task4BrowserHarness.finishDeferredHide())
    await page.waitForFunction(() => globalThis.__task4BrowserHarness.hasDeferredClose())
    await page.waitForFunction(() => globalThis.__task4BrowserHarness.calls().some(
      (call) => call.method === "createTab" && call.args[0] === "workspace-d",
    ))
    calls = await page.evaluate(() => globalThis.__task4BrowserHarness.calls())
    const workspaceDTabId = String(calls.filter(
      (call) => call.method === "createTab" && call.args[0] === "workspace-d",
    ).at(-1)?.args[1])
    await addressInput.fill("example.com/workspace-d")
    await addressInput.press("Enter")
    await page.waitForFunction((tabId) => globalThis.__task4BrowserHarness.calls().some(
      (call) => call.method === "navigateTab" && call.args[0] === tabId,
    ), workspaceDTabId)
    calls = await page.evaluate(() => globalThis.__task4BrowserHarness.calls())
    assert.equal(calls.some(
      (call) => call.method === "setTabVisibility" && call.args[0] === workspaceDTabId && call.args[1] === true,
    ), false)
    await page.evaluate(() => globalThis.__task4BrowserHarness.finishDeferredClose())
    await page.waitForFunction((tabId) => globalThis.__task4BrowserHarness.calls().some(
      (call) => call.method === "setTabVisibility" && call.args[0] === tabId && call.args[1] === true,
    ), workspaceDTabId)
    assert.equal(await page.evaluate(() => globalThis.__task4BrowserHarness.overlapViolations()), 0)

    await page.evaluate(() => globalThis.__task4BrowserHarness.unmount())
    await page.waitForFunction(() => globalThis.__task4BrowserHarness.openTabIds().length === 0)
    assert.equal(await page.evaluate(() => globalThis.__task4BrowserHarness.listenerCount()), 0)
    assert.equal(
      await page.evaluate(() => globalThis.__task4BrowserHarness.unsubscribeCount()),
      await page.evaluate(() => globalThis.__task4BrowserHarness.subscribeCount()),
    )
    calls = await page.evaluate(() => globalThis.__task4BrowserHarness.calls())
    const createdTabIds = calls.filter((call) => call.method === "createTab").map((call) => String(call.args[1]))
    for (const tabId of new Set(createdTabIds)) {
      assert.equal(createdTabIds.filter((candidate) => candidate === tabId).length, 1, `duplicate create for ${tabId}`)
      assert.equal(calls.filter((call) => call.method === "closeTab" && call.args[0] === tabId).length, 1, `close cardinality for ${tabId}`)
    }
    assert.deepEqual(await page.evaluate(() => globalThis.__task4BrowserHarness.visibleTabIds()), [])

    await page.evaluate(() => globalThis.__task4BrowserHarness.renderFallbackTab("https://example.com/fallback", false))
    await page.getByTestId("codevalanche-browser-native-surface").waitFor({ state: "attached" })
    assert.equal(await page.getByTestId("codevalanche-browser-native-only").count(), 0)
    await page.evaluate(() => globalThis.__task4BrowserHarness.renderFallbackTab("https://example.com/fallback"))
    await page.getByTestId("codevalanche-browser-native-only").waitFor()
    assert.equal(await page.getByTestId("codevalanche-browser-native-only").getByText(
      "Web pages open inside the Codevalanche desktop app.",
    ).count(), 1)
    assert.equal(await page.getByTestId("codevalanche-browser-native-surface").locator("iframe").count(), 0)
    assert.equal(await page.getByTestId("codevalanche-browser-native-only").getByRole("button").count(), 0)
    await page.evaluate(() => globalThis.__task4BrowserHarness.renderFallbackTab(""))
    await page.getByTestId("codevalanche-browser-native-only").waitFor({ state: "detached" })
    await page.evaluate(() => globalThis.__task4BrowserHarness.renderToolbar(false))
    assert.equal(await page.getByRole("button", { name: "Refresh", exact: true }).count(), 0,
      "Refresh must not be offered when a web tab has no native browser bridge")
    await page.evaluate(() => globalThis.__task4BrowserHarness.renderToolbar(true))
    assert.equal(await page.getByRole("button", { name: "Refresh", exact: true }).isEnabled(), true)
  } finally {
    await browser.close()
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  }
})

/**
 * Owner, 12 Oct 2026: the Browser's open tabs are each conversation's, not the
 * project's. RED PROOF: `CODEVALANCHE_REMEDIATION_BASELINE=1` compiles the
 * panel and its open requests as committed at HEAD.
 */
const BASELINE = process.env.CODEVALANCHE_REMEDIATION_BASELINE === "1"
const BASELINE_SOURCES: ReadonlySet<string> = new Set(["panel", "browserOpenRequest"])

test("owner 12 Oct 2026: two conversations of one project each keep their own Browser tabs; A to B to A restores A's tabs and the one on screen; the page A's agent opens never shows in B", async () => {
  const sharedModules = process.env.CODEVALANCHE_SHARED_NODE_MODULES?.trim() || path.join(REPO_ROOT, "node_modules")
  const sharedRequire = createRequire(path.join(sharedModules, "task-4-mounted-runtime.cjs"))
  const typescript = sharedRequire("typescript") as TypeScriptRuntime
  const { chromium } = sharedRequire("playwright") as typeof import("playwright")
  const bundle = await buildBrowserBundle(sharedModules, typescript, BASELINE)
  const server = createServer((request, response) => {
    if (respondToNativeReachability(request.url, response)) return
    if (request.url === "/bundle.js") {
      response.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" })
      response.end(bundle)
      return
    }
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
    response.end('<!doctype html><html><body><div id="root"></div><script src="/bundle.js"></script></body></html>')
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  assert.ok(address && typeof address === "object")
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 700 } })
    await page.addInitScript(() => {
      (globalThis as Record<string, unknown>).__task4InitialTabsScope = "workspace-a/c1"
      ;(globalThis as Record<string, unknown>).__task4InitialConversation = "c1"
    })
    await page.goto(`http://127.0.0.1:${address.port}/`)
    await page.waitForFunction(() => globalThis.__task4BrowserHarness?.calls().some((call) => call.method === "createTab"))
    const strip = () => page.evaluate(() => globalThis.__task4BrowserHarness.stripTabIds())
    const show = (scope: string, id: string) => page.evaluate(([scope, id]) => globalThis.__task4BrowserHarness.showConversation(scope!, id!), [scope, id])
    const ask = (url: string, conversationId: string | null, source: "link" | "agent") => page.evaluate(({ url, conversationId, source }) =>
      void globalThis.__task4BrowserHarness.requestCodevalancheStudioBrowserOpen({ url, workspaceId: null, conversationId, source }),
    { url, conversationId, source })
    const nativeCallsFor = (url: string) => page.evaluate((url) => globalThis.__task4BrowserHarness.calls().filter((call) =>
      (call.method === "createTab" && call.args[2] === url) || (call.method === "navigateTab" && call.args[1] === url)).length, url)
    const settle = (predicate: (arg: string[]) => boolean, arg: string[]) => page.waitForFunction(predicate, arg, { timeout: 3000, polling: 50 }).catch(() => undefined)

    // Conversation A: two pages, the first one on screen.
    await ask("http://127.0.0.1:4101/a-one", null, "link")
    await page.waitForFunction(() => globalThis.__task4BrowserHarness.addressValue()?.includes("a-one"), undefined, { polling: 50 })
    await ask("http://127.0.0.1:4101/a-two", null, "link")
    await page.waitForFunction(() => globalThis.__task4BrowserHarness.stripTabIds().length === 2, undefined, { polling: 50 })
    // The person's own order (29 Dec 2026): the pages stay the ones they are, and the order comes back with the conversation below.
    const opened = await strip()
    const pageCalls = () => page.evaluate(() => globalThis.__task4BrowserHarness.calls().filter((call) => ["createTab", "navigateTab", "closeTab"].includes(call.method)).length)
    const callsBeforeMove = await pageCalls()
    await page.locator(`button[data-native-tab-id="${opened[1]}"]${NOT_TAB_CLOSE}`).press("Alt+ArrowLeft")
    const aTabs = await strip()
    assert.deepEqual(aTabs, [...opened].reverse())
    assert.equal(await pageCalls(), callsBeforeMove, "moving a tab loads nothing again")
    await page.locator(`button[data-native-tab-id="${aTabs[0]}"]${NOT_TAB_CLOSE}`).click()
    await page.waitForFunction((tabId) => globalThis.__task4BrowserHarness.activeTabId() === tabId, aTabs[0], { polling: 50 })

    // Owner, 12 Oct 2026 (B3): A's tabs carry A's owner, one for both.
    const ownerA = await page.evaluate((aTabs) => [...new Set(globalThis.__task4BrowserHarness.calls()
      .filter((call) => call.method === "createTab" && aTabs.includes(String(call.args[1]))).map((call) => call.args[5]))], aTabs)
    assert.equal(ownerA.length, 1, "A's tabs carry one owner")
    assert.match(String(ownerA[0]), /^cvo-/)
    const createsOfA = () => page.evaluate((aTabs) => globalThis.__task4BrowserHarness.calls()
      .filter((call) => call.method === "createTab" && aTabs.includes(String(call.args[1]))).length, aTabs)

    // Conversation B of the same project: none of A's tabs on screen; in the desktop browser they stay live, hidden (B3).
    await show("workspace-a/c2", "c2")
    await settle((aTabs) => !globalThis.__task4BrowserHarness.stripTabIds().some((id) => aTabs.includes(id)), aTabs)
    assert.deepEqual((await strip()).filter((id) => aTabs.includes(id)), [], "conversation B shows A's tabs")
    await settle((aTabs) => !globalThis.__task4BrowserHarness.visibleTabIds().some((id) => aTabs.includes(id)), aTabs)
    assert.deepEqual(await page.evaluate((aTabs) => globalThis.__task4BrowserHarness.visibleTabIds().filter((id) => aTabs.includes(id)), aTabs), [],
      "A's pages show over B")
    assert.deepEqual(await page.evaluate((aTabs) => globalThis.__task4BrowserHarness.openTabIds().filter((id) => aTabs.includes(id)).sort(), aTabs), [...aTabs].sort(),
      "A's pages were closed when B came on screen: A's run could not keep browsing")
    await ask("http://127.0.0.1:4101/b-one", null, "link")
    await page.waitForFunction(() => globalThis.__task4BrowserHarness.addressValue()?.includes("b-one"), undefined, { polling: 50 })
    const bTabs = await strip()

    // Back to A: its two pages, with the one it had on screen, taken over live (never created again).
    await show("workspace-a/c1", "c1")
    await settle((aTabs) => JSON.stringify(globalThis.__task4BrowserHarness.stripTabIds()) === JSON.stringify(aTabs), aTabs)
    assert.deepEqual(await strip(), aTabs, "coming back to A did not bring back A's tabs")
    assert.equal(await page.evaluate(() => globalThis.__task4BrowserHarness.activeTabId()), aTabs[0], "A came back on another tab")
    await settle(([tabId]) => globalThis.__task4BrowserHarness.visibleTabIds().includes(tabId!), [aTabs[0]!])
    assert.deepEqual(await page.evaluate(() => globalThis.__task4BrowserHarness.visibleTabIds()), [aTabs[0]], "A's page on screen is shown again")
    assert.equal(await createsOfA(), 2, "A's pages were created again instead of taken over")

    // A's agent asks for a page while B is on screen: B never shows it; A takes it when it is back.
    await show("workspace-a/c2", "c2")
    await settle((bTabs) => JSON.stringify(globalThis.__task4BrowserHarness.stripTabIds()) === JSON.stringify(bTabs), bTabs)
    const agentUrl = "https://agent.example.test/only-a"
    await ask(agentUrl, "c1", "agent")
    await page.waitForTimeout(200)
    assert.equal(await nativeCallsFor(agentUrl), 0, "the page A's agent asked for opened in conversation B")
    assert.deepEqual(await strip(), bTabs)
    await show("workspace-a/c1", "c1")
    await settle(([url]) => globalThis.__task4BrowserHarness.calls().some((call) => call.method === "createTab" && call.args[2] === url), [agentUrl])
    assert.equal(await nativeCallsFor(agentUrl), 1, "A did not take the page its agent asked for")
    assert.equal((await strip()).length, 3, "A: its two pages and its agent's")

    // B3: A's run opens a page while B is on screen: a hidden tab of A's own,
    // never shown over B; when A is back it is there, live, taken over as it is.
    await show("workspace-a/c2", "c2")
    await settle((bTabs) => JSON.stringify(globalThis.__task4BrowserHarness.stripTabIds()) === JSON.stringify(bTabs), bTabs)
    const backgroundUrl = "https://agent.example.test/background"
    await page.evaluate((url) => {
      const pool = globalThis.__task4BrowserHarness.codevalancheStudioBrowserConversationTabs
      ;(globalThis as Record<string, unknown>).__task4BackgroundOpen = pool.forConversation("workspace-a/c1", "workspace-a")
        .openHidden(url, { signal: new AbortController().signal, timeoutMs: 5_000 })
    }, backgroundUrl)
    await page.waitForFunction((url) => globalThis.__task4BrowserHarness.calls().some((call) => call.method === "createTab" && call.args[2] === url), backgroundUrl, { polling: 50 })
    const backgroundCreate = await page.evaluate((url) => globalThis.__task4BrowserHarness.calls().find((call) => call.method === "createTab" && call.args[2] === url)!.args, backgroundUrl)
    const backgroundTabId = String(backgroundCreate[1])
    assert.deepEqual([backgroundCreate[0], backgroundCreate[4], backgroundCreate[5]], ["workspace-a", false, ownerA[0]], "A's page opened hidden, as A's")
    await page.evaluate(([tabId, url]) => globalThis.__task4BrowserHarness.emit({ type: "loadFinished", tabId, url }), [backgroundTabId, backgroundUrl])
    assert.deepEqual(await page.evaluate(() => (globalThis as Record<string, unknown>).__task4BackgroundOpen), { tabId: backgroundTabId })
    assert.deepEqual(await strip(), bTabs, "B shows the page A's run opened")
    assert.equal(await page.evaluate((tabId) => globalThis.__task4BrowserHarness.visibleTabIds().includes(tabId), backgroundTabId), false)
    await show("workspace-a/c1", "c1")
    await settle(([tabId]) => globalThis.__task4BrowserHarness.visibleTabIds().includes(tabId!), [backgroundTabId])
    assert.equal(await page.evaluate(() => globalThis.__task4BrowserHarness.activeTabId()), backgroundTabId, "A came back on another tab than its run's page")
    assert.deepEqual(await page.evaluate(() => globalThis.__task4BrowserHarness.visibleTabIds()), [backgroundTabId])
    assert.equal(await nativeCallsFor(backgroundUrl), 1, "A's run's page was created again instead of taken over")
  } finally {
    await browser.close()
    await new Promise((resolve) => server.close(resolve))
  }
})

function respondToNativeReachability(requestUrl: string | undefined, response: import("node:http").ServerResponse): boolean {
  const url = new URL(requestUrl || "/", "http://browser-ui-fixture.invalid")
  if (url.pathname !== "/api/codevalanche-desktop/browser-reachability") return false
  response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" })
  response.end(JSON.stringify({ ok: true, origin: url.searchParams.get("url"), reachable: true }))
  return true
}

async function compileExactProductionSource(
  typescript: TypeScriptRuntime,
  absolutePath: string,
  sourceText?: string,
): Promise<CompiledModule> {
  const source = sourceText ?? await fs.readFile(absolutePath, "utf8")
  const result = typescript.transpileModule(source, {
    compilerOptions: {
      esModuleInterop: true,
      jsx: typescript.JsxEmit.ReactJSX,
      module: typescript.ModuleKind.CommonJS,
      target: typescript.ScriptTarget.ES2022,
    },
    fileName: absolutePath,
    reportDiagnostics: true,
  })
  const errors = (result.diagnostics || []).filter(
    (diagnostic) => diagnostic.category === typescript.DiagnosticCategory.Error,
  )
  assert.equal(errors.length, 0, errors.map((diagnostic) => diagnostic.messageText).join("\n"))
  return { code: result.outputText }
}

async function buildBrowserBundle(sharedModules: string, typescript: TypeScriptRuntime, baseline: boolean): Promise<string> {
  // Retain every original transpilation diagnostic. The common builder reads
  // current sources directly. Only the two historical controls use HEAD.
  const overrides: Record<string, string> = {}
  for (const [name, file] of Object.entries(SOURCE_PATHS)) {
    const relative = path.relative(REPO_ROOT, file).replaceAll("\\", "/")
    const pinned = baseline && BASELINE_SOURCES.has(name)
    const compiled = await compileExactProductionSource(typescript, file, pinned ? readCommittedSource("HEAD", relative) : undefined)
    if (pinned) {
      // Stub sources have no relative importer in the common builder.
      overrides[relative.replace(/\.tsx?$/u, "")] = rewriteCommonJsModuleRequests(compiled.code, spec =>
        spec.startsWith(".") ? "@/" + path.posix.join(path.posix.dirname(relative), spec) : spec)
    }
  }
  const readRuntime = (packageName: string, file: string) => fs.readFile(
    path.join(sharedModules, packageName, "cjs", file),
    "utf8",
  )
  const [react, jsxRuntime, reactDom, reactDomClient, scheduler] = await Promise.all([
    readRuntime("react", "react.development.js"),
    readRuntime("react", "react-jsx-runtime.development.js"),
    readRuntime("react-dom", "react-dom.development.js"),
    readRuntime("react-dom", "react-dom-client.development.js"),
    readRuntime("scheduler", "scheduler.development.js"),
  ])
  const surfaces = codevalancheSharedSurfaceStandIns()
  return buildCodevalancheChromiumBundle({
    stubsBySpec: {
      react,
      "react/jsx-runtime": jsxRuntime,
      "react-dom": reactDom,
      "react-dom/client": reactDomClient,
      scheduler,
      ...surfaces,
      // Preserve the actual menu items and dialog primitives for nested controls.
      "@/components/ui/dropdown-menu": `Object.assign(exports, require("@/components/ui/dropdown-menu.tsx")); ${surfaces["@/components/ui/dropdown-menu"]}`,
      "@/components/ui/dialog": `Object.assign(exports, require("@/components/ui/dialog.tsx")); ${surfaces["@/components/ui/dialog"]}`,
      "@/lib/client-runtime/codevalancheRouteRequest": `module.exports = { requestCodevalancheRoute: (route, init) => fetch(route, init) };`,
      "../../../lib/client-runtime/codevalancheRouteRequest.ts": `exports.CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS=35000;exports.codevalancheRouteFetchWithin=()=>(url,init)=>fetch(url,init);exports.requestCodevalancheRoute=(url,init)=>fetch(url,init);`,
      "@/app/_components/Spinner": `const React = require("react"); module.exports = { Spinner: () => React.createElement("span") };`,
      "@/app/studio/_components/containers/InspectorContainer": `const React = require("react"); module.exports = { InspectorContainer: () => React.createElement("div") };`,
      "@/lib/codevalanche/workspace/workspacePreviewInspectorProtocol.ts": `module.exports = { ...require("@/lib/codevalanche/workspace/workspacePreviewInspectorProtocol"), resolveCodevalanchePreviewAnnotationEligibility: (input) => globalThis.__task4RealEligibility ? require("@/lib/codevalanche/workspace/workspacePreviewInspectorProtocol").resolveCodevalanchePreviewAnnotationEligibility(input) : ({ eligible: false, reasonKey: "not-preview" }) };`,
      "@/lib/codevalanche/workspace/workspacePreviewProblems.ts": String.raw`
        module.exports = {
          buildCodevalanchePreviewProblemPrompt: () => "",
          formatCodevalanchePreviewProblemKind: () => "problem",
          formatCodevalanchePreviewProblemSource: () => "source",
        };
      `,
      "@/lib/codevalanche/workspace/workspacePreviewViewport.ts": String.raw`
        module.exports = {
          CODEVALANCHE_PREVIEW_VIEWPORT_DISCLAIMER: "",
          CODEVALANCHE_PREVIEW_VIEWPORT_PRESETS: [],
          buildCodevalanchePreviewCaptureEvidence: () => ({}),
          buildCodevalanchePreviewCapturePrompt: () => "",
          buildCodevalanchePreviewCaptureSummaryLines: () => [],
          computeCodevalanchePreviewViewportScale: () => 1,
          formatCodevalanchePreviewViewportSelection: () => "viewport",
          isCodevalanchePreviewCaptureCurrent: () => true,
          isCodevalanchePreviewViewportRotatable: () => false,
          resolveCodevalanchePreviewViewportSelection: () => ({ kind: "responsive", orientation: "portrait" }),
          resolveCodevalanchePreviewViewportSize: () => ({ width: 800, height: 600 }),
        };
      `,
      "@/lib/desktop/settings/codevalancheDesktopSettingsClient": String.raw`
        module.exports = {
          fetchCodevalancheDesktopSettings: async () => globalThis.__task4Browser.settings
            ? { ok: true, settings: { browser: globalThis.__task4Browser.settings } }
            : { ok: false },
          saveCodevalancheDesktopSettings: async () => ({ ok: true }),
        };
      `,
      "@/lib/desktop/codevalancheDesktopSettings": `module.exports = { normalizeCodevalancheDesktopBrowserSettings: (value) => value };`,
      "@/lib/desktop/settings/codevalancheDesktopSettingsReadOrder": String.raw`
        module.exports = {
          CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT: "codevalanche-desktop-settings-changed",
          createCodevalancheDesktopSettingsReader: (input) => {
            let generation = 0; let cancelled = false;
            const load = async () => {
              const token = ++generation;
              let result = null;
              try { result = await input.read(); } catch { return "unusable"; }
              if (!result || result.ok !== true) return "unusable";
              if (cancelled || token !== generation) return "superseded";
              input.publish(input.select(result));
              return "applied";
            };
            return {
              load,
              handleChanged: (event) => {
                const saved = event && event.detail && event.detail.settingsResult;
                if (saved && saved.ok === true && saved.settings) { generation += 1; input.publish(input.select(saved)); return; }
                void load();
              },
              rescope: () => { generation += 1; },
              cancel: () => { cancelled = true; generation += 1; },
            };
          },
        };
      `,
    },
    stubsByModule: {
      ...overrides,
      // The panel and the visit recorder use different paths to the same client.
      "lib/desktop/codevalancheDesktopBrowserDataClient": String.raw`
        module.exports = {
          fetchCodevalancheDesktopBrowserHistoryOutcomeViaApi: async () => globalThis.__task4Browser.deferHistoryReads
            ? new Promise((resolve) => globalThis.__task4Browser.pendingHistoryReads.push({ resolve: (entries) => resolve({ ok: true, entries }) })) : { ok: true, entries: [] },
          fetchCodevalancheDesktopBrowserDownloadsOutcomeViaApi: async () => ({ ok: true, entries: [] }),
          fetchPendingCodevalancheDesktopBrowserConsentsViaApi: async () => globalThis.__task4Browser.pendingConsents,
          recordCodevalancheDesktopBrowserHistoryVisitViaApi: async (input) => {
            globalThis.__task4Browser.historyPosts.push(input);
            if (globalThis.__task4Browser.deferHistory) return new Promise((resolve) => globalThis.__task4Browser.pendingHistoryVisits.push({ input, resolve }));
            return true;
          },
          updateCodevalancheDesktopBrowserHistoryTitleViaApi: async (input) => {
            globalThis.__task4Browser.titlePosts.push(input);
            return true;
          },
          removeCodevalancheDesktopBrowserHistoryEntryViaApi: async () => true,
          decideCodevalancheDesktopBrowserConsentViaApi: async (input) => {
            globalThis.__task4Browser.decisions.push(input);
            globalThis.__task4Browser.pendingConsents = globalThis.__task4Browser.pendingConsents.filter((request) => request.id !== input.requestId);
            return true;
          },
        };
      `,
      "app/studio/_components/useCodevalancheStudioBrowserPanelFigma": `module.exports = { useCodevalancheStudioBrowserPanelFigma: () => ({ annotateUnavailableReason: null, openFigmaTab: () => undefined, start: null, bar: null }) };`,
      "lib/localization/codevalancheStudioLocalization": String.raw`
        const labels = {
          "studio.remaining.browserURL": "Browser URL",
          "studio.remaining.back": "Back",
          "studio.remaining.forward": "Forward",
          "studio.remaining.refreshBrowser": "Refresh",
          "studio.core.refresh": "Refresh",
          "studio.remaining.newTab": "New tab",
          "studio.remaining.codevalancheBrowserTab": "Browser tab",
          "studio.remaining.browserDownloadRefused": "Download refused.",
          "studio.notice.browser.openedInNewTab": "Opened in a new browser tab: {url}",
          "studio.notice.browser.permissionRefused": "Browser permission refused ({permission}).",
          "studio.notice.browser.popupRefused": "Popup refused: {url}",
          "studio.notice.browser.navigationRefused": "Navigation refused: {url}",
          "studio.notice.annotate.needsDesktop": "Annotating web pages needs the Codevalanche desktop app.",
          // The fallback line became a locale key in 6c747b2bb; the stub never learned it.
          "studio.remaining.webPagesOpenInsideTheDesktopApp": "Web pages open inside the Codevalanche desktop app.",
          "studio.browserAgent.agent": "Agent",
          "studio.browserAgent.usingTab": "{agent} · {model} is using this tab",
          "studio.browserAgent.usingTabWithoutModel": "{agent} is using this tab",
          "studio.browserAgent.openedBy": "Opened by {agent} · {time}",
          "studio.browserAgent.openedByWithoutTime": "Opened by {agent}",
          "studio.browserAgent.usingPage": "{agent} is using this page",
          "studio.browserAgent.waitingForPermission": "{agent} is waiting for your permission",
        };
        module.exports = { translateCodevalancheStudio: (key, values) => {
          if (key === "studio.remaining.closeBrowserTab") return "Close " + (values?.title || "tab");
          let text = labels[key] || key;
          for (const [name, value] of Object.entries(values || {})) text = text.replaceAll("{" + name + "}", String(value));
          return text;
        }, formatCodevalancheStudioDateTime: value => new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" }).format(new Date(value)) };
      `,
      "app/studio/_components/codevalancheStudioBrowserAnnotateShortcut": `module.exports = { CODEVALANCHE_STUDIO_BROWSER_ANNOTATE_EVENT: "codevalanche-studio-browser-annotate" };`,
      "app/studio/_components/CodevalancheStudioPublish": `module.exports = { CodevalancheStudioPublish: () => null };`,
      "app/studio/_components/useCodevalancheStudioPreviewProblems": String.raw`
        module.exports = { useCodevalancheStudioPreviewProblems: () => ({
          activeProblems: [], badge: { count: 0, total: 0, severity: null }, history: { stale: 0 },
        }) };
      `,
      "app/studio/_components/codevalancheStudioBrowserPanelActiveSession": `module.exports = { buildCodevalancheStudioBrowserPanelActiveSession: () => ({ browserSession: null }) };`,
      "app/studio/_components/codevalancheStudioBrowserScreenshot": `module.exports = { requireCodevalancheStudioBrowserScreenshotBlob: async (value) => value };`,
      "app/studio/_components/CodevalancheStudioBrowserPanelModel": String.raw`
        const React = require("react");
        module.exports = {
          CodevalancheStudioBrowserMoreMenu: (input) => React.createElement("button", {
            type: "button", "data-testid": "codevalanche-browser-history-test-trigger", onClick: input.onShowHistory,
          }, "History"),
          createDefaultCodevalancheStudioPreviewViewportState: () => ({
            displayMode: "fit", selection: { kind: "responsive", orientation: "portrait" },
          }),
          isCodevalancheStudioHttpBrowserUrl: (url) => /^https?:\/\//.test(url),
          isCodevalancheStudioLocalBrowserUrl: () => false,
          normalizeCodevalancheStudioBrowserUrl: (url) => url,
          readCodevalancheStudioBrowserJson: async () => ({}),
          readStoredCodevalancheStudioPreviewViewport: () => ({
            displayMode: "fit", selection: { kind: "responsive", orientation: "portrait" },
          }),
          readCodevalancheStudioPreviewHistoryLength: () => 0,
          reconcileCodevalancheStudioPreviewHistory: (current, length, newFrame) =>
            newFrame || length !== current.length ? { length, index: length - 1 } : current,
          moveCodevalancheStudioPreviewHistory: (current, delta) => {
            const index = current.index + delta;
            return index >= 0 && index < current.length ? { ...current, index } : current;
          },
          writeStoredCodevalancheStudioPreviewViewport: () => undefined,
        };
      `,
      "app/studio/_components/codevalancheStudioUserBrowserHistory": `module.exports = { CODEVALANCHE_USER_BROWSER_HISTORY_FORGOTTEN_EVENT: "codevalanche:user-browser-history-forgotten", forgetCodevalancheUserBrowserHistory: (detail) => window.dispatchEvent(new CustomEvent("codevalanche:user-browser-history-forgotten", { detail })), readCodevalancheUserBrowserHistory: () => [], recordCodevalancheUserBrowserHistoryEntry: () => undefined }; // Audit N2`,
      "app/studio/_components/CodevalancheStudioBrowserLocalServersHome": `const React = require("react"); module.exports = { CodevalancheStudioBrowserLocalServersHome: () => React.createElement("div", { "data-home": "true" }) };`,
    },
    entry: String.raw`
      globalThis.process.env.NODE_ENV = "development";
      globalThis.__task4Browser = { pendingConsents: [], decisions: [], historyPosts: [], titlePosts: [], settings: null, deferHistory: false, pendingHistoryVisits: [], deferHistoryReads: false, pendingHistoryReads: [] };
      const React = require("react"), { createRoot } = require("react-dom/client");
      const { CodevalancheStudioBrowserPanel } = require("@/app/studio/_components/CodevalancheStudioBrowserPanel");
      const { CodevalancheStudioBrowserNativeTabLayer, CodevalancheStudioBrowserToolbar } = require("@/app/studio/_components/CodevalancheStudioBrowserPanelView");
      const { requestCodevalancheStudioBrowserOpen } = require("@/app/studio/_components/codevalancheStudioBrowserOpenRequest");
      const { codevalancheStudioBrowserConversationTabs } = require("@/app/studio/_components/codevalancheStudioBrowserConversationTabs");
      const { resolveCodevalancheUserBrowserNativeEventAction } = require("@/lib/codevalanche/browser/codevalancheUserBrowserContracts");
      const calls = [], listeners = new Set(), rectangles = new Map();
      let subscribeCount = 0, unsubscribeCount = 0, workspaceId = "workspace-a", deferredNavigation = null;
      // Owner, 12 Oct 2026: the conversation whose tabs are shown (absent: the project, as before).
      let tabsScopeKey = globalThis.__task4InitialTabsScope, conversationId = globalThis.__task4InitialConversation ?? null;
      let deferredHide = null, deferredClose = null, allNativeGeometryZero = false;
      let overlapViolations = 0;
      const visibleTabIds = new Set(), openTabIds = new Set();
      let root;
      class TestResizeObserver {
        constructor(callback) { this.callback = callback; TestResizeObserver.instances.add(this); }
        observe() {}
        disconnect() { TestResizeObserver.instances.delete(this); }
      }
      TestResizeObserver.instances = new Set();
      globalThis.ResizeObserver = TestResizeObserver;
      const originalRect = HTMLElement.prototype.getBoundingClientRect;
      HTMLElement.prototype.getBoundingClientRect = function() {
        const tabId = this.dataset?.tabId;
        if (globalThis.__task4Browser.measureSuggestions) {
          if (this.dataset?.testid === "codevalanche-browser-address-suggestions") {
            const bottom = globalThis.__task4Browser.suggestionBottom;
            return { x: 100, y: 74, left: 100, top: 74, right: 700, bottom, width: 600, height: bottom - 74 };
          }
          if (this.dataset?.testid === "codevalanche-browser-toolbar") {
            return { x: 0, y: 32, left: 0, top: 32, right: 800, bottom: 80, width: 800, height: 48 };
          }
          if (tabId) {
            const reserved = parseFloat(document.querySelector('[data-testid="codevalanche-browser-address-suggestions-space"]')?.style.height || "0");
            return { x: 0, y: 80 + reserved, left: 0, top: 80 + reserved, right: 800, bottom: 580, width: 800, height: 500 - reserved };
          }
        }
        if (tabId && allNativeGeometryZero) return { x: 0, y: 0, left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
        if (tabId) return rectangles.get(tabId) || { x: 0, y: 80, left: 0, top: 80, right: 800, bottom: 580, width: 800, height: 500 };
        // The stable viewport inside the app-owned frame now contains native
        // children. This fixture replaces layout (it loads no app stylesheet),
        // so give that measured containing block the same synthetic rectangle.
        if (this.id === "root" || this.dataset?.nativeContainer === "true" || this.parentElement?.dataset?.nativeContainer === "true") {
          return { x: 0, y: 0, left: 0, top: 0, right: 850, bottom: 650, width: 850, height: 650 };
        }
        return originalRect.call(this);
      };
      let nextFrameId = 0, frames = new Map(), failNextNavigation = false, failNextHistory = false, failNextCutouts = false;
      globalThis.__task4PaintFrame = globalThis.requestAnimationFrame.bind(globalThis);
      globalThis.requestAnimationFrame = (callback) => { const id = ++nextFrameId; frames.set(id, callback); return id; };
      globalThis.cancelAnimationFrame = (id) => frames.delete(id);
      const bridge = {
        createTab: async (...args) => {
          calls.push({ method: "createTab", args }); openTabIds.add(args[1]); return { ok: true };
        },
        navigateTab: async (...args) => {
          calls.push({ method: "navigateTab", args });
          if (failNextNavigation) { failNextNavigation = false; return { ok: false, error: "navigation_denied" }; }
          if (deferredNavigation) return new Promise((resolve) => { deferredNavigation.resolve = resolve; });
          return { ok: true };
        },
        traverseHistory: async (...args) => {
          calls.push({ method: "traverseHistory", args });
          if (failNextHistory) { failNextHistory = false; return { ok: false, error: "user_browser_operation_failed" }; }
          return { ok: true };
        },
        ...(globalThis.__task4RealEligibility ? { evalScript: async () => ({ ok: true, value: null }) } : {}),
        setTabBounds: async (...args) => { calls.push({ method: "setTabBounds", args }); return { ok: true }; },
        setTabCutouts: async (...args) => {
          calls.push({ method: "setTabCutouts", args });
          if (failNextCutouts) { failNextCutouts = false; return { ok: false, error: "user_browser_operation_failed" }; }
          return { ok: true };
        },
        setTabVisibility: async (...args) => {
          calls.push({ method: "setTabVisibility", args });
          if (!args[1] && deferredHide?.tabId === args[0]) {
            return new Promise((resolve) => { deferredHide.resolve = resolve; });
          }
          if (args[1]) {
            if (visibleTabIds.size > 0 && !visibleTabIds.has(args[0])) overlapViolations += 1;
            visibleTabIds.add(args[0]);
          } else {
            visibleTabIds.delete(args[0]);
          }
          return { ok: true };
        },
        closeTab: async (...args) => {
          if (deferredClose?.tabId === args[0]) {
            calls.push({ method: "closeTab", args });
            return new Promise((resolve) => { deferredClose.resolve = resolve; });
          }
          calls.push({ method: "closeTab", args }); visibleTabIds.delete(args[0]); openTabIds.delete(args[0]); return { ok: true };
        },
        onUserBrowserEvent: (listener) => {
          subscribeCount += 1;
          listeners.add(listener);
          return () => { if (listeners.delete(listener)) unsubscribeCount += 1; };
        },
      };
      const historyTraversal = bridge.traverseHistory;
      globalThis.codevalancheDesktop = {
        enabled: true, platform: globalThis.__task4Platform,
        userBrowser: bridge,
        openExternal: async (...args) => { calls.push({ method: "openExternal", args }); return { ok: true }; },
      };
      let inspectorMode = null;
      // The mode lives in the Studio, above the panel: it stays while the panel is closed.
      const previewDispatch = (action) => {
        if (action.type === "inspector/setMode") inspectorMode = action.mode;
        else if (action.type === "inspector/toggleMode") inspectorMode = inspectorMode === action.mode ? null : action.mode;
        else return;
        if (root) render();
      };
      function props() {
        return {
          selectedWorkspaceId: workspaceId,
          tabsScopeKey, conversationId,
          previewUrl: null,
          previewState: { session: null, refreshKey: 0 },
          inspectorState: { mode: inspectorMode },
          previewDispatch,
          previewInspectorEnabled: Boolean(globalThis.__task4RealEligibility),
          onSubmitPreviewEvidencePrompt: async () => undefined,
          onRefreshPreview: () => undefined,
        };
      }
      function render() {
        root.render(React.createElement(React.StrictMode, null, React.createElement(CodevalancheStudioBrowserPanel, props())));
      }
      root = createRoot(document.getElementById("root"));
      render();
      globalThis.__task4BrowserHarness = {
        requestCodevalancheStudioBrowserOpen, codevalancheStudioBrowserConversationTabs, resolveCodevalancheUserBrowserNativeEventAction,
        calls: () => calls.map((call) => ({ method: call.method, args: structuredClone(call.args) })),
        listenerCount: () => listeners.size,
        subscribeCount: () => subscribeCount,
        unsubscribeCount: () => unsubscribeCount,
        overlapViolations: () => overlapViolations,
        visibleTabIds: () => Array.from(visibleTabIds),
        openTabIds: () => Array.from(openTabIds),
        rotateWorkspace: (next) => { workspaceId = next; render(); },
        showConversation: (scope, id) => { tabsScopeKey = scope; conversationId = id; render(); },
        stripTabIds: () => Array.from(document.querySelectorAll('[data-testid="codevalanche-browser-tab"] button[data-native-tab-id]:not([data-testid="playlist-browser-tab-close"])')).map((button) => button.getAttribute("data-native-tab-id")),
        emit: (event) => listeners.forEach((listener) => listener(event)),
        activeTabId: () => document.querySelector('[data-testid="codevalanche-browser-tab"][data-active="true"] button[data-native-tab-id]:not([data-testid="playlist-browser-tab-close"])')
          ?.getAttribute("data-native-tab-id"),
        addressValue: () => document.querySelector('input[aria-label="Browser URL"]')?.value,
        failNextNavigation: () => { failNextNavigation = true; },
        failNextHistory: () => { failNextHistory = true; },
        failNextCutouts: () => { failNextCutouts = true; },
        setHistorySupported: (supported) => { bridge.traverseHistory = supported ? historyTraversal : undefined; },
        setRect: (tabId, rect) => rectangles.set(tabId, { ...rect, left: rect.x, top: rect.y, right: rect.x + rect.width, bottom: rect.y + rect.height }),
        setAllNativeGeometryZero: (value) => { allNativeGeometryZero = value; },
        triggerGeometry: () => {
          window.dispatchEvent(new Event("scroll"));
          const pending = Array.from(frames.values()); frames.clear(); pending.forEach((callback) => callback(performance.now()));
          TestResizeObserver.instances.forEach((instance) => instance.callback([], instance));
        },
        deferNextNavigation: () => { deferredNavigation = { resolve: null }; },
        hasDeferredNavigation: () => Boolean(deferredNavigation?.resolve),
        finishDeferredNavigation: () => {
          const pending = deferredNavigation; deferredNavigation = null;
          pending?.resolve?.({ ok: false, error: "user_browser_operation_failed" });
        },
        deferNextHide: (tabId, ok) => { deferredHide = { tabId, ok, resolve: null }; },
        hasDeferredHide: () => Boolean(deferredHide?.resolve),
        finishDeferredHide: () => {
          const pending = deferredHide; deferredHide = null;
          if (!pending) return;
          if (pending.ok) visibleTabIds.delete(pending.tabId);
          pending.resolve?.(pending.ok ? { ok: true } : { ok: false, error: "user_browser_operation_failed" });
        },
        deferNextClose: (tabId) => { deferredClose = { tabId, resolve: null }; },
        hasDeferredClose: () => Boolean(deferredClose?.resolve),
        finishDeferredClose: () => {
          const pending = deferredClose; deferredClose = null;
          if (!pending) return;
          visibleTabIds.delete(pending.tabId); openTabIds.delete(pending.tabId); pending.resolve?.({ ok: true });
        },
        unmount: () => { root.unmount(); root = null; },
        remount: () => { root = createRoot(document.getElementById("root")); render(); },
        inspectorMode: () => inspectorMode,
        setDesktopBrowser: (available) => { globalThis.codevalancheDesktop.userBrowser = available ? bridge : undefined; },
        renderFallbackTab: (url, isActive = true) => {
          if (!root) root = createRoot(document.getElementById("root"));
          root.render(React.createElement(CodevalancheStudioBrowserNativeTabLayer, {
            bridge: null, workspaceId: "fallback-workspace",
            tab: { id: "fallback-tab", kind: "web", title: null, url, faviconUrl: null },
            isActive, navigationIntent: null, visibilityCoordinator: {},
            onNativeRefusal: () => undefined,
          }));
        },
        renderToolbar: (canReload) => {
          root.render(React.createElement(CodevalancheStudioBrowserToolbar, {
            activeBrowserUrl: "https://example.com", committedBrowserUrl: "",
            canReload, canGoBack: false, canGoForward: false,
            isActiveBrowserUrlLocal: false, displayedBrowserAddress: "example.com",
            suggestions: [], showSuggestions: false, isCapturingScreenshot: false,
            inspectorMode: null, annotationBlockedReason: null,
            problemsBadge: { count: 0, total: 0, severity: null }, isProblemsPanelOpen: false,
            onToggleProblems: () => undefined, onBack: () => undefined, onForward: () => undefined,
            onReload: () => undefined, onAddressChange: () => undefined,
            onAddressFocusChange: () => undefined, onNavigateAddress: () => undefined,
            onChooseSuggestion: () => undefined, onTakeScreenshot: () => undefined,
            onToggleAnnotate: () => undefined, onCopyLink: () => undefined,
            onOpenExternally: () => undefined, onNewTab: () => undefined,
          }));
        },
      };
    `,
  })
}

test("on Linux, where the app has no built-in page browser, a page the person asks for opens in the default browser and a blank tab reports no failure", async () => {
  const sharedModules = process.env.CODEVALANCHE_SHARED_NODE_MODULES?.trim() || path.join(REPO_ROOT, "node_modules")
  const sharedRequire = createRequire(path.join(sharedModules, "task-4-mounted-runtime.cjs"))
  const { chromium } = sharedRequire("playwright") as typeof import("playwright")
  const bundle = await buildBrowserBundle(sharedModules, sharedRequire("typescript") as TypeScriptRuntime, false)
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 700 } })
    await page.addInitScript(() => { globalThis.__task4Platform = "linux" })
    await page.route("http://studio.test/**", (route) => route.fulfill(route.request().url().endsWith("/bundle.js")
      ? { contentType: "application/javascript; charset=utf-8", body: bundle }
      : { contentType: "text/html; charset=utf-8", body: '<!doctype html><html><body><div id="root"></div><script src="/bundle.js"></script></body></html>' }))
    await page.goto("http://studio.test/")
    const address = page.getByRole("textbox", { name: "Browser URL" })
    await address.waitFor()
    assert.equal(await page.getByText("studio.browser.nativeNavigationFailed").count(), 0)

    const served = "http://127.0.0.1:5173/"
    await page.evaluate((url) => globalThis.__task4BrowserHarness.requestCodevalancheStudioBrowserOpen({ url, source: "link" }), served)
    await page.getByText("studio.remaining.browserOpenedExternally").waitFor()
    await address.fill("https://example.com/typed")
    await address.press("Enter")
    await page.waitForFunction(() => globalThis.__task4BrowserHarness.calls().filter((call) => call.method === "openExternal").length === 2)
    await page.evaluate(() => globalThis.__task4BrowserHarness.requestCodevalancheStudioBrowserOpen({ url: "https://agent.example/", source: "agent" }))

    const calls = await page.evaluate(() => globalThis.__task4BrowserHarness.calls())
    assert.deepEqual(calls.map((call) => [call.method, call.args[0]]), [["openExternal", served], ["openExternal", "https://example.com/typed"]],
      "nothing reaches the page browser that is not there, and an agent never opens the person's own browser")
    assert.equal(await page.evaluate(() => globalThis.__task4BrowserHarness.addressValue()), "", "the tab stays blank")
  } finally {
    await browser.close()
  }
})

type ConsentSeed = {
  id: string; kind: string; workspaceId: string; origin: string; url: string; filename: string
  requestedAt: string; expiresAt: string; askWhereToSave: boolean; defaultDirectory: string; runKey: null
}

declare global {
  var __task4Platform: string | undefined
  var __task4PendingConsentSeed: ConsentSeed[]
  var __task4Browser: {
    pendingConsents: ConsentSeed[]
    decisions: Array<{ requestId: string }>
    historyPosts: Array<{ url: string; origin: string }>
    titlePosts: Array<{ url: string; title: string }>
    deferHistory: boolean
    deferHistoryReads: boolean
    pendingHistoryVisits: Array<{ resolve: (saved: boolean) => void }>
    pendingHistoryReads: Array<{ resolve: (rows: Array<{
      workspaceId: string; url: string; title: string; visitedAt: string; visitCount: number
    }>) => void }>
    measureSuggestions?: boolean
    suggestionBottom?: number
  }
  var __task4BrowserHarness: {
    requestCodevalancheStudioBrowserOpen: (input: unknown) => unknown
    resolveCodevalancheUserBrowserNativeEventAction: (event: unknown, tabIds: Set<string>) => unknown
    codevalancheStudioBrowserConversationTabs: {
      forConversation: (scope: string, workspaceId: string) => { openHidden: (url: string, options: unknown) => Promise<unknown> }
    }
    calls: () => Array<{ method: string; args: unknown[] }>
    listenerCount: () => number
    subscribeCount: () => number
    unsubscribeCount: () => number
    overlapViolations: () => number
    visibleTabIds: () => string[]
    openTabIds: () => string[]
    rotateWorkspace: (workspaceId: string) => void
    showConversation: (tabsScopeKey: string, conversationId: string) => void
    stripTabIds: () => string[]
    emit: (event: unknown) => void
    activeTabId: () => string
    addressValue: () => string
    failNextNavigation: () => void
    failNextHistory: () => void
    setHistorySupported: (supported: boolean) => void
    setRect: (tabId: string, rectangle: { x: number; y: number; width: number; height: number }) => void
    setAllNativeGeometryZero: (value: boolean) => void
    triggerGeometry: () => void
    failNextCutouts: () => void
    deferNextNavigation: () => void
    hasDeferredNavigation: () => boolean
    finishDeferredNavigation: () => void
    deferNextHide: (tabId: string, ok: boolean) => void
    hasDeferredHide: () => boolean
    finishDeferredHide: () => void
    deferNextClose: (tabId: string) => void
    hasDeferredClose: () => boolean
    finishDeferredClose: () => void
    unmount: () => void
    renderFallbackTab: (url: string, isActive?: boolean) => void
    renderToolbar: (canReload: boolean) => void
  }
}

test("annotate mode stays on when the Browser panel is closed and opened again, and ends with a reason only where the app cannot mark pages", async () => {
  const sharedModules = process.env.CODEVALANCHE_SHARED_NODE_MODULES?.trim() || path.join(REPO_ROOT, "node_modules")
  const sharedRequire = createRequire(path.join(sharedModules, "task-4-mounted-runtime.cjs"))
  const { chromium } = sharedRequire("playwright") as typeof import("playwright")
  const bundle = await buildBrowserBundle(sharedModules, sharedRequire("typescript") as TypeScriptRuntime, false)
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 700 } })
    await page.addInitScript(() => { Object.assign(globalThis, { __task4RealEligibility: true, __task4InitialTabsScope: "conversation-a", __task4InitialConversation: "conversation-a" }) })
    await page.route("http://localhost/**", (route) => route.fulfill(route.request().url().endsWith("/bundle.js")
      ? { contentType: "application/javascript; charset=utf-8", body: bundle }
      : { contentType: "text/html; charset=utf-8", body: '<!doctype html><html><body><div id="root"></div><script src="/bundle.js"></script></body></html>' }))
    await page.goto("http://localhost/")
    const address = page.getByRole("textbox", { name: "Browser URL" })
    await address.fill("https://example.com/page")
    await address.press("Enter")
    await page.waitForFunction(() => globalThis.__task4BrowserHarness.calls().some((call) => call.method === "createTab"))
    const mode = () => page.evaluate(() => globalThis.__task4BrowserHarness.inspectorMode())
    // The harness queues the page's own frames by hand, so the browser's real ones say when it has painted.
    const settle = () => page.evaluate(async () => {
      const paint = (globalThis as unknown as { __task4PaintFrame: typeof requestAnimationFrame }).__task4PaintFrame
      for (let frame = 0; frame < 6; frame += 1) await new Promise((resolve) => paint(resolve))
    })
    const reopen = async (desktop: boolean) => {
      await page.evaluate((available) => {
        globalThis.__task4BrowserHarness.unmount()
        globalThis.__task4BrowserHarness.setDesktopBrowser(available)
        globalThis.__task4BrowserHarness.remount()
      }, desktop)
      await address.waitFor()
      await settle()
    }
    const refusal = page.getByText("Annotating web pages needs the Codevalanche desktop app.", { exact: true })
    await page.evaluate(() => window.dispatchEvent(new Event("codevalanche-studio-browser-annotate", { cancelable: true })))
    await settle()
    assert.equal(await mode(), "annotate")

    await reopen(true)
    assert.equal(await address.inputValue(), "example.com/page", "the page is the one that was being marked")
    assert.equal(await mode(), "annotate")
    assert.equal(await refusal.count(), 0)

    await reopen(false)
    assert.equal(await mode(), null)
    assert.equal(await refusal.count(), 1)
  } finally {
    await browser.close()
  }
})
