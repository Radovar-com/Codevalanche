import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import {createRequire} from 'node:module'
import path from 'node:path'
import test from 'node:test'
import ts from 'typescript'
import {chromium,type Page} from '@playwright/test'

/**
 * SETTING A GOAL, MOUNTED (lane L2-C, 2026-09-22).
 *
 * The real goal registry hook and the real goal controller, mounted in a
 * browser the way `codevalanche-studio-goal-registry-mounted` mounts them:
 * the controller's new `setGoal` must post `set_goal`, the server's own
 * snapshot must become the conversation's active goal (what the Goal card
 * renders), and the next control — Pause — must address that goal at its
 * returned revision. From an empty draft the goal must land on the created
 * conversation, which then opens; the draft visit adopts nothing.
 */

const requireRuntime=createRequire(import.meta.url)
const compile=(s:string)=>ts.transpileModule(s,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true}}).outputText
const base='app/studio/_components/containers/'
type Read={placements:Record<string,unknown>[];events:string[];requests:{method:string;conversation:string;body:Record<string,unknown>|null}[];ids:string[];active:{id:string;objective:string;controlState:string;controlRevision:number}|null;errors:unknown[];toasts:string[];opened:string[];created:string[];pending:string|null;outcomes:unknown[]}
declare global {var __goalCreateHarness:{setGoal(objective:string):void;pause():void;respond(index:number,payload:Record<string,unknown>,status?:number):void;read():Read}}

async function mount(t:{after(fn:()=>unknown):void}, conversationId:string):Promise<Page> {
 const browser=await chromium.launch({headless:true});t.after(()=>browser.close());const page=await browser.newPage();const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));t.after(()=>assert.deepEqual(errors,[]))
 await page.route('http://127.0.0.1/goal-create-test',route=>route.fulfill({contentType:'text/html',body:'<div id="root"></div>'}));await page.goto('http://127.0.0.1/goal-create-test')
 const runtime=async(p:string,file:string)=>fs.readFile(path.join(path.dirname(requireRuntime.resolve(p+'/package.json')),'cjs',file),'utf8')
 const state=ts.createSourceFile('state.ts',await fs.readFile(base+'studioConversationChatState.ts','utf8'),ts.ScriptTarget.Latest,true)
 const key=state.statements.find(n=>ts.isFunctionDeclaration(n)&&n.name?.text==='buildStudioChatConversationKey')!.getText(state)
 const contracts=compile(await fs.readFile('lib/agent/codevalancheAgentRuntimeContracts.ts','utf8'))
 const conversationTypes=compile(await fs.readFile('lib/codevalanche/workspace/workspaceConversationTypes.ts','utf8'))
 const localization='exports.createCodevalancheStudioMessage=key=>({key});exports.translateCodevalancheStudio=key=>key;'
 const modules:Record<string,string>={react:await runtime('react','react.development.js'),'react-dom':await runtime('react-dom','react-dom.development.js'),'react-dom/client':await runtime('react-dom','react-dom-client.development.js'),scheduler:await runtime('scheduler','scheduler.development.js'),
  control:compile(await fs.readFile(base+'agentChatGoalControl.ts','utf8')),
  hook:compile(await fs.readFile(base+'useAgentChatGoalRegistry.ts','utf8')),
  './agentChatGoals':compile(await fs.readFile(base+'agentChatGoals.ts','utf8')),
  '../../../../lib/generated/contracts/workspace-routes/index.ts':compile(await fs.readFile('lib/generated/contracts/workspace-routes/index.ts','utf8')),
  '@/lib/client-runtime/codevalancheRouteRequest.ts':compile(await fs.readFile('lib/client-runtime/codevalancheRouteRequest.ts','utf8')),
  './agentChatGoalSnapshots':compile(await fs.readFile(base+'agentChatGoalSnapshots.ts','utf8')),
  './studioConversationChatState':compile(key),
  '@/hooks/useNowMs':'exports.useNowMs=()=>0;',
  '@/lib/agent/codevalancheAgentRuntimeContracts.ts':contracts,
  '../../../../lib/agent/codevalancheAgentRuntimeContracts.ts':contracts,
  '@/lib/codevalanche/workspace/workspaceConversationTypes.ts':conversationTypes,
  '../../../../lib/codevalanche/workspace/workspaceConversationTypes.ts':conversationTypes,
  '@/lib/localization/codevalancheStudioLocalization.ts':localization,
  '../../../../lib/localization/codevalancheStudioLocalization.ts':localization,
  entry:compile(`
  import React from 'react';import {createRoot} from 'react-dom/client';import {useAgentChatGoalRegistry} from 'hook';import {createAgentChatGoalControl} from 'control';
  const { unstable_IdlePriority, unstable_scheduleCallback } = require('scheduler');
  globalThis.__afterGoalWork=()=>new Promise(resolve=>unstable_scheduleCallback(unstable_IdlePriority,resolve));
  const requests=[],errors=[],toasts=[],opened=[],created=[],outcomes=[],placements=[],events=[];let registry,control;
  window.fetch=(url,init={})=>new Promise(resolve=>{requests.push({method:init.method||'GET',conversation:url.split('/')[6],body:init.body?JSON.parse(init.body):null,resolve});});
  function Owner(){const key=React.useRef('ws:${conversationId}');registry=useAgentChatGoalRegistry({workspaceId:'ws',conversationId:'${conversationId}',authorityIdentity:'tenant:user',activeConversationKeyRef:key,setError:error=>{if(error)errors.push(error)}});
   control=createAgentChatGoalControl({state:registry.goalControlState,captureScope:registry.captureGoalScope,isScopeCurrent:registry.isGoalScopeCurrent,
    readActiveGoal:()=>registry.activeGoal,readConversationId:()=>'${conversationId}',readIsRunningAgent:()=>false,readIsRunActive:()=>false,readDesktopRunId:()=>null,readCanCancelDesktopRun:()=>false,hasBlockingExclusiveRun:()=>false,
    stopActiveRun:()=>{},cancelDesktopRun:async()=>({status:'not_required'}),setGoalActionPending:registry.setGoalActionPending,setStudioFeedbackToast:toast=>toasts.push(toast.message),
    setError:error=>{if(error)errors.push(error)},focusComposer:()=>{},postGoalAction:registry.postGoalActionForConversation,
    createConversationForGoal:async objective=>{created.push(objective);return 'conv-new'},openConversation:id=>{opened.push(id);events.push('open:'+id)},
    placeGoalInComposer:placement=>{placements.push(placement);events.push('place:'+placement.conversationId);return true}});
   return React.createElement('output',null,JSON.stringify(registry.conversationGoals));}
  createRoot(document.getElementById('root')).render(React.createElement(Owner));
  globalThis.__goalCreateHarness={
   setGoal:objective=>{void control.setGoal(objective).then(outcome=>outcomes.push(outcome))},
   pause:()=>{void control.pauseActiveGoal()},
   respond:(index,payload,status=200)=>requests[index].resolve(new Response(JSON.stringify(payload),{status,headers:{'content-type':'application/json'}})),
   read:()=>({placements,events,requests:requests.map(({method,conversation,body})=>({method,conversation,body})),ids:registry.conversationGoals.map(g=>g.id),
    active:registry.activeGoal?{id:registry.activeGoal.id,objective:registry.activeGoal.objective,controlState:registry.activeGoal.controlState,controlRevision:registry.activeGoal.controlRevision}:null,
    errors,toasts,opened,created,pending:registry.goalActionPending,outcomes})};
  `)}
 await page.addScriptTag({content:`(()=>{const factories={${Object.entries(modules).map(([id,s])=>`${JSON.stringify(id)}:function(module,exports,require,process){${s}\n}`).join(',')}};const cache={};const process={env:{NODE_ENV:'development'}};function require(id){if(cache[id])return cache[id].exports;if(!factories[id])throw Error(id);const m={exports:{}};cache[id]=m;factories[id](m,m.exports,require,process);return m.exports}require('entry')})()`})
 await page.waitForSelector('output',{state:'attached'})
 return page
}
const flush=(page:Page)=>page.evaluate(()=>(window as any).__afterGoalWork())
const read=(page:Page)=>page.evaluate(()=>globalThis.__goalCreateHarness.read())
function goal(overrides:Record<string,unknown>={}){return {id:'goal_new',workspaceId:'ws',conversationId:'a',objective:'Ship the sign-up page',status:'active',controlState:'running',controlRevision:1,controlReceipts:[],createdAt:'2026-09-22T10:00:00.000Z',updatedAt:'2026-09-22T10:00:00.000Z',evidenceRefs:[],relatedRunIds:[],latestProgressSummary:'Goal created.',...overrides}}

test('mounted: setting a goal adopts the server snapshot as the active goal, and Pause addresses it',async t=>{
 const page=await mount(t,'a')
 await page.waitForFunction(()=>globalThis.__goalCreateHarness.read().requests.length===1)
 await page.evaluate(()=>globalThis.__goalCreateHarness.respond(0,{ok:true,goals:[],activeGoal:null}));await flush(page)
 assert.equal((await read(page)).active,null)

 await page.evaluate(()=>globalThis.__goalCreateHarness.setGoal('  Ship the sign-up page  '));await flush(page)
 let state=await read(page)
 assert.deepEqual(state.requests[1],{method:'POST',conversation:'a',body:{action:'set_goal',objective:'Ship the sign-up page'}})
 assert.equal(state.pending,'set')

 const created=goal()
 await page.evaluate(payload=>globalThis.__goalCreateHarness.respond(1,payload,201),{ok:true,goals:[created],activeGoal:created,goal:created});await flush(page)
 state=await read(page)
 assert.deepEqual(state.ids,['goal_new'])
 assert.deepEqual(state.active,{id:'goal_new',objective:'Ship the sign-up page',controlState:'running',controlRevision:1})
 assert.equal(state.pending,null)
 assert.deepEqual(state.toasts,['studio.goal.setInComposer'])
 assert.deepEqual(state.errors,[])
 assert.deepEqual(state.outcomes,[{ok:true,conversationId:'a',createdConversation:false,placedInComposer:true}])
 assert.deepEqual(state.placements,[{conversationId:'a',objective:'Ship the sign-up page',createdConversation:false,previousObjective:null}])

 await page.evaluate(()=>globalThis.__goalCreateHarness.pause());await flush(page)
 state=await read(page)
 assert.equal(state.requests[2].body?.action,'pause_goal')
 assert.equal(state.requests[2].body?.goalId,'goal_new')
 assert.equal(state.requests[2].body?.expectedControlRevision,1)
 const paused=goal({controlState:'paused',controlRevision:2,updatedAt:'2026-09-22T10:01:00.000Z'})
 await page.evaluate(payload=>globalThis.__goalCreateHarness.respond(2,payload),{ok:true,goals:[paused],activeGoal:paused});await flush(page)
 assert.deepEqual((await read(page)).active,{id:'goal_new',objective:'Ship the sign-up page',controlState:'paused',controlRevision:2})
})

test('mounted: from an empty draft the goal lands on the created conversation, which opens; the draft adopts nothing',async t=>{
 const page=await mount(t,'draft-new');await flush(page)
 assert.equal((await read(page)).requests.length,0,'a draft has no goals to fetch')
 await page.evaluate(()=>globalThis.__goalCreateHarness.setGoal('Ship the sign-up page'));await flush(page)
 let state=await read(page)
 assert.deepEqual(state.created,['Ship the sign-up page'])
 assert.deepEqual(state.requests[0],{method:'POST',conversation:'conv-new',body:{action:'set_goal',objective:'Ship the sign-up page'}})
 const created=goal({conversationId:'conv-new'})
 await page.evaluate(payload=>globalThis.__goalCreateHarness.respond(0,payload,201),{ok:true,goals:[created],activeGoal:created,goal:created});await flush(page)
 state=await read(page)
 assert.deepEqual(state.opened,['conv-new'])
 assert.deepEqual(state.ids,[])
 assert.deepEqual(state.errors,[])
 assert.deepEqual(state.toasts,['studio.goal.setInComposer'])
 assert.equal(state.pending,null)
 assert.deepEqual(state.outcomes,[{ok:true,conversationId:'conv-new',createdConversation:true,placedInComposer:true}])
 assert.deepEqual(state.events,['place:conv-new','open:conv-new'],'the new conversation is seeded before it opens')
})
