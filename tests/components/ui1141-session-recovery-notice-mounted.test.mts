/**
 * ui-1141 (9 Nov 2026), regression from 1.1.41: a large recovery panel opened
 * above "New task" on every start, over a run finished the evening before. The
 * real hook and the real notice are mounted here over a synthetic recovery
 * route; every frame records whether anything was on screen.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {buildCodevalancheChromiumBundle,openCodevalancheChromiumBundle} from '../_helpers/codevalancheChromiumComponentBundle.mts'
import {motionRegressionCss} from '../_helpers/codevalancheMotionRegression.mts'

async function mount(t:test.TestContext, answers:string[]) {
 return openCodevalancheChromiumBundle(t,await buildCodevalancheChromiumBundle({entry:`
 import React from 'react';import{createRoot}from'react-dom/client';import{flushSync}from'react-dom';import{unstable_scheduleCallback,unstable_IdlePriority}from'scheduler';
 import{useCodevalancheSessionRecovery}from'@/app/studio/_components/containers/useCodevalancheSessionRecovery';
 import{CodevalancheSessionRecoveryPanel}from'@/app/studio/_components/CodevalancheSessionRecoveryPanel';
 const run={runId:'run_old',workspaceRoot:'C:/synthetic',observedStatus:'running',correlationId:null};
 const snapshot={schemaVersion:1,revision:3,savedAt:'2026-11-08T19:33:00.000Z',writerId:'old',project:{workspaceId:'ws',workspaceRoot:'C:/synthetic',label:'New task (task)'},conversationId:'conversation_old',draft:null,run};
 const fixture=window.recovery={answers:${JSON.stringify(answers)},reads:0,frames:[],posts:[]};
 window.fetch=(url,init)=>{
  if(url==='/api/codevalanche-desktop/session-recovery'){
   const disposition=fixture.answers[Math.min(fixture.reads,fixture.answers.length-1)];fixture.reads++;
   return Promise.resolve(Response.json({ok:true,configured:true,load:{state:'loaded',source:'current',snapshot,degraded:[]},plan:{run:{runId:run.runId,disposition,status:'running',liveness:'unknown',availableActions:disposition==='interrupted'?['continue_safely','review_changes','end_run']:[],changedFiles:{state:'available',files:[]},finished:[],failed:[],inFlight:[],unverified:[]}}}));
  }
  if(url==='/api/codevalanche-desktop/session-recovery/continue'){fixture.posts.push(JSON.parse(init.body));fixture.answers=['clean'];return Promise.resolve(Response.json({ok:true,state:'performed'}))}
  return Promise.reject(new Error('unexpected synthetic route '+url));
 };
 function Harness(){const recovery=useCodevalancheSessionRecovery({retryDelayMs:20,retries:3});
  React.useEffect(()=>{fixture.hasRead=recovery.hasRead});
  return <CodevalancheSessionRecoveryPanel notice={recovery.notice} onContinue={()=>void recovery.runAction('continue_safely')} onDismiss={recovery.dismiss}/>}
 const root=createRoot(document.getElementById('root'));flushSync(()=>root.render(<Harness/>));
 const observe=()=>{fixture.frames.push(document.querySelector('[data-testid="codevalanche-session-recovery-notice"]')?.getAttribute('data-message')??null)};
 new MutationObserver(observe).observe(document.getElementById('root'),{childList:true,subtree:true,attributes:true});observe();
 fixture.settled=()=>new Promise(resolve=>unstable_scheduleCallback(unstable_IdlePriority,resolve));
 window.__ready=true;
 `}),{viewport:{width:900,height:700},initialCss:await motionRegressionCss(),fakeClock:true})
}
const state=(page:any)=>page.evaluate(()=>{const f=(window as any).recovery;return{reads:f.reads,frames:[...new Set(f.frames)],hasRead:f.hasRead,posts:f.posts.length,text:document.body.innerText}})

test('a run that ended shows nothing, and saving may start',async t=>{
 const{page,errors}=await mount(t,['clean'])
 await page.waitForFunction(()=>(window as any).recovery.hasRead===true)
 const seen=await state(page)
 assert.deepEqual(seen.frames,[null]);assert.equal(seen.reads,1);assert.deepEqual(errors,[])
})

test('a liveness not known yet is asked again quietly and settles as stopped without a flash',async t=>{
 const{page,errors}=await mount(t,['pending','pending','clean'])
 await page.waitForFunction(()=>(window as any).recovery.reads>=3)
 await page.evaluate(() => (window as any).recovery.settled())
 const seen=await state(page)
 assert.equal(seen.hasRead,true,'saving is not held back while liveness is pending (the session saving fix stays)')
 assert.deepEqual(seen.frames,[null],'nothing was ever on screen');assert.equal(seen.reads,3);assert.deepEqual(errors,[])
})

test('a liveness that stays unknown stops asking after the backoff and says nothing',async t=>{
 const{page,errors}=await mount(t,['pending'])
 await page.waitForFunction(()=>(window as any).recovery.reads>=4)
 await page.clock.runFor(200)
 const seen=await state(page)
 assert.equal(seen.reads,4,'the first read and three quiet re-reads, then it stops');assert.deepEqual(seen.frames,[null]);assert.deepEqual(errors,[])
})

test('a run really cut by a crash shows one line with Continue and Dismiss only',async t=>{
 const{page,errors}=await mount(t,['pending','interrupted'])
 await page.waitForSelector('[data-testid="codevalanche-session-recovery-notice"]')
 const seen=await state(page)
 assert.deepEqual(seen.frames,[null,'studio.session.recovery.interrupted'])
 const buttons=await page.$$eval('[data-testid="codevalanche-session-recovery-notice"] button',(nodes:Element[])=>nodes.map(n=>n.getAttribute('data-testid')??n.getAttribute('aria-label')))
 assert.equal(buttons.length,2,`${buttons}`);assert.equal(buttons[0],'codevalanche-session-recovery-continue')
 assert.doesNotMatch(seen.text,/New task \(task\)|End run|Review changes|No files changed/u)
 const height=await page.$eval('[data-testid="codevalanche-session-recovery-notice"]',(n:Element)=>n.getBoundingClientRect().height)
 if(process.env.NOTICE_SHOT)await page.screenshot({path:process.env.NOTICE_SHOT})
 assert.ok(height<=64,`compact: ${height}px`)
 await page.click('[data-testid="codevalanche-session-recovery-continue"]')
 await page.waitForFunction(()=>document.querySelector('[data-testid="codevalanche-session-recovery-notice"]')?.getAttribute('data-message')==='studio.session.recovery.resumed')
 assert.equal((await state(page)).posts,1)
 await page.click('[data-testid="codevalanche-session-recovery-notice"] button')
 await page.waitForFunction(()=>!document.querySelector('[data-testid="codevalanche-session-recovery-notice"]'))
 assert.deepEqual(errors,[])
})
