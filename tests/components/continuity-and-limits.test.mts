import {chromium} from "@playwright/test"
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import {buildCodevalancheChromiumBundle,openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"

async function openScreen(t:TestContext, script:string, fakeClock=false) {
  const browser=await chromium.launch()
  t.after(()=>browser.close())
  const page=await browser.newPage()
  await page.route("**/api/codevalanche-desktop/settings",route=>route.fulfill({json:{ok:true,settings:{}}}))
  return openCodevalancheChromiumBundle(t,script,{page,fakeClock})
}

test("usage summary, cleanup totals and cancellation even when no alternative is configured", async t => {
  const script=await buildCodevalancheChromiumBundle({
    stubsByModule:{
      "lib/agent/codevalancheAgentSubscriptionQuotaContract":"exports.readCodevalancheAgentSubscriptionQuotaDetails=()=>({})",
    },
    entry:`
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {limitingWindow} from "@/app/studio/settings/_components/CodevalancheDesktopSettingsLimitsSection"
      import {removableSpace} from "@/app/studio/_components/project-settings/ProjectSettingsWorktrees"
      import {announceAlternateModelQuotaPause} from "@/app/studio/_components/containers/agentChatAlternateModelContinuation"
      import {useAlternateModelContinuation} from "@/app/studio/_components/containers/useAlternateModelContinuation"
      import {CodevalancheStudioContinueAlternateModelOffer as Offer} from "@/app/studio/_components/CodevalancheStudioContinueAlternateModelOffer"
      window.calls=[]
      window.fetch=async (input,init={})=>{
        const path=new URL(input,location.href).pathname
        if(path==="/api/codevalanche-desktop/settings") return Response.json({ok:true,settings:{}})
        if(path==="/api/codevalanche-desktop/agent/runs/paused/events" && init.method==="GET")
          return Response.json({ok:true,runId:"paused",state:{runId:"paused",workspace:{id:"project",conversationId:"chat"},
            status:"running",toolCalls:[{status:"resolved",output:{}}],pendingApprovalIds:[],
            permissionSnapshot:[],effectivePermissions:[],planProposals:[],evidence:[],claimWaivers:[],externalDiffDecisions:[],degradedEvents:[]}})
        if(path!=="/api/codevalanche-desktop/agent/runs/paused/cancel" || init.method!=="POST")
          throw Error("Unexpected request")
        const {id,...command}=JSON.parse(init.body)
        if(!id || new Headers(init.headers).get("x-codevalanche-command-id")!==id) throw Error("Missing command id")
        window.calls.push({runId:"paused",...command})
        return Response.json({requestId:id,ok:true,runId:"paused",state:{runId:"paused",status:"cancelled"},
          queuePause:{attempted:true,paused:true,error:null}})
      }
      const low={percentLeft:0,stale:false}
      window.proof=[limitingWindow({rows:[{percentLeft:52},low]}),limitingWindow({rows:[{percentLeft:80,stale:true},low]}),
        limitingWindow({rows:[{percentLeft:null}]}),removableSpace([{removable:true,bytes:52,partial:true},{bytes:61,removable:false},
          {bytes:10,removable:true,kept:"local"}])]
      function Screen(){
        const handle=useAlternateModelContinuation({workspaceId:"project",conversationId:"chat",selectedModelId:"M",authorityIdentity:"A",
          currentRunId:"paused",isCurrent:()=>true,options:[],limitFlags:{},submit:()=>{throw Error("unexpected send")}})
        React.useEffect(()=>{
          announceAlternateModelQuotaPause({runContext:{workspaceId:"project",conversationId:"chat"},runId:"paused",draft:{modelId:"M"},
            checkpoint:{status:"paused_quota",resetAt:"2030-01-02T03:04:05Z"}})
        },[])
        return <Offer {...handle} options={[]} selectedModelId="M"/>
      }
      createRoot(document.getElementById("root")).render(<Screen/>)
      window.__ready=true
    `
  })
  const {page,errors}=await openScreen(t,script)
  page.setDefaultTimeout(4500)
  assert.deepEqual(await page.evaluate("window.proof"),[{percentLeft:0,stale:false},null,null,{bytes:52,count:1,partial:true}])
  const cancel=page.getByTestId("cancel-auto-resume")
  await cancel.click()
  await page.getByTestId("studio-continue-alternate-model").waitFor({state:"detached"})
  assert.deepEqual(await page.evaluate("window.calls"),[{runId:"paused",reason:"user",autoCancelIfSafe:true}])
  assert.deepEqual(errors,[])
})

test("early compact is opt in, once, only between requests at the reported threshold and preserves typing",async t=>{
  const script=await buildCodevalancheChromiumBundle({
    stubsByModule:{
      "lib/desktop/codevalancheDesktopHarnessCommandsClient":`
        exports.isCodevalancheHarnessSlashText=()=>true
        exports.prepareCodevalancheDesktopHarnessCommandInvocation=async()=>({kind:"native",text:"/compact"})
      `
    },
    entry:`
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {TooltipProvider} from "@/components/ui/tooltip"
      import {ContextWindowMeter} from "@/app/studio/_components/ContextWindowMeter"
      import {useCodevalancheStudioCompaction} from "@/app/studio/_components/useCodevalancheStudioCompaction"
      const catalog={status:"ready",harnessId:"codex",provenance:{kind:"codex-pinned"},commands:[{name:"compact",delivery:{kind:"native"}}]}
      window.sent=[]
      const editor={current:document.createElement("textarea")}
      document.body.append(editor.current)
      const model={connectionId:"A"}
      const onRunAgentLoop=()=>{window.sent.push(editor.current.value);editor.current.value=""}
      function Screen(){
        const [progress,setProgress]=React.useState(840)
        window.progress=setProgress
        const {compaction}=useCodevalancheStudioCompaction({input:{isRunningAgent:false,conversationId:"X",selectedChatModelId:"M",conversation:{entries:[{}]},
          queuedPrompts:[],pendingAttachments:[],composerReferences:[],agentPrompt:"",chatInputRef:editor,onChangeAgentPrompt:()=>{},onRunAgentLoop},
          binding:"bound",currentBindingRef:{current:"bound"},request:{},requestCatalog:()=>{},catalog:{binding:"bound",catalog},ensureCatalog:async()=>catalog})
        return <ContextWindowMeter selectedModelId="M" selectedModelChoice={model} contextOccupancy={{
          kind:"retained_context",precision:"exact",source:"provider_reported",selectedModelId:"M",connectionId:"A",
          activeContextTokens:progress,effectiveWindowTokens:1200,autoCompactThresholdTokens:1000}} compaction={compaction}/>
      }
      createRoot(document.getElementById("root")).render(<TooltipProvider><Screen/></TooltipProvider>)
      window.__ready=true
    `
  })
  const {page,errors}=await openScreen(t,script,true)
  page.setDefaultTimeout(4500)
  const arm=async()=>{
    await page.getByTestId("codevalanche-context-window-meter").click()
    await page.getByTestId("compact-once").click()
    await page.keyboard.press("Escape")
  }
  await arm()
  await page.clock.fastForward(9000)
  assert.deepEqual(await page.evaluate("window.sent"),[])
  await page.evaluate("window.progress(880)")
  await page.waitForFunction(()=>document.querySelector('[data-testid="codevalanche-context-window-meter"]')?.getAttribute("aria-label")?.includes("880"))
  await page.locator("textarea").fill("draft")
  await page.clock.fastForward(9000)
  assert.equal(await page.locator("textarea").inputValue(),"draft")
  assert.deepEqual(await page.evaluate("window.sent"),[])
  await page.locator("textarea").fill("")
  await arm()
  await page.clock.fastForward(9200)
  await page.waitForFunction("window.sent.length === 1",null,{timeout:3500})
  await page.clock.fastForward(9000)
  assert.deepEqual(await page.evaluate("window.sent"),["/compact"])
  assert.deepEqual(errors,[])
})
