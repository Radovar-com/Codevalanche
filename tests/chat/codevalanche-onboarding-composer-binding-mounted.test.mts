import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test, { after } from "node:test"
import { chromium } from "@playwright/test"
import { onboardingBrowserBundle } from "../components/onboardingBrowserFixture.mts"
const local = { id: "creator-local:dense", label: "Dense", modelChoice: { driverId: "creator-local", modelId: "dense", connectionId: "local-A", harnessId: "codex" } }
const cloud = { id: "openai:cloud-default", label: "Cloud", modelChoice: { driverId: "openai", modelId: "cloud-default", connectionId: "cloud-B", harnessId: "codex" } }
let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null
after(async()=>{await browser?.close()})
for (const scenario of ["local", "cloud-default", "generation-changed", "loading", "unavailable"] as const) {
  test(`real composer automatic submission: ${scenario}`, async t => {
    browser ??= await chromium.launch({headless:true,args:["--disable-gpu"]})
    const context=await browser.newContext();t.after(()=>context.close());const page=await context.newPage()
    const requests:Array<{path:string;body:unknown}>=[],errors:string[]=[]
    page.on('pageerror',error=>errors.push(error.message))
    await context.route('**/*',route=>{
      const request=route.request(),url=new URL(request.url())
      if(url.origin!=='http://127.0.0.1:4612')throw Error('Unexpected external request '+url.origin)
      if(url.pathname==='/fixture')return route.fulfill({contentType:'text/html',body:'<div id="root"></div>'})
      if(request.method()==='POST'){requests.push({path:url.pathname,body:request.postDataJSON()});return route.fulfill({contentType:'application/json',body:'{"ok":true}'})}
      return route.fulfill({contentType:'application/json',body:'{"ok":false}'})
    })
    const bundle=await onboardingBrowserBundle(`
      import React from 'react';import{createRoot}from'react-dom/client';
      import{useCodevalancheStudioComposerSubmitActions}from'@/app/studio/_components/useCodevalancheStudioComposerSubmitActions';
      import{seedCodevalancheStudioFirstRunComposerDraft}from'@/app/studio/_components/codevalancheStudioFirstRunPromptSeed';
      import{readStoredComposerDraftState}from'@/app/studio/_components/containers/studioComposerDraftStorage';
      import{beginCodevalancheDesktopModelsAuthorityRead,publishCodevalancheDesktopModelsAuthorityRead}from'@/lib/desktop/codevalancheDesktopModelsAuthoritySnapshot';
      const local=${JSON.stringify(local)},cloud=${JSON.stringify(cloud)},subject={tenantId:'fixture',userId:'fixture'},prompt=' private task\\n';
      if(!sessionStorage.getItem('fixture-guide-intent')){seedCodevalancheStudioFirstRunComposerDraft({subject,workspaceId:'workspace',conversationId:'draft-new',prompt,sendOnOpen:true,modelBinding:{modelId:local.id,modelChoice:local.modelChoice,catalogGeneration:'world-before'}});sessionStorage.setItem('fixture-guide-intent','once');}
      publishCodevalancheDesktopModelsAuthorityRead({readSeq:beginCodevalancheDesktopModelsAuthorityRead(),answer:{models:[]},generation:${JSON.stringify(scenario==='generation-changed'?'world-after':'world-before')},fallbackReason:null,answerError:null});
      window.refusals=[];window.completed=0;
      function Harness(){
        const [enabled,setEnabled]=React.useState(${scenario==='loading'?'false':'true'}),[mount,setMount]=React.useState(0);window.enableSelection=()=>setEnabled(true);window.remount=()=>setMount(n=>n+1);
        return <Composer key={mount} enabled={enabled}/>;
      }
      function Composer({enabled}){
        const form=React.useRef(null),text=React.useRef(null),empty=React.useRef(null),owner=React.useRef({id:'fixture'});
        const selected=${scenario==='cloud-default'?'cloud':scenario==='unavailable'?'null':scenario==='loading'?'enabled?local:null':'local'};
        const body=readStoredComposerDraftState(subject,'workspace','draft-new','').body;
        const actions=useCodevalancheStudioComposerSubmitActions({input:{selectedWorkspace:{id:'workspace'},conversationId:'draft-new',selectedChatModel:selected,agentPrompt:body,chatInputRef:text,chatModelsStatus:enabled?'live':'loading',onChangeAgentPrompt:()=>{},onComposerValidationError:message=>window.refusals.push(message),onStopAgentRun:()=>{},onRunAgentLoop:event=>{event.preventDefault();void fetch('/run/'+(selected.modelChoice.driverId==='creator-local'?'local':'cloud'),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({modelId:selected.id,modelChoice:selected.modelChoice,prompt:body})}).then(()=>{window.completed++})}},composerKeymap:{},composerDensityScale:1,composerFormRef:form,fileInputRef:empty,folderInputRef:empty,voiceFinishRef:empty,voiceModeOwnerRef:owner,composerTriggerMenu:null,dismissComposerTriggerMenu:()=>{},focusComposerAt:()=>{},executeSlashCommand:()=>{},selectComposerWorkspace:()=>{},slashCommandOptions:[],slashCommandActiveIndex:0,slashCommandMenuOpen:false,slashCommandMenuRef:empty,setSlashCommandActiveIndex:()=>{},setSlashCommandTrigger:()=>{},isNewConversationDraft:true,isVoiceRecording:false,canSubmitPrompt:enabled&&!!selected,canQueuePrompt:false,canSubmitComposerPrompt:()=>enabled&&!!selected,composerReadOnlyReason:null,composerReferenceBlockingNotice:null,composerAttachmentAffordance:{disabledReason:null},hasUploadingAttachments:false,fastModeAvailability:{available:false,bindingKey:null},fastModeBindingKey:null,fastModeEnabled:false,handleAdoptFolder:()=>{},handleCreateContextWorkspace:()=>{},selectDraftConversationWorkspace:()=>{},pendingFolderPath:null,setPendingFolderPath:()=>{},composerExecutionContext:{kind:'workspace'},setEnvironmentSelection:()=>{},previewAttachment:()=>{},closeAttachmentPreview:()=>{},adjustAttachmentPreviewZoom:()=>{}});
        return <form ref={form} onSubmit={actions.handleComposerFormSubmit}><textarea ref={text} defaultValue={body}/><button type='submit'>Send</button></form>;
      }
      createRoot(document.getElementById('root')).render(<React.StrictMode><Harness/></React.StrictMode>);
    `,{
      './useCodevalancheStudioComposerEditorLayout':'exports.useCodevalancheStudioComposerEditorLayout=()=>{}',
      './useCodevalancheChatAttachmentPreview':'exports.useCodevalancheChatAttachmentPreviewLifecycle=()=>{}',
      './CodevalancheComposerVoiceRecorder':'exports.finishCodevalancheVoiceRecordingThenSubmit=()=>{throw Error("unexpected voice operation")}',
    })
    await page.goto('http://127.0.0.1:4612/fixture');await page.addScriptTag({content:bundle});await page.getByRole('textbox').waitFor()
    if(scenario==='loading'){
      await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>resolve())));assert.deepEqual(requests,[])
      assert.notEqual(await page.evaluate(()=>sessionStorage.getItem('codevalanche-studio:submit-after-adopt')),null)
      await page.evaluate(()=>(window as any).enableSelection())
    }
    if(scenario==='local'||scenario==='loading'){
      await page.waitForFunction(()=>(window as any).completed===1)
      await page.evaluate(()=>(window as any).remount());await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>resolve())))
      assert.equal(requests.length,1);assert.equal(requests[0].path,'/run/local');assert.equal((requests[0].body as any).modelId,'creator-local:dense')
      await page.reload();await page.addScriptTag({content:bundle});await page.getByRole('textbox').waitFor()
      await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))
      assert.equal(requests.length,1,'a browser reload cannot replay the consumed first-task intent')
    }else{
      await page.waitForFunction(()=>(window as any).refusals.length===1)
      assert.deepEqual(requests,[]);assert.equal(await page.getByRole('textbox').inputValue(),' private task'+String.fromCharCode(10))
      assert.match((await page.evaluate(()=>(window as any).refusals))[0],/Choose the model again/)
    }
    assert.deepEqual(errors,[])
  })
}
