import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const entry=`
  import React from 'react';import {createRoot} from 'react-dom/client';import {flushSync} from 'react-dom';
  import {useStudioComposerDraft} from '@/app/studio/_components/containers/useStudioComposerDraft';
  import {createAgentChatSteerUiRuntime} from '@/app/studio/_components/containers/agentChatSteerUiRuntime';
  import {clearAgentChatSubmittedComposerDraft} from '@/app/studio/_components/containers/agentChatSubmittedDraftRestore';
  const w=window;let handle,box='',scope={tenantId:'tenant',userId:'owner',workspaceId:'workspace',conversationId:'conversation'},runtime;
  const root=createRoot(document.getElementById('root'));let mount=0;
  w.requests=[];w.pending=[];w.notices=0;
  function Probe(){handle=useStudioComposerDraft({storageSubject:scope,workspaceId:scope.workspaceId,conversationId:scope.conversationId,
    selectedWorkspace:{id:scope.workspaceId,updatedAt:'2026-11-12T00:00:00Z'},workspaceRevisionRef:{current:'rev'},
    getDraftInputs:()=>({body:box,attachments:[],attachmentBatchId:'batch',modelId:'codex:fixture',reasoningEffort:'medium',mode:'write'})});return React.createElement('textarea',{value:box,readOnly:true});}
  function show(){flushSync(()=>root.render(React.createElement(Probe,{key:++mount})));}
  function makeRuntime(){runtime=createAgentChatSteerUiRuntime({current:()=>({
    identity:{authorityKey:'authority',tenantId:scope.tenantId,userId:scope.userId,workspaceId:scope.workspaceId,conversationId:scope.conversationId,runId:null,turnId:null,harnessId:'codex',driverId:'codex',accountKey:'account',modelId:'model'},
    conversationKey:scope.workspaceId+':'+scope.conversationId,canUseRun:()=>true,captureContent:handle.captureComposerDraftSubmissionState,
    readComposer:()=>({agentPrompt:box,localEntries:[]}),project:()=>{},
    changePrompt:(message,recoveryRevision)=>{if(recoveryRevision&&handle.restoreComposerDraftContent){if(!handle.restoreComposerDraftContent(message,recoveryRevision))return;}else handle.patchActiveComposerDraft({body:message,pendingAdmissionKey:undefined});box=message;},
    rememberPending:attempt=>w.pending.push(attempt.messageId),forgetPending:()=>{},onUnknown:()=>w.notices++}),
    fetchImpl:async(url,options)=>{w.requests.push(JSON.parse(options.body));return Response.json({ok:false},{status:503});}});}
  w.api={
    token:()=>handle.captureComposerDraftSubmissionState().revision,
    type:message=>{box=message;try{handle.patchActiveComposerDraft({body:message});}catch{}},
    clear:()=>{const ticket=handle.captureComposerDraftSubmissionState();clearAgentChatSubmittedComposerDraft({submittedBody:box,currentBody:box,isContentCurrent:ticket.isContentCurrent(),runContext:{conversationId:scope.conversationId,conversationKey:'key'},activeConversationKey:'key',renderedConversationId:scope.conversationId,clearActiveInput:()=>box='',patchActiveComposerDraft:handle.patchActiveComposerDraft,patchStoredComposerDraft:handle.patchStoredComposerDraft});},
    unknown:async()=>{handle.patchActiveComposerDraft({body:''});box='';makeRuntime();const result=await runtime.submit({runId:'run_original',messageId:'old-unknown',message:'Original unresolved words'});runtime.dispose();return result;},
    remount:()=>{flushSync(()=>root.render(null));show();},
    recover:async()=>{w.pending=[];makeRuntime();await runtime.recover();runtime.dispose();return {body:box,pending:w.pending.slice(),requests:w.requests.slice(),notices:w.notices};},
    scope:next=>{scope={...scope,...next};flushSync(()=>root.render(null));show();},
    legacyDraft:()=>{const memory=globalThis[Symbol.for('codevalanche.studio.composer-draft-memory')];for(const [key,raw] of memory??[]){if(key.includes('composer-draft:v2:')){const saved=JSON.parse(raw);delete saved.contentIntent;memory.set(key,JSON.stringify(saved));}}for(const store of [sessionStorage,localStorage])for(const key of Object.keys(store)){if(key.includes('composer-draft:v2:')){const saved=JSON.parse(store.getItem(key));delete saved.contentIntent;store.setItem(key,JSON.stringify(saved));}}},
    noOutbox:()=>{Object.defineProperty(w,'indexedDB',{value:undefined,configurable:true});let refused=false;try{makeRuntime();}catch{refused=true;}return {refused,body:box,requests:w.requests.length};},
    failCache:()=>{w.failedWrites=0;const original=Storage.prototype.setItem;Storage.prototype.setItem=function(key,value){if(key.includes('composer-draft:v2:')){w.failedWrites++;throw Error('fixture storage unavailable');}return original.call(this,key,value);};const memory=globalThis[Symbol.for('codevalanche.studio.composer-draft-memory')];if(memory){const set=memory.set.bind(memory);memory.set=(key,value)=>{if(String(key).includes('composer-draft:v2:')){w.failedWrites++;throw Error('fixture storage unavailable');}return set(key,value);};}},
    body:()=>box,
  };show();w.__ready=true;
`
async function mount(t:any){const bundle=await buildCodevalancheChromiumBundle({entry,...(process.env.CODEVALANCHE_STEER_RECOVERY_BASE?{sourceRevision:process.env.CODEVALANCHE_STEER_RECOVERY_BASE}:{}),stubsByModule:{
  'app/studio/_components/containers/studioDurableUiStateClient':`exports.toStudioUiComposerDraft=value=>value;exports.saveStudioWorkspaceComposerDraft=()=>{};`,
}});return openCodevalancheChromiumBundle(t,bundle,{origin:"http://127.0.0.1:38654"})}

test("mounted composer keeps its content intent across remount and isolates every owner scope",async t=>{
 const {page,errors}=await mount(t);await page.evaluate(()=>(window as any).api.type('Owned draft'));const first=await page.evaluate(()=>(window as any).api.token());
 await page.evaluate(()=>(window as any).api.remount());assert.equal(await page.evaluate(()=>(window as any).api.token()),first);
 for(const scope of [{tenantId:'other-tenant'},{userId:'other-user'},{workspaceId:'other-workspace'},{conversationId:'other-conversation'}]){
  await page.evaluate(scope=>(window as any).api.scope({tenantId:'tenant',userId:'owner',workspaceId:'workspace',conversationId:'conversation',...scope}),scope);assert.notEqual(await page.evaluate(()=>(window as any).api.token()),first);
 }
 await page.evaluate(()=>(window as any).api.scope({tenantId:'tenant',userId:'owner',workspaceId:'workspace',conversationId:'conversation'}));assert.equal(await page.evaluate(()=>(window as any).api.token()),first);
 assert.deepEqual(errors,[])
})
test("a newer successful clear prevents old unknown text refilling after navigation, with receipt retained",async t=>{
 const {page,errors}=await mount(t);assert.equal(await page.evaluate(()=>(window as any).api.unknown()),'indeterminate');
 await page.evaluate(()=>{(window as any).api.type('New owner request');(window as any).api.clear();(window as any).api.remount();});
 const after=await page.evaluate(()=>(window as any).api.recover());assert.equal(after.body,'');assert.deepEqual(after.pending,[]);assert.equal(after.notices,1);
 assert.deepEqual(after.requests.map((v:any)=>v.action),['deliver','reconcile']);
 const retained=await page.evaluate(async()=>{const request=indexedDB.open('codevalanche-steer-client-outbox-v1');const db:any=await new Promise((resolve,reject)=>{request.onsuccess=()=>resolve(request.result);request.onerror=reject;});return await new Promise(resolve=>{const tx=db.transaction('intents');const get=tx.objectStore('intents').getAll();get.onsuccess=()=>resolve(get.result.map((v:any)=>({phase:v.phase,message:v.message})));});});
 assert.deepEqual(retained,[{phase:'unknown',message:'Original unresolved words'}]);assert.deepEqual(errors,[])
})
// Owner, Windows 1.1.80: the steer left the box (B2) and was sent; its record holds the emptied box's epoch. That
// epoch still matching after a remount is not a reason to put words that may be with the agent back in the box.
test("a sent unknown steer never refills its own emptied box after remount, and a failed content cache cannot erase newer words",async t=>{
 const {page,errors}=await mount(t);await page.evaluate(()=>(window as any).api.unknown());const token=await page.evaluate(()=>(window as any).api.token());
 await page.evaluate(()=>(window as any).api.remount());const recovered=await page.evaluate(()=>(window as any).api.recover());assert.equal(recovered.body,'');assert.deepEqual(recovered.pending,[]);assert.equal(recovered.notices,1);
 assert.equal(await page.evaluate(()=>(window as any).api.token()),token,'recovery itself is not a new owner content intent');
 await page.evaluate(()=>{(window as any).api.failCache();(window as any).api.type('Keep newer owner words');(window as any).api.remount();});
 assert.equal((await page.evaluate(()=>(window as any).api.recover())).body,'Keep newer owner words');assert.deepEqual(errors,[])
})

test("legacy drafts cannot grant recovery ownership and unavailable IndexedDB has no persistence fallback",async t=>{
 const {page,errors}=await mount(t);await page.evaluate(()=>(window as any).api.unknown());
 await page.evaluate(()=>{(window as any).api.legacyDraft();(window as any).api.remount();});
 const after=await page.evaluate(()=>(window as any).api.recover());assert.equal(after.body,'');assert.deepEqual(after.pending,[]);assert.equal(after.notices,1);
 await page.evaluate(()=>(window as any).api.type('Keep my unsent words'));
 const blocked=await page.evaluate(()=>(window as any).api.noOutbox());assert.equal(blocked.refused,true);assert.equal(blocked.body,'Keep my unsent words');assert.equal(blocked.requests,2);assert.deepEqual(errors,[]);
})
test("a failed atomic draft cache write cannot rebind newer identical words after remount",async t=>{
 const {page,errors}=await mount(t);await page.evaluate(()=>(window as any).api.unknown());await page.evaluate(()=>(window as any).api.recover());
 await page.evaluate(()=>{(window as any).api.failCache();(window as any).api.type('Original unresolved words');(window as any).api.remount();});
 const after=await page.evaluate(()=>(window as any).api.recover());assert.equal(after.body,'Original unresolved words');assert.deepEqual(after.pending,[]);
 assert.ok(await page.evaluate(()=>(window as any).failedWrites>0));assert.deepEqual(errors,[])
})

test("a recovery ticket alone cannot publish an empty provisional draft before hydration",async t=>{
 const {page,errors}=await mount(t);await page.evaluate(()=>(window as any).api.token());
 assert.deepEqual(await page.evaluate(()=>Object.keys(localStorage).filter(key=>key.includes('composer-draft:v2:'))),[]);
 assert.deepEqual(errors,[])
})
