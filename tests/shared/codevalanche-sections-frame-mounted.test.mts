import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {
  CODEVALANCHE_STUDIO_RAIL_SECTIONS as ALL, parseCodevalancheStudioBoardViews, parseCodevalancheStudioRailOrder, serializeCodevalancheStudioBoardViews,
} from "../../app/studio/_components/codevalancheStudioBoardViewFormat.ts"

// Owner, 28 Dec 2026: the five sections share one frame, and the person puts them in their own order.

const KEY = "codevalanche-studio:board-views:v1"
const css = ["app/studio-frame.css", "app/studio-home-boards.css"].map(file => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8")).join("\n")
  + ":root{--cv-u:1px;--cv-space-1:4px;--cv-space-2:8px;--cv-space-3:12px;--cv-space-4:16px;--cv-space-5:24px;--cv-control-md:32px}h2,p{margin:0}"
const stubs = {
  stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
  stubsByModule: {
    "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
    "lib/localization/codevalancheLocalizationRuntime": "exports.useCodevalancheTextDirection=()=>'ltr'",
    "app/studio/_components/CodevalancheStudioProjectTabBar": `exports.useCodevalancheStudioProjectStatuses=()=>()=>({waiting:0,errors:0,working:false});`,
    "app/studio/_components/CodevalancheStudioProjectIcon": `exports.CodevalancheStudioProjectIcon=()=>null;`,
    "app/studio/_components/CodevalancheArcadeGate": `exports.CodevalancheArcadeLauncher=()=>null;`,
    "app/studio/_components/codevalancheStudioSectionCode": `exports.warmCodevalancheStudioSection=()=>{};`,
  },
}

test("order: every section once, whatever was stored", () => {
  assert.deepEqual(parseCodevalancheStudioRailOrder(null), ALL)
  assert.deepEqual(parseCodevalancheStudioRailOrder("{broken"), ALL)
  assert.deepEqual(parseCodevalancheStudioRailOrder('{"rail":["gone","automations","automations",7,"projects"]}'), ["automations", "projects", "conversations", "pages", "arcade"])
  assert.deepEqual(parseCodevalancheStudioRailOrder('{"rail":["arcade","pages"]}'), ["projects", "conversations", "arcade", "automations", "pages"], "a missing one stands after its neighbour")
  const views = parseCodevalancheStudioBoardViews('{"projects":"list","rail":["pages"]}')
  assert.equal(views.projects, "list")
  assert.equal(JSON.parse(serializeCodevalancheStudioBoardViews(views)).rail, undefined, "the default order is not kept")
  const moved = ["pages", "projects", "conversations", "arcade", "automations"] as const
  assert.deepEqual(parseCodevalancheStudioRailOrder(serializeCodevalancheStudioBoardViews(views, moved)), moved)
})

test("rail: sections are dragged, moved with the keyboard and from the menu, and stay there", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({ ...stubs, entry: `
    import React from 'react';import {createRoot} from 'react-dom/client';
    import {CodevalancheStudioNavigationRail} from '@/app/studio/_components/CodevalancheStudioNavigationRail';
    import {useCodevalancheStudioHomeBoards} from '@/app/studio/_components/codevalancheStudioHomeBoardsStore';
    window.__kept=[];window.addEventListener('codevalanche:durable-renderer-preference',event=>window.__kept.push(event.detail));
    function App(){return <div className="cv-studio-shell-layout" data-cv-frame="" data-navigation-rail=""><CodevalancheStudioNavigationRail board={useCodevalancheStudioHomeBoards().board} projects={[]} favorites={[]} selectedProjectId={null} onOpenProject={()=>{}} footer={null}/></div>}
    window.__mount=()=>{window.__root?.unmount();window.__root=createRoot(document.getElementById('root'));window.__root.render(<App/>)};
    window.__mount();globalThis.__ready=true;
  ` }))
  await page.addStyleTag({ content: css })
  const button = (id: string) => page.getByTestId(`sidebar-board-${id}`)
  const order = () => page.locator("[data-section]").evaluateAll((nodes: Element[]) => nodes.map(node => node.getAttribute("data-section")))
  const box = async (id: string) => { const b = (await button(id).boundingBox())!; return { x: b.x + b.width / 2, y: b.y + b.height / 2 } }
  const drag = async (id: string, to: string, end?: () => Promise<void>) => {
    const a = await box(id), b = await box(to)
    await page.mouse.move(a.x, a.y); await page.mouse.down(); await page.mouse.move(b.x, b.y, { steps: 6 })
    if (end) await end()
    await page.mouse.up()
  }
  await button("projects").click()
  await drag("automations", "conversations")
  assert.deepEqual(await order(), ["projects", "automations", "conversations", "pages", "arcade"])
  assert.equal(await button("projects").getAttribute("aria-current"), "page", "letting go does not open the section")
  assert.equal(await page.getByRole("status").first().textContent(), "Automations: 2 / 5")
  await drag("pages", "projects", () => page.keyboard.press("Escape"))
  assert.deepEqual(await order(), ["projects", "automations", "conversations", "pages", "arcade"], "Escape puts it back")
  assert.equal(await button("projects").getAttribute("aria-current"), "page")

  const a = await box("pages")
  await page.mouse.move(a.x, a.y); await page.mouse.down(); await page.mouse.move(a.x, a.y + 3); await page.mouse.up()
  assert.equal(await button("pages").getAttribute("aria-current"), "page", "a small slip is still a press")

  const edge = await box("automations")
  await page.mouse.move(edge.x, edge.y); await page.mouse.down(); await page.mouse.move(edge.x + 200, edge.y + 40); await page.mouse.up()
  await page.mouse.move(edge.x, edge.y); await page.mouse.move(edge.x, edge.y + 30, { steps: 4 })
  assert.equal(await page.locator("[data-held]").count(), 0, "a press let go outside does not follow the pointer later")
  assert.deepEqual(await order(), ["projects", "automations", "conversations", "pages", "arcade"])

  await button("projects").focus()
  await page.keyboard.press("Alt+ArrowUp")
  await button("pages").focus()
  await page.keyboard.press("Alt+ArrowUp"); await page.keyboard.press("Alt+ArrowUp")
  assert.deepEqual(await order(), ["projects", "pages", "automations", "conversations", "arcade"])
  assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement).dataset.section), "pages")
  assert.equal(await page.evaluate((key: string) => (window as any).__kept.at(-1).value === localStorage.getItem(key) && (window as any).__kept.at(-1).key === key, KEY), true)

  await page.evaluate(() => (window as any).__mount())
  await button("projects").waitFor()
  assert.deepEqual(await order(), ["projects", "pages", "automations", "conversations", "arcade"])
  await button("projects").click({ button: "right" })
  assert.equal(await page.getByTestId("sidebar-board-up").getAttribute("aria-disabled"), "true")
  await page.getByTestId("sidebar-board-down").click()
  assert.deepEqual(await order(), ["pages", "projects", "automations", "conversations", "arcade"])
  await button("pages").click({ button: "right" })
  await page.getByTestId("sidebar-board-reset").click()
  assert.deepEqual(await order(), [...ALL])
  assert.deepEqual(errors, [])
})

test("frame: it stands before the section's code, and nothing moves when the section arrives", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({ ...stubs, entry: `
    import React from 'react';import {createRoot} from 'react-dom/client';
    import {BoardFrame,CodevalancheStudioBoardSlot} from '@/app/studio/_components/CodevalancheStudioBoardFrame';
    import {showCodevalancheStudioHomeBoard} from '@/app/studio/_components/codevalancheStudioHomeBoardsStore';
    showCodevalancheStudioHomeBoard('pages');
    function App(){const [state,set]=React.useState({});window.__set=set;const many=Array.from({length:state.rows??0},(_,i)=><p key={i} style={{height:90,flex:'none'}}>{i}</p>);
      return <div style={{position:'relative',width:900,height:500}}><CodevalancheStudioBoardSlot open={!state.closed}/>
        {state.kind?<BoardFrame testId="frame" title={state.kind==='page'?'Weekly':'Pages'} subtitle="All of it" page={state.kind==='page'?'w':undefined}
          path={state.kind==='page'?[{label:'Pages',onClick:()=>window.__back=true}]:undefined}
          search={state.kind==="list"?<input type="search" style={{height:32,boxSizing:"border-box"}}/>:undefined} filters={state.kind==='list'?<b>All</b>:undefined}><div data-testid="inside">{many}</div></BoardFrame>:null}</div>}
    createRoot(document.getElementById('root')).render(<App/>);globalThis.__ready=true;
  ` }))
  await page.addStyleTag({ content: css })
  const set = (state: object) => page.evaluate((value: object) => (window as any).__set(value), state)
  const place = (selector: string) => page.evaluate((query: string) => {
    const node = [...document.querySelectorAll(query)].find(element => element.getClientRects().length)
    const { left, top } = node!.getBoundingClientRect(); return [left, top]
  }, selector)
  const spots = async () => [await place(".cv-board h2"), await place(".cv-board-tools > :first-child"), await place(".cv-board-content > *")]
  await page.locator(".cv-board[data-waiting] h2").waitFor()
  assert.equal(await page.locator(".cv-board h2").innerText(), "Pages")
  const waiting = await spots()
  await set({ kind: "list", rows: 40 })
  await page.getByTestId("frame").waitFor()
  assert.equal(await page.locator(".cv-board[data-waiting]").isVisible(), false)
  assert.deepEqual(await spots(), waiting)

  const top = () => page.locator("[data-testid=frame] .cv-board-content").evaluate((node: Element) => node.scrollTop)
  await page.mouse.move(450, 300); await page.mouse.wheel(0, 700)
  await page.waitForFunction(() => document.querySelector("[data-testid=frame] .cv-board-content")!.scrollTop === 700)
  await set({ kind: "page", rows: 40 })
  await page.getByTestId("board-back").waitFor()
  assert.equal(await top(), 0, "an inner page starts at its own top")
  assert.equal(await page.getByRole("heading", { name: "Weekly" }).count(), 1)
  await page.getByTestId("board-back").click()
  assert.equal(await page.evaluate(() => (window as any).__back), true)
  await set({ kind: "list", rows: 2 }); await set({ kind: "list", rows: 40 })
  await page.waitForFunction(() => document.querySelector("[data-testid=frame] .cv-board-content")!.scrollTop === 700)
  // The section is narrow, the window is not: the row wraps by the section's own width.
  const tall = () => page.locator("[data-testid=frame] .cv-board-tools").evaluate((node: Element) => node.getBoundingClientRect().height)
  assert.equal(await tall(), 36)
  await page.locator("[data-testid=frame]").evaluate((node: Element) => { (node.parentElement!.closest("[style]") as HTMLElement).style.width = "670px" })
  await page.waitForFunction(() => document.querySelector("[data-testid=frame] .cv-board-tools")!.getBoundingClientRect().height === 80)
  await set({ closed: true })
  assert.equal(await page.locator(".cv-board").count(), 0)
  assert.deepEqual(errors, [])
})
