import assert from "node:assert/strict"
import test from "node:test"
import { chromium, type Page } from "@playwright/test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const entry = `
import React from "react"
import { createRoot } from "react-dom/client"
import { useCodevalancheSessionAutosave } from "@/app/studio/_components/containers/useCodevalancheSessionAutosave"
import { resolveCodevalancheSessionWriterId } from "@/lib/codevalanche/recovery/sessionWriterIdentity"
const current = () => JSON.parse(localStorage.getItem('snapshot') || 'null')
const saved = current()
const writerId = resolveCodevalancheSessionWriterId()
const label = window.name
const calls = []
window.fetch = async (url, init) => {
  const { takeOver, ...snapshot } = JSON.parse(init.body)
  const stored = current()
  calls.push({writerId:snapshot.writerId, takeOver})
  if(stored && stored.writerId !== snapshot.writerId && (takeOver?.writerId!==stored.writerId || takeOver?.revision!==stored.revision))
    return Response.json({ok:true,state:'conflict',stored})
  if(stored && stored.revision >= snapshot.revision) return Response.json({ok:true,state:'stale',stored})
  localStorage.setItem('snapshot', JSON.stringify(snapshot))
  return Response.json({ok:true,state:'saved',revision:snapshot.revision,savedAt:snapshot.savedAt})
}
const content={project:{workspaceId:'ws',workspaceRoot:'synthetic',label:'project'},conversationId:label,run:null,draft:null}
function App(){
 const control=useCodevalancheSessionAutosave({writerId, content, recoveredSnapshot:saved})
 window.take=control.takeOver
 return <><output>{control.status.state}</output>{control.status.state==="conflict"&&<button onClick={control.takeOver}>Take over</button>}</>
}
createRoot(document.getElementById("root")).render(<App/>)
window.writes=calls
window.__ready=true
`

async function profile(t:test.TestContext) {
  const browser=await chromium.launch({headless:true})
  t.after(()=>browser.close())
  const context=await browser.newContext({offline:true,serviceWorkers:"block"})
  const bundle=await buildCodevalancheChromiumBundle({entry})
  async function mount(label:string, page:Page, mode:"normal"|"absent"|"reject"|"query"="normal") {
    await page.addInitScript(({label,mode})=>{
      window.name=label
      if(mode==="absent") Object.defineProperty(navigator,"locks",{value:undefined})
      if(mode==="reject") Object.defineProperty(navigator,"locks",{value:{request(){return Promise.reject(new Error("blocked"))}}})
      if(mode==="query") Object.defineProperty(navigator.locks,"query",{value:()=>Promise.reject(new Error("blocked"))})
    },{label,mode})
    return (await openCodevalancheChromiumBundle(t,bundle,{page,origin:"http://127.0.0.1"})).page
  }
  const owner=await mount("owner", await context.newPage())
  await owner.waitForFunction(()=>document.querySelector("output")?.textContent==="saved",null,{timeout:5000})
  return {context,owner,mount}
}

async function duplicate(page:Page) {
  const opened=page.context().waitForEvent("page")
  await page.evaluate(()=>{window.open("about:blank","_blank")})
  return opened
}

const read=(page:Page)=>page.evaluate(()=>JSON.parse(localStorage.getItem("snapshot")!))

for (const mode of ["normal","absent","reject","query"] as const) {
  test("a duplicate tab cannot silently claim a live recovery writer, locks "+mode,async t=>{
    const {owner,mount}=await profile(t)
    const snapshot=await read(owner)
    const copy=await duplicate(owner)
    assert.equal(await copy.evaluate(()=>sessionStorage.getItem("codevalanche-studio:session-writer-id:v1")),snapshot.writerId)
    await mount("copy",copy,mode)
    await copy.waitForFunction(()=>["saved","conflict"].includes(document.querySelector("output")?.textContent??""),null,{timeout:5000})
    assert.equal(await copy.locator("output").textContent(),"conflict")
    assert.deepEqual(await read(copy),snapshot)
    await copy.getByRole("button",{name:"Take over"}).click()
    assert.equal((await read(copy)).conversationId,"copy")
    assert.notEqual((await read(copy)).writerId,snapshot.writerId)
  })
}

test("a fresh document recovers a confirmed writer after closing without a pagehide callback",async t=>{
  const {context,owner,mount}=await profile(t)
  const snapshot=await read(owner)
  await owner.evaluate(()=>window.addEventListener("pagehide",e=>e.stopImmediatePropagation(),true))
  await owner.close({runBeforeUnload:false})
  const after=await mount("recovered", await context.newPage())
  await after.waitForFunction(()=>document.querySelector("output")?.textContent==="saved",null,{timeout:5000})
  assert.equal((await read(after)).conversationId,"recovered")
  assert.equal((await read(after)).revision,snapshot.revision+1)
  const restoredWriter=(await read(after)).writerId
  await after.reload()
  await after.waitForFunction(()=>document.querySelector("output")?.textContent==="saved",null,{timeout:5000})
  assert.equal((await read(after)).revision,snapshot.revision+2)
  assert.equal((await read(after)).writerId,restoredWriter)
})

test("the first document after upgrading saves and the following restart advances the record", async t => {
  const {context,owner,mount}=await profile(t)
  const prior = await read(owner)
  const legacy = { ...prior, revision: 41, writerId: "window_0847ec7e-7dc5-48a5-baaa-affe6d198913" }
  await owner.evaluate(snapshot => {
    localStorage.removeItem("codevalanche-studio:confirmed-writer:v1")
    localStorage.setItem("snapshot", JSON.stringify(snapshot))
    window.addEventListener("pagehide",e=>e.stopImmediatePropagation(),true)
  }, legacy)
  await owner.close({runBeforeUnload:false})
  const first=await mount("first",await context.newPage())
  await first.waitForFunction(()=>["saved","conflict"].includes(document.querySelector("output")?.textContent??""),null,{timeout:5000})
  assert.equal(await first.locator("output").textContent(),"saved")
  assert.equal(await first.locator("button").count(),0)
  const saved=await read(first)
  assert.notEqual(saved.writerId,legacy.writerId)
  assert.equal(saved.conversationId,"first")
  assert.equal(saved.revision,42)
  assert.equal(await first.evaluate(()=>localStorage.getItem("codevalanche-studio:confirmed-writer:v1")),saved.writerId)
  await first.close()
  const next=await mount("next",await context.newPage())
  await next.waitForFunction(()=>document.querySelector("output")?.textContent==="saved",null,{timeout:5000})
  assert.equal((await read(next)).revision,43)
  assert.equal((await read(next)).conversationId,"next")
})

test("a missing marker from a current writer in a different partition is not a legacy record", async t => {
  const {context,owner,mount}=await profile(t)
  const saved = await read(owner)
  const other=await context.browser()!.newContext({offline:true,serviceWorkers:"block"})
  const page=await other.newPage()
  await page.addInitScript(snapshot => localStorage.setItem("snapshot",JSON.stringify(snapshot)),saved)
  await mount("copy",page)
  await page.waitForFunction(()=>["saved","conflict"].includes(document.querySelector("output")?.textContent??""),null,{timeout:5000})
  assert.equal(await page.locator("output").textContent(),"conflict")
  assert.deepEqual(await read(page),saved)
  assert.deepEqual(await read(owner),saved)
  await other.close()
})

test("a page reloaded in the same run keeps its record without the marker",async t=>{
  const {owner}=await profile(t)
  const before=await read(owner)
  await owner.evaluate(()=>localStorage.removeItem("codevalanche-studio:confirmed-writer:v1"))
  await owner.reload()
  await owner.waitForFunction(()=>["saved","conflict"].includes(document.querySelector("output")?.textContent??""),null,{timeout:5000})
  assert.equal(await owner.locator("output").textContent(),"saved")
  const after=await read(owner)
  assert.deepEqual([after.writerId,after.revision],[before.writerId,before.revision+1])
})
