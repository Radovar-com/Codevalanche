import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("mounted side-chat recovery repairs removed Opus before Send and fences loading, explicit picks, profile and navigation", async t=>{
  const script=await buildCodevalancheChromiumBundle({stubsByModule:{
    "lib/localization/codevalancheStudioLocalization":"exports.translateCodevalancheStudio=(key,values)=>key;exports.createCodevalancheStudioMessage=key=>({key});",
  },entry:`import React from'react';import{createRoot}from'react-dom/client';import{Button}from'@/components/ui/button';
    import{useAgentChatSideChatModelRecovery}from'@/app/studio/_components/containers/useAgentChatSideChatModelRecovery';
    import{resolveCodevalancheStudioModelSelection}from'@/app/studio/_components/codevalancheStudioResolvedModelSelection';
    import{canSubmitCodevalancheStudioComposerPrompt}from'@/app/studio/_components/codevalancheStudioComposerSubmitGate';
    const root=createRoot(document.getElementById('root')),choice=(modelId,connectionId='account-a')=>({connectionId,driverId:'anthropic-cli',harnessId:'claude-code',modelId});
    const row=(modelId,connectionId='account-a')=>({id:'anthropic-cli:'+modelId,label:modelId,provider:'anthropic-cli',providerStatus:'ready',modelChoice:choice(modelId,connectionId),harnessAvailability:[{harnessId:'claude-code',executable:true,reason:null}]});
    window.__sonnet=row('claude-sonnet-5-5');window.__haiku=row('claude-haiku-5-5');window.__foreign=row('claude-haiku-6','account-b');
    window.__state={enabled:true,isCurrent:true,readOnly:false,status:'loading',workspaceId:'workspace',conversationKey:'workspace:side',authorityIdentity:'profile-a',selectedModelId:'anthropic-cli:claude-opus-5-5',selectedModelChoice:choice('claude-opus-5-5'),options:[window.__haiku,window.__sonnet],parent:{workspaceId:'workspace',conversationId:'main',authorityIdentity:'profile-a',isCurrent:true,modelId:window.__sonnet.id,modelChoice:window.__sonnet.modelChoice}};
    window.__picks=[];window.__sent=[];window.__announcements=[];window.__version=0;
    function App(){const[state,setState]=React.useState(window.__state);window.__change=patch=>{window.__state={...window.__state,...patch};setState(window.__state)};
      useAgentChatSideChatModelRecovery({...state,source:state.enabled?{parent:state.parent}:undefined,connections:[],
        select:option=>{window.__picks.push(option.modelChoice);window.__state={...window.__state,selectedModelId:option.id,selectedModelChoice:option.modelChoice};setState(window.__state);return true},announce:notice=>window.__announcements.push(notice)});
      const resolution=resolveCodevalancheStudioModelSelection({requestedModelId:state.selectedModelId,options:state.options});
      const allowed=canSubmitCodevalancheStudioComposerPrompt({promptText:'what file did you create?',readOnlyReason:null,hasWorkspace:true,hasRunnableModel:resolution.runnable,nativePermissionReady:true,isSubmittingPrompt:false,isRunningAgent:false,hasUploadingAttachments:false,hasReadyAttachment:false,blockingNotice:null});
      return <><output data-testid='selection'>{state.selectedModelId}</output><Button onClick={()=>window.__sent.push(state.selectedModelChoice)} disabled={!allowed}>Send</Button></>}
    root.render(<App/>);window.__ready=true;`})
  const {page,errors}=await openCodevalancheChromiumBundle(t,script)
  t.after(()=>assert.deepEqual(errors,[]))
  const selection=page.getByTestId("selection"),send=page.getByRole("button",{name:"Send",exact:true})
  await selection.waitFor()
  assert.equal(await page.evaluate(()=>(window as any).__picks.length),0,"loading catalog cannot replace a model")
  // A local draft can outlive its catalog row. Neither the parent nor a stale
  // saved cloud preference is permission to move that draft online.
  for (const stale of [false, true]) {
    await page.evaluate(stale => {
      const w = window as any
      w.__change({status:"live",selectedModelId:"creator-local:fixture:7b",
        selectedModelChoice: stale ? w.__sonnet.modelChoice : null})
    }, stale)
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await selection.textContent(), "creator-local:fixture:7b")
    assert.equal(await send.isEnabled(), false)
    assert.equal(await page.evaluate(() => (window as any).__picks.length), 0)
  }
  await page.evaluate(() => {
    const w=window as any
    w.__change({selectedModelId:"anthropic-cli:claude-opus-5-5",selectedModelChoice:{...w.__sonnet.modelChoice,modelId:"claude-opus-5-5"}})
  })

  await selection.filter({hasText:"claude-sonnet-5-5"}).waitFor()
  assert.equal(await send.isEnabled(),true)
  await send.click()
  assert.equal(await page.evaluate(()=>(window as any).__sent[0].connectionId),"account-a")
  assert.equal(await page.evaluate(()=>(window as any).__announcements.length),1)
  await page.evaluate(()=>{const w=window as any;w.__change({selectedModelId:w.__foreign.id,selectedModelChoice:w.__foreign.modelChoice,options:[w.__foreign,w.__sonnet]})})
  assert.equal(await send.isEnabled(),true)
  assert.equal(await page.evaluate(()=>(window as any).__picks.length),1,"a valid deliberate side-chat choice is preserved")
  for(const patch of [{status:"fallback"},{isCurrent:false},{readOnly:true},{enabled:false},{authorityIdentity:"profile-b"},{workspaceId:"another-workspace"}]){
    await page.evaluate(patch=>{const w=window as any;w.__change({status:'live',isCurrent:true,readOnly:false,enabled:true,workspaceId:'workspace',authorityIdentity:'profile-a',selectedModelId:'anthropic-cli:claude-opus-5-5',selectedModelChoice:{connectionId:'account-a',driverId:'anthropic-cli',modelId:'claude-opus-5-5',harnessId:'claude-code'},options:[w.__haiku,w.__sonnet],...patch})},patch)
    await page.waitForTimeout(30)
    assert.equal(await page.evaluate(()=>(window as any).__picks.length),1,"stale/read-only/unavailable inputs cannot substitute")
  }
  await page.evaluate(()=>{const w=window as any;w.__change({workspaceId:'workspace',authorityIdentity:'profile-a',isCurrent:true,status:'live',options:[w.__foreign],parent:{...w.__state.parent,modelId:'anthropic-cli:missing'}})})
  await page.waitForTimeout(30)
  assert.equal(await page.evaluate(()=>(window as any).__picks.length),1,"another connection cannot become the fallback")
  await page.evaluate(()=>{const w=window as any;w.__change({conversationKey:'workspace:other-side',options:[w.__haiku,w.__sonnet]})})
  await selection.filter({hasText:"claude-haiku-5-5"}).waitFor()
  assert.equal(await send.isEnabled(),true)
  assert.equal(await page.evaluate(()=>(window as any).__picks.at(-1).connectionId),"account-a")
  // Back in the same project, only an explicit change may cross providers.
  const local = {
    id:"creator-local:fixture:7b", label:"Fixture", provider:"creator-local", providerStatus:"ready",
    modelChoice:{connectionId:"fixture-local", driverId:"creator-local", modelId:"fixture:7b", harnessId:"codex"},
    harnessAvailability:[{harnessId:"codex", executable:true, reason:null}],
  }
  for (const useLocal of [true, false, true]) {
    const expected = await page.evaluate(({local, useLocal}) => {
      const w = window as any
      const next = useLocal ? local : w.__sonnet
      w.__change({ options:[local, w.__sonnet], selectedModelId:next.id, selectedModelChoice:next.modelChoice })
      return next.id
    }, {local, useLocal})
    await selection.filter({hasText:expected}).waitFor({ timeout: 5000 })
    await send.click({timeout:3000})
  }
  assert.deepEqual(await page.evaluate(() => (window as any).__sent.slice(-3).map((c:any) => c.driverId)),
    ["creator-local","anthropic-cli","creator-local"])
})

test("the real side-chat panel forwards its current parent selection instead of the copied Opus report", async t=>{
  const script=await buildCodevalancheChromiumBundle({stubsByModule:{
    "lib/localization/codevalancheStudioLocalization":"exports.translateCodevalancheStudio=key=>key;",
    "app/studio/_components/CodevalancheAppIconBadge":"exports.useAppIconBadgeCurrentConversation=()=>{};",
    "app/studio/_components/containers/AgentChatContainer":"const R=require('react');exports.AgentChatContainer=input=>{window.__forwarded=input.sideChatModelSource;window.__reportModel=input.conversation.modelId;return R.createElement('output',{'data-testid':'forwarded-model'},input.sideChatModelSource?.parent?.modelId??'none')};",
  },entry:`import React from'react';import{createRoot}from'react-dom/client';import{CodevalancheStudioSideChatPanel}from'@/app/studio/_components/CodevalancheStudioSideChatPanel';
    function App(){const[parent,setParent]=React.useState({workspaceId:'workspace',conversationId:'main',authorityIdentity:'profile-a',isCurrent:true,modelId:'anthropic-cli:claude-sonnet-5-5',modelChoice:{connectionId:'account-a',driverId:'anthropic-cli',harnessId:'claude-code',modelId:'claude-sonnet-5-5'}});window.__otherParent=()=>setParent(value=>({...value,conversationId:'other-main'}));
      return <CodevalancheStudioSideChatPanel composerDraftStorageSubject={{tenantId:'fixture',userId:'fixture'}} controller={{conversationId:'side',error:null,records:{},report:{modelId:'anthropic-cli:claude-opus-5-5',entries:[]},agentLoopHistory:[],refresh:()=>{}}} workspaces={[]} selectedWorkspace={{id:'workspace'}} previewSession={null} workspaceModelPreference={null} intakeReport={null} latestWorkspaceSnapshotId={null} setError={()=>{}} conversations={[{id:'side',title:'Side',sideChat:true,forkedFromConversationId:'main'},{id:'main',title:'Main'}]} parentModelSelection={parent}/>}
    createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;`})
  const {page,errors}=await openCodevalancheChromiumBundle(t,script)
  t.after(()=>assert.deepEqual(errors,[]))
  await page.getByTestId("forwarded-model").filter({hasText:"claude-sonnet-5-5"}).waitFor()
  assert.equal(await page.evaluate(()=>(window as any).__reportModel),"anthropic-cli:claude-opus-5-5","copy metadata is not overwritten to disguise the repair")
  await page.evaluate(()=>(window as any).__otherParent())
  await page.getByTestId("forwarded-model").filter({hasText:"none"}).waitFor()
})

test("owner 8 Nov: a side chat with no model of its own takes the parent's silently, never 'is no longer offered'", async t=>{
  const script=await buildCodevalancheChromiumBundle({stubsByModule:{
    "lib/localization/codevalancheStudioLocalization":"exports.translateCodevalancheStudio=(key,values)=>key+'|'+JSON.stringify(values??{});exports.createCodevalancheStudioMessage=key=>({key});",
  },entry:`import React from'react';import{createRoot}from'react-dom/client';
    import{useAgentChatSideChatModelRecovery}from'@/app/studio/_components/containers/useAgentChatSideChatModelRecovery';
    const choice=(modelId)=>({connectionId:'account-a',driverId:'anthropic-cli',harnessId:'claude-code',modelId});
    const row=(modelId)=>({id:'anthropic-cli:'+modelId,label:modelId,provider:'anthropic-cli',providerStatus:'ready',modelChoice:choice(modelId),harnessAvailability:[{harnessId:'claude-code',executable:true,reason:null}]});
    const sonnet=row('claude-sonnet-5-5');window.__picks=[];window.__announcements=[];
    function App(){const[state,setState]=React.useState({selectedModelId:null,selectedModelChoice:null});
      useAgentChatSideChatModelRecovery({source:{parent:{workspaceId:'workspace',conversationId:'main',authorityIdentity:'profile-a',isCurrent:true,modelId:sonnet.id,modelChoice:sonnet.modelChoice}},
        workspaceId:'workspace',conversationKey:'workspace:worker',authorityIdentity:'profile-a',isCurrent:true,readOnly:false,status:'live',
        selectedModelId:state.selectedModelId,selectedModelChoice:state.selectedModelChoice,options:[sonnet],connections:[],
        select:option=>{window.__picks.push(option.id);setState({selectedModelId:option.id,selectedModelChoice:option.modelChoice});return true},
        announce:notice=>window.__announcements.push(notice.message)});
      return <output data-testid='selection'>{state.selectedModelId??'none'}</output>}
    createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;`})
  const {page,errors}=await openCodevalancheChromiumBundle(t,script)
  t.after(()=>assert.deepEqual(errors,[]))
  await page.getByTestId("selection").filter({hasText:"claude-sonnet-5-5"}).waitFor()
  await page.waitForTimeout(30)
  assert.deepEqual(await page.evaluate(()=>(window as any).__picks),["anthropic-cli:claude-sonnet-5-5"])
  assert.deepEqual(await page.evaluate(()=>(window as any).__announcements),[],"nothing was replaced, so nothing is announced")
})
