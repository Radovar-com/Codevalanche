import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"

// SPEC-BARA-STANGA "Menus": inside a project one menu for every conversation, the same via ⋯ and
// right-click: Select first, View changes only on an agent's card, nothing the spec does not list.

let bundlePromise: ReturnType<typeof buildCodevalancheChromiumBundle> | undefined
const bundle = () => bundlePromise ??= buildCodevalancheChromiumBundle({ stubsByModule: {
  "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  "lib/ui/codevalancheStudioSecondWindow": "exports.CODEVALANCHE_STUDIO_SECOND_WINDOW_AVAILABLE=true;",
  // The app reads the language's direction; here the page's own, so the RTL case is a real RTL menu.
  // 28 Nov 2026: the menu now reaches the settings copy, which reads the localization snapshot; this stub answers it in English.
  "lib/localization/codevalancheLocalizationRuntime": "exports.useCodevalancheTextDirection=()=>document.documentElement.dir==='rtl'?'rtl':'ltr';exports.getCodevalancheLocalizationSnapshot=()=>({locale:'en',direction:document.documentElement.dir==='rtl'?'rtl':'ltr',translator:{locale:'en',formattingLocale:'en',t:(key)=>key}});",
}, stubsBySpec: { "next/navigation": 'exports.useRouter=()=>({push(){},refresh(){}});exports.usePathname=()=>"/studio";exports.useSearchParams=()=>new URLSearchParams();' },
entry: `import React from 'react';import{createRoot}from'react-dom/client';
  import * as ContextMenu from '@/components/ui/context-menu';
  import{CodevalancheConversationOptionsMenu as Menu,CodevalancheConversationOptionsContextMenu as RightClick}from'@/app/studio/_components/CodevalancheConversationOptionsMenu';
  window.fetch=async()=>({ok:true,status:200,json:async()=>({ok:true})});window.__actions=[];
  const workspace={id:'w',name:'Shop',rootDir:'C:/Shop'};
  const conversation={id:'c',title:'Payment page',pinned:false,archived:false,createdAt:'2026-11-11T08:00:00Z',updatedAt:'2026-11-11T08:00:00Z',readAt:'2026-11-11T08:00:00Z'};
  window.__render=(kind,at,dir,row=true)=>{document.documentElement.dir=dir||'ltr';const project=kind==='none'?undefined:{onSelectCard:()=>window.__actions.push('select'),viewChanges:kind==='agent'||kind==='closed'?()=>window.__actions.push('changes'):undefined};
    const closed={closed:kind==='closed',onToggle(){window.__actions.push('toggle')},onSnooze(){window.__actions.push('snooze')}};const labels={active:['idea'],onToggle:label=>window.__actions.push(label)};
    root.render(<div dir={dir||'ltr'} style={{padding:40}}><Menu rowMenu={row} workspaceId="w" workspace={workspace} conversations={[conversation]} conversation={conversation} triggerLabel="Options" project={project}
      closedToggle={closed} labels={labels} open={at?true:undefined} openAt={at??null}/>
      <ContextMenu.Root><ContextMenu.Trigger asChild><div data-testid="card" style={{width:200,height:60,marginTop:20}}>card</div></ContextMenu.Trigger>
        <RightClick workspaceId="w" workspace={workspace} conversations={[conversation]} conversation={conversation} project={project} closedToggle={closed} labels={labels}/></ContextMenu.Root></div>)};
  const root=createRoot(document.getElementById('root'));window.__render('agent');window.__ready=true;` })

async function open(t: TestContext, kind: "agent" | "own" | "none" | "closed", at?: { x: number; y: number }, direction: "ltr" | "rtl" = "ltr") {
  const f = await openCodevalancheChromiumBundle(t, await bundle(), { viewport: { width: 700, height: 900 }, initialCss: await motionRegressionCss(), direction })
  if (kind !== "agent" || at) await f.page.evaluate(([k, p, d]) => (window as unknown as { __render(k: string, p?: object, d?: string): void }).__render(k as string, p as object | undefined, d as string), [kind, at, direction] as const)
  return f
}
const items = async (page: import("playwright").Page) => (await page.getByRole("menuitem").allInnerTexts()).map(text => text.split("\n")[0]!.trim())

test("an agent's card: Select first, View changes after Rename, no second window; the right-click menu says the same", async t => {
  const { page, errors } = await open(t, "agent")
  await page.getByRole("button", { name: "Options" }).click()
  const dropdown = await items(page)
  assert.equal(dropdown[0], "Select")
  assert.ok(dropdown.indexOf("View changes") === dropdown.indexOf("Rename chat") + 1, dropdown.join(" | "))
  assert.equal(dropdown.includes("Open in new window"), false)
  await page.getByTestId("conversation-menu-view-changes").click()
  await page.keyboard.press("Escape")
  await page.getByTestId("card").click({ button: "right" })
  const context = await items(page)
  assert.equal(context[0], "Select")
  assert.ok(context.includes("View changes"))
  assert.equal(context.includes("Open in new window"), false)
  await page.getByTestId("conversation-context-select").click()
  assert.deepEqual(await page.evaluate(() => (window as unknown as { __actions: string[] }).__actions), ["changes", "select"])
  assert.deepEqual(errors, [])
})

test("the person's own conversation has no View changes; outside a project the menu is as before", async t => {
  const own = await open(t, "own")
  await own.page.getByRole("button", { name: "Options" }).click()
  const ownItems = await items(own.page)
  assert.equal(ownItems[0], "Select")
  assert.equal(ownItems.includes("View changes"), false)
  const outside = await open(t, "none")
  await outside.page.getByRole("button", { name: "Options" }).click()
  const outsideItems = await items(outside.page)
  assert.equal(outsideItems.includes("Select"), false)
  assert.equal(outsideItems.includes("Open in new window"), true, "unchanged outside a project")
  assert.deepEqual([...own.errors, ...outside.errors], [])
})

// Owner, 26 Dec 2026: fifteen rows were too many. Nothing is lost: Background and Fork are beside the
// open conversation's title, and the rest is under Open in, Share and Organize.
test("a row's ⋯ and its right-click are the same nine rows; the title's ⋯ keeps Background and Fork", async t => {
  const { page, errors } = await open(t, "none")
  const short = ["Pin chat", "Rename chat", "Mark as unread", "Open in", "Share", "Organize", "Open in new window", "Mark as done", "Archive chat", "Delete chat"]
  await page.getByRole("button", { name: "Options" }).click()
  assert.deepEqual(await items(page), short)
  await page.keyboard.press("Escape")
  await page.getByTestId("card").click({ button: "right" })
  assert.deepEqual(await items(page), short)
  await page.keyboard.press("Escape")
  await page.evaluate(() => (window as unknown as { __render(...input: unknown[]): void }).__render("none", undefined, "ltr", false))
  await page.getByRole("button", { name: "Options" }).click()
  const title = await items(page)
  assert.ok(title.includes("Conversation background") && title.includes("Fork chat"), title.join(" | "))
  assert.deepEqual(errors, [])
})

for (const [how, id] of [["⋯", "conversation-menu"], ["right-click", "conversation-context"]] as const) test(`every submenu opens and acts from ${how}`, async t => {
  const { page, errors } = await open(t, "none")
  const show = async (group: string) => {
    // One Escape may close only the submenu.
    for (let open = await page.getByRole("menu").count(); open > 0; open = await page.getByRole("menu").count()) {
      await page.keyboard.press("Escape")
      await page.waitForFunction(before => document.querySelectorAll('[role="menu"]').length < before, open)
    }
    await page.mouse.move(0, 0)
    if (how === "⋯") await page.getByRole("button", { name: "Options" }).click()
    else await page.getByTestId("card").click({ button: "right" })
    await page.getByTestId(`${id}-${group}`).hover()
    const submenu = page.getByRole("menu").nth(1)
    await submenu.waitFor()
    return (await submenu.locator('[role^="menuitem"]').allInnerTexts()).map(text => text.trim())
  }
  assert.deepEqual(await show("open-in"), ["Explorer", "VS Code", "Cursor", "Windsurf"])
  // The transfer texts come from the localization snapshot, which this harness answers with the key.
  assert.deepEqual(await show("share"), ["Copy link", "studio.transfer.export", "studio.transfer.exportMarkdown"])
  assert.deepEqual(await show("organize"), ["Snooze until tomorrow", "Important", "To review", "Waiting", "Idea"])
  assert.equal(await page.getByTestId(`${id}-label-idea`).getAttribute("aria-checked"), "true")
  await page.getByTestId(`${id}-label-important`).click()
  await page.getByTestId(`${id}-snooze`).click()
  assert.deepEqual(await page.evaluate(() => (window as unknown as { __actions: string[] }).__actions), ["important", "snooze"])
  assert.deepEqual(errors, [])
})

test("a closed card's menu is only Reopen, Pin, Rename, Copy link, via ⋯ and right-click", async t => {
  const { page, errors } = await open(t, "closed")
  const expected = ["Reopen", "Pin chat", "Rename chat", "Copy chat link"]
  await page.getByRole("button", { name: "Options" }).click()
  assert.deepEqual(await items(page), expected)
  await page.keyboard.press("Escape")
  await page.getByTestId("card").click({ button: "right" })
  assert.deepEqual(await items(page), expected)
  await page.getByTestId("conversation-context-reopen").click()
  assert.deepEqual(await page.evaluate(() => (window as unknown as { __actions: string[] }).__actions), ["toggle"])
  assert.deepEqual(errors, [])
})

for (const direction of ["ltr", "rtl"] as const) test(`a menu opened by a right-click shows at the mouse (${direction})`, async t => {
  const at = { x: 420, y: 300 }
  const { page, errors } = await open(t, "own", at, direction)
  const box = await page.getByRole("menu").boundingBox()
  assert.ok(box)
  assert.ok(Math.abs(box.y - at.y) <= 6, `top ${box.y} at ${at.y}`)
  const edge = direction === "rtl" ? box.x + box.width : box.x
  assert.ok(Math.abs(edge - at.x) <= 6, `${direction} edge ${edge} at ${at.x}`)
  assert.deepEqual(errors, [])
})
