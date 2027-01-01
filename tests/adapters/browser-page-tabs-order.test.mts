import type { Page } from "@playwright/test"
import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { moveCodevalancheUserBrowserTab, openCodevalancheUserBrowserTab } from "../../app/studio/_components/codevalancheStudioUserBrowserTabsModel.ts"

const PAGES = ["Shop", "Orders", "Docs", "Health"]

/** The strip over the real tab state; "Preview" stands first and "Agent" belongs to another conversation. */
async function open(t: test.TestContext, options: { width?: number; direction?: "ltr" | "rtl"; pages?: string[] } = {}) {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioBrowserTabStrip} from "@/app/studio/_components/CodevalancheStudioBrowserTabChrome"
      import * as model from "@/app/studio/_components/codevalancheStudioUserBrowserTabsModel"
      const tab=(id,kind="web")=>({id,kind,url:"http://localhost:4004/"+id,title:id,faviconUrl:null})
      window.selected=[];window.closedIds=[]
      function App(){
        const [state,set]=React.useState({tabs:[tab("Preview","preview"),...${JSON.stringify(options.pages ?? PAGES)}.map(id=>tab(id))],activeTabId:"Shop",version:0})
        window.arrive=()=>set(s=>model.openCodevalancheUserBrowserTab(s,{url:"http://localhost/new",activate:false},()=>"New"))
        return <><CodevalancheStudioBrowserTabStrip tabs={[...state.tabs,tab("Agent")]} activeTabId={state.activeTabId}
          canMoveTab={id=>state.tabs.some(t=>t.id===id)}
          onMoveTab={(...args)=>set(s=>model.moveCodevalancheUserBrowserTab(s,...args))}
          onSelectTab={id=>{window.selected.push(id);set(s=>model.selectCodevalancheUserBrowserTab(s,id))}}
          onCloseTab={id=>{window.closedIds.push(id);set(s=>model.closeCodevalancheUserBrowserTab(s,id))}} onNewTab={()=>{}}/>
          <iframe title="page" srcDoc="<body style='background:#345'></body>" style={{width:"100%",height:300,border:0}}/></>
      }
      createRoot(document.getElementById("root")).render(<App/>)
      window.__ready=true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, {
    initialCss: await onboardingBrowserCss(), language: "en", theme: "dark", direction: options.direction, viewport: { width: options.width ?? 1300, height: 360 },
  })
  const tab = (id: string) => page.locator(`[data-tab-id="${id}"]`)
  const middle = async (id: string) => { const box = (await tab(id).boundingBox())!; return { x: box.x + box.width / 2 - 20, y: box.y + box.height / 2, left: box.x, width: box.width } }
  return {
    page, errors, tab, middle,
    order: () => page.locator("[data-tab-id]").evaluateAll(tabs => tabs.map(tab => (tab as HTMLElement).dataset.tabId)),
    read: (name: string) => page.evaluate(name => Reflect.get(window, name), name),
    hold: async (id: string, by: number, y?: number) => {
      const from = await middle(id)
      await page.mouse.move(from.x, from.y)
      await page.mouse.down()
      await page.mouse.move(from.x + by, y ?? from.y, { steps: 8 })
      return from
    },
  }
}

/** The row's own movements have ended; the frames let one that was just asked for begin. */
const settled = (page: Page) => page.evaluate(async () => {
  for (let n = 0; n < 2; n++) await new Promise(requestAnimationFrame)
  const moving = document.querySelector(".cv-page-tabs")!.getAnimations({ subtree: true }).filter(each => each.effect?.getTiming().iterations !== Infinity)
  await Promise.all(moving.map(each => each.finished.catch(() => undefined)))
})

test("the preview keeps the first place, and moving a tab changes nothing but the order", () => {
  const state = PAGES.reduce((state, id) => openCodevalancheUserBrowserTab(state, { url: `http://localhost/${id}` }, () => id),
    openCodevalancheUserBrowserTab({ tabs: [], activeTabId: null, version: 0 }, { kind: "preview", url: "http://localhost:3000" }, () => "Preview"))
  const ids = (next: typeof state) => next.tabs.map(tab => tab.id)
  const moved = moveCodevalancheUserBrowserTab(state, "Health", "Shop", "before")
  assert.deepEqual(ids(moved), ["Preview", "Health", "Shop", "Orders", "Docs"])
  assert.equal(moved.activeTabId, state.activeTabId)
  assert.equal(moved.version, state.version + 1)
  for (const tab of state.tabs) assert.ok(moved.tabs.includes(tab), "each page's record is the same one: nothing reloads")
  assert.deepEqual(ids(moveCodevalancheUserBrowserTab(state, "Docs", "Preview", "before")), ["Preview", "Docs", "Shop", "Orders", "Health"])
  for (const same of [["Preview", "Docs", "after"], ["Shop", "Orders", "before"], ["Shop", "Shop", "after"], ["gone", "Shop", "after"], ["Shop", "gone", "after"]] as const) {
    assert.equal(moveCodevalancheUserBrowserTab(state, ...same), state)
  }
})

test("a held tab follows the pointer over the page, the others make room, and letting go keeps the order", async t => {
  const { page, errors, tab, middle, order, read, hold } = await open(t)
  const orders = await middle("Orders"), docs = await middle("Docs")
  // The pointer leaves the row for the page below, which would take it from anything that does not hold it.
  const shop = await hold("Shop", 250, 220)
  assert.ok(Math.abs((await middle("Shop")).left - shop.left - 250) < 1, "under the pointer")
  await settled(page)
  assert.ok(Math.abs((await middle("Orders")).left - shop.left) < 1, "the neighbour stands in the free place")
  assert.ok(Math.abs((await middle("Docs")).left - docs.left) < 1, "the one after it did not have to")
  assert.deepEqual(await order(), ["Preview", "Shop", "Orders", "Docs", "Health", "Agent"], "nothing moved yet")

  if (shotsFolder) await page.screenshot({ path: `${shotsFolder}/browser-tab-held.png` })
  await page.mouse.up()
  assert.deepEqual(await order(), ["Preview", "Orders", "Shop", "Docs", "Health", "Agent"])
  assert.deepEqual(await read("selected"), [], "a drag is not a press")
  assert.equal(await page.getByRole("status").textContent(), "Shop: 3 / 6")
  await settled(page)
  assert.ok(Math.abs((await middle("Shop")).left - orders.left) < 1, "and glides into its place")

  // A short move is still a press; the close button still closes.
  await hold("Docs", 3)
  await page.mouse.up()
  assert.deepEqual(await read("selected"), ["Docs"])
  await tab("Docs").getByRole("button").last().click()
  assert.deepEqual(await read("closedIds"), ["Docs"])

  // Neither the preview, nor another conversation's tab, moves or gives way.
  for (const id of ["Preview", "Agent"]) { await hold(id, id === "Agent" ? -400 : 400); await page.mouse.up() }
  await hold("Health", -1200)
  await page.mouse.up()
  assert.deepEqual(await order(), ["Preview", "Health", "Orders", "Shop", "Agent"])
  await hold("Health", 1200)
  await page.mouse.up()
  assert.deepEqual(await order(), ["Preview", "Orders", "Shop", "Health", "Agent"])
  assert.deepEqual(errors, [])
})

test("Escape, and a tab that arrives meanwhile, put a held tab back", async t => {
  const { page, errors, order, read, hold, middle } = await open(t)
  const start = await order(), shop = await middle("Shop")
  await hold("Shop", 500)
  await page.keyboard.press("Escape")
  assert.equal(await page.locator("[data-dragging]").count(), 0)
  await page.mouse.up()
  assert.deepEqual(await order(), start)
  await settled(page)
  assert.ok(Math.abs((await middle("Shop")).left - shop.left) < 1)

  await hold("Shop", 300)
  await page.evaluate(() => Reflect.get(window, "arrive")())
  await page.locator("[data-dragging]").waitFor({ state: "detached" })
  await page.mouse.up()
  assert.deepEqual(await order(), ["Preview", "Shop", "Orders", "Docs", "Health", "New", "Agent"])
  assert.deepEqual(await read("selected"), [])
  assert.deepEqual(errors, [])
})

test("held at the edge, the row walks to the places out of sight", async t => {
  const pages = Array.from({ length: 12 }, (_, n) => `p${n}`)
  const { page, errors, order, hold } = await open(t, { width: 640, pages })
  const row = page.locator(".cv-page-tabs")
  await hold("p0", 430)
  await page.waitForFunction(() => { const row = document.querySelector(".cv-page-tabs")!; return row.scrollLeft + row.clientWidth >= row.scrollWidth - 1 })
  await page.mouse.up()
  assert.deepEqual(await order(), ["Preview", ...pages.slice(1), "p0", "Agent"])
  assert.ok(await row.evaluate(row => row.scrollLeft > 0))
  assert.deepEqual(errors, [])
})

test("Alt and an arrow move the focused tab, in the reading direction", async t => {
  for (const direction of ["ltr", "rtl"] as const) {
    const { page, errors, tab, order, hold } = await open(t, { direction })
    const [on, back] = direction === "ltr" ? ["ArrowRight", "ArrowLeft"] : ["ArrowLeft", "ArrowRight"]
    await tab("Shop").getByRole("button").first().focus()
    await page.keyboard.press(`Alt+${on}`)
    await page.keyboard.press(`Alt+${on}`)
    assert.deepEqual(await order(), ["Preview", "Orders", "Docs", "Shop", "Health", "Agent"])
    assert.ok(await tab("Shop").getByRole("button").first().evaluate(button => button === document.activeElement), "the keyboard stays on it")
    for (let n = 0; n < 4; n++) await page.keyboard.press(`Alt+${back}`)
    assert.deepEqual(await order(), ["Preview", "Shop", "Orders", "Docs", "Health", "Agent"], "not past the preview")
    await hold("Shop", direction === "ltr" ? 250 : -250)
    await page.mouse.up()
    assert.deepEqual(await order(), ["Preview", "Orders", "Shop", "Docs", "Health", "Agent"])
    assert.deepEqual(errors, [])
  }
})
