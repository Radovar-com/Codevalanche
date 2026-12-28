import assert from 'node:assert/strict'
import test, {type TestContext} from 'node:test'
import fs from 'node:fs/promises'
import path from 'node:path'
import {createRequire} from 'node:module'
import ts from 'typescript'
import {chromium, type Page} from '@playwright/test'
import {createAgentChatSubmitFixture, type AgentChatSubmitAdmissionPorts} from './_helpers/agentChatSubmitFixture.mts'
import {registerRepositoryImportResolution} from './_helpers/sessionTestHelpers.mts'
import {DRAFT_WORKSPACE_CONVERSATION_ID} from '../lib/codevalanche/workspace/workspaceConversationTypes.ts'
import { addGeneratedContractModules } from "./_helpers/generatedContractModules.mts"
import { ROUTE_CATALOG_SPECIFIERS, routeCatalogCommonJs } from "./helpers/routeCatalogModule.mts"
declare global {
 var probe: {
  act(action:()=>void):Promise<void>; ready:Promise<void>
  remount(): void; unmount(): void; retry(): void; change(patch:Record<string,unknown>): void; settle(index:number,ok?:boolean):void; settleSnapshot(index:number,profiles?:unknown[]):void
  saveSubmit():void; submitSaved():Promise<void>; submit():Promise<void>; admissionCalls():number
  read(): {policyReady:boolean; status:string; permission:{value:string}|null; vocabulary:{profiles:{id:string;description:string|null}[]}|null; sendReady:boolean; nativePermissionReady:boolean;
   binding:{prompt:string;preference:{value:string}|null}; requests:{url:string;aborted:boolean}[]}
 }
}
const root=process.cwd()
const req=createRequire(path.join(root,'package.json'))
const read=(p:string)=>fs.readFile(path.join(root,p),'utf8')
const compile=(s:string)=>ts.transpileModule(s,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true}}).outputText
const submitEntryAst=ts.createSourceFile('submit-entry.ts',await read('app/studio/_components/containers/agentChatSubmitEntryActions.ts'),ts.ScriptTarget.Latest,true,ts.ScriptKind.TS)
let submitSource=''
function findSubmit(node:ts.Node,tree:ts.SourceFile){if(ts.isFunctionDeclaration(node)&&['handleRunAgentLoop'].includes(node.name?.text ?? ''))submitSource+=node.getText(tree)+'\n';ts.forEachChild(node,child=>findSubmit(child,tree))}
findSubmit(submitEntryAst,submitEntryAst);assert.ok(submitSource)
const storageSource=ts.createSourceFile('storage.ts',await read('app/studio/_components/containers/studioWorkspaceNativePermissionPreference.ts'),ts.ScriptTarget.Latest,true)
const selected=storageSource.statements.filter(n=>ts.isFunctionDeclaration(n)&&['readStoredPermissionModeId','resolveWorkspaceNativePermissionPreference'].includes(n.name?.text ?? '')).map(n=>n.getText(storageSource)).join('\n')
assert.equal(storageSource.statements.filter(n=>ts.isFunctionDeclaration(n)&&['readStoredPermissionModeId','resolveWorkspaceNativePermissionPreference'].includes(n.name?.text ?? '')).length,2)
const nativeSource=ts.createSourceFile('native.ts',await read('lib/ai/codevalancheNativePermission.ts'),ts.ScriptTarget.Latest,true)
// The Codex permission functions below use no imported runtime dependencies.
// Unused harness discovery/ZCode functions remain uncalled; only imports are omitted.
const native=nativeSource.statements.filter(n=>!ts.isImportDeclaration(n)).map(n=>n.getText(nativeSource)).join('\n')
const runtime=async(p:string,f:string)=>fs.readFile(path.join(path.dirname(req.resolve(p+'/package.json')),'cjs',f),'utf8')
const modules={react:await runtime('react','react.development.js'),'react-dom':await runtime('react-dom','react-dom.development.js'),'react-dom/client':await runtime('react-dom','react-dom-client.development.js'),scheduler:await runtime('scheduler','scheduler.development.js'),
 './codevalancheStudioPermissionModes.ts':compile(await read('app/studio/_components/codevalancheStudioPermissionModes.ts')),
 model:compile(await read('app/studio/_components/codevalancheStudioNativePermissionModel.ts')),
 native:compile(native),'../../../lib/ai/codevalancheNativePermission.ts':compile(native),'../../../../lib/ai/codevalancheNativePermission.ts':compile(native),'../boot/codevalancheStudioComposerBootFocus.ts':compile(await read('app/studio/_components/boot/codevalancheStudioComposerBootFocus.ts')),'../codevalancheStudioNativePermissionModel.ts':compile(await read('app/studio/_components/codevalancheStudioNativePermissionModel.ts')),hook:compile(await read('app/studio/_components/containers/useAgentChatNativePermissionCatalog.ts')),gate:compile(await read('app/studio/_components/codevalancheStudioComposerSubmitGate.ts')),
 preference:compile(`import {revalidateCodevalancheNativePermission,createCodevalancheNativePermissionFromCatalog,createCodevalancheHarnessDefaultNativePermission} from 'native';import {resolveCodevalancheStudioPermissionModeSelection} from './codevalancheStudioPermissionModes.ts';${selected}`),
 './agentChatLostFollowUps.ts':compile(await read('app/studio/_components/containers/agentChatLostFollowUps.ts')),returned:compile(await read('app/studio/_components/containers/agentChatReturnedFollowUp.ts')),leaving:compile(await read('app/studio/_components/containers/agentChatLeavingComposerCarry.ts')),
 './agentChatFollowUpAttachments.ts':compile(await read('app/studio/_components/containers/agentChatFollowUpAttachments.ts')),'./agentChatAttachmentSnapshot.ts':compile(await read('app/studio/_components/containers/agentChatAttachmentSnapshot.ts')),
 // The picker model also names the mode the harness reports it starts in (owner, 11 Oct 2026).
 '../../../lib/agent/codevalancheHarnessPermissionModeReport.ts':compile(await read('lib/agent/codevalancheHarnessPermissionModeReport.ts')),
 // ...and checks that mode's row by the lib rule the permissions route shares with the phone.
 '../../../lib/agent/codevalancheHarnessPermissionModeRow.ts':compile(await read('lib/agent/codevalancheHarnessPermissionModeRow.ts')),
 '../ai/codevalancheCodexBuiltInApprovalSettings.ts':compile(await read('lib/ai/codevalancheCodexBuiltInApprovalSettings.ts')),
 './codevalancheHarnessPermissionModeReport.ts':compile(await read('lib/agent/codevalancheHarnessPermissionModeReport.ts')),
 '../ai/codevalancheNativePermission.ts':compile(native)}
// P07: the permission model builds its addresses from the generated route catalog.
for (const id of ROUTE_CATALOG_SPECIFIERS) (modules as Record<string, string>)[id] ??= routeCatalogCommonJs()
// The permission model asks through the shared route helper (integration 4c6875f054).
for (const id of ['../../../lib/client-runtime/codevalancheRouteRequest.ts','../../../../lib/client-runtime/codevalancheRouteRequest.ts']) (modules as Record<string, string>)[id] ??= compile(await read('lib/client-runtime/codevalancheRouteRequest.ts'))
await addGeneratedContractModules(modules as Record<string, string>)
const allowed={ok:true,harnessId:'codex',providerSupported:true,profiles:[{id:':workspace',description:null,allowed:true}]}
async function mount(t:TestContext,{seed=false,admitted=true,strict=false}={}) {
 const browser=await chromium.launch({headless:true});t.after(()=>browser.close());const page=await browser.newPage();await page.clock.install();const pageErrors:string[]=[];page.on('pageerror',e=>pageErrors.push(e.message));t.after(()=>assert.deepEqual(pageErrors,[]))
 await page.route('http://127.0.0.1/permission-review',r=>r.fulfill({contentType:'text/html',body:'<div id="root"></div>'}));await page.goto('http://127.0.0.1/permission-review')
 const entry=compile(`
 import React,{useState} from 'react';import {createRoot} from 'react-dom/client';
 import {readCodevalancheStudioNativePermissionCatalogCache,writeCodevalancheStudioNativePermissionCatalogCache,fetchCodevalancheStudioNativePermissionCatalog} from 'model';
 import {readAgentChatPersonStops} from 'returned';import {isLeavingComposerSend} from 'leaving';import {resolveWorkspaceNativePermissionPreference} from 'preference';import {useAgentChatNativePermissionCatalog} from 'hook';import {canSubmitCodevalancheStudioComposerPrompt,hasCurrentCodevalancheStudioNativePermission} from 'gate';
 const requests=[];let update,last,retry,remount,unmount,submit,savedSubmit,admissionCalls=0;const allowed=${JSON.stringify(allowed)};
 window.fetch=(url,options)=>new Promise(resolve=>requests.push({url,options,resolve}));
 function Owner({binding}){
 const input={selectedWorkspace:{id:binding.workspace,rootDir:binding.root},composerDraftStorageSubject:{tenantId:binding.tenant,userId:binding.user}};
 const identityAdmitted=binding.admitted;const modelAuthorityIdentity=binding.tenant+':'+binding.user+':'+binding.workspace;
 const selectedHarnessId='codex',selectedChatModelId='codex:gpt-5',selectedChatModelConnectionId='fixture-account';
 const discovery=useAgentChatNativePermissionCatalog({identityAdmitted,scope:{tenantId:binding.tenant,userId:binding.user,workspaceId:binding.workspace,workspaceRoot:binding.root,modelId:selectedChatModelId,harnessId:selectedHarnessId,connectionId:selectedChatModelConnectionId,authorityEpoch:binding.epoch}});
 const nativePermissionCatalog=discovery.catalog,nativePermissionDiscoveryStatus=discovery.status;retry=discovery.retry;
 const permission=resolveWorkspaceNativePermissionPreference({harnessId:selectedHarnessId,explicitlySelected:binding.preference,stored:null,appStored:null,conversationModeId:null,entryPoint:'project',catalog:nativePermissionCatalog});
 const nativePermissionReady=hasCurrentCodevalancheStudioNativePermission({harnessId:selectedHarnessId,permission,policyReady:discovery.policyReady});
 const permissionDiscovery=discovery,nativePermission=permission,chatInputRef={current:{value:'draft'}};
 // The extracted entry also reads the real factory's composerDraftRef before
 // checking policy. Mirror the typed submit fixture's initially empty ref.
 const composerDraftRef=React.useRef(null),activeConversationKey=binding.workspace+":conversation";
 const captureCurrentModelAuthorityTicket=()=>{admissionCalls++;return null};
 // The extracted entry reads its factory ports for the Steer recovery barrier;
 // this owner has no Steer outbox (the H99 sandbox binds ports to its deps).
 const ports={};
 ${submitSource}
 submit=handleRunAgentLoop.bind(null,null); // imperative submit, already prepared
 const sendReady=canSubmitCodevalancheStudioComposerPrompt({promptText:'synthetic prompt',readOnlyReason:null,hasWorkspace:true,hasRunnableModel:true,nativePermissionReady,isSubmittingPrompt:false,isRunningAgent:false,hasUploadingAttachments:false,hasReadyAttachment:false,blockingNotice:null});
 last={policyReady:discovery.policyReady,vocabulary:discovery.vocabulary,binding,status:nativePermissionDiscoveryStatus,permission,nativePermissionReady,sendReady};return React.createElement(React.Fragment,null,React.createElement('input',{value:binding.prompt,onChange:event=>update({prompt:event.target.value})}),React.createElement('output',null,JSON.stringify(last)));}
 function App(){const[binding,setBinding]=useState({tenant:'tenant-${seed?'a':'b'}',user:'user-${seed?'a':'b'}',workspace:'workspace-${seed?'a':'b'}',root:'C:/synthetic/workspace-${seed?'a':'b'}',admitted:${admitted},epoch:'epoch-1',prompt:'draft',preference:null});const[mountId,setMountId]=useState(0),[visible,setVisible]=useState(true);remount=()=>setMountId(v=>v+1);unmount=()=>setVisible(false);update=patch=>setBinding(v=>({...v,...patch}));return visible?React.createElement(Owner,{binding,key:mountId}):null;}
 const act=async action=>{globalThis.IS_REACT_ACT_ENVIRONMENT=true;try{await React.act(async()=>{action()})}finally{globalThis.IS_REACT_ACT_ENVIRONMENT=false}};
 const ready=act(()=>createRoot(document.getElementById('root')).render(${strict?'React.createElement(React.StrictMode,null,React.createElement(App))':'React.createElement(App)'}));
 window.probe={act,ready,admissionCalls:()=>admissionCalls,saveSubmit:()=>{savedSubmit=submit},submitSaved:()=>savedSubmit({preventDefault(){}},null),submit:()=>submit({preventDefault(){}},null),remount:()=>remount(),unmount:()=>unmount(),retry:()=>retry(),change:patch=>update(patch),read:()=>({...last,requests:requests.map(r=>({url:r.url,aborted:r.options.signal.aborted}))}),settle:(i,ok=true)=>requests[i].resolve(new Response(JSON.stringify(ok?allowed:{ok:false,error:'synthetic_permission_refusal'}),{status:ok?200:503,headers:{'content-type':'application/json'}})),settleSnapshot:(i,profiles)=>requests[i].resolve(new Response(JSON.stringify({...allowed,profiles:profiles||allowed.profiles,servedFrom:'persisted-snapshot',revalidating:true}),{status:200,headers:{'content-type':'application/json'}}))};
 `)
 const all={...modules,entry};await page.addScriptTag({content:`(()=>{const factories={${Object.entries(all).map(([id,s])=>`${JSON.stringify(id)}:function(module,exports,require,process){${s}\n}`).join(',')}};const cache={},process={env:{NODE_ENV:'development'}};function require(id){if(cache[id])return cache[id].exports;if(!factories[id])throw Error(id);const m={exports:{}};cache[id]=m;factories[id](m,m.exports,require,process);return m.exports}require('entry')})()`})
 await page.evaluate(()=>probe.ready);await page.waitForSelector('output',{state:'attached'});
 await page.clock.pauseAt(await page.evaluate(()=>Date.now()+100));
 if(seed){await page.evaluate(()=>probe.act(()=>probe.settle(0)));await page.evaluate(()=>probe.act(()=>probe.change({tenant:'tenant-b',user:'user-b',workspace:'workspace-b',root:'C:/synthetic/workspace-b'})))}
 return page
}
const flush=(p:Page)=>p.evaluate(()=>probe.act(()=>{}))
test('foreign workspace/subject cache never opens Send before fresh policy',async t=>{
 const p=await mount(t,{seed:true});const state=await p.evaluate(()=>probe.read());
 assert.equal(state.requests.length,2);assert.equal(state.status,'loading');assert.equal(state.sendReady,true);assert.equal(state.permission?.value,'codevalanche:harness-default');assert.equal(state.vocabulary,null);
 await p.evaluate(()=>probe.act(()=>probe.settle(1)));assert.equal((await p.evaluate(()=>probe.read())).sendReady,true);
});
test('foreign policy stays ineligible after failed refresh',async t=>{
 const p=await mount(t,{seed:true});await p.evaluate(()=>probe.act(()=>probe.settle(1,false)));const state=await p.evaluate(()=>probe.read());assert.equal(state.status,'error');assert.equal(state.sendReady,true);
});
test('identity-only change aborts and rejects late success',async t=>{
 const p=await mount(t);await p.evaluate(()=>probe.act(()=>probe.change({tenant:'tenant-c',user:'user-c'})));await p.evaluate(()=>probe.act(()=>probe.settle(0)));const state=await p.evaluate(()=>probe.read());assert.equal(state.requests.length,2);assert.equal(state.requests[0].aborted,true);assert.equal(state.sendReady,true);
});
test('identity admission gates discovery and withdrawal retires effective policy',async t=>{
 const p=await mount(t,{admitted:false});assert.equal((await p.evaluate(()=>probe.read())).requests.length,0);
 await p.evaluate(()=>probe.act(()=>probe.change({admitted:true})));await p.evaluate(()=>probe.act(()=>probe.settle(0)));assert.equal((await p.evaluate(()=>probe.read())).sendReady,true);
 await p.evaluate(()=>probe.act(()=>probe.change({admitted:false})));const state=await p.evaluate(()=>probe.read());assert.equal(state.sendReady,true);assert.equal(state.requests[0].aborted,true);
});
test('A-B-A old response cannot publish and error cannot replace current operation',async t=>{
 const p=await mount(t);await p.evaluate(()=>probe.act(()=>probe.change({root:'C:/synthetic/c',workspace:'c'})));await p.evaluate(()=>probe.act(()=>probe.change({root:'C:/synthetic/workspace-b',workspace:'workspace-b'})));
 await p.evaluate(()=>probe.act(()=>probe.settle(2)));await p.evaluate(()=>probe.act(()=>probe.settle(0,false)));const state=await p.evaluate(()=>probe.read());assert.equal(state.status,'ready');assert.equal(state.sendReady,true);assert.equal(state.requests.length,3);
});
test('a same-scope answer stays usable on remount only until its refresh fails',async t=>{
 const p=await mount(t);await p.evaluate(()=>probe.act(()=>probe.settle(0)));await p.evaluate(()=>probe.act(()=>probe.remount()));let state=await p.evaluate(()=>probe.read());assert.equal(state.status,'ready');assert.equal(state.sendReady,true);assert.equal(state.vocabulary!.profiles[0].id,':workspace');assert.equal('allowed' in state.vocabulary!.profiles[0],false);
 await p.evaluate(()=>probe.act(()=>probe.settle(1,false)));state=await p.evaluate(()=>probe.read());assert.equal(state.status,'error');assert.equal(state.sendReady,true);assert.equal(state.vocabulary!.profiles[0].id,':workspace');
});
test('Retry withdraws policy and only the latest operation may restore it',async t=>{
 const p=await mount(t);await p.evaluate(()=>probe.act(()=>probe.settle(0)));await p.evaluate(()=>probe.act(()=>probe.retry()));assert.equal((await p.evaluate(()=>probe.read())).sendReady,true);
 await p.evaluate(()=>probe.act(()=>probe.retry()));await p.evaluate(()=>probe.act(()=>probe.settle(1,false)));assert.equal((await p.evaluate(()=>probe.read())).status,'loading');await p.evaluate(()=>probe.act(()=>probe.settle(2)));assert.equal((await p.evaluate(()=>probe.read())).sendReady,true);
});
test('epoch change retires policy but same-target rerenders do not refetch',async t=>{
 const p=await mount(t);await p.evaluate(()=>probe.act(()=>probe.change({})));assert.equal((await p.evaluate(()=>probe.read())).requests.length,1);
 await p.evaluate(()=>probe.act(()=>probe.change({epoch:'epoch-2'})));await p.evaluate(()=>probe.act(()=>probe.settle(0)));assert.equal((await p.evaluate(()=>probe.read())).sendReady,true);assert.equal((await p.evaluate(()=>probe.read())).requests.length,2);
});
test('unmounted request cannot publish policy or populate persisted vocabulary',async t=>{
 const p=await mount(t);await p.evaluate(()=>probe.act(()=>probe.unmount()));await p.evaluate(()=>probe.act(()=>probe.settle(0)));assert.equal(await p.evaluate(()=>localStorage.length),0);
});

test('StrictMode aborted first discovery cannot publish; current operation remains usable',async t=>{
 const p=await mount(t,{strict:true});assert.equal((await p.evaluate(()=>probe.read())).requests.length,2);
 await p.evaluate(()=>probe.act(()=>probe.settle(0)));assert.equal((await p.evaluate(()=>probe.read())).sendReady,true);
 await p.evaluate(()=>probe.act(()=>probe.settle(1)));assert.equal((await p.evaluate(()=>probe.read())).sendReady,true);
});
test('draft editing and explicit choice survive failed policy and retry',async t=>{
 const p=await mount(t);await p.locator('input').fill('unfinished user draft');
 await p.evaluate(()=>probe.change({preference:{contractId:'codex',value:':workspace',native:{permissions:':workspace'}}}));
 await p.evaluate(()=>probe.act(()=>probe.settle(0,false)));let state=await p.evaluate(()=>probe.read());assert.equal(state.binding.prompt,'unfinished user draft');assert.equal(state.binding.preference!.value,':workspace');assert.equal(state.permission,null);assert.equal(state.sendReady,false);
 await p.evaluate(()=>probe.act(()=>probe.retry()));await p.evaluate(()=>probe.act(()=>probe.settle(1)));state=await p.evaluate(()=>probe.read());assert.equal(state.binding.prompt,'unfinished user draft');assert.equal(state.permission!.value,':workspace');assert.equal(state.sendReady,true);
});



test('actual Container submission entry is never refused for a profile that has not been read',async t=>{
 const p=await mount(t);await p.evaluate(()=>probe.submit());assert.equal(await p.evaluate(()=>probe.admissionCalls()),1);
 await p.evaluate(()=>probe.act(()=>probe.settle(0)));await p.evaluate(()=>probe.submit());assert.equal(await p.evaluate(()=>probe.admissionCalls()),2);
});
test('actual Container callback captured before Retry cannot admit using its earlier ready render',async t=>{
 const p=await mount(t);await p.evaluate(()=>probe.act(()=>probe.settle(0)));await p.evaluate(()=>probe.saveSubmit());await p.evaluate(()=>probe.act(()=>probe.retry()));
 await p.evaluate(()=>probe.submitSaved());assert.equal(await p.evaluate(()=>probe.admissionCalls()),1);
});

for(const invalidate of [false,true]) test(`actual materialization ${invalidate?'refuses lost':'retains fresh'} initiating policy without retargeting`,async()=>{
 const runContext={conversationKey:'ws:conversation-a',workspaceId:'ws',conversationId:'conversation-a',selectedPath:null,projectContext:null};
 const draftContext={...runContext,conversationId:DRAFT_WORKSPACE_CONVERSATION_ID,conversationKey:`ws:${DRAFT_WORKSPACE_CONVERSATION_ID}`};
 const entered=Promise.withResolvers<true>();
 const wait=Promise.withResolvers<Awaited<ReturnType<AgentChatSubmitAdmissionPorts['materializeDraftConversationForSubmit']>>>();let current=true,started=0,restored=0;
 const isPermissionPolicyCurrent=()=>current;
 const fixture=createAgentChatSubmitFixture({context:draftContext,ports:{
  materializeDraftConversationForSubmit:submitted=>{assert.equal(submitted,draft);entered.resolve(true);return wait.promise},
  runCodevalancheDesktopAgentProtocolDraft:async(value,scope,options)=>{
   assert.equal(value,materializedDraft);assert.equal(scope.conversationKey,runContext.conversationKey);
   assert.equal(options.isPermissionPolicyCurrent?.(),true);
   // The start keeps asking the policy it was sent under.
   current=false;assert.equal(options.isPermissionPolicyCurrent?.(),false);current=true;started++;
  },
  restoreSubmittedDraftToComposer:(value,scope)=>{assert.equal(value,materializedDraft);assert.equal(scope.conversationKey,runContext.conversationKey);restored++},
 }});
 const draft:typeof fixture.draft={...fixture.draft,id:'draft-a',modelChoice:{driverId:'codex',modelId:'model-a',harnessId:'codex',connectionId:'connection-a' as NonNullable<typeof fixture.draft.modelChoice>['connectionId']},nativePermission:{contractId:'codex',value:':workspace',native:{permissions:':workspace'}}};
 const materializedDraft={...draft,conversationId:runContext.conversationId};
 const pending=fixture.actions.submitDraftAfterPermission({draft,submittedModelId:'model-a',submittedModel:null,isPermissionPolicyCurrent});
 assert.equal(await Promise.race([entered.promise,pending.then(()=>false)]),true,'New task must enter materialization before policy can change');
 assert.equal(started,0,'materialization has not returned a conversation');
 if(invalidate)current=false;wait.resolve({draft:materializedDraft,runContext});assert.equal(await pending,!invalidate);assert.equal(started,invalidate?0:1);assert.equal(restored,invalidate?1:0);
});

test('actual durable queue start retains its captured profile and never consults live composer policy',()=>{
 let started=0;
 const runContext={conversationKey:'queue-conversation',workspaceId:'ws',conversationId:'queue',selectedPath:null,projectContext:null};
 const fixture=createAgentChatSubmitFixture({context:runContext,ports:{
  runCodevalancheDesktopAgentProtocolDraft:async(value,_context,options)=>{assert.equal(value,draft);assert.equal(options.originatesFromQueueDrain,true);assert.equal(options.isPermissionPolicyCurrent,undefined);started++},
 }});
 const draft:typeof fixture.draft={...fixture.draft,modelChoice:{driverId:'codex',modelId:'queue-model',harnessId:'codex',connectionId:'queue-account' as NonNullable<typeof fixture.draft.modelChoice>['connectionId']},nativePermission:{contractId:'codex',value:':read-only',native:{permissions:':read-only'}}};
 const modelAuthorityTicket={...fixture.ports.latestModelAuthoritySurfaceRef.current};
 fixture.ports.activeConversationKeyRef.current='unrelated-live-composer';
 assert.equal(fixture.actions.runMaterializedChatDraft({draft,runContext,submittedModelId:'queue-model',submittedModel:null,modelAuthorityTicket,originatesFromQueueDrain:true}),true);assert.equal(started,1);
});
test('retained actual Container callback cannot admit after permission owner unmounts',async t=>{
 const p=await mount(t);await p.evaluate(()=>probe.act(()=>probe.settle(0)));await p.evaluate(()=>probe.saveSubmit());await p.evaluate(()=>probe.act(()=>probe.unmount()));await p.evaluate(()=>probe.submitSaved());assert.equal(await p.evaluate(()=>probe.admissionCalls()),1);
});

test('actual external start rechecks permission and run ownership immediately before dispatch', async t => {
  registerRepositoryImportResolution()
  const fixture = createAgentChatSubmitFixture()
  const {ports, draft} = fixture
  const runInput = {
    nativePermission: {contractId: 'codex', value: ':workspace', native: {permissions: ':workspace'}},
    voiceTurn: false,
    signal: new AbortController().signal,
  }
  let policyCurrent = true
  let ownerCurrent = true
  const dispatch = t.mock.fn(async (input: typeof runInput) => {
    assert.equal(input.nativePermission, runInput.nativePermission)
    assert.equal(input.signal, runInput.signal)
  })

  const client = await import('../lib/agent/codevalancheAgentStudioClient.ts')
  t.mock.module('../lib/agent/codevalancheAgentStudioClient.ts', {namedExports: {
    ...client,
    startCodevalancheAgentStudioExternalRun: dispatch,
  }})
  t.mock.module('../app/studio/_components/containers/agentChatDesktopProtocolRunLifecycle.ts', {namedExports: {
    // P03 S6: the port is the Studio client itself; the permission and ownership checks travel
    // as data (`startGuards.canStart`) and the lifecycle runs them right before dispatch
    // (tests/chat/p03-s6-start-guards-in-lifecycle.test.mts covers that half).
    runAgentChatDesktopProtocolLifecycle: async ({startExternalRun, startGuards}: {
      startExternalRun: (input: typeof runInput) => Promise<unknown>
      startGuards: {canStart: () => boolean}
    }) => {
      assert.equal(startExternalRun, dispatch, 'the port is the Studio client, with no wrapper in between')
      policyCurrent = false
      assert.equal(startGuards.canStart(), false)
      policyCurrent = true
      ownerCurrent = false
      assert.equal(startGuards.canStart(), false)
      assert.equal(dispatch.mock.callCount(), 0)
      ownerCurrent = true
      assert.equal(startGuards.canStart(), true)
      await startExternalRun(runInput)
    },
  }})

  const {createAgentChatDesktopProtocolDraftActions} = await import('../app/studio/_components/containers/agentChatDesktopProtocolDraftActions.ts')
  const unusedLifecyclePort = () => assert.fail('The start-only fixture reached another lifecycle port')
  const owner = createAgentChatDesktopProtocolDraftActions({
    ...ports,
    captureComposerDraftHydrationState: () => ({isContentCurrent: () => true}),
    clearDesktopAgentProjectionForNewRun() {},
    isRunModelAuthorityCurrent: () => ownerCurrent,
    resolveRunnableActiveGoalForRun: () => null,
    modelAuthorityIdentity: ports.latestModelAuthorityIdentityRef.current,
    getConversationChatState: () => fixture.entryPorts.chat,
    refreshDesktopAgentRunHistory: unusedLifecyclePort,
    abortAgentRunIfContextStale: unusedLifecyclePort,
    throwIfAgentRunContextStale: unusedLifecyclePort,
    isAgentRunContextCurrent: unusedLifecyclePort,
    isAbortError: unusedLifecyclePort,
    handleStreamEvent: unusedLifecyclePort,
    clearSubmittedLocalChatAttachments: unusedLifecyclePort,
    removeTransientLocalChatEntries: unusedLifecyclePort,
    notifyCodevalancheDesktopRunCompleted: unusedLifecyclePort,
    notifyCodevalancheDesktopRunFailed: unusedLifecyclePort,
    setDesktopAgentProjectionForConversation: unusedLifecyclePort,
    setLiveContextOccupancyForConversation: unusedLifecyclePort,
    clearSubmittedComposerDraft: unusedLifecyclePort,
    persistLocalChatEntriesAndReplaceRegeneratedTurn: unusedLifecyclePort,
    requestSettledRunRefresh: unusedLifecyclePort,
    reportRunOutcome: unusedLifecyclePort,
    markQueuedClaimStarted: unusedLifecyclePort,
    postGoalActionForConversation: unusedLifecyclePort,
    refreshActiveGoalEvidence: unusedLifecyclePort,
  })
  await owner.runCodevalancheDesktopAgentProtocolDraft(draft, ports.getActiveRunContext(), {
    isPermissionPolicyCurrent: () => policyCurrent,
    modelAuthorityTicket: {...ports.latestModelAuthoritySurfaceRef.current},
  })
  assert.equal(dispatch.mock.callCount(), 1)
});
test('a snapshot answer opens policy, then exactly one plain follow-up replaces it with the live answer',async t=>{
 const p=await mount(t);await p.evaluate(()=>probe.act(()=>probe.settleSnapshot(0,[{id:':workspace',description:null,allowed:true},{id:':stale',description:null,allowed:true}])));
 let state=await p.evaluate(()=>probe.read());
 assert.equal(state.requests.length,1);assert.match(state.requests[0].url,/(?:\?|&)boot=1(?:&|$)/u);
 assert.equal(state.policyReady,true);assert.equal(state.sendReady,true);assert.equal(state.vocabulary?.profiles.length,2);
 await p.clock.runFor(2499);await flush(p);assert.equal((await p.evaluate(()=>probe.read())).requests.length,1,'no follow-up before its deadline');
 await p.clock.runFor(1);await flush(p);state=await p.evaluate(()=>probe.read());
 assert.equal(state.requests.length,2,'one follow-up after the snapshot');assert.doesNotMatch(state.requests[1].url,/boot=1/u);
 assert.equal(state.policyReady,true,'the qualified snapshot stays in force while the follow-up is in flight');
 await p.evaluate(()=>probe.act(()=>probe.settle(1)));state=await p.evaluate(()=>probe.read());
 assert.equal(state.policyReady,true);assert.equal(state.vocabulary?.profiles.length,1,'the live answer replaces the snapshot vocabulary');
 await p.clock.runFor(2700);await flush(p);assert.equal((await p.evaluate(()=>probe.read())).requests.length,2,'a plain answer schedules nothing further');
});
test('a failed follow-up keeps the qualified snapshot; unmount before the follow-up fires cancels it',async t=>{
 const p=await mount(t);await p.evaluate(()=>probe.act(()=>probe.settleSnapshot(0)));
 await p.clock.runFor(2499);await flush(p);assert.equal((await p.evaluate(()=>probe.read())).requests.length,1,'no follow-up before its deadline');
 await p.clock.runFor(1);await flush(p);await p.evaluate(()=>probe.act(()=>probe.settle(1,false)));
 let state=await p.evaluate(()=>probe.read());assert.equal(state.requests.length,2);assert.equal(state.status,'ready');assert.equal(state.policyReady,true);assert.equal(state.sendReady,true);
 await p.evaluate(()=>probe.act(()=>probe.remount()));state=await p.evaluate(()=>probe.read());assert.equal(state.requests.length,3);assert.equal(state.requests[1].aborted,true);
 await p.evaluate(()=>probe.act(()=>probe.settleSnapshot(2)));await p.evaluate(()=>probe.act(()=>probe.unmount()));await p.clock.runFor(2700);await flush(p);
 assert.equal((await p.evaluate(()=>probe.read())).requests.length,3,'no follow-up after unmount');
});
