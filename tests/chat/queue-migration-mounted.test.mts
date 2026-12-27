import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { build } from "esbuild"

test("opening a conversation leaves the only queue read to the poller until a local batch exists", async t => {
  const bundle = await build({
    bundle: true, charset: "utf8", write: false, platform: "browser", jsx: "automatic",
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    stdin: { loader: "tsx", resolveDir: process.cwd(), contents: `
      import { createRoot } from "react-dom/client"
      import { useEffect, useState } from "react"
      import { getQueuedPromptsStorageKey } from "./app/studio/_components/containers/studioComposerDraftStorage"
      import { useLegacyQueueMigration } from "./app/studio/_components/containers/useLegacyQueueMigration"
      const root = createRoot(document.querySelector("#root"))
      const key = name => getQueuedPromptsStorageKey("w", name)
      const rows = ["a","b","c"].map(id => ({ id, body:id, modelId:"model", attachments:[], createdAt:"2026-10-10T09:00:00Z" }))
      const sent=[], notices=[]
      let refuse = true
      const authority={
        enqueue:async draft => { sent.push(draft.id); return draft.id!=="b" || !refuse },
        importLegacy:async drafts => {
          sent.push(...drafts.map(d => d.id))
          if (window.ready==="changed") window.probe.seed("changed",1)
          return true
        }
      }
      function Screen({ name }) {
        const {queueMigrationConflict, resolveQueueMigrationConflict} =
          useLegacyQueueMigration("w",name,authority,toast=>notices.push(toast.kind))
        useEffect(()=>{window.ready=name},[name])
        return queueMigrationConflict ? <button onClick={()=>{
          resolveQueueMigrationConflict("enqueue_legacy")
          resolveQueueMigrationConflict("enqueue_legacy")
        }}>Append</button> : null
      }
      window.probe={sent,notices,allow(){refuse=false},read:name=>localStorage.getItem(key(name)),
        seed:(name,n=3)=>localStorage.setItem(key(name),JSON.stringify(rows.slice(0,n))),
        open:name=>root.render(<Screen name={name}/>)}
    ` },
  })
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  const errors: string[] = []
  page.on("pageerror", e => errors.push(e.message))
  const reads: string[] = []
  const at = "2026-10-10T08:00:00Z"
  const existing = { rowId:"pqr_kept", revision:1, snapshotSha256:"a".repeat(64), actor:"owner-fixture", createdAt:at, updatedAt:at,
    idempotencyKey:"kept", payload:{ id:"kept", body:"kept", modelId:"model", attachments:[], createdAt:at } }
  let resume!: () => void
  const gate = new Promise<void>(resolve => { resume = resolve })
  await page.route("**/*", async route => {
    if (route.request().isNavigationRequest()) return route.fulfill({ contentType:"text/html", body:'<div id="root"></div>' })
    const conversationId = new URL(route.request().url()).searchParams.get("conversationId")
    if (!conversationId) return route.abort()
    reads.push(conversationId)
    if (conversationId === "late") await gate
    const workspaceId = conversationId === "foreign" ? "another" : "w"
    return route.fulfill({ json:{ ok:true, snapshot:{ workspaceId, conversationId, queueGeneration:"pqg_1", sequence:1, rows:conversationId==="conflict"?[existing]:[], claims:[], migration:null } } })
  })
  await page.goto("http://127.0.0.1/")
  await page.addScriptTag({ content: bundle.outputFiles[0].text })
  async function open(id:string, seed=false) {
    await page.evaluate(({ id,seed }) => {
      const probe = (window as any).probe
      if (seed) probe.seed(id)
      probe.open(id)
    },{id,seed})
    await page.waitForFunction(id => (window as any).ready===id,id)
  }
  await open("ordinary")
  await open("conflict",true)
  const append = page.getByRole("button", { name:"Append" })
  await append.click({timeout:4000})
  assert.deepEqual(reads,["conflict"])
  const status = () => page.evaluate(() => {
    const p=(window as any).probe
    return {sent:p.sent, notices:p.notices, kept:Boolean(p.read("conflict"))}
  })
  assert.deepEqual(await status(),{sent:["a","b"],notices:["error"],kept:true})
  await page.evaluate(() => (window as any).probe.allow())
  await append.click({timeout:3000})
  await append.waitFor({state:"hidden",timeout:3000})
  assert.deepEqual(await status(),{sent:["a","b","b","c"],notices:["error"],kept:false})
  await open("late",true)
  await open("other")
  resume()
  await open("legacy",true)
  await page.waitForFunction(() => !(window as any).probe.read("legacy"),undefined,{timeout:3500})
  assert.ok(await page.evaluate(() => (window as any).probe.read("late")))
  assert.deepEqual(await status(),{sent:["a","b","b","c","a","b","c"],notices:["error","success"],kept:false})
  assert.deepEqual(reads,["conflict","late","legacy"])
  await open("foreign",true)
  await open("changed",true)
  await page.waitForFunction(() => (window as any).probe.sent.length===10,undefined,{timeout:3500})
  const retained = await page.evaluate(() => ["foreign","changed"].map(name =>
    JSON.parse((window as any).probe.read(name)).length))
  assert.deepEqual(retained,[3,1])
  assert.deepEqual((await status()).notices,["error","success"])
  assert.deepEqual(errors,[])
})
