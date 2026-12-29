import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import {createRequire} from 'node:module'
import path from 'node:path'
import test from 'node:test'
import ts from 'typescript'
import {chromium,type Page} from '@playwright/test'
import {addGeneratedContractModules} from '../_helpers/generatedContractModules.mts'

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
 await addGeneratedContractModules(modules)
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
 // The engine keeps a receipt of the action, bound to the request's own intent.
 const receipt={intentId:state.requests[2].body!.intentId,actorId:'user',expectedControlRevision:1,resultControlRevision:2,controlState:"paused",reason:state.requests[2].body!.reason??null,runId:state.requests[2].body!.runId??null}
 const paused=goal({controlState:'paused',controlRevision:2,controlReceipts:[receipt],updatedAt:'2026-09-22T10:01:00.000Z'})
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

test("draft goal from the Studio keyboard has one create while Enter repeats across renders", async t => {
  const { onboardingBrowserBundle } = await import("../components/onboardingBrowserFixture.mts")
  const browser = await chromium.launch({headless:true})
  t.after(() => browser.close())
  const page = await browser.newPage()
  const errors: string[] = []
  page.on("pageerror",e=>errors.push(e.message))
  await page.route("**/*",route=>route.request().url()==="http://127.0.0.1/goal-keyboard"
    ? route.fulfill({contentType:"text/html",body:'<div id="root"></div>'})
    : route.abort())
  const localization="exports.createCodevalancheStudioMessage=key=>({key});exports.translateCodevalancheStudio=k=>k"
  const bundle=await onboardingBrowserBundle(`
    import React from 'react'
    import {createRoot} from 'react-dom/client'
    import {useCodevalancheStudioComposerSubmitActions} from '@/app/studio/_components/useCodevalancheStudioComposerSubmitActions'
    import {createAgentChatGoalControl} from '@/app/studio/_components/containers/agentChatGoalControl'
    import {createAgentChatGoalConversation} from '@/app/studio/_components/containers/agentChatGoalConversation'
    import {useAgentChatGoalRegistry} from '@/app/studio/_components/containers/useAgentChatGoalRegistry'
    const local={id:'creator-local:dense',label:'Dense',modelChoice:{driverId:'creator-local',modelId:'dense',connectionId:'local-A',harnessId:'codex'}}
    const creation=[],posts=[],opened=[],problems=[]
    window.proof={creation,posts,opened,problems}
    let release
    const hold=new Promise(r=>release=r)
    window.releaseCreate=release
    const setError=e=>{if(e)problems.push(e)}
    window.fetch=async (url,options)=>{
      const body=JSON.parse(options.body)
      if(url.endsWith('/conversations')){
        creation.push(body)
        await hold
        return Response.json({conversation:{id:'conversation-'+creation.length}},{status:201})
      }
      if(!url.endsWith('/goals'))throw Error(url)
      posts.push({url,body})
      const goal={id:'goal_new',conversationId:'conversation-1',workspaceId:'workspace',status:'active',
          controlState:'running',controlRevision:1,objective:body.objective}
      return Response.json({ok:true,activeGoal:goal,goal,goals:[goal]},{status:201})
    }
    function Composer(){
      const form=React.useRef(null),text=React.useRef(null),empty=React.useRef(null),owner=React.useRef({id:'fixture'})
      const [body,setBody]=React.useState('')
      const key=React.useRef('workspace:draft-new')
      const registry=useAgentChatGoalRegistry({workspaceId:'workspace',conversationId:'draft-new',authorityIdentity:'synthetic',activeConversationKeyRef:key,setError})
      const control=createAgentChatGoalControl({state:registry.goalControlState,
        captureScope:registry.captureGoalScope,isScopeCurrent:registry.isGoalScopeCurrent,
        readActiveGoal:()=>registry.activeGoal,readIsRunActive:()=>false,hasBlockingExclusiveRun:()=>false,
        setGoalActionPending:registry.setGoalActionPending,setStudioFeedbackToast:()=>{},setError,
        postGoalAction:registry.postGoalActionForConversation,
        createConversationForGoal:async (objective,idempotencyKey)=>{
          const result=await createAgentChatGoalConversation({workspaceId:'workspace',objective,idempotencyKey,fetchImpl:window.fetch})
          return result.ok?result.conversationId:null
        },
        openConversation:id=>opened.push(id),
      })
      const actions=useCodevalancheStudioComposerSubmitActions({input:{selectedWorkspace:{id:'workspace'},conversationId:'draft-new',onSetConversationGoal:control.setGoal,selectedChatModel:local,agentPrompt:body,chatInputRef:text,chatModelsStatus:'live',onChangeAgentPrompt:setBody,onComposerValidationError:()=>{},onStopAgentRun:()=>{},onRunAgentLoop:event=>{event.preventDefault();throw new Error('unexpected chat submission')}},composerKeymap:{},composerDensityScale:1,composerFormRef:form,fileInputRef:empty,folderInputRef:empty,voiceFinishRef:empty,voiceModeOwnerRef:owner,composerTriggerMenu:null,dismissComposerTriggerMenu:()=>{},focusComposerAt:()=>{},executeSlashCommand:()=>{},selectComposerWorkspace:()=>{},slashCommandOptions:[],slashCommandActiveIndex:0,slashCommandMenuOpen:false,slashCommandMenuRef:empty,setSlashCommandActiveIndex:()=>{},setSlashCommandTrigger:()=>{},isNewConversationDraft:true,isVoiceRecording:false,canSubmitPrompt:true,canQueuePrompt:false,canSubmitComposerPrompt:value=>value.trim().length>0,composerReadOnlyReason:null,composerReferenceBlockingNotice:null,composerAttachmentAffordance:{disabledReason:null},hasUploadingAttachments:false,fastModeAvailability:{available:false,bindingKey:null},fastModeBindingKey:null,fastModeEnabled:false,handleAdoptFolder:()=>{},handleCreateContextWorkspace:()=>{},selectDraftConversationWorkspace:()=>{},pendingFolderPath:null,setPendingFolderPath:()=>{},composerExecutionContext:{kind:'workspace'},setEnvironmentSelection:()=>{},previewAttachment:()=>{},closeAttachmentPreview:()=>{},adjustAttachmentPreviewZoom:()=>{}});
      return <form ref={form} onSubmit={actions.handleComposerFormSubmit}><textarea ref={text} value={body} onChange={e=>setBody(e.target.value)} onKeyDown={actions.handleComposerKeyDown}/><button type='submit'>Send</button></form>;

    }
    createRoot(document.getElementById('root')).render(<Composer/>)
  `, {
    "./useCodevalancheStudioComposerEditorLayout":"exports.useCodevalancheStudioComposerEditorLayout=()=>{}",
    "./useCodevalancheChatAttachmentPreview":"exports.useCodevalancheChatAttachmentPreviewLifecycle=()=>{}",
    "./CodevalancheComposerVoiceRecorder":"exports.finishCodevalancheVoiceRecordingThenSubmit=()=>{throw Error('voice')}",
    "./studioConversationChatState":"exports.buildStudioChatConversationKey=(w,c)=>w+':'+c",
    "@/lib/client-runtime/codevalancheRouteRequest.ts":"exports.codevalancheRouteFetch=(...args)=>window.fetch(...args)",
    "../../../../lib/client-runtime/codevalancheRouteRequest.ts":"exports.codevalancheRouteFetch=(...args)=>window.fetch(...args)",
    "@/lib/localization/codevalancheStudioLocalization.ts":localization,
    "../../../../lib/localization/codevalancheStudioLocalization.ts":localization,
  })
  await page.goto("http://127.0.0.1/goal-keyboard")
  await page.addScriptTag({content:bundle})
  const box=page.getByRole("textbox")
  await box.fill("/goal Ship this page")
  await box.press("Enter")
  await page.waitForFunction(()=>(window as any).proof.creation.length===1)
  await box.press("Enter")
  await page.evaluate(()=>new Promise<void>(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r()))))
  const pending=await page.evaluate(()=>(window as any).proof)
  await page.evaluate(()=>(window as any).releaseCreate())
  await page.waitForFunction(()=>(window as any).proof.opened.length>0)
  const proof=await page.evaluate(()=>(window as any).proof)
  assert.deepEqual(errors,[])
  assert.deepEqual(proof.problems,[])
  assert.equal(pending.creation.length,1)
  assert.equal(pending.posts.length,0)
  assert.equal(proof.creation.length,1)
  assert.ok(proof.creation[0].idempotencyKey)
  assert.equal(proof.posts.length,1)
  assert.match(proof.posts[0].url,/\/conversation-1\/goals$/)
  assert.equal(proof.posts[0].body.objective,"Ship this page")
  assert.deepEqual(proof.opened,["conversation-1"])
})

test("mounted: competing goal edits post the reviewed revision and the loser sees the winner", async t=>{
  const page=await mount(t,"a")
  const before=goal({objective:"Initial"})
  await page.waitForFunction(()=>globalThis.__goalCreateHarness.read().requests.length===1)
  await page.evaluate(g=>globalThis.__goalCreateHarness.respond(0,{ok:true,activeGoal:g,goals:[g]}),before)
  await flush(page)
  await page.evaluate(()=>{
    globalThis.__goalCreateHarness.setGoal("First")
    globalThis.__goalCreateHarness.setGoal("Second")
  })
  await flush(page)
  const sent=(await read(page)).requests.slice(1).map(r=>r.body)
  assert.deepEqual(sent,["First","Second"].map(objective=>({
    action:"set_goal",objective,goalId:"goal_new",expectedControlRevision:1,
  })))
  const winner=goal({objective:"First",controlRevision:2})
  await page.evaluate(g=>{
    globalThis.__goalCreateHarness.respond(1,{ok:true,activeGoal:g,goals:[g],goal:g},201)
    globalThis.__goalCreateHarness.respond(2,{ok:false,error:"goal_control_conflict"},409)
  },winner)
  await flush(page)
  assert.equal((await read(page)).requests[3]?.method,"GET")
  await page.evaluate(g=>globalThis.__goalCreateHarness.respond(3,{ok:true,activeGoal:g,goals:[g]}),winner)
  await flush(page)
  const done=await read(page)
  assert.deepEqual(done.toasts,[])
  assert.deepEqual(done.errors,[{key:"studio.core.goalControlChanged"}])
  assert.equal(done.active?.objective,"First")
  assert.equal(done.pending,null)
})

test("mounted: a mismatching successful reply never confirms a different objective",async t=>{
  const page=await mount(t,"a")
  await page.waitForFunction(()=>globalThis.__goalCreateHarness.read().requests.length===1)
  await page.evaluate(()=>globalThis.__goalCreateHarness.respond(0,{ok:true,goals:[],activeGoal:null}))
  await flush(page)
  await page.evaluate(()=>globalThis.__goalCreateHarness.setGoal("Requested"))
  await flush(page)
  await page.evaluate(g=>globalThis.__goalCreateHarness.respond(1,{ok:true,activeGoal:g,goals:[g],goal:g},201),goal())
  await flush(page)
  const done=await read(page)
  assert.deepEqual(done.toasts,[])
  assert.deepEqual(done.placements,[])
  assert.deepEqual(done.errors,[{key:"studio.core.goalControlUnconfirmed"}])
  assert.deepEqual(done.outcomes,[{ok:false}])
  assert.equal(done.active,null)
})

test("mounted: late failure after the newer save won cannot clear it or claim another confirmation",async t=>{
  const page=await mount(t,"a")
  await page.waitForFunction(()=>globalThis.__goalCreateHarness.read().requests.length===1)
  await page.evaluate(()=>globalThis.__goalCreateHarness.respond(0,{ok:true,activeGoal:null,goals:[]}))
  await flush(page)
  await page.evaluate(()=>{
    globalThis.__goalCreateHarness.setGoal("First")
    globalThis.__goalCreateHarness.setGoal("Second")
  })
  await flush(page)
  const winner=goal({objective:"Second"})
  await page.evaluate(g=>globalThis.__goalCreateHarness.respond(2,{ok:true,activeGoal:g,goals:[g],goal:g},201),winner)
  await flush(page)
  await page.evaluate(()=>globalThis.__goalCreateHarness.respond(1,{ok:false,error:"goal_control_conflict"},409))
  await flush(page)
  const done=await read(page)
  assert.equal(done.requests.length,3)
  assert.deepEqual(done.toasts,["studio.goal.setInComposer"])
  assert.deepEqual(done.errors,[])
  assert.equal(done.active?.objective,"Second")
  assert.equal(done.pending,null)
})

test("mounted: a capacity refusal on a new draft and an existing conversation is explicit",async t=>{
  for(const id of ["draft-new","a"]){
    const page=await mount(t,id)
    if(id==="a"){
      await page.waitForFunction(()=>globalThis.__goalCreateHarness.read().requests.length===1)
      await page.evaluate(()=>globalThis.__goalCreateHarness.respond(0,{ok:true,activeGoal:null,goals:[]}))
      await flush(page)
    }
    await page.evaluate(()=>globalThis.__goalCreateHarness.setGoal("New"))
    await flush(page)
    await page.evaluate(i=>globalThis.__goalCreateHarness.respond(i,{ok:false,error:"goal_capacity_reached"},409),id==="a"?1:0)
    await flush(page)
    const done=await read(page)
    assert.deepEqual(done.errors,["studio.goal.capacityReached"])
    assert.deepEqual(done.toasts,[])
    assert.deepEqual(done.opened,[])
    assert.equal(done.active,null)
    assert.equal(done.pending,null)
  }
})
