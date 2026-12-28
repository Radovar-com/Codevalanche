// The notification sounds over the real modules: fake clock, windows, storage and player. Nothing is played.
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { setImmediate as turn } from 'node:timers/promises'

const app = file => new URL('../../' + file, import.meta.url).href
const fake = globalThis.__soundFixture = { scope: 'synthetic', children: new Map(), runs: [], views: [] }
const stub = {
 'notificationStateRead.ts': 'export const notificationSessionScope=()=>globalThis.__soundFixture.scope',
 'codevalancheDesktopSettingsClient.ts': 'export const fetchCodevalancheDesktopSettings=async()=>({ok:!globalThis.__soundFixture.fail,settings:{notifications:globalThis.__soundFixture.prefs}})',
 'codevalancheSessionStore.ts': 'export const getCodevalancheSessionSnapshot=()=>({session:{tenantId:"test",userId:"demo"}})',
 'codevalancheStudioEngineState.ts': `
   const fixture=globalThis.__soundFixture, state=new Map()
   export const readStudioEngineWorkspaceOverviews=()=>fixture.views,
     readStudioEngineRunningWork=()=>({items:fixture.runs}), readStudioEngineObservedMissions=()=>[],
     subscribeStudioEngineProjectOverviews=()=>()=>{}, subscribeStudioEngineRun=()=>()=>{},
     readStudioEngineRun=id=>state.get(id), ensureStudioEngineRun=id=>{if(!state.has(id))state.set(id,{});return state.get(id)}`,
 'codevalancheSubagentTranscriptStore.ts': 'export const loadCodevalancheSubagentSummaries=async()=>{},readCodevalancheSubagentSummaries=id=>globalThis.__soundFixture.children.get(id)??new Map()',
 'codevalancheObservedRunningWork.ts': 'export const watchObservedRunningWork=()=>()=>{}',
 'useCodevalancheRunningWork.ts': 'export const runningWorkStreamEnabled=false,subscribeCodevalancheRunningWorkAnswers=()=>()=>{}',
 'runningWorkClosedProjects.ts': 'export const observeClosedProjects=()=>({reads:()=>false,release:()=>{}})',
 'useCodevalancheStudioProjectsNotifications.ts': 'export const publishProjectNotifications=()=>{},publishRunningWorkNotifications=()=>{},watchProjectNotificationFocus=()=>()=>{}',
}
registerHooks({resolve(spec,ctx,next){
 const name=spec.split('/').at(-1)
 if(Object.hasOwn(stub,name))return {url:'data:text/javascript,'+encodeURIComponent(stub[name]),shortCircuit:true}
 return next(spec,ctx)
}})
function define(name,value){Object.defineProperty(globalThis,name,{value,configurable:true,writable:true})}
const storage=()=>{const map=new Map();return {getItem:k=>map.get(k)??null,setItem:(k,v)=>map.set(k,String(v)),clear:()=>map.clear(),snapshot:()=>JSON.stringify([...map])}}
const realCrypto=globalThis.crypto
let hashing=0
define('crypto',{subtle:{async digest(...args){hashing++;try{return await realCrypto.subtle.digest(...args)}finally{hashing--}}}})
const memory=storage(),session=storage(),played=[],messages=[],timers=new Map()
const win=Object.assign(new EventTarget(),{localStorage:memory,__cvPlainLaunch:true})
const doc=Object.assign(new EventTarget(),{hasFocus:()=>!!fake.focus,querySelector:()=>fake.voice?{}:null,fullscreenElement:null})
let now=1700000000000,serial=0,lockChain=Promise.resolve(),held=[],locksUsed=0
const locks={
 query:async()=>({held}),
 request(name,options,callback){
   if(callback){
     const token={name}; held.push(token)
     return Promise.resolve(callback()).finally(()=>{held=held.filter(t=>t!==token)})
   }
   locksUsed++
   const next=lockChain.then(()=>options())
   lockChain=next.catch(()=>{})
   return next
 }
}
define('window',win);define('document',doc);define('navigator',{locks});define('location',{search:'',hash:''})
define('performance',{now:()=>1000});define('sessionStorage',session);define('localStorage',memory)
define('fetch',async()=>{throw Error('Network disabled')})
define('BroadcastChannel',class{postMessage(){}close(){}})
define('Audio',class{
 constructor(url){this.url=url;this.paused=true;this.ended=false}
 pause(){this.paused=true}
 async play(){this.paused=false;played.push(this)}
})
define('codevalancheDesktop',{notifications:{publish:async data=>{messages.push(data);return fake.bridge}}})
Date.now=()=>now
define('setTimeout',(fn,delay)=>{const id=++serial;timers.set(id,{fn,at:now+delay});return id})
define('clearTimeout',id=>timers.delete(id))
const base=app('lib/desktop/notifications/desktopSounds.ts')
await import(app('lib/desktop/settings/index.ts'))
const audio=await import(base), second=await import(base+'?window=2')
const {normalizeCodevalancheNotificationSettings:normalize}=await import(app('lib/desktop/settings/notificationAndComposerSettings.ts'))
const {notifyCodevalancheDesktopEvent:notify}=await import(app('lib/desktop/codevalancheDesktopNotificationsClient.ts'))
const {missionCompletion,childCompletion}=await import(app('app/studio/_components/runningWorkResultNotifications.ts'))
const {notifyRunningWorkFailure}=await import(app('app/studio/_components/runningWorkCompletions.ts'))
const target={workspaceId:'synthetic-workspace',conversationId:'synthetic-conversation'}
const event=(kind='question',id='one',extra={})=>({...target,event:kind,eventId:id,providerTaskId:id,...extra})
const queue=(...args)=>audio.queueDesktopSound(event(...args))
const expect=(...names)=>assert.deepEqual(played.map(p=>p.url),names.map(n=>'/sounds/'+n+'.mp3'))
// The work a timer starts leaves the fake clock through module loading, WebCrypto and the lock.
async function settled(){
 for(let quiet=0;quiet<20;quiet++){
   await turn()
   if(hashing)quiet=0
   await lockChain
 }
}
async function tick(ms=3000){
 now+=ms
 let callbacks=0
 for(const [id,t] of timers)if(t.at<=now){timers.delete(id);t.fn();callbacks++}
 if(callbacks){
   await settled()
 }
}
let total=0
const check=(label,fn)=>test(label,async()=>{
 total++; audio.silenceDesktopSounds();second.silenceDesktopSounds()
 audio.setVisibleSoundTarget(null);second.setVisibleSoundTarget(null)
 win.__cvPlainLaunch=true;location.search='';location.hash=''
 played.length=messages.length=0;memory.clear();session.clear();timers.clear()
 doc.fullscreenElement=null;now+=120000;locksUsed=0;navigator.locks=locks
 Object.assign(fake,{scope:'scope-'+total,focus:false,voice:false,fail:false,runs:[],views:[],children:new Map(),
  bridge:{ok:true,delivered:true,deduplicated:false,muted:false,playSound:true,href:'/studio'},prefs:{...normalize({}),sound:true,soundWatchedOnly:false,soundMission:true,soundLaunch:true}})
 await fn()
})
check('settings: off on fresh profile, 60% and selected runs only',()=>{
 const p=normalize(undefined);assert.equal(p.sound,false);assert.equal(p.soundVolume,60);assert.equal(p.soundWatchedOnly,true)
 assert.equal(p.soundMission,false);assert.equal(p.soundLaunch,false)
})
check('legacy completion does not opt into new alerts',()=>{
 const p=normalize({sound:true});assert.equal(p.soundWatchedOnly,false);assert.equal(p.soundFinished,true)
 for(const key of ['soundBlocked','soundDecision','soundMission','soundLaunch'])assert.equal(p[key],false)
})
check('settings: invalid volume and roundtrip',()=>{
 for(const [v,w] of [[-1,0],[150,100],[44.8,45],[NaN,60],['70',60]])assert.equal(normalize({soundVolume:v}).soundVolume,w)
 const prefs=normalize({...fake.prefs,soundVolume:35});assert.deepEqual(normalize(JSON.parse(JSON.stringify(prefs))),prefs)
})
for(const [kind,sound] of [['question','decision'],['approval','decision'],['finished','finished'],['failure','blocked']]){
 check('bridge: '+kind+' -> '+sound,async()=>{
  await notify(event(kind,'id',{soundStillRelevant:()=>true}))
  assert.equal(messages.length,1);assert.equal('soundStillRelevant' in messages[0],false)
  await tick(2999);expect();await tick(1);expect(sound);assert.equal(played[0].volume,0.6)
 })
}
for(const pref of [{sound:false},{enabled:false},{soundVolume:0},{soundDecision:false},{approvalRequests:'never'}]){
 check('silence '+JSON.stringify(pref),async()=>{Object.assign(fake.prefs,pref);queue();await tick();expect()})
}
check('bridge refusal',async()=>{fake.bridge.playSound=false;await notify(event());await tick();expect()})
check('settings read failure',async()=>{fake.fail=true;queue();await tick();expect()})
check('1,000 agent burst: one highest-priority sound',async()=>{
 for(let i=0;i<998;i++)queue('finished','run'+i)
 queue('question','decide');queue('failure','failed');assert.equal(timers.size,1);await tick();expect('blocked')
})
check('1,000+ pending entries preserve a late blocker',async()=>{
 for(let i=0;i<1030;i++)queue('question','q'+i)
 queue('failure','stop');await tick();expect('blocked')
})
check('closed question and cancelled failure suppressed',async()=>{
 queue('question','q',{soundStillRelevant:()=>false});queue('failure','b',{soundStillRelevant:()=>false});await tick();expect()
})
check('one minute global limit, no later replay',async()=>{
 queue();await tick();played[0].ended=true;queue('failure','later');await tick();expect('decision')
 await tick(60000);expect('decision');queue('failure','later');await tick();expect('decision')
 queue('failure','new');await tick();expect('decision','blocked')
})
check('two independent renderer modules with shared receipt lock',async()=>{
 queue();second.queueDesktopSound(event());await tick();expect('decision');assert.equal(locksUsed,2)
 played[0].ended=true;await tick(65000);second.queueDesktopSound(event());await tick();expect('decision')
 assert.ok(!memory.snapshot().includes(target.workspaceId))
})
check('active visible conversation',async()=>{fake.focus=true;audio.setVisibleSoundTarget(target);queue();await tick();expect()})
check('other conversation asking for help',async()=>{fake.focus=true;audio.setVisibleSoundTarget({...target,conversationId:'elsewhere'});queue();await tick();expect('decision')})
check('only when unfocused',async()=>{fake.focus=true;queue('finished');await tick();expect()})
check('session changes while waiting',async()=>{queue();fake.scope='changed';await tick();expect()})
check('degraded lock service fails quiet',async()=>{navigator.locks=undefined;queue();await tick();expect()})
check('voice interrupts active sound and reserves both windows',async()=>{
 audio.previewDesktopSound('decision');const release=audio.reserveVoiceChannel()
 try{assert.ok(played[0].paused);queue();second.queueDesktopSound(event());await tick();expect('decision')}finally{release()}
})
check('fullscreen cancels pending notice',async()=>{
 const dispose=audio.watchDesktopSoundPolicy()
 try{queue();doc.fullscreenElement={};doc.dispatchEvent(new Event('fullscreenchange'));await tick();expect()}
 finally{doc.fullscreenElement=null;doc.dispatchEvent(new Event('fullscreenchange'));dispose()}
})
check('stop while settings are changing',async()=>{
 const dispose=audio.watchDesktopSoundPolicy()
 try{audio.previewDesktopSound('launch');queue();window.dispatchEvent(new Event('codevalanche-desktop-settings-changed'));assert.ok(played[0].paused);await tick();expect('launch')}finally{dispose()}
})
check('volume and mutually exclusive previews',()=>{
 audio.previewDesktopSound('launch',0);expect();audio.previewDesktopSound('mission',25);audio.previewDesktopSound('blocked',50)
 assert.ok(played[0].paused);assert.equal(played[1].volume,.5)
})
check('watch one selected task only',async()=>{
 fake.prefs.soundWatchedOnly=true
 const id=await audio.watchableRun(target,'wanted');assert.ok(id);audio.setWatch(id,true)
 queue('finished','ignore');await tick();expect();queue('finished','wanted');await tick();expect('finished');assert.deepEqual(audio.watches(),[])
})
check('remove a watch before completion',async()=>{
 fake.prefs.soundWatchedOnly=true
 const id=await audio.watchableRun(target,'wanted');audio.setWatch(id,true);audio.setWatch(id,false)
 queue('finished','wanted');await tick();expect()
})
check('silent entry consumes launch',async()=>{fake.focus=true;audio.consumeFirstEntry(false);await audio.playLaunchOnce();expect()})
check('voluntary welcome does not replay at Studio mount',async()=>{fake.focus=true;audio.consumeFirstEntry(true);await audio.playLaunchOnce();expect('launch')})
check('normal launch once',async()=>{fake.focus=true;await audio.playLaunchOnce();audio.silenceDesktopSounds();await audio.playLaunchOnce();expect('launch')})
check('damaged or refused storage never repeats or breaks a sound',async()=>{
 memory.setItem('codevalanche.sound.receipts.v1','{broken');memory.setItem('codevalanche.sound.watches.v1','7')
 assert.deepEqual(audio.watches(),[]);queue();await tick();expect('decision')
 const write=memory.setItem;memory.setItem=()=>{throw new Error('full')}
 try{played[0].ended=true;await tick(65000);queue('question','next');await tick();expect('decision')}finally{memory.setItem=write}
})
check('a voice reservation released twice frees the channel once',async()=>{
 const first=audio.reserveVoiceChannel(),other=audio.reserveVoiceChannel()
 first();first();queue();await tick();expect();other();queue();await tick();expect('decision')
})
check('launch disabled',async()=>{fake.focus=true;fake.prefs.soundLaunch=false;await audio.playLaunchOnce();expect()})
check('deep link and non-primary launch stay silent',async()=>{
 fake.focus=true;location.search='?conversationId=demo';await audio.playLaunchOnce();session.clear();location.search='';win.__cvPlainLaunch=false;await audio.playLaunchOnce();expect()
})

function setupMission(n=3){
 const workers=Array.from({length:n},(_,i)=>({agentId:'agent'+i,conversationId:'conv'+i,attempt:1,status:'verified',runId:'run'+i}))
 const view={threads:workers.map(w=>({threadId:w.agentId,conversationId:w.conversationId})),summary:{counts:{total:n}},coordinatorConversationId:'main',tasks:[],missionResult:{workers,counts:{working:0,waiting:0}}}
 fake.views=[view]
 const complete=()=>missionCompletion({...target,conversationId:'conv0',providerTaskId:'run0'})
 return {workers,view,complete}
}
check('mission: 1,000 successful workers, one C4 despite replay and reordering',async()=>{
 const {workers,complete}=setupMission(1000)
 await complete();workers.reverse();await complete();await tick();expect('mission')
 assert.equal(messages.length,1);assert.equal('missionResult' in messages[0],false)
})
check('mission: opt-out does not fall back to C1',async()=>{
 const {complete}=setupMission();fake.prefs.soundMission=false;await complete();await tick();expect()
})
for(const [title,mutate] of [
 ['waiting for decision',({view})=>view.ownerQuestions=[{state:'open'}]],
 ['one working',({workers})=>workers[1].status='working'],
 ['missing worker',({workers})=>workers.pop()],
 ['queued',({view})=>view.summary.counts.queued=1],
 ['retry pending',({view})=>view.tasks.push({activeAssignment:true,state:'error_retrying'})],
 ['stopped',({workers})=>workers[1].status='stopped'],
 ['refused',({view,workers})=>view.ownerDecisions={open:0,items:[{destination:workers[0],decisionId:'x',outcome:{action:'denied'}}]}],
 ['verification not confirmed',({view})=>view.tasks.push({check:{checking:true}})],
 ['live child',()=>fake.children.set('run0',new Map([['child',{childId:'child',status:'working'}]]))],
 ['worker running in separate view',()=>fake.runs.push({...target,conversationId:'conv1',runId:'run1',liveness:'live',activeChildCount:0})]
]){
 check('mission stays quiet: '+title,async()=>{const mission=setupMission();mutate(mission);await mission.complete();await tick();expect()})
}
for(const [title,mutate] of [
 ['active child',()=>fake.runs.push({...target,conversationId:'conv2',activeChildCount:1})],
 ['reopened verification',({view})=>view.tasks.push({check:{rerunning:true}})],
 ['other attempt',({workers})=>workers[0].attempt++],
 ['new failed child',()=>fake.children.set('run1',new Map([['child',{status:'failed'}]]))],
 ['vanished snapshot',()=>fake.views=[]],
 ['retry after success',({workers})=>workers[1].status='working']
]){
 check('cancel pending C4: '+title,async()=>{
  const mission=setupMission();await mission.complete();assert.equal(timers.size,1);mutate(mission);await tick();expect()
 })
}
check('mission failure yields a blocker, never C4',async()=>{
 const mission=setupMission();mission.workers[2].status='failed';await mission.complete();await tick();expect('blocked')
})
check('work restarts before terminal failure notification',async()=>{
 await notifyRunningWorkFailure({...target,providerTaskId:'attempt1',workspaceName:''})
 fake.runs.push({...target,runId:'attempt2',liveness:'live',activeChildCount:0});await tick();expect()
})
check('children do not upgrade independent work to C4',async()=>{
 fake.children.set('parent',new Map([['a',{childId:'a',status:'done'}]]))
 await childCompletion({...target,workspaceName:'',providerTaskId:'parent'},1);await tick();expect('finished')
})
check('every sound the app can ask for is a shipped MP3',()=>{
 for(const sound of ['finished','decision','blocked','mission','launch']){
   audio.previewDesktopSound(sound)
   const bytes=readFileSync(new URL('../../public'+played.at(-1).url,import.meta.url))
   assert.ok(bytes.length>10000);assert.equal(bytes.subarray(0,3).toString('latin1'),'ID3')
 }
})
