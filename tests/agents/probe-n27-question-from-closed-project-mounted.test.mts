// N27: an agent of a project that is not open on the screen asks a question. The owner must get
// the system alert for it just as for the open project: the running work list, which the app
// reads for every project all the time, already says that this run waits for an answer.
// The desktop bridge is stood in for by a recorder; the running work feed by its answers.
import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { codevalancheTauriInternalsStub } from "../../desktop/src-tauri/tests/tauri_internals_stub.mjs"
import { readFileSync } from "node:fs"

const bridge = readFileSync(new URL("../../desktop/src-tauri/src/desktop-host-bridge.js", import.meta.url), "utf8")
  .replaceAll("__PLATFORM__", "windows").replaceAll("__RENDERER_DRAWS_CONTROLS__", "true")
  .replaceAll("__MOBILE_BRIDGE_AVAILABLE__", "false").replaceAll("__STRIP_HEIGHT__", "36")

/** The alerts after an agent of "asking" asks, while the owner has `open` on the screen. */
async function alertsWhileOpen(t: any, open: "asking" | "other") {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "components/ui/icons": CODEVALANCHE_ICON_STUB,
      "lib/codevalanche/session/codevalancheSessionStore": `
        exports.subscribeToCodevalancheSession=exports.subscribeToCodevalancheSessionScope=()=>()=>{}
        exports.getCodevalancheSessionSnapshot=()=>({authorized:true,sessionGeneration:1,session:{tenantId:'tenant',userId:'owner'}})`,
      "app/studio/_components/useCodevalancheRunningWork": `
        const React=require('react');let items=[];const readers=new Set();
        window.answerRunning=next=>{items=next;for(const read of [...readers])read(next)};
        exports.CODEVALANCHE_RUNNING_WORK_NOTICE_POLL_MS=15000;
        exports.readCurrentRunningWorkSnapshot=()=>({items,loaded:true,error:null});
        exports.refreshCodevalancheRunningWork=async()=>{};
        exports.subscribeCodevalancheRunningWorkAnswers=read=>{readers.add(read);return()=>readers.delete(read)};
        exports.subscribeCodevalancheRunningWork=read=>{const one=()=>read({items,loaded:true,error:null});readers.add(one);one();return()=>readers.delete(one)};
        exports.useCodevalancheRunningWork=()=>{const [shown,set]=React.useState(items);React.useEffect(()=>exports.subscribeCodevalancheRunningWorkAnswers(set),[]);return {items:shown,loaded:true,error:null,refresh:async()=>{}}};`,
      "app/studio/_components/useCodevalancheDesktopPowerActivity": "exports.useCodevalancheRunningWorkPowerClaims=()=>{}",
    },
    entry: `
      import React from "react";import {createRoot} from "react-dom/client";import {flushSync} from "react-dom"
      import {CodevalancheStudioRunningWorkNotice} from "@/app/studio/_components/CodevalancheStudioRunningWorkNotice"
      import {useCodevalancheStudioProjectsNotifications} from "@/app/studio/_components/useCodevalancheStudioProjectsNotifications"
      import {ensureStudioEngineProject} from "@/app/studio/_components/codevalancheStudioEngineState"
      const open=${JSON.stringify(open)}
      const overviewOf=(id,asked)=>({coordinatorConversationId:"lead-"+id,threads:[],ownerQuestions:[],tasks:[{assignmentId:"t-"+id,assignmentRevision:1,conversationId:"chat-"+id,title:"Work",activeAssignment:true,stale:false,state:"working",
        attentionItems:asked?[{itemId:"missions:a:r-"+id,conversationId:"chat-"+id,status:"unresolved",request:{kind:"question",runId:"r-"+id,requestId:"q-1"}}]:[]}]})
      window.fetch=async url=>{const id=/workspaces\\/([^/]+)/.exec(String(url))?.[1];
        return id&&String(url).includes("view=overview")?Response.json({ok:true,view:overviewOf(id,id==="asking"&&window.asked)}):Response.json({ok:true,settings:{}})}
      let display,start,update
      ensureStudioEngineProject({workspaceId:open,conversationId:"lead-"+open,scopeKey:"test"},(image,observe,change)=>{display=image;start=observe;update=change;return {stop(){}}})
      start()
      function Open({overview}){useCodevalancheStudioProjectsNotifications({workspaceId:open,workspaceName:open,coordinatorConversationId:"lead-"+open,overview});return null}
      const root=createRoot(document.getElementById("root"))
      window.show=asked=>{window.asked=asked;const overview=overviewOf(open,asked&&open==="asking")
        display.overview={phase:"ready",overview,library:null};update()
        flushSync(()=>root.render(<><CodevalancheStudioRunningWorkNotice/><Open overview={overview}/></>))
        window.answerRunning(["asking","other"].map(id=>({workspaceId:id,conversationId:"chat-"+id,runId:"r-"+id,origin:"studio",status:"running",liveness:"live",summary:"Work",activeChildCount:0,childCount:0,cancelRequested:false,
          needsAttention:asked&&id==="asking"?"question":null,attentionId:asked&&id==="asking"?"q-1":null})))}
      window.__ready=true`,
  })
  const setup = `
    window.calls=[];
    Object.assign(window,(${String(codevalancheTauriInternalsStub)})({invoke:async(command,{request})=>{window.calls.push({command,request});return {ok:true,delivered:false,deduplicated:false,muted:true,playSound:false,href:"/studio"}}}))
    ${bridge}
  `
  const { page } = await openCodevalancheChromiumBundle(t, setup + script, { origin: "https://desktop-alerts.test", fakeClock: true })
  await page.evaluate(() => { (window as any).show(false) })
  await page.clock.fastForward(1_000)
  assert.deepEqual(await page.evaluate(() => (window as any).calls), [], "control: nobody asked yet")
  await page.evaluate(() => { (window as any).show(true) })
  // Longer than one round of the running work list.
  for (let step = 0; step < 4; step++) { await page.clock.fastForward(10_000); await page.evaluate(() => (window as any).show(true)) }
  return page.evaluate(() => (window as any).calls.filter((call: any) => call.command === "notifications_publish").map((call: any) => [call.request.workspaceId, call.request.conversationId]))
}

test("control: a question from the project on the screen is alerted once", async t => {
  assert.deepEqual(await alertsWhileOpen(t, "asking"), [["asking", "chat-asking"]])
})

test("a question from a project that is not on the screen is alerted once too", async t => {
  assert.deepEqual(await alertsWhileOpen(t, "other"), [["asking", "chat-asking"]])
})
