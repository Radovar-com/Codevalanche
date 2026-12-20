import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import test, { type TestContext } from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"

async function mount(t: TestContext) {
  assert.ok(existsSync("app/studio/_components/CodevalancheStudioCoordinatorChatHeader.tsx"), "the coordinator header reuses the chat header slot")
  const bundle = await buildCodevalancheChromiumBundle({ stubsByModule: {
    "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
    "lib/localization/codevalancheLocalizationRuntime": 'exports.useCodevalancheTextDirection=()=>"ltr";',
  }, stubsBySpec: { "next/navigation": 'exports.useRouter=()=>({push(){},refresh(){window.__actions.push("refresh")}});' }, entry: `import React from 'react';import{createRoot}from'react-dom/client';
    import{CodevalancheStudioCoordinatorContext as Context}from'@/app/studio/_components/codevalancheStudioCoordinatorContext';
    import{CodevalancheStudioCoordinatorEmpty as Empty}from'@/app/studio/_components/CodevalancheStudioCoordinatorNotices';import{CodevalancheStudioCoordinatorChatHeader as Header}from'@/app/studio/_components/CodevalancheStudioCoordinatorChatHeader';
    window.__actions=[];window.__render=(state)=>{const summary=state==='idle'?null:{goal:state==='cleared'?'':'Verify login',lifecycle:state==='paused'?'paused':'active',working:state==='working'||state==='children_done',providerId:'codex',counts:{total:3,verified:state==='children_done'?3:1,working:state==='children_done'?0:1,queued:0,waiting:state==='waiting'?1:0,accepted:0,notVerified:0},waitingCount:state==='waiting'?1:0};
      root.render(<Context.Provider value={{workspaceId:'w',workspaceName:'Project',conversationId:'c',summary,overview:null,discovery:null,activeTab:'overview',setActiveTab(){},refresh(){},openThread(){},control:async(action)=>window.__actions.push(action),onSettings:tab=>window.__actions.push(tab),onInspect:()=>window.__actions.push('inspect')}}>
      <Header fallback={<p>Normal chat header</p>}/><main><Empty/></main><form aria-label="Composer"/></Context.Provider>)};
    const root=createRoot(document.getElementById('root'));window.__render('idle');window.__ready=true;` })
  return openCodevalancheChromiumBundle(t, bundle, { viewport: { width: 900, height: 700 }, initialCss: await motionRegressionCss() })
}
test("first goal has one notice and no Start/Restart/End or fake lifecycle controls", async t => {
  const f=await mount(t)
  // 3a8f9ecf9 (owner, 3 Nov 2026): until its first goal the project's start page greets it and offers ways in.
  await f.page.getByText('Hi! Excited to get started on Project.',{exact:true}).waitFor()
  // Maintainer, 11 Nov 2026: the "First goal in this project" line is gone; the greeting and the ways in are enough.
  assert.equal(await f.page.getByTestId('coordinator-first-goal-notice').count(),0)
  assert.equal(await f.page.getByRole('button',{name:'Pause',exact:true}).count(),0)
  assert.equal(await f.page.getByRole('button',{name:/^(Start|Restart|End)$/}).count(),0)
  assert.deepEqual(f.errors,[])
})
test("clearing a configured goal does not repeat the first-goal notice", async t => {
  const f=await mount(t)
  await f.page.evaluate(()=> (window as unknown as {__render(s:string):void}).__render('cleared'))
  assert.equal(await f.page.getByRole('button',{name:'Pause',exact:true}).count(),0)
  assert.equal(await f.page.getByTestId('coordinator-first-goal-notice').count(),0)
  assert.deepEqual(f.errors,[])
})
test("a Coordinator waiting for an answer still has a plain title", async t => {
  const f = await mount(t)
  await f.page.evaluate(() => (window as unknown as { __render(state: string): void }).__render("waiting"))
  const header = f.page.getByTestId("coordinator-chat-header-row")
  assert.equal(await header.getByRole("heading").innerText(), "Coordinator · Project")
  assert.equal(await header.locator('[data-slot="agent-status"]').count(), 0)
  assert.equal(await header.getByRole("button").count(), 1)
  assert.deepEqual(f.errors, [])
})

test("reopening goal rename does not inherit the previous dialog's pending save", async t => {
  const { page, errors } = await mount(t)
  const origin = "http://codevalanche-component.test"
  const listPath = "/api/codevalanche/workspaces/w/conversations"
  const savePath = listPath + "/c"
  const firstSave = Promise.withResolvers<void>()
  const secondSave = Promise.withResolvers<void>()
  const writes: unknown[] = []
  const unexpected: string[] = []
  await page.route("**/*", async route => {
    const { pathname, origin: requestOrigin } = new URL(route.request().url())
    const method = route.request().method()
    if (requestOrigin === origin && method === "GET" && pathname === listPath) {
      return route.fulfill({ json: { ok: true, conversations: [{ id: "c", workspaceId: "w", title: "Original goal" }] } })
    }
    if (requestOrigin === origin && method === "PATCH" && pathname === savePath) {
      writes.push(route.request().postDataJSON())
      if (writes.length === 1) await firstSave.promise
      if (writes.length === 2) {
        await secondSave.promise
        return route.fulfill({ status: 409, json: { ok: false, error: "Synthetic refusal" } })
      }
      return route.fulfill({ json: { ok: true } })
    }
    unexpected.push(method + " " + route.request().url())
    return route.abort()
  })
  const dialog = page.getByRole("dialog", { name: "Rename conversation" })
  const input = dialog.getByRole("textbox", { name: "Rename conversation" })
  const save = dialog.getByRole("button", { name: "Save", exact: true })
  const waitForSave = () => page.waitForRequest(request => request.method() === "PATCH" && request.url() === origin + savePath)
  async function openRename() {
    await page.getByRole("button", { name: "More actions" }).click()
    await page.getByRole("menuitem", { name: "Rename goal" }).click()
  }

  try {
    await openRename()
    await input.fill("First edit")
    await Promise.all([waitForSave(), save.click()])
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click()
    await dialog.waitFor({ state: "hidden" })
    await openRename()
    await input.waitFor()
    assert.equal(await input.inputValue(), "Original goal")
    assert.equal(await save.count(), 1, "the previous dialog's pending save must not block the reopened dialog")

    await input.fill("Second edit")
    await save.click()
    assert.deepEqual(writes, [{ title: "First edit" }], "the existing mutation queue serializes saves for the same conversation")
    const queuedSave = waitForSave()
    firstSave.resolve()
    await queuedSave
    await page.waitForFunction(() => (window as unknown as { __actions: string[] }).__actions.includes("refresh"))
    assert.equal(await dialog.isVisible(), true, "the first response must leave the reopened dialog open")
    assert.equal(await save.count(), 0, "the first response must not finish the second save")
    secondSave.resolve()
    await dialog.getByRole("alert").waitFor()
    await dialog.getByRole("button", { name: "Try again" }).click()
    assert.equal(await input.inputValue(), "Second edit")
    await save.click()
    await dialog.waitFor({ state: "hidden" })
    assert.deepEqual(writes, [{ title: "First edit" }, { title: "Second edit" }, { title: "Second edit" }])
    const refusal = "console: Failed to load resource: the server responded with a status of 409 (Conflict) (" + origin + savePath + ")"
    assert.deepEqual(errors.filter(error => error !== refusal), [])
    assert.deepEqual(unexpected, [])
  } finally {
    firstSave.resolve()
    secondSave.resolve()
  }
})
