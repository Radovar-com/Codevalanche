import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { onboardingBrowserBundle } from "../components/onboardingBrowserFixture.mts"

// 26 Dec 2026: the panel opened a conversation only after the server confirmed it as read, so a
// slow answer for A reopened A over the B chosen after it. It also told the server "read" for
// whatever was newest, an answer the person had not seen included. The conversation on screen
// marks itself as read, with the activity it shows; the panel only opens it.
const row = (conversationId: string) => ({
  id: `codevalanche-activity-inbox:paused:w:${conversationId}`, href: `/studio?workspaceId=w&conversationId=${conversationId}`,
  workspaceId: "w", workspaceName: "Project", conversationId, conversationTitle: `Task ${conversationId}`, runId: "run", driverRunId: null,
  status: "error", title: "Task failed", detail: "The run failed", occurredAt: "2026-12-26T10:00:00.000Z",
  lastActivityId: `activity-${conversationId}`, unread: true,
})

test("the Activity panel opens the last conversation chosen, however slow the server is", async t => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const errors: string[] = []
  page.on("pageerror", error => errors.push(error.message))
  await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }))
  await page.goto("http://127.0.0.1/activity-inbox")
  await page.addScriptTag({ content: await onboardingBrowserBundle(`
    import React from 'react'
    import {createRoot} from 'react-dom/client'
    import {CodevalancheStudioActivityInbox} from '@/app/studio/_components/CodevalancheStudioActivityInbox'
    import {registerStudioMixProtection} from '@/app/studio/_components/codevalancheStudioMixProtection.ts'
    registerStudioMixProtection(()=>window.unfinished?'Discard edits?':null,()=>true)
    const log=[],waiting=[]
    window.proof={log,release:status=>waiting.splice(0).forEach(answer=>answer(status))}
    window.answer=(url,init)=>{
      if(!init||!init.method||init.method==='GET')return Promise.resolve(Response.json({ok:true,truncated:false,generatedAt:'2026-12-26T10:00:00.000Z',unreadCount:2,items:${JSON.stringify([row("A"), row("B")])}}))
      log.push('write '+url)
      return new Promise(resolve=>waiting.push(status=>resolve(status===200?Response.json({ok:true,conversation:{id:'x',lastActivityId:'new'}}):Response.json({ok:false,error:'busy'},{status}))))
    }
    window.fetch=window.answer
    // The panel stays on screen, so a second row can be chosen while the first is still answered.
    createRoot(document.getElementById('root')).render(<CodevalancheStudioActivityInbox open currentWorkspaceId='w' currentConversationId='here' onClose={()=>log.push('close')}/>)
  `, {
    "next/navigation": "const router={push:href=>window.proof.log.push('open '+new URL(href,'http://x').searchParams.get('conversationId')),refresh(){}};exports.useRouter=()=>router;exports.usePathname=()=>'/studio';exports.useSearchParams=()=>new URLSearchParams()",
    "@/lib/client-runtime/codevalancheRouteRequest": "exports.requestCodevalancheRoute=(...args)=>window.answer(...args);exports.codevalancheRouteFetch=exports.requestCodevalancheRoute",
    "@/lib/client-runtime/codevalancheRouteRequest.ts": "exports.requestCodevalancheRoute=(...args)=>window.answer(...args);exports.codevalancheRouteFetch=exports.requestCodevalancheRoute",
    "@/lib/ui/browserTimer": "exports.startVisibleCompletionScheduledBrowserPoll=load=>{void load();return()=>{}}",
  }) })
  const read = () => page.evaluate(() => (window as unknown as { proof: { log: string[] } }).proof.log)

  for (const status of [200, 503]) {
    await page.evaluate(() => { (window as unknown as { proof: { log: string[] } }).proof.log.length = 0 })
    await page.locator('[data-inbox-conversation="A"]').click()
    await page.locator('[data-inbox-conversation="B"]').click()
    const chosen = await read()
    await page.evaluate(value => (window as unknown as { proof: { release(status: number): void } }).proof.release(value), status)
    // An answer read after the late ones, then two drawn frames: whatever those ask for has happened.
    await page.evaluate(async () => {
      await Response.json({}).json()
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })
    assert.deepEqual(chosen, ["open A", "close", "open B", "close"], "each choice opens at once and writes nothing")
    assert.deepEqual(await read(), chosen, `a late ${status} opens nothing again`)
    assert.equal(await page.locator("[data-inbox-conversation]").count(), 2, "nothing is called read before it is seen")
  }
  await page.evaluate(() => { Object.assign(window, { unfinished: true }); (window as unknown as { proof: { log: string[] } }).proof.log.length = 0 })
  await page.locator('[data-inbox-conversation="A"]').click()
  assert.deepEqual(await read(), ["close"], "unfinished work keeps its conversation, and the panel makes room for its question")
  assert.deepEqual(errors, [])
})
