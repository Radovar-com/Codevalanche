import test from "node:test"
import assert from "node:assert/strict"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("task sends respect permission, queued work and the exact newly created conversation and checkout", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule:{
      "lib/localization/codevalancheSettingsLocalization":"exports.translateCodevalancheSettings=k=>k",
      "lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/codevalancheAgentRunStepsStore":`
        exports.useCodevalancheAgentRunSteps = runId => ({snapshot:runId&&{runId,settled:true,steps:[{id:"s",kind:"tool",toolName:"codevalanche_suggest_task",label:"codevalanche_suggest_task",status:"done",output:{lines:[JSON.stringify({ok:true,title:"Search tests",sentence:"Cover offline mode."})],omittedLineCount:0}}]}})
      `,
      "app/studio/_components/useCodevalancheRunningWork":`
        exports.useCodevalancheRunningWork=()=>({loaded:true,items:window.live?[window.live]:[]})
      `,
      "lib/agent/codevalancheAgentProtocolClient":`
        exports.lookupCodevalancheAgentSendReceipt=async scope=>{window.receipt=scope;return {runId:"actual",phase:"claimed"}}
        exports.getCodevalancheAgentRunHistory=async()=>({ok:true,runs:[
          {runId:"later",workspaceId:"project",conversationId:"next",status:"failed"},
          {runId:"actual",workspaceId:"project",conversationId:"other",status:"failed"},
          {runId:"actual",workspaceId:"project",conversationId:"next",status:window.outcome||"finished"}
        ]})
      `,
      "lib/client-runtime/codevalancheRouteRequest":`
        exports.codevalancheRouteFetch=async(path,init)=>{
          window.createBody=JSON.parse(init.body)
          window.created.push("project")
          return {ok:!window.deny,json:async()=>({conversation:{id:"next"}})}
        }
      `,
      "app/studio/_components/codevalancheStudioSidebarCardData":`exports.getCodevalancheStudioWorkspaceBranches=()=>({read:async()=>window.branches})`,
      "app/studio/_components/containers/agentChatContainerHelpers":"exports.buildStudioConversationHref=(workspace,id)=>workspace+'/'+id",
      "app/studio/_components/containers/agentChatNativeDefaultSelection":`
        exports.buildAgentChatRunChoiceSelection=(modelChoice,modelId)=>({modelChoice,modelId})
        exports.isAgentChatSelectedRunChoiceAvailable=()=>true
      `,
      "app/studio/_components/containers/studioChatAttachmentModel":"exports.buildStudioChatAttachmentBatchId=()=>'batch'",
      "app/studio/_components/containers/studioComposerDraftStorage":`
        exports.buildStudioChatPromptDraftId=()=>'prompt'
        exports.writeStoredComposerRunDraftState=(subject,workspace,id,seed)=>{ window.saved={workspace,id,seed} }
        exports.readStoredComposerRunDraftState=()=>({kind:'resolved',draft:window.saved.seed})
      `,
      "app/studio/_components/containers/studioComposerRunDraftModel":"exports.buildStudioChatComposerRunDraft=input=>({...input,id:'seed'})",
      "app/studio/_components/containers/agentChatSubmitDraftPlan":`
        exports.buildAgentChatSubmitDraftPlan=input=>({kind:"ready",draft:{id:"admit",conversationId:input.conversationId,body:input.chat.agentPrompt,executionContext:input.executionContext,nativePermission:input.nativePermission,attachments:input.chat.pendingChatAttachments}})
      `,
      "app/studio/_components/codevalancheStudioComposerSubmitGate":"exports.hasCurrentCodevalancheStudioNativePermission=({permission})=>Boolean(permission)",
    },
    entry:`
      import {createRoot} from "react-dom/client"
      import {useContext,StrictMode} from "react"
      import {SuggestedTasks,SuggestedTaskContext,useSuggestedTaskChat} from "@/app/studio/_components/CodevalancheSuggestedTasks"
      import {SuggestedTaskProvider} from "@/app/studio/_components/containers/SuggestedTaskProvider"
      window.sent=[]; window.created=[]; window.queued=[]
      window.branches={current:"main",worktrees:[{path:"/project",branch:"main",headOid:"abc"}],branches:[]}
      function Child(){
        const service=useContext(SuggestedTaskContext)
        const task={id:"a",title:"Cover parser",sentence:"Test parser.ts with empty input."}
        const suggested=typeof useSuggestedTaskChat==="function" && useSuggestedTaskChat()
        return <><output>{String(suggested)}</output><SuggestedTasks runId="result"/>{["here","new"].map(where=><button key={where} onClick={async()=>{window.result=await service.start(task,where,{submitting(){},link(){},refused(){},sent(){},startedHere(){},observe(){}})}}>{where}</button>)}</>
      }
      const root=createRoot(document.getElementById("root"))
      window.draw=(conversationId,running,permission,edited=false,account="account")=>{
        if (!conversationId) { root.render(null);return }
        const local=conversationId==="next" ? structuredClone(window.saved.seed) : null
        // The persisted execution context schema returns the paths first.
        if (local?.executionContext) local.executionContext={additionalFolderPaths:[],environment:local.executionContext.environment}
        const model={modelId:"m",connectionId:"c",harnessId:"codex",driverId:"codex"}
        const chat={chatModelsStatus:permission==="loading"?"loading":"ready",agentPrompt:edited?"user words":local?.body??"",selectedChatModelId:"codex:m",selectedChatModelChoice:model,
          chatModelOptions:[],queuedPrompts:[],pendingChatAttachments:[],composerReferences:[]}
        const state={
          input:{conversationId,selectedWorkspace:{id:"project",gitInitialized:true,rootDir:"/project"},setError:()=>{}},
          session:{chat,failedSendRetryMarkersRef:{current:{peek:()=>window.failedKey}},activeConversationKey:conversationId,modelAuthorityIdentity:account,isActiveConversationChatStateCurrent:true,
            chatInputRef:{current:{value:chat.agentPrompt}},isSubmittingRef:{current:new Map()},router:{push:url=>window.navigated=url}},
          access:{selectedRunModelChoice:model,selectedChatModelIntelligence:null,hasCurrentModelAuthority:()=>true,resolvedModelSelection:{runnable:true},
            captureCurrentModelAuthorityTicket:()=>({}),isModelAuthorityTicketCurrent:()=>true,readNativePermissionForSubmit:()=>permission,
            nativePermissionAdmission:{wait:async()=>"admitted"},permissionDiscovery:{isPolicyCurrent:()=>true}},
          run:{readWorkingRun:()=>({isRunning:running}),agentChatRunActivity:{isRunning:running},readPendingHandoffRunId:()=>null},
          draft:{composerDraftRef:{current:local},getActiveComposerDraftWorkspaceRevision:()=>"rev"},
          delivery:{submitDraftAfterPermission:async({draft})=>{window.sent.push(draft);return !window.refused},queueFollowUpPrompt:async(...a)=>{window.queued.push(a);return "accepted"}}}
        root.render(<StrictMode><SuggestedTaskProvider {...state}><Child/></SuggestedTaskProvider></StrictMode>)
      }
      window.draw("from",false,null)
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script)
  page.setDefaultTimeout(3000)
  async function draw(args:unknown[]) {
    await page.evaluate(async a=>{ (window as any).draw(...a);await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))) },args)
  }
  async function send(where:string) {
    await page.evaluate(()=>{(window as any).result=null})
    await page.getByText(where,{exact:true}).click()
    await page.waitForFunction(()=>typeof (window as any).result==="boolean")
    return page.evaluate(()=>(window as any).result)
  }
  assert.equal(await send("here"),false)
  await draw(["from",false,"permissionA"])
  assert.equal(await send("here"),true)
  await draw(["from",true,"permissionA"])
  assert.equal(await send("here"),true)
  assert.equal(await send("new"),true)
  const opened = await page.evaluate(()=>{const w=window as any;return [w.created,w.navigated,w.sent.length,w.queued.length,w.saved.seed.executionContext]})
  assert.deepEqual(opened.slice(0,4),[["project"],"project/next",1,1])
  assert.equal(opened[4].environment.kind,"new-worktree")
  await draw(["next",false,"permissionB"])
  await draw(["next",false,"permissionB"])
  const sent = await page.evaluate(()=>(window as any).sent)
  assert.equal(sent.length,2)
  assert.equal(sent[1].conversationId,"next")
  assert.equal(sent[1].nativePermission,"permissionB")
  assert.equal(sent[1].body,"Cover parser\nTest parser.ts with empty input.")
  assert.deepEqual(sent[1].executionContext,opened[4])
  assert.deepEqual(sent[1].attachments,[])
  await draw(["from",false,"permissionA"])
  assert.equal(await send("new"),true)
  await draw(["next",false,"permissionB",true])
  await draw(["next",false,"permissionB"])
  assert.equal(await page.evaluate(()=>(window as any).sent.length),2)
  await draw(["from",true,"permissionA"])
  await page.evaluate(()=>{ (window as any).branches={current:null,branches:[],worktrees:[{path:"/project",headOid:null}]} })
  assert.equal(await send("new"),true)
  assert.equal(await page.evaluate(()=>(window as any).saved.seed.executionContext),undefined)
  await draw(["next",false,"loading"])
  await draw([null])
  await draw(["next",false,"permissionB"])
  assert.equal(await page.evaluate(()=>(window as any).sent.length),2,"a later visit cannot reuse a click from before unmount")
  assert.equal(await page.evaluate(()=>(window as any).createBody?.title),"Cover parser")
  await draw(["from",false,"permissionA"])
  const start=page.getByTestId("suggested-task-start")
  await page.evaluate(()=>{(window as any).deny=true})
  await start.click()
  await page.getByTestId("suggested-task-retry").waitFor()
  await page.evaluate(()=>{(window as any).deny=false})
  await page.getByTestId("suggested-task-retry").evaluate((b:HTMLElement)=>{b.click(); b.click()})
  await page.waitForFunction(()=>(window as any).created.length>=5)
  assert.equal(await page.evaluate(()=>(window as any).created.length),5)
  await draw(["next",false,"permissionB",false,"wrong"])
  assert.equal(await page.locator("output").textContent(),"false")
  await draw(["from",false,"permissionA"])
  await page.getByTestId("suggested-task-retry").click()
  await page.evaluate(()=>{(window as any).refused=true})
  await draw(["next",false,"permissionB"])
  await draw(["from",false,"permissionA"])
  await page.getByTestId("suggested-task-retry").click()
  await page.evaluate(()=>{(window as any).refused=false})
  await draw(["next",false,"permissionB"])
  assert.equal(await page.locator("output").textContent(),"true")
  assert.equal(await page.evaluate(()=>(window as any).sent.length),4)
  // Admission in the renderer is earlier than the engine. A later explicit
  // refusal belongs to this task only when the failed draft ID matches.
  await page.evaluate(()=>{(window as any).failedKey="admit"})
  await draw(["next",false,"permissionB"])
  await page.evaluate(()=>{(window as any).failedKey=null})
  await draw(["from",false,"permissionA"])
  await page.getByTestId("suggested-task-retry").click()
  await draw(["next",false,"permissionB"])
  assert.equal(await page.evaluate(()=>(window as any).sent.length),5)
  await page.evaluate(()=>{(window as any).live={workspaceId:"project",conversationId:"next",runId:"actual",status:"running",liveness:"live",elapsedMs:61000}})
  await draw(["from",false,"permissionA"])
  const status=page.getByTestId("suggested-task").getByRole("status")
  await page.getByText(/Working/).waitFor()
  assert.equal(await page.evaluate(()=>(window as any).receipt.admissionKey),"admit")
  await page.evaluate(()=>{(window as any).live.needsAttention="question"})
  await draw(["from",false,"permissionA"])
  assert.match(await status.innerText(),/Waiting for you/)
  await page.reload()
  await page.getByText("Done",{exact:true}).waitFor()
  await page.getByTestId("suggested-task-open").click()
  assert.equal(await page.evaluate(()=>(window as any).navigated),"project/next")
  assert.deepEqual(await page.evaluate(()=>(window as any).sent),[])
  await draw(["from",false,"permissionA",false,"another"])
  await start.waitFor()
  await start.click()
  await draw(["next",false,"permissionB",false,"another"])
  await page.evaluate(()=>{(window as any).outcome="failed"})
  await draw(["from",false,"permissionA",false,"another"])
  await page.getByText("Failed",{exact:true}).waitFor()
  assert.equal(await page.getByTestId("suggested-task-open").count(),1)
  await draw(["from",false,"permissionA"])
  await page.getByText("Done",{exact:true}).waitFor()
  assert.deepEqual(errors,[])
})
