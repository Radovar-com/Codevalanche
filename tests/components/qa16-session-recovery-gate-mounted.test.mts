import assert from 'node:assert/strict'
import test from 'node:test'
import {buildCodevalancheChromiumBundle,openCodevalancheChromiumBundle} from '../_helpers/codevalancheChromiumComponentBundle.mts'

async function mount(t:test.TestContext, writerId = 'new-writer', failedReads = 0, legacy = false) {
 // Create the actual predecessor in a different document of this synthetic
 // profile. The new page must see its confirmed save and its released lock.
 const origin='http://127.0.0.1'
 const previous=await openCodevalancheChromiumBundle(t,await buildCodevalancheChromiumBundle({entry:`
 import React from 'react';import{createRoot}from'react-dom/client';
 import{useCodevalancheSessionAutosave}from'@/app/studio/_components/containers/useCodevalancheSessionAutosave';
 const content={project:{workspaceId:'old',workspaceRoot:'C:/synthetic/old',label:'Old'},conversationId:'old-conversation',draft:null,run:{runId:'synthetic-interrupted-run',workspaceRoot:'C:/synthetic/old',observedStatus:'running',correlationId:null}};
 const recoveredSnapshot={writerId:'old-writer',revision:3};
 window.fetch=async (url,init)=>{
   if(url!=='/api/codevalanche-desktop/session-recovery/snapshot')throw new Error('unexpected synthetic route')
   const saved=JSON.parse(init.body)
   localStorage.setItem('test-prior',JSON.stringify(saved))
   return Response.json({ok:true,state:'saved',revision:saved.revision,savedAt:saved.savedAt})
 }
 function Previous(){
   const save=useCodevalancheSessionAutosave({writerId:'old-writer',content,recoveredSnapshot})
   window.__ready=save.status.state==='saved'
   return null
 }
 createRoot(document.getElementById('root')).render(<Previous/>)
 `}),{origin})
 const prior=await previous.page.evaluate(()=>JSON.parse(localStorage.getItem('test-prior')!))
 assert.equal(prior.revision,4)
 assert.equal(prior.writerId,'old-writer')
 if(legacy) await previous.page.evaluate(()=>{
  localStorage.removeItem('codevalanche-studio:confirmed-writer:v1')
  const old=JSON.parse(localStorage.getItem('test-prior')!)
  localStorage.setItem('test-prior',JSON.stringify({...old,savedAt:'2026-11-07T00:00:00.000Z'}))
 })
 const page=await previous.page.context().newPage()
 await previous.page.close({runBeforeUnload:false})
 return openCodevalancheChromiumBundle(t,await buildCodevalancheChromiumBundle({entry:`
 import React from 'react';import{createRoot}from'react-dom/client';import{flushSync}from'react-dom';
 import{useCodevalancheSessionRecovery}from'@/app/studio/_components/containers/useCodevalancheSessionRecovery';
 import{useCodevalancheSessionSnapshotSource}from'@/app/studio/_components/containers/useCodevalancheSessionSnapshotSource';
 import{useCodevalancheSessionAutosave}from'@/app/studio/_components/containers/useCodevalancheSessionAutosave';
 const subject={tenantId:'synthetic-tenant',userId:'synthetic-user'},writes=[];
 const prior=JSON.parse(localStorage.getItem('test-prior'));
 const oldRun=prior.run;
 const fixture=window.recoveryGate={writes,saved:prior,prior,failedReads:${failedReads}};
 window.fetch=(url,init)=>{
  if(url==='/api/codevalanche-desktop/session-recovery'&&fixture.failedReads>0){fixture.failedReads--;fixture.reads=(fixture.reads||0)+1;return Promise.resolve(Response.json({ok:false,error:'native_lifecycle_unavailable'}))}
  if(url==='/api/codevalanche-desktop/session-recovery')return new Promise(resolve=>fixture.resolveRecovery=(disposition='interrupted')=>resolve(Response.json({ok:true,configured:true,load:{state:'loaded',source:'current',snapshot:prior,degraded:[]},plan:{run:{runId:oldRun.runId,disposition,status:disposition==='clean'?'finished':'interrupted',availableActions:[],changedFiles:{state:'unavailable'},finished:[],failed:[],inFlight:[],unverified:[]}}})));
  if(url==='/api/codevalanche-desktop/session-recovery/snapshot'){const snapshot=JSON.parse(init.body);writes.push(snapshot);if(snapshot.revision<=fixture.saved.revision)return Promise.resolve(Response.json({ok:true,state:fixture.saved.writerId===snapshot.writerId?'stale':'conflict',stored:fixture.saved}));fixture.saved=snapshot;return Promise.resolve(Response.json({ok:true,state:'saved',revision:snapshot.revision,savedAt:snapshot.savedAt}))}
  return Promise.reject(new Error('unexpected synthetic route'));
 };
 const root=createRoot(document.getElementById('root'));
 function Harness(){const[selection,setSelection]=React.useState({workspaceId:'old',conversationId:'old-conversation'});const recovery=useCodevalancheSessionRecovery();
 const content=useCodevalancheSessionSnapshotSource({subject,...selection,workspaceLabel:'Synthetic',workspaceRoot:'C:/synthetic/'+selection.workspaceId,modelAuthorityIdentity:'synthetic-model',recoveredRun:recovery.recoveredRun,recoveryDisposition:recovery.disposition});
 const autosave=useCodevalancheSessionAutosave({writerId:${JSON.stringify(writerId)},content,enabled:recovery.hasRead,recoveredSnapshot:recovery.state.snapshot});
 Object.assign(fixture,{select:()=>flushSync(()=>setSelection({workspaceId:'selected',conversationId:'selected-conversation'})),read:recovery.hasRead,status:autosave.status});return <output>{selection.workspaceId}</output>}
 flushSync(()=>root.render(<Harness/>));fixture.close=()=>{window.dispatchEvent(new Event('pagehide'));flushSync(()=>root.unmount())};window.__ready=true;
 `}),{origin,page})
}

test('selection and pagehide preserve an interrupted pointer while its first read remains unresolved',async t=>{
 const{page,errors}=await mount(t)
 await page.waitForFunction(()=>typeof(window as any).recoveryGate.resolveRecovery==='function')
 await page.evaluate(()=>{const f=(window as any).recoveryGate;f.select();f.close()})
 const state=await page.evaluate(()=>{const f=(window as any).recoveryGate;return{read:f.read,writes:f.writes.length,saved:f.saved}})
 assert.equal(state.read,false);assert.equal(state.writes,0);assert.equal(state.saved.run.runId,'synthetic-interrupted-run');assert.deepEqual(errors,[])
})

test('the first enabled snapshot after recovery reads preserves its interrupted pointer',async t=>{
 const{page,errors}=await mount(t)
 await page.waitForFunction(()=>typeof(window as any).recoveryGate.resolveRecovery==='function')
 await page.evaluate(()=>{const f=(window as any).recoveryGate;f.select();window.dispatchEvent(new Event('pagehide'))})
 const before=await page.evaluate(()=>{const f=(window as any).recoveryGate;return{writes:f.writes.length,read:f.read,saved:f.saved}})
 assert.equal(before.read,false);assert.equal(before.writes,0);assert.equal(before.saved.run.runId,'synthetic-interrupted-run')
 await page.evaluate(()=>(window as any).recoveryGate.resolveRecovery())
 await page.waitForFunction(()=>(window as any).recoveryGate.writes.length>0)
 const after=await page.evaluate(()=>(window as any).recoveryGate.writes[0])
 assert.equal(after.revision,1,'the initial write must not seed itself from a different writer')
 assert.equal(after.project.workspaceId,'selected');assert.equal(after.conversationId,'selected-conversation');assert.equal(after.run?.runId,'synthetic-interrupted-run','the first write after recovery reads must preserve its interrupted run pointer');assert.deepEqual(errors,[])
 await page.waitForFunction(()=>(window as any).recoveryGate.saved.project.workspaceId==='selected')
 assert.equal(await page.evaluate(()=>(window as any).recoveryGate.saved.run?.runId),'synthetic-interrupted-run','the synthetic revision/CAS port also retains the pointer after admission')
})

test('a reloaded document advances its own persisted revision on the first selection save',async t=>{
 const{page,errors}=await mount(t,'old-writer')
 await page.waitForFunction(()=>typeof(window as any).recoveryGate.resolveRecovery==='function')
 await page.evaluate(()=>{const f=(window as any).recoveryGate;f.select();f.resolveRecovery('clean')})
 await page.waitForFunction(()=>(window as any).recoveryGate.writes.length>0)
 const first=await page.evaluate(()=>{
  const f=(window as any).recoveryGate
  return {write:f.writes[0],stored:f.saved,writes:f.writes.length}
 })
 assert.equal(first.write.revision,5,'the first write must advance the recovered same-writer revision')
 assert.equal(first.stored.project.workspaceId,'selected')
 assert.equal(first.stored.conversationId,'selected-conversation')
 assert.equal(first.writes,1,'the selection must save without retrying a stale write')
 assert.deepEqual(errors,[])
})

test('a verified clean recovery may omit its settled run from the first enabled snapshot',async t=>{
 const{page,errors}=await mount(t)
 await page.waitForFunction(()=>typeof(window as any).recoveryGate.resolveRecovery==='function')
 await page.evaluate(()=>{const f=(window as any).recoveryGate;f.select();f.resolveRecovery('clean')})
 await page.waitForFunction(()=>(window as any).recoveryGate.writes.length>0)
 const first=await page.evaluate(()=>(window as any).recoveryGate.writes[0])
 assert.equal(first.project.workspaceId,'selected');assert.equal(first.run,null);assert.deepEqual(errors,[])
})


// ui-1141 (9 Nov 2026): after a restart the app reopened on "New task", the view
// last saved on 8 Nov at 19:33. The recovery read had failed at every launch since
// (its liveness host was not composed yet), saving waits for that read, so the
// whole session saved nothing. A failed read is now asked again until it answers.
test('a recovery read that failed is asked again, and saving resumes on the view that is open',async t=>{
 const{page,errors}=await mount(t,'new-writer',1)
 await page.waitForFunction(()=>typeof(window as any).recoveryGate.resolveRecovery==='function',undefined,{timeout:10_000})
 await page.evaluate(()=>{const f=(window as any).recoveryGate;f.select();f.resolveRecovery('clean')})
 await page.waitForFunction(()=>(window as any).recoveryGate.saved.project.workspaceId==='selected')
 const state=await page.evaluate(()=>{const f=(window as any).recoveryGate;return{reads:f.reads,saved:f.saved}})
 assert.equal(state.reads,1,'the first read failed')
 assert.equal(state.saved.conversationId,'selected-conversation','the view that is open is what the next launch reopens')
 assert.equal(state.saved.writerId,'new-writer','this window took the record over')
 assert.deepEqual(errors,[])
})

test('a session from before writer confirmation saves the interrupted run after an upgrade',async t=>{
 const {page,errors}=await mount(t,'new-writer',0,true)
 await page.waitForFunction(()=>typeof(window as any).recoveryGate.resolveRecovery==='function')
 assert.equal(await page.evaluate(()=>localStorage.getItem('codevalanche-studio:confirmed-writer:v1')),null)
 await page.evaluate(()=>{const f=(window as any).recoveryGate;f.select();f.resolveRecovery()})
 await page.waitForFunction(()=>['saved','conflict'].includes((window as any).recoveryGate.status.state))
 const state=await page.evaluate(()=>{
  const f=(window as any).recoveryGate
  return {state:f.status.state,writes:f.writes,saved:f.saved,marker:localStorage.getItem('codevalanche-studio:confirmed-writer:v1')}
 })
 assert.equal(state.state,'saved')
 assert.equal(state.writes.length,2)
 assert.equal(state.writes[0].revision,1)
 assert.equal(state.writes[0].takeOver,undefined)
 assert.deepEqual(state.writes[1].takeOver,{writerId:'old-writer',revision:4})
 assert.equal(state.saved.revision,5)
 assert.equal(state.saved.writerId,'new-writer')
 assert.equal(state.marker,'new-writer')
 assert.equal(state.saved.conversationId,'selected-conversation')
 assert.equal(state.saved.run?.runId,'synthetic-interrupted-run')
 assert.deepEqual(errors,[])
})
