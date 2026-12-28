import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import {createRequire} from 'node:module'
import path from 'node:path'
import test from 'node:test'
import ts from 'typescript'
import {buildSync} from 'esbuild'
import {chromium,type Page} from '@playwright/test'
const requireRuntime=createRequire(import.meta.url)
const compile=(s:string)=>ts.transpileModule(s,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true}}).outputText
const base='app/studio/_components/containers/'
const GOAL_WRITE_DEADLINE_MS = 300_000
declare global {var __goalRegistryHarness:{save():void;invokeSaved(action?:"resume"|"complete"):void;navigate(id:string):void;refresh():void;post(operationId?:string):void;resume():void;conflict(index:number,error?:string):void;holdResponseBody(index:number):void;unmount():void;settle(index:number,ok:boolean,id?:string,revision?:number):void;read():{requests:{method:string;conversation:string;body:Record<string,unknown>|null;url:string;bodyAborted:boolean;signalAborted:boolean}[];ids:string[];errors:unknown[];pending:string|null;revision:number|null}}}
async function mount(t:{after(fn:()=>unknown):void}, strictMode=false, fakeClock=false) {
 const browser=await chromium.launch({headless:true});t.after(()=>browser.close());const page=await browser.newPage();if(fakeClock)await page.clock.install();const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));t.after(()=>assert.deepEqual(errors,[]));await page.route('http://127.0.0.1/goal-registry-test',route=>route.fulfill({contentType:'text/html',body:'<div id="root"></div>'}));await page.goto('http://127.0.0.1/goal-registry-test')
 const runtime=async(p:string,file:string)=>fs.readFile(path.join(path.dirname(requireRuntime.resolve(p+'/package.json')),'cjs',file),'utf8')
 const state=ts.createSourceFile('state.ts',await fs.readFile(base+'studioConversationChatState.ts','utf8'),ts.ScriptTarget.Latest,true)
 const key=state.statements.find(n=>ts.isFunctionDeclaration(n)&&n.name?.text==='buildStudioChatConversationKey')!.getText(state)
 const contracts=compile(await fs.readFile('lib/agent/codevalancheAgentRuntimeContracts.ts','utf8'))
 const modules:Record<string,string>={react:await runtime('react','react.development.js'),'react-dom':await runtime('react-dom','react-dom.development.js'),'react-dom/client':await runtime('react-dom','react-dom-client.development.js'),scheduler:await runtime('scheduler','scheduler.development.js'),
 control:compile(await fs.readFile(base+'agentChatGoalControl.ts','utf8')),
 '../../../../lib/localization/codevalancheStudioLocalization.ts':'exports.createCodevalancheStudioMessage=key=>({key});exports.translateCodevalancheStudio=key=>key;',
 '../../../../lib/codevalanche/workspace/workspaceConversationTypes.ts':compile(await fs.readFile('lib/codevalanche/workspace/workspaceConversationTypes.ts','utf8')),
 hook:compile(await fs.readFile(base+'useAgentChatGoalRegistry.ts','utf8')),
 './agentChatGoals':compile(await fs.readFile(base+'agentChatGoals.ts','utf8')),
 '../../../../lib/generated/contracts/workspace-routes/chat-replies.ts':buildSync({entryPoints:['lib/generated/contracts/workspace-routes/chat-replies.ts'],bundle:true,format:'cjs',write:false}).outputFiles[0].text,
 '../../../../lib/generated/contracts/workspace-routes/index.ts':compile(await fs.readFile('lib/generated/contracts/workspace-routes/index.ts','utf8')),
 '@/lib/client-runtime/codevalancheRouteRequest.ts':compile(await fs.readFile('lib/client-runtime/codevalancheRouteRequest.ts','utf8')),
 './agentChatGoalSnapshots':compile(await fs.readFile(base+'agentChatGoalSnapshots.ts','utf8')),
 './studioConversationChatState':compile(key),
 '@/hooks/useNowMs':'exports.useNowMs=()=>0;',
 '@/lib/agent/codevalancheAgentRuntimeContracts.ts':contracts,
 '../../../../lib/agent/codevalancheAgentRuntimeContracts.ts':contracts,
 '@/lib/codevalanche/workspace/workspaceConversationTypes.ts':compile(await fs.readFile('lib/codevalanche/workspace/workspaceConversationTypes.ts','utf8')),
 '@/lib/localization/codevalancheStudioLocalization.ts':'exports.createCodevalancheStudioMessage=key=>({key});exports.translateCodevalancheStudio=key=>key;',
 entry:compile(`
 import React,{useState,useRef} from 'react';import {createRoot} from 'react-dom/client';import {useAgentChatGoalRegistry} from 'hook';import {createAgentChatGoalControl} from 'control';
 const { unstable_IdlePriority, unstable_scheduleCallback } = require('scheduler');
 globalThis.__afterGoalWork=()=>new Promise(resolve=>unstable_scheduleCallback(unstable_IdlePriority,resolve));
 const requests=[],errors=[];let registry,control,navigate,unmount,savedControl;const fallbackState={pendingOperationId:null,retryIntent:null};
 window.fetch=(url,init={})=>new Promise(resolve=>{requests.push({url,method:init.method||'GET',conversation:url.split('/')[6],body:init.body?JSON.parse(init.body):null,signal:init.signal,bodyAborted:false,resolve});});
 function Owner({id}){const key=useRef('');key.current='ws:'+id;registry=useAgentChatGoalRegistry({workspaceId:'ws',conversationId:id,authorityIdentity:'tenant:user',activeConversationKeyRef:key,setError:error=>{if(error)errors.push(error)}});control=createAgentChatGoalControl({state:registry.goalControlState,captureScope:registry.captureGoalScope,isScopeCurrent:registry.isGoalScopeCurrent,
 readActiveGoal:()=>registry.activeGoal,readConversationId:()=>id,readIsRunningAgent:()=>false,readIsRunActive:()=>false,readDesktopRunId:()=>null,readCanCancelDesktopRun:()=>false,hasBlockingExclusiveRun:()=>false,stopActiveRun:()=>{},cancelDesktopRun:async()=>({status:'not_required'}),setGoalActionPending:registry.setGoalActionPending,setStudioFeedbackToast:()=>{},setError:error=>{if(error)errors.push(error)},focusComposer:()=>{},postGoalAction:registry.postGoalActionForConversation});return React.createElement('output',null,JSON.stringify(registry.conversationGoals));}
 function App(){const[id,setId]=useState('a'),[visible,setVisible]=useState(true);navigate=setId;unmount=()=>setVisible(false);return visible?React.createElement(Owner,{id}):null;}
 createRoot(document.getElementById('root')).render(${strictMode ? 'React.createElement(React.StrictMode,null,React.createElement(App))' : 'React.createElement(App)'});
 globalThis.__goalRegistryHarness={save:()=>{savedControl=control},invokeSaved:(action='resume')=>{void (action==='complete'?savedControl.completeActiveGoal():savedControl.resumeActiveGoal())},conflict:(index,error='goal_control_conflict')=>requests[index].resolve(new Response(JSON.stringify({ok:false,error}),{status:409,headers:{'content-type':'application/json'}})),resume:()=>{void control.resumeActiveGoal()},navigate:id=>navigate(id),unmount:()=>unmount(),refresh:()=>{void registry.refreshConversationGoals({showList:true})},post:operationId=>{
   const state=registry.goalControlState||fallbackState;state.pendingOperationId=operationId||null;
   if(operationId)registry.setGoalActionPending('resume');
   const scope=registry.captureGoalScope?.();
   void registry.postGoalActionForConversation('a',{action:'resume_goal',goalId:'goal-a',expectedControlRevision:1,intentId:operationId||'intent-a'},scope?{...scope,operationId}:undefined);
 },holdResponseBody:index=>{
   const pending=requests[index];
   const body=new ReadableStream({
     start(controller){
       pending.signal?.addEventListener('abort',()=>{
         pending.bodyAborted=true;
         controller.error(pending.signal.reason);
       },{once:true});
     },
   });
   pending.resolve(new Response(body,{status:200,headers:{'content-type':'application/json'}}));
 },settle:(index,ok,id='goal-a',revision=1)=>{const r=requests[index];const goal={id,workspaceId:'ws',conversationId:r.conversation,objective:id,status:'active',controlState:'running',controlRevision:revision,createdAt:'2026-09-16T00:00:00Z',updatedAt:'2026-09-16T00:00:01Z',evidenceRefs:[]};r.resolve(new Response(JSON.stringify(ok?{ok:true,goals:[goal],activeGoal:goal}:{ok:false,error:'old-request-failed'}),{status:ok?200:500,headers:{'content-type':'application/json'}}));},read:()=>({requests:requests.map(({url,method,conversation,body,bodyAborted,signal})=>({url,method,conversation,body,bodyAborted,signalAborted:!!signal?.aborted})),ids:registry.conversationGoals.map(g=>g.id),errors,pending:registry.goalActionPending,revision:registry.activeGoal?.controlRevision??null})};
 `)}
 await page.addScriptTag({content:`(()=>{const factories={${Object.entries(modules).map(([id,s])=>`${JSON.stringify(id)}:function(module,exports,require,process){${s}\n}`).join(',')}};const cache={};const process={env:{NODE_ENV:'development'}};function require(id){if(cache[id])return cache[id].exports;if(!factories[id])throw Error(id);const m={exports:{}};cache[id]=m;factories[id](m,m.exports,require,process);return m.exports}require('entry')})()`})
 await page.waitForSelector('output',{state:'attached'});await page.waitForFunction(count=>globalThis.__goalRegistryHarness.read().requests.length===count,strictMode?2:1);await page.evaluate(index=>globalThis.__goalRegistryHarness.settle(index,true),strictMode?1:0);await flush(page);return page
}
const flush=(page:Page)=>page.evaluate(()=>(window as any).__afterGoalWork())
for(const operation of ['refresh','post'] as const) for(const ok of [false,true]) test(`mounted ${operation} ${ok?'success':'failure'} from an old A visit cannot publish after A-B-A`,async t=>{
 const page=await mount(t);await page.evaluate(op=>globalThis.__goalRegistryHarness[op](),operation);await flush(page)
 await page.evaluate(()=>globalThis.__goalRegistryHarness.navigate('b'));await flush(page);await page.evaluate(()=>globalThis.__goalRegistryHarness.navigate('a'));await flush(page)
 await page.evaluate(()=>globalThis.__goalRegistryHarness.settle(3,true,'current-goal',3));await flush(page)
 await page.evaluate(ok=>globalThis.__goalRegistryHarness.settle(1,ok,'obsolete-goal',9),ok);await flush(page)
 const result=await page.evaluate(()=>globalThis.__goalRegistryHarness.read());assert.deepEqual(result.errors,[]);assert.deepEqual(result.ids,['current-goal'])
})
test('mounted registry rejects the old operation error even while the same visit stays current',async t=>{
 const page=await mount(t);await page.evaluate(()=>globalThis.__goalRegistryHarness.post('first'));await page.evaluate(()=>globalThis.__goalRegistryHarness.post('second'));await flush(page)
 await page.evaluate(()=>globalThis.__goalRegistryHarness.settle(1,false));await flush(page)
 assert.deepEqual((await page.evaluate(()=>globalThis.__goalRegistryHarness.read())).errors,[])
 assert.equal((await page.evaluate(()=>globalThis.__goalRegistryHarness.read())).pending,'resume')
})
test('mounted registry suppresses errors after unmount',async t=>{
 const page=await mount(t);await page.evaluate(()=>globalThis.__goalRegistryHarness.post());await page.evaluate(()=>globalThis.__goalRegistryHarness.unmount());await flush(page)
 assert.equal((await page.evaluate(()=>globalThis.__goalRegistryHarness.read())).requests[1].signalAborted,false,'unmount does not abort the submitted write')
 await page.evaluate(()=>globalThis.__goalRegistryHarness.settle(1,false));await flush(page)
 assert.deepEqual((await page.evaluate(()=>globalThis.__goalRegistryHarness.read())).errors,[])
})

test('mounted controller completion adopts its own response before releasing pending',async t=>{
 const page=await mount(t);await page.evaluate(()=>globalThis.__goalRegistryHarness.resume());await flush(page)
 await page.evaluate(()=>globalThis.__goalRegistryHarness.settle(1,true,'goal-a',4));await flush(page)
 const result=await page.evaluate(()=>globalThis.__goalRegistryHarness.read());assert.equal(result.pending,null);assert.equal(result.revision,4)
})

test('mounted ambiguous control retry retains the exact DTO after pending-driven rerenders',async t=>{
 const page=await mount(t);await page.evaluate(()=>globalThis.__goalRegistryHarness.resume());await flush(page)
 await page.evaluate(()=>globalThis.__goalRegistryHarness.settle(1,false));await flush(page)
 await page.evaluate(()=>globalThis.__goalRegistryHarness.resume());await flush(page)
 const requests=(await page.evaluate(()=>globalThis.__goalRegistryHarness.read())).requests
 assert.equal(typeof requests[1].body?.intentId,'string');assert.deepEqual(requests[2].body,requests[1].body)
})
test('a held Goal Resume response releases pending at the Studio write deadline', async t => {
  const page = await mount(t, false, true)
  const read = () => page.evaluate(() => globalThis.__goalRegistryHarness.read())
  await page.evaluate(() => globalThis.__goalRegistryHarness.resume())
  await flush(page)
  const initial = await read()
  const first = initial.requests[1]
  assert.equal(first.method, 'POST')
  assert.equal(first.url, '/api/codevalanche/workspaces/ws/conversations/a/goals')
  assert.equal(first.body?.action, 'resume_goal')
  assert.equal(first.body?.expectedControlRevision, 1)
  assert.equal(typeof first.body?.intentId, 'string')
  await page.evaluate(() => globalThis.__goalRegistryHarness.holdResponseBody(1))

  await page.clock.fastForward(GOAL_WRITE_DEADLINE_MS - 5_000)
  assert.equal((await read()).pending, 'resume')
  assert.equal((await read()).requests[1].bodyAborted, false)
  await page.clock.fastForward(5_000)
  await flush(page)

  const expired = await read()
  assert.equal(expired.requests[1].bodyAborted, true, 'the held response body reaches the Studio write deadline')
  assert.equal(expired.pending, null)
  assert.deepEqual(expired.errors, [{ key: 'studio.core.goalControlUnconfirmed' }])
  assert.equal(expired.requests.length, 2, 'the timed-out goal action is not retried automatically')

  await page.evaluate(() => globalThis.__goalRegistryHarness.resume())
  await flush(page)
  const retried = await read()
  assert.equal(retried.requests.length, 3)
  assert.deepEqual(retried.requests[2].body, first.body, 'an explicit retry retains its goal control intent')
  await page.evaluate(() => globalThis.__goalRegistryHarness.settle(2, true, 'goal-a', 4))
  await flush(page)
  const completed = await read()
  assert.equal(completed.pending, null)
  assert.equal(completed.revision, 4)
})

test('mounted control conflict refreshes current goals and the next explicit action uses the new revision',async t=>{
 const page=await mount(t);await page.evaluate(()=>globalThis.__goalRegistryHarness.resume());await flush(page)
 await page.evaluate(()=>globalThis.__goalRegistryHarness.conflict(1));await flush(page)
 assert.equal((await page.evaluate(()=>globalThis.__goalRegistryHarness.read())).requests[2].method,'GET')
 await page.evaluate(()=>globalThis.__goalRegistryHarness.settle(2,true,'goal-a',9));await flush(page)
 const result=await page.evaluate(()=>globalThis.__goalRegistryHarness.read());assert.equal(result.revision,9);assert.equal(result.pending,null)
 assert.deepEqual(result.errors,[{key:'studio.core.goalControlChanged'}])
 await page.evaluate(()=>globalThis.__goalRegistryHarness.resume());await flush(page)
 const requests=(await page.evaluate(()=>globalThis.__goalRegistryHarness.read())).requests
 assert.equal(requests[3].body?.expectedControlRevision,9);assert.notEqual(requests[3].body?.intentId,requests[1].body?.intentId)
})

test('a refused completion shows the goal as it is now and can be asked again',async t=>{
 const page=await mount(t);const read=()=>page.evaluate(()=>globalThis.__goalRegistryHarness.read())
 const complete=async()=>{await page.evaluate(()=>{globalThis.__goalRegistryHarness.save();globalThis.__goalRegistryHarness.invokeSaved('complete')});await flush(page)}
 await complete()
 // The engine's sentence (codevalanche-conversations/src/goals/mod.rs): the goal was changed from the phone or another window.
 await page.evaluate(()=>globalThis.__goalRegistryHarness.conflict(1,'Goal completion conflict: the goal changed after it was reviewed.'));await flush(page)
 assert.equal((await read()).requests[2]?.method,'GET','the goal is read again')
 await page.evaluate(()=>globalThis.__goalRegistryHarness.settle(2,true,'goal-a',9));await flush(page)
 const refused=await read();assert.deepEqual(refused.errors,[{key:'studio.core.goalControlChanged'}]);assert.equal(refused.pending,null);assert.equal(refused.revision,9)
 assert.equal(refused.requests.length,3,'nothing is completed again by itself')
 await complete()
 assert.equal((await read()).requests[3].body?.action,'complete_goal')
})

for (const action of ['resume','complete'] as const) test(`retained ${action} callback from old A visit cannot control replacement after A-B-A`,async t=>{
 const page=await mount(t);
 await page.evaluate(()=>globalThis.__goalRegistryHarness.save());
 await page.evaluate(()=>globalThis.__goalRegistryHarness.navigate('b'));await flush(page);
 await page.evaluate(()=>globalThis.__goalRegistryHarness.navigate('a'));await flush(page);
 await page.evaluate(()=>globalThis.__goalRegistryHarness.settle(2,true,'replacement-goal',9));await flush(page);
 await page.evaluate(action=>globalThis.__goalRegistryHarness.invokeSaved(action),action);await flush(page);
 const result=await page.evaluate(()=>globalThis.__goalRegistryHarness.read());
 assert.equal(result.requests.length,3,JSON.stringify(result.requests));assert.equal(result.pending,null);assert.deepEqual(result.errors,[]);
 await page.evaluate(()=>globalThis.__goalRegistryHarness.resume());await flush(page);
 const current=await page.evaluate(()=>globalThis.__goalRegistryHarness.read());assert.equal(current.requests.length,4);assert.equal(current.requests[3].body?.expectedControlRevision,9);assert.equal(current.pending,'resume');
});

test('retained current-visit callback remains admitted across goal refresh rerenders',async t=>{
 const page=await mount(t);
 await page.evaluate(()=>globalThis.__goalRegistryHarness.save());
 await page.evaluate(()=>globalThis.__goalRegistryHarness.refresh());await flush(page);
 await page.evaluate(()=>globalThis.__goalRegistryHarness.settle(1,true,'goal-a',9));await flush(page);
 await page.evaluate(()=>globalThis.__goalRegistryHarness.invokeSaved());await flush(page);
 const result=await page.evaluate(()=>globalThis.__goalRegistryHarness.read());
 assert.equal(result.requests.length,3);assert.equal(result.requests[2].body?.expectedControlRevision,9);assert.equal(result.pending,'resume');
 await page.evaluate(()=>globalThis.__goalRegistryHarness.settle(2,true,'goal-a',10));await flush(page);
 assert.equal((await page.evaluate(()=>globalThis.__goalRegistryHarness.read())).pending,null);
});

test('StrictMode cleanup and setup preserve current controls and reject aborted initial fetch',async t=>{
 const page=await mount(t,true);
 assert.equal((await page.evaluate(()=>globalThis.__goalRegistryHarness.read())).requests[0].signalAborted,true,'cleanup cancels the previous visit initial read')
 await page.evaluate(()=>globalThis.__goalRegistryHarness.settle(0,false));await flush(page);
 assert.deepEqual((await page.evaluate(()=>globalThis.__goalRegistryHarness.read())).errors,[]);
 await page.evaluate(()=>globalThis.__goalRegistryHarness.resume());await flush(page);
 const result=await page.evaluate(()=>globalThis.__goalRegistryHarness.read());assert.equal(result.requests.length,3);assert.equal(result.pending,'resume');
 await page.evaluate(()=>globalThis.__goalRegistryHarness.settle(2,true,'goal-a',4));await flush(page);
 const done=await page.evaluate(()=>globalThis.__goalRegistryHarness.read());assert.equal(done.revision,4);assert.equal(done.pending,null);assert.deepEqual(done.errors,[]);
});
