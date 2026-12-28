import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const entry = `
  import React, {StrictMode, useContext, useLayoutEffect} from "react"
  import {createRoot} from "react-dom/client"
  import {flushSync} from "react-dom"
  import {SentMessageEditProvider} from "@/app/studio/_components/containers/SentMessageEditProvider"
  import {SentEditContext} from "@/app/studio/_components/SentMessageEditor"
  import {armSentEdit} from "@/app/studio/_components/containers/sentEditDelivery"
  import {undoSentEditTurns} from "@/app/studio/_components/containers/sentMessageEdit"

  const choice = {driverId:"codex",harnessId:"codex",connectionId:"fixture",modelId:"fixture"}
  const seed = {id:"same-draft",body:"edited",attachments:[],modelChoice:choice}
  const base = {selectedWorkspace:{id:"w"},conversationId:"branch"}
  let attempts = 0, mounts = 0, services
  const ports = {
    session:{modelAuthorityIdentity:"sample",isActiveConversationChatStateCurrent:true,chatInputRef:{current:null},
      chat:{agentPrompt:seed.body,pendingChatAttachments:[]}},
    access:{selectedRunModelChoice:choice,hasCurrentModelAuthority:()=>true,resolvedModelSelection:{runnable:true},
      captureCurrentModelAuthorityTicket:()=>({}),nativePermissionAdmission:{wait:async()=>{attempts++;return "denied"}}},
    draft:{composerDraftRef:{current:seed}},
    run:{agentChatRunActivity:{isRunning:false}},
  }
  const root = createRoot(document.getElementById("root"))
  function Observer() {
    const value = useContext(SentEditContext)
    useLayoutEffect(()=>{ services = value; mounts++ }, [value])
    return null
  }
  const open = (ready, entries = []) => flushSync(()=>root.render(
    <StrictMode><SentMessageEditProvider {...ports} input={{...base,setError:()=>{},conversation:{entries},readOnlyReason:ready?null:"loading"}}>
      <Observer/>
    </SentMessageEditProvider></StrictMode>))
  const close = () => flushSync(()=>root.render(null))
  window.visit = async (reopen) => {
    close()
    attempts = mounts = 0
    armSentEdit({...ports,input:{...base,conversationId:"source"}},"branch",seed,[],()=>open(false))
    const replays = mounts
    if (reopen) close()
    open(true)
    await Promise.resolve()
    return {attempts,replays}
  }
  window.review = async runs => {
    const entries = runs.map(runId=>({id:"message:desktop-run-user:"+runId,origin:{taskId:"branch"},kind:"user",relatedId:runId,changedPaths:[]}))
    open(true,entries)
    const turns = await services.changes(services.cuts.get(entries[0].id),new AbortController().signal)
    const writes = []
    const kept = await undoSentEditTurns(true,turns,()=>true,async id=>{ writes.push(id); return {ok:true} })
    return {writes,kept,offered:turns.length>0}
  }
  window.__ready = true
`

test("a sent edit belongs to one visit and undo respects gaps in the history", async t => {
  const script = await buildCodevalancheChromiumBundle({
    entry,
    stubsByModule:{
      "app/studio/_components/containers/agentChatContainerHelpers":"module.exports = {}",
      "lib/localization/codevalancheStudioLocalization":"exports.translateCodevalancheStudio = key => key",
    },
  })
  // Exercise the real development replay and verify it occurred.
  const {page,errors} = await openCodevalancheChromiumBundle(t,script.replace('NODE_ENV: "production"','NODE_ENV: "development"'))
  await page.route("**/agent-turns?*",async route=>{
    const id = new URL(route.request().url()).searchParams.get("runId")
    const counts = {created:0,modified:0,deleted:0,renamed:0}
    const summary = id === "absent" ? null
      : id === "unavailable" ? {status:"unavailable",counts}
      : id === "partial" ? {status:"undone",partial:true,counts:{...counts,modified:1}}
      : {status:"complete",counts:{...counts,modified:id==="quiet"?0:1}}
    await route.fulfill({json:{ok:true,summary,needsRestore:false}})
  })
  await t.test("StrictMode replay allows one attempt but closing and reopening cancels it", async ()=>{
    const visit = (reopen:boolean)=>page.evaluate(value=>Reflect.get(window,"visit")(value),reopen)
    assert.deepEqual(await visit(false),{attempts:1,replays:2})
    assert.deepEqual(await visit(true),{attempts:0,replays:2})
  })
  const review = (runs:string[])=>page.evaluate(value=>Reflect.get(window,"review")(value),runs)
  for (const gap of ["absent","unavailable","partial"]) await t.test("do not undo past "+gap,async()=>{
    const result = await review(["old",gap,"new"])
    assert.deepEqual(result.writes,["new"])
    assert.ok(result.kept.length)
  })
  await t.test("several missing journals before the oldest change prevent any file write",async()=>{
    const result = await review(["old","absent","unavailable"])
    assert.deepEqual(result.writes,[])
    assert.ok(result.kept.length)
  })
  await t.test("no changes means no offer, confirmed quiet turns allow earlier safe undo",async()=>{
    assert.equal((await review(["absent","quiet"])).offered,false)
    assert.deepEqual((await review(["old","quiet","new"])).writes,["new","old"])
  })
  assert.deepEqual(errors,[])
})
