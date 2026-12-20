import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"

// SPEC-BARA-STANGA "Menus": the project's ⋯ menu gains "Archive project", the same action as in
// Project settings › General. It asks only while agents work; it is gone once the project is archived.

let bundlePromise: ReturnType<typeof buildCodevalancheChromiumBundle> | undefined
const bundle = () => bundlePromise ??= buildCodevalancheChromiumBundle({ stubsByModule: {
  "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  "app/studio/_components/project-settings/codevalancheStudioArchiveProject": `exports.archiveCodevalancheStudioProject=async input=>{window.__archives.push(input);return window.__archiveOk};`,
  "app/studio/_components/project-settings/CodevalancheStudioProjectSettingsWindow": `exports.CodevalancheStudioProjectSettingsWindow=()=>null;`,
}, stubsBySpec: { "next/navigation": 'exports.useRouter=()=>({refresh(){window.__refreshes++}});' }, entry: `import React from 'react';import{createRoot}from'react-dom/client';
  import{ProjectOptionsMenu}from'@/app/studio/_components/CodevalancheStudioProjectOptionsMenu';
  import{writeCodevalancheStudioProjectArchived}from'@/app/studio/_components/project-settings/codevalancheStudioArchivedProjects';
  window.fetch=async()=>({ok:true,status:200,json:async()=>({})});window.__archives=[];window.__archiveOk=true;window.__refreshes=0;window.__archive=id=>writeCodevalancheStudioProjectArchived(id,true);
  const summary=working=>({coordinatorConversationId:'c',lifecycle:'active',goal:'Ship',working,counts:{total:1,verified:0,working:working?1:0,queued:0},waitingCount:0});
  const noop=()=>{};
  window.__render=working=>root.render(<ProjectOptionsMenu workspace={{id:'shop',name:'Shop',rootDir:'C:/Shop',coordinatorSummary:summary(working)}} pinned={false}
    onTogglePin={noop} onOpenInExplorer={noop} onRename={noop} onMarkAllRead={noop} onArchiveChats={noop} onRemove={noop}/>);
  const root=createRoot(document.getElementById('root'));window.__render(false);window.__ready=true;` })

type W = { __archives: { workspaceId: string; coordinatorOn: boolean }[]; __archiveOk: boolean; __refreshes: number; __render(working: boolean): void; __archive(id: string): boolean }
async function open(t: TestContext, { working = false, archived = false } = {}) {
  const f = await openCodevalancheChromiumBundle(t, await bundle(), { viewport: { width: 700, height: 600 }, initialCss: await motionRegressionCss() })
  if (working) await f.page.evaluate(() => (window as unknown as W).__render(true))
  if (archived) assert.equal(await f.page.evaluate(() => (window as unknown as W).__archive("shop")), true)
  await f.page.getByRole("button", { name: "Options for Shop" }).click()
  await f.page.getByRole("menu").waitFor()
  return f
}
const state = (page: import("playwright").Page) => page.evaluate(() => ({ archives: (window as unknown as W).__archives, refreshes: (window as unknown as W).__refreshes }))

test("menu order per the spec, Archive project after Archive chats; with no agent working it archives at once", async t => {
  const { page, errors } = await open(t)
  const names = (await page.getByRole("menuitem").allInnerTexts()).map(text => text.trim())
  assert.deepEqual(names, [
    "Project settings", "Import conversation", "Pin project", "Open in Explorer", "Open in editor",
    "Rename project", "Mark all as read", "Archive chats", "Archive project", "Remove project",
  ])
  await page.getByTestId("project-menu-archive").click()
  assert.equal(await page.getByTestId("project-menu-archive-confirm").count(), 0, "nothing to ask")
  await page.waitForFunction(() => (window as unknown as W).__refreshes === 1)
  assert.deepEqual((await state(page)).archives, [{ workspaceId: "shop", coordinatorOn: true }])
  assert.deepEqual(errors, [])
})

test("while agents work it asks first; a failure stays in the question in plain words", async t => {
  const { page, errors } = await open(t, { working: true })
  await page.evaluate(() => { (window as unknown as W).__archiveOk = false })
  await page.getByTestId("project-menu-archive").click()
  const dialog = page.getByTestId("project-menu-archive-confirm")
  await dialog.waitFor()
  assert.deepEqual((await state(page)).archives, [], "nothing happens before Confirm")
  await dialog.getByRole("button", { name: "Archive", exact: true }).click()
  const alert = dialog.getByRole("alert")
  await alert.waitFor()
  assert.equal(await alert.innerText(), "The project could not be archived. Try again.")
  assert.equal((await state(page)).refreshes, 0)
  await page.evaluate(() => { (window as unknown as W).__archiveOk = true })
  await dialog.getByRole("button", { name: "Archive", exact: true }).click()
  await dialog.waitFor({ state: "hidden" })
  assert.deepEqual((await state(page)).archives, [
    { workspaceId: "shop", coordinatorOn: true },
    { workspaceId: "shop", coordinatorOn: true },
  ])
  assert.deepEqual(errors, [])
})

test("an archived project's menu has no Archive project", async t => {
  const { page, errors } = await open(t, { archived: true })
  assert.equal(await page.getByTestId("project-menu-archive").count(), 0)
  assert.deepEqual(errors, [])
})
