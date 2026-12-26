import assert from 'node:assert/strict'
import test from 'node:test'
import { createAgentChatGoalControl, type AgentChatGoalControlDeps } from '../../app/studio/_components/containers/agentChatGoalControl.ts'
function deferred<T>() { let resolve!: (value:T)=>void;let reject!:(error:Error)=>void;const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no});return{promise,resolve,reject} }
function harness() {
  let scope={workspaceId:'ws',conversationId:'a',visitGeneration:1};let admitted=true
  let goal={id:'goal-a',controlRevision:3,runId:'run-a',updatedAt:'2026-09-16T00:00:00Z'}
  let runId:string|null='run-a', running=false
  const posts:Array<{conversationId:string;body:Record<string,unknown>}> = []
  const cancelled:string[]=[];const feedback:unknown[]=[];const pending:Array<string|null>=[]
  const state={pendingOperationId:null as string|null,retryIntent:null}
  let stop=async()=>{};let post=async():Promise<{ok:boolean;goals?:object[]}>=>({ok:true})
  const deps={state,captureScope:()=>({...scope}),isScopeCurrent:(ticket:typeof scope)=>admitted&&JSON.stringify(ticket)===JSON.stringify(scope),
    readActiveGoal:()=>goal,readConversationId:()=>scope.conversationId,readIsRunningAgent:()=>running,readIsRunActive:()=>false,
    readDesktopRunId:()=>runId,readCanCancelDesktopRun:()=>Boolean(runId),hasBlockingExclusiveRun:()=>false,
    stopActiveRun:()=>stop(),cancelDesktopRun:async()=>{cancelled.push(runId!);return{status:'confirmed' as const}},
    setGoalActionPending:(value:string|null)=>pending.push(value),setStudioFeedbackToast:(toast:unknown)=>feedback.push(toast),
    setError:(error:unknown)=>{if(error)feedback.push(error)},focusComposer:()=>feedback.push('focus'),
    postGoalAction:async(conversationId:string,body:Record<string,unknown>)=>{posts.push({conversationId,body});return post()},
  } as AgentChatGoalControlDeps
  return { deps, get control(){return createAgentChatGoalControl(deps)},posts,cancelled,feedback,pending,invalidate:()=>{admitted=false},
    navigate:(id:string)=>{scope={...scope,conversationId:id,visitGeneration:scope.visitGeneration+1};goal={...goal,id:'goal-'+id,runId:'run-'+id};runId='run-'+id},
    replace:()=>{goal={...goal,id:'goal-new',controlRevision:9,runId:'run-new'};runId='run-new'},
    stopWith:(fn:()=>Promise<void>)=>{running=true;stop=fn},postWith:(fn:()=>Promise<{ok:boolean;goals?:object[]}>)=>{post=fn},
    revise:(controlRevision:number)=>{goal={...goal,controlRevision}},
  }
}
test('goal control captures goal/revision/run before interruption and never cancels a new run',async()=>{
 const h=harness(),wait=deferred<void>();h.stopWith(()=>wait.promise);const action=h.control.pauseActiveGoal();h.replace();wait.resolve();await action
 assert.equal(h.cancelled.includes('run-new'),false)
 assert.equal(h.posts[0]?.body.goalId,'goal-a');assert.equal(h.posts[0]?.body.expectedControlRevision,3);assert.equal(h.posts[0]?.body.runId,'run-a')
 assert.equal(typeof h.posts[0]?.body.intentId,'string')
})
test('navigation during interruption never retargets control to the new conversation',async()=>{
 const h=harness(),wait=deferred<void>();h.stopWith(()=>wait.promise);const action=h.control.pauseActiveGoal();h.navigate('b');wait.resolve();await action
 assert.equal(h.cancelled.length,0);assert.equal(h.posts.some(p=>p.conversationId==='b'),false);assert.deepEqual(h.feedback,[])
})
test('A to B to A cannot publish a response or clear the new visit pending owner',async()=>{
 const h=harness(),first=deferred<{ok:boolean}>(),second=deferred<{ok:boolean}>();h.postWith(()=>first.promise);const old=h.control.resumeActiveGoal()
 h.navigate('b');h.navigate('a');h.postWith(()=>second.promise);const newer=h.control.resumeActiveGoal();first.resolve({ok:true});await old
 assert.deepEqual(h.feedback,[]);assert.deepEqual(h.pending,['resume','resume'])
 second.resolve({ok:true});await newer;assert.equal(h.pending.at(-1),null)
})
test('overlapping controls in one visit release pending only for their own operation',async()=>{
 const h=harness(),first=deferred<{ok:boolean}>(),second=deferred<{ok:boolean}>();h.postWith(()=>first.promise);const old=h.control.resumeActiveGoal()
 h.postWith(()=>second.promise);const newer=h.control.resumeActiveGoal();first.resolve({ok:true});await old
 assert.deepEqual(h.pending,['resume','resume']);assert.deepEqual(h.feedback,[])
 second.resolve({ok:true});await newer;assert.equal(h.pending.at(-1),null)
})
test('retry after an ambiguous post reuses the exact intent through a controller rerender',async()=>{
 const h=harness();let attempt=0;h.postWith(async()=>{if(attempt++===0)throw Error('connection lost after commit');return{ok:true}})
 await h.control.resumeActiveGoal().catch(()=>undefined);await h.control.resumeActiveGoal()
 assert.equal(h.posts.length,2);assert.equal(typeof h.posts[0].body.intentId,'string');assert.deepEqual(h.posts[1].body,h.posts[0].body)
})

// 26 Dec 2026: a Pause whose reply was lost, then a new objective for the same goal. The next Pause
// repeated the first one: it stopped no run and said "paused" about a goal that was running.
test('a pause after the goal moved on is a new request, not the lost one again',async()=>{
 const h=harness();h.postWith(async()=>{throw Error('connection lost after commit')});await h.control.pauseActiveGoal()
 h.revise(5);h.postWith(async()=>({ok:true,goals:[{id:'goal-a',status:'active',controlState:'paused'}]}))
 assert.equal((await h.control.pauseActiveGoal())?.ok,true)
 assert.equal(h.posts[1].body.expectedControlRevision,5);assert.notEqual(h.posts[1].body.intentId,h.posts[0].body.intentId)
 assert.deepEqual(h.cancelled,['run-a','run-a'],'the run working now is stopped too')
})
for(const [action,now] of [['pause',{status:'active',controlState:'running'}],['stop',{status:'active',controlState:'running'}],
 ['resume',{status:'active',controlState:'paused'}],['resume',{status:'complete',controlState:'running'}]] as const)
test(`a repeated ${action} answered with a goal that is ${now.status} and ${now.controlState} is not announced as done`,async()=>{
 const h=harness();h.postWith(async()=>({ok:true,goals:[{id:'goal-a',...now}]}))
 assert.equal((await h.control.setActiveGoalControlState(action))?.ok,false)
 assert.deepEqual(h.feedback,[{key:'studio.core.goalControlChanged'}])
})

test('a control invoked from an obsolete scope cannot take pending ownership',async()=>{
 const h=harness();h.invalidate();await h.control.resumeActiveGoal();await h.control.completeActiveGoal();assert.deepEqual(h.pending,[]);assert.deepEqual(h.feedback,[]);assert.equal(h.posts.length,0)
})

test("draft creation retries reuse the visit key, but identical titles on new visits are independent",async()=>{
 const h=harness()
 h.navigate("draft-new")
 const keys:string[]=[]
 h.deps.createConversationForGoal=async (...args)=>{
   const [,key]=Array.from(args) as string[]
   keys.push(key)
   return keys.length===1 ? null : "target-"+keys.length
 }
 assert.equal((await h.control.setGoal("Same")).ok,false)
 assert.equal((await h.control.setGoal("Same")).ok,true)
 h.navigate("different")
 h.navigate("draft-new")
 assert.equal((await h.control.setGoal("Same")).ok,true)
 assert.ok(keys[0])
 assert.equal(keys[0],keys[1])
 assert.notEqual(keys[1],keys[2])
 assert.deepEqual(h.posts.map(p=>p.conversationId),["target-2","target-3"])
})
test("a reply for a goal from the previous visit cannot clear the current composer",async()=>{
 const h=harness(),late=deferred<{ok:boolean}>()
 h.postWith(()=>late.promise)
 const old=h.control.setGoal("Older")
 h.navigate("b")
 late.resolve({ok:true})
 assert.deepEqual(await old,{ok:false})
 assert.deepEqual(h.feedback,[])
})
