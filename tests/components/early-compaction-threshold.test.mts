import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("one-shot compact uses exact token counts even when the displayed percentage rounds across a boundary", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {flushSync} from "react-dom"
      import {TooltipProvider} from "@/components/ui/tooltip"
      import {ContextWindowMeter} from "@/app/studio/_components/ContextWindowMeter"
      import {useCodevalancheStudioCompaction} from "@/app/studio/_components/useCodevalancheStudioCompaction"
      import {codevalancheHarnessCommandIdentity} from "@/lib/desktop/codevalancheDesktopHarnessCommandsClient"
      window.fetch=async url=>{
        if(new URL(String(url),location.href).pathname==="/api/codevalanche-desktop/settings")return Response.json({ok:true,settings:{}})
        throw Error("Unexpected request")
      }
      const request={workspaceRoot:"/fixture",driverId:"codex",harnessId:"codex",connectionId:"a".repeat(32)}
      const catalog={status:"ready",harnessId:"codex",identity:codevalancheHarnessCommandIdentity(request),
        provenance:{kind:"codex-pinned"},limitations:[],commands:[{name:"compact",delivery:{kind:"native"}}]}
      const editor={current:document.body.appendChild(document.createElement("textarea"))}
      window.sent=[]
      const entries=[{body:"Review"}]
      function Screen(){
        const [used,setUsed]=React.useState(84000)
        window.reading=value=>flushSync(()=>setUsed(value))
        const {compaction}=useCodevalancheStudioCompaction({input:{conversationId:"C",selectedChatModelId:"M",conversation:{entries},
          queuedPrompts:[],pendingAttachments:[],composerReferences:[],agentPrompt:"",chatInputRef:editor,
          onChangeAgentPrompt:()=>{},onRunAgentLoop:()=>{window.sent.push(editor.current.value);editor.current.value=""}},
          binding:"bound",currentBindingRef:{current:"bound"},request,requestCatalog:()=>{},
          catalog:{binding:"bound",catalog},ensureCatalog:async()=>catalog})
        return <ContextWindowMeter selectedModelId="M" selectedModelChoice={request} contextOccupancy={{
          kind:"retained_context",precision:"exact",source:"provider_reported",selectedModelId:"M",connectionId:request.connectionId,
          activeContextTokens:used,effectiveWindowTokens:150000,autoCompactThresholdTokens:100000}} compaction={compaction}/>
      }
      createRoot(document.getElementById("root")).render(<TooltipProvider><Screen/></TooltipProvider>)
      window.__ready=true
    `
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{fakeClock:true})
  page.setDefaultTimeout(4000)
  const meter=page.getByTestId("codevalanche-context-window-meter")
  const toggle=page.getByTestId("compact-once")
  const counts:number[]=[]
  for(const used of [84999,85000,99999,100000]){
    await page.evaluate(value=>(window as any).reading(value),used)
    await meter.click()
    if(await toggle.getAttribute("aria-pressed")!=="true")await toggle.click()
    await page.keyboard.press("Escape")
    await page.clock.fastForward(9000)
    counts.push(await page.evaluate(()=>(window as any).sent.length))
  }
  assert.deepEqual(errors,[])
  assert.deepEqual(counts,[0,1,2,2])
})
