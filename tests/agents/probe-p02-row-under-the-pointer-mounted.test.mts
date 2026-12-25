import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// P02: a conversation that arrives while the pointer is on a row of the left list does not put another row under it.
test("a new row waits below the others while the pointer is on the list, and is on top once it leaves", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `import React from 'react';import{createRoot}from'react-dom/client';
      import{CodevalancheStudioProjectSidebarList as List}from'@/app/studio/_components/CodevalancheStudioProjectSidebarList';
      window.__opened=[];const card=(item,day)=>({item,group:'working',closed:false,createdAt:'2026-12-'+day+'T10:00:00Z',render:()=><button style={{height:40,width:'100%'}} onClick={()=>window.__opened.push(item)}>{item}</button>});
      function App(){const[cards,setCards]=React.useState([card('First','20'),card('Second','19'),card('Third','18')]);window.__add=(item,day)=>setCards(now=>[...now,card(item,day)]);
        return <div data-testid="sidebar-project-focus"><h2 style={{height:60,margin:0}}>Project</h2><List workspaceId="w1" cards={cards} view="flat" emptyMessage="none"/></div>}
      createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;` }))
  page.setDefaultTimeout(5_000)
  const rows = () => page.locator("[data-sidebar-row]").evaluateAll((nodes: Element[]) => nodes.map(node => (node as HTMLElement).dataset.sidebarRow))
  const add = async (item: string, day: string) => { await page.evaluate(([item, day]) => (window as any).__add(item, day), [item, day]); await page.locator(`[data-sidebar-row="${item}"]`).waitFor() }
  await page.locator('[data-sidebar-row="Second"]').hover()
  await add("New", "21")
  assert.deepEqual(await rows(), ["First", "Second", "Third", "New"])
  await page.mouse.down(); await page.mouse.up()
  assert.deepEqual(await page.evaluate(() => (window as any).__opened), ["Second"], "the click opens the row that was aimed at")
  await page.getByRole("heading").hover()
  await page.waitForFunction(() => (document.querySelector("[data-sidebar-row]") as HTMLElement).dataset.sidebarRow === "New")
  assert.deepEqual(await rows(), ["New", "First", "Second", "Third"])
  // Off the rows, a new conversation is on top at once, also with the pointer elsewhere in the bar.
  await add("Newest", "22")
  assert.deepEqual(await rows(), ["Newest", "New", "First", "Second", "Third"])
  assert.deepEqual(errors, [])
})

test("a row's menu that closed away from the list, and a sort just chosen, hold no row back", async t => {
  const { page } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `import React from 'react';import{createRoot}from'react-dom/client';import{createPortal}from'react-dom';
      import{CodevalancheStudioProjectSidebarList as List}from'@/app/studio/_components/CodevalancheStudioProjectSidebarList';
      function Row({item}){const[open,set]=React.useState(false);return <><button data-row={item} style={{height:40,width:'100%'}} onContextMenu={e=>{e.preventDefault();set(true)}}>{item}</button>
        {open?createPortal(<div data-menu style={{position:'fixed',left:500,top:60,width:200,height:100}} onClick={()=>set(false)}>menu</div>,document.body):null}</>}
      const card=(item,day)=>({item,group:'working',closed:false,createdAt:'2026-12-'+day+'T10:00:00Z',render:()=><Row item={item}/>});
      function App(){const[cards,setCards]=React.useState([card('First','20'),card('Second','19'),card('Third','18')]);const[sort,setSort]=React.useState(undefined);
        window.__add=(item,day)=>setCards(now=>[...now,card(item,day)]);window.__sort=()=>{setSort({sort:'name',direction:'desc'});setCards(now=>[...now].sort((a,b)=>a.item<b.item?1:-1))};
        return <div data-testid="sidebar-project-focus" style={{width:300}}><h2 style={{height:60,margin:0}}>Project</h2><List workspaceId="w1" cards={cards} view="flat" sort={sort} emptyMessage="none"/></div>}
      createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;` }))
  const rows = () => page.locator("[data-sidebar-row]").evaluateAll((n: any[]) => n.map(x => x.dataset.sidebarRow))
  // The order is waited for, as a person sees it: one that never comes ends the test with the order still drawn.
  const drawn = (expected: string[]) => page.waitForFunction(order => [...document.querySelectorAll("[data-sidebar-row]")].map(n => (n as HTMLElement).dataset.sidebarRow).join() === order, expected.join(), { timeout: 5_000 })
    .catch(async () => assert.deepEqual(await rows(), expected))
  await page.locator('[data-row="Second"]').click({ button: "right" })
  await page.locator("[data-menu]").hover(); await page.mouse.move(600, 110); await page.mouse.down(); await page.mouse.up()
  await page.locator("[data-menu]").waitFor({ state: "detached" }); await page.mouse.move(620, 200)
  await page.waitForFunction(() => !document.querySelector("[data-sidebar-row]:hover"))
  await page.evaluate(() => (window as any).__add("New", "21"))
  await drawn(["New", "First", "Second", "Third"])
  await page.locator('[data-row="Second"]').hover(); await page.evaluate(() => (window as any).__sort())
  await drawn(["Third", "Second", "New", "First"])
  await page.getByRole("heading").hover()
  await drawn(["Third", "Second", "New", "First"])
})
