import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

const RED = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGN4YGAAAAM0AUG4FuKTAAAAAElFTkSuQmCC"
const SHOP = "http://localhost:4004/ro/kids/demo"

/** The strip over the real tab state, driven by the frames the shell sends. */
function strip() {
  return buildCodevalancheChromiumBundle({
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioBrowserTabStrip} from "@/app/studio/_components/CodevalancheStudioBrowserTabChrome"
      import {openCodevalancheUserBrowserTab as open,selectCodevalancheUserBrowserTab,closeCodevalancheUserBrowserTab} from "@/app/studio/_components/codevalancheStudioUserBrowserTabsModel"
      import {applyCodevalancheStudioBrowserNativeEvent} from "@/app/studio/_components/codevalancheStudioBrowserNativeEvents"
      let state={tabs:[],activeTabId:null,version:0}
      window.renamed=[]
      let draw=()=>{}
      const set=next=>{state=typeof next==="function"?next(state):next;draw()}
      window.open_=(id,url,kind="web")=>set(s=>open(s,{url,kind},()=>id))
      window.select=id=>set(s=>selectCodevalancheUserBrowserTab(s,id))
      window.send=event=>applyCodevalancheStudioBrowserNativeEvent({event,workspaceId:"w",tabsStateRef:{current:state},
        tabNavigationRef:{current:new Map()},confirmedTabNavigationRef:{current:new Map()},pendingTabNavigationBaselineRef:{current:new Map()},
        setNativeHistory(){},setNativeLoadEpochs(){},setNavigationIntentEpoch(){},setTabsState:set,
        setBrowserNotice(){throw Error("a page's own news is never a notice")},rememberBrowserVisit(){},
        rememberBrowserTitle:(w,id,url,title)=>window.renamed.push(title),rollbackPendingTabNavigation(){}})
      function App(){
        const [,force]=React.useReducer(n=>n+1,0);draw=force
        return <CodevalancheStudioBrowserTabStrip tabs={state.tabs} activeTabId={state.activeTabId}
          onSelectTab={window.select} onCloseTab={id=>set(s=>closeCodevalancheUserBrowserTab(s,id))} onNewTab={()=>{}}/>
      }
      createRoot(document.getElementById("root")).render(<App/>)
      window.__ready=true
    `,
  })
}

type Send = (event: Record<string, unknown>) => void
type Opener = (id: string, url: string, kind?: string) => void

for (const theme of ["dark", "light"] as const) test(`a tab wears its page's name, icon and loading sign (${theme})`, async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await strip(), {
    initialCss: await onboardingBrowserCss(), language: "en", theme, viewport: { width: 900, height: 80 },
  })
  // Playwright drops every request that ends in /favicon.ico, so the page notes
  // which icon was asked for and the working server's one is answered in place.
  await page.evaluate(icon => {
    const asked = new Set<string>(), set = Element.prototype.setAttribute
    Reflect.set(window, "askedIcons", asked)
    HTMLImageElement.prototype.setAttribute = function (name, value) {
      if (name === "src" && value.startsWith("http")) asked.add(value)
      set.call(this, name, name === "src" && value === "http://localhost:3000/favicon.ico" ? icon : value)
    }
    // React sets it a second time, as a property.
    Object.defineProperty(HTMLImageElement.prototype, "src", { set(value: string) { (this as HTMLImageElement).setAttribute("src", value) } })
  }, RED)
  const open = (id: string, url: string, kind?: string) => page.evaluate(([id, url, kind]) => (Reflect.get(window, "open_") as Opener)(id!, url!, kind), [id, url, kind] as const)
  const send = (event: Record<string, unknown>) => page.evaluate(event => (Reflect.get(window, "send") as Send)(event), event)
  const tab = (id: string) => page.getByTestId("codevalanche-browser-tab").filter({ has: page.locator(`[data-native-tab-id="${id}"]`) })
  const label = (id: string) => tab(id).getByRole("button").first()
  const icon = (id: string) => tab(id).locator("img")

  await open("shop", SHOP)
  assert.equal(await label("shop").textContent(), "localhost:4004/ro/kids/demo", "the address, until the page says its name")
  await send({ type: "loadingChanged", tabId: "shop", loading: true })
  assert.equal(await tab("shop").getAttribute("data-loading"), "true")
  assert.equal(await label("shop").getAttribute("aria-busy"), "true")
  await send({ type: "loadStarted", tabId: "shop", url: SHOP })
  await send({ type: "titleChanged", tabId: "shop", url: SHOP, title: " KIDS demo " })
  await send({ type: "faviconChanged", tabId: "shop", url: SHOP, icon: RED })
  await send({ type: "loadFinished", tabId: "shop", url: SHOP })
  assert.equal(await icon("shop").count(), 0, "the loading sign stands in the icon's place")
  await send({ type: "loadingChanged", tabId: "shop", loading: false })
  assert.equal(await label("shop").textContent(), "KIDS demo")
  assert.equal(await label("shop").getAttribute("title"), `KIDS demo\n${SHOP}`)
  assert.equal(await icon("shop").getAttribute("src"), RED)
  assert.equal(await tab("shop").getAttribute("data-loading"), null)

  // Another page of the site: nothing flickers until it says its own name.
  await send({ type: "loadStarted", tabId: "shop", url: "http://localhost:4004/ro/cart" })
  assert.equal(await label("shop").textContent(), "KIDS demo")
  assert.equal(await icon("shop").count(), 1)
  // A page without a name of its own is announced by its address: the tab drops the old name.
  await send({ type: "loadFinished", tabId: "shop", url: "http://localhost:4004/ro/cart" })
  await send({ type: "titleChanged", tabId: "shop", url: "http://localhost:4004/ro/cart", title: "localhost:4004/ro/cart" })
  assert.equal(await label("shop").textContent(), "localhost:4004/ro/cart")
  assert.deepEqual(await page.evaluate(() => Reflect.get(window, "renamed")), ["KIDS demo"], "the address is no name for the history either")
  // Another site never wears the previous one's name or icon.
  await send({ type: "titleChanged", tabId: "shop", url: "http://localhost:4004/ro/cart", title: "Cart" })
  await send({ type: "loadStarted", tabId: "shop", url: "https://example.com/" })
  assert.equal(await icon("shop").count(), 0)
  assert.equal(await label("shop").textContent(), "localhost:4004/ro/cart")
  await send({ type: "titleChanged", tabId: "shop", url: "https://example.com/", title: "Example Domain" })
  await send({ type: "faviconChanged", tabId: "shop", url: "https://example.com/", icon: "" })
  await send({ type: "loadFinished", tabId: "shop", url: "https://example.com/" })
  assert.equal(await label("shop").textContent(), "Example Domain")
  assert.equal(await icon("shop").count(), 0, "a site without an icon keeps the quiet globe")
  // A tab let go while it loaded waits for nothing.
  await send({ type: "loadingChanged", tabId: "shop", loading: true })
  await send({ type: "closed", tabId: "shop" })
  assert.equal(await tab("shop").getAttribute("data-loading"), null)

  // The app preview: its own server's icon; a server without one leaves the globe.
  await open("preview", "http://localhost:3000/start", "preview")
  await page.waitForFunction(() => document.querySelector("img")?.naturalWidth === 1)
  await label("preview").click({ button: "middle" })
  assert.equal(await tab("preview").count(), 0, "the middle button closes a tab")
  await open("bare", "http://localhost:3999/", "preview")
  await tab("bare").locator("svg").first().waitFor()
  await page.waitForFunction(() => !document.querySelector("img"))
  assert.deepEqual(await page.evaluate(() => [...Reflect.get(window, "askedIcons") as Set<string>]), ["http://localhost:3000/favicon.ico", "http://localhost:3999/favicon.ico"])
  // The browser itself reports the missing file; nothing else may.
  assert.deepEqual(errors.filter(error => !/404|Failed to load resource/u.test(String(error))), [])
})

test("many tabs share the row, then the row walks, and the one in use stays in view", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await strip(), {
    initialCss: await onboardingBrowserCss(), language: "en", theme: "dark", viewport: { width: 640, height: 80 },
  })
  const add = (from: number, to: number) => page.evaluate(([from, to]) => {
    for (let n = from; n < to; n++) (Reflect.get(window, "open_") as Opener)(`t${n}`, `http://localhost:4004/page-${n}`)
  }, [from, to] as const)
  const read = () => page.evaluate(() => {
    const tabs = [...document.querySelectorAll('[data-testid="codevalanche-browser-tab"]')]
    const row = tabs[0].parentElement!
    const active = tabs.find(tab => tab.getAttribute("data-active") === "true")!.getBoundingClientRect()
    const box = row.getBoundingClientRect()
    return {
      widths: tabs.map(tab => Math.round(tab.getBoundingClientRect().width)), scrolls: row.scrollWidth > row.clientWidth, left: row.scrollLeft,
      seen: active.left >= box.left - 1 && active.right <= box.right + 1,
      plusAfter: Math.round(document.querySelector('[data-testid="codevalanche-browser-new-tab"]')!.getBoundingClientRect().left - box.right),
    }
  })
  await add(0, 2)
  const few = await read()
  assert.deepEqual([few.widths, few.scrolls], [[208, 208], false])
  assert.ok(few.plusAfter >= 0 && few.plusAfter < 12, "the plus sits right after the last tab")
  await add(2, 5)
  const more = await read()
  assert.ok(more.widths.every(width => width < 208 && Math.abs(width - more.widths[0]) <= 1), `equal shares: ${more.widths}`)
  assert.equal(more.scrolls, false)
  await add(5, 12)
  const many = await read()
  assert.deepEqual([many.widths[0], many.scrolls, many.seen], [112, true, true])
  await page.getByTestId("codevalanche-browser-tab").last().hover()
  await page.mouse.wheel(0, -200)
  await page.waitForFunction(left => document.querySelector('[data-testid="codevalanche-browser-tab"]')!.parentElement!.scrollLeft < left, many.left)
  if (shotsFolder) await page.screenshot({ path: `${shotsFolder}/browser-page-tabs-many.png` })
  assert.deepEqual(errors, [])
})
