import test,{mock} from 'node:test'
import assert from 'node:assert/strict'
import {CompanionOutboundRelayRuntime} from '../outboundRelayRuntime.mjs'

const flush=async(n=30)=>{for(let i=0;i<n;i++)await Promise.resolve()}
const adapterFactory=()=>({dispatch:async packet=>({requestId:packet.requestId,status:200,contentType:'application/json',responseHeaders:{},bodyBase64:''}),close(){}})

function relay(){
 const s={online:true,attempts:[],channels:[],answering:true,adopted:[]}
 s.connect=async options=>{
  s.attempts.push({at:Date.now(),options})
  if(!s.online)throw Error('offline')
  const channel={options,closed:false,sent:[],last:Date.now(),send(v){this.sent.push(v)},close(){if(this.closed)return;this.closed=true;queueMicrotask(()=>options.onClose())},revokeDevice(){},
   probe(){return Promise.resolve(s.answering&&!this.closed)},lastActivityAt(){return this.last}}
  s.channels.push(channel);return channel
 }
 s.adopt=channel=>s.adopted.push(channel)
 return s
}
function runtime(t,s,extra={}){const r=new CompanionOutboundRelayRuntime({adapterFactory,transport:s,random:()=>0.5,sleepCheckMs:0,...extra});t.after(()=>r.stop());return r}

test('retry delays are jittered 1 s -> 5 min and reset only after 30 s stable',async t=>{
 mock.timers.enable({apis:['setTimeout','setInterval','Date'],now:0});t.after(()=>mock.timers.reset())
 const s=relay();s.online=false;const r=runtime(t,s)
 await r.start();await flush()
 const gaps=[]
 for(let i=0;i<10;i++){const before=s.attempts.length,start=Date.now();let waited=0;while(s.attempts.length===before){mock.timers.tick(1000);waited+=1000;await flush()}gaps.push(s.attempts.at(-1).at-start)}
 assert.deepEqual(gaps,[1000,2000,4000,8000,16000,32000,64000,128000,256000,300000])
 // Short-lived connection (<30 s) does not reset the count.
 s.online=true;mock.timers.tick(300000);await flush();assert.equal(r.state.status,'connected')
 mock.timers.tick(29000);s.online=false;s.channels.at(-1).close();await flush()
 let before=s.attempts.length,start=Date.now();while(s.attempts.length===before){mock.timers.tick(1000);await flush()}
 assert.equal(s.attempts.at(-1).at-start,300000,'still backing off after a flapping connection')
 s.online=true;before=s.attempts.length;while(s.attempts.length===before||r.state.status!=='connected'){mock.timers.tick(1000);await flush()}
 mock.timers.tick(30000);s.online=false;s.channels.at(-1).close();await flush()
 before=s.attempts.length;start=Date.now();while(s.attempts.length===before){mock.timers.tick(100);await flush()}
 assert.equal(s.attempts.at(-1).at-start,1000,'30 s stable resets to 1 s')
})

test('wake skips a pending long retry and connects at once',async t=>{
 mock.timers.enable({apis:['setTimeout','setInterval','Date'],now:0});t.after(()=>mock.timers.reset())
 const s=relay();s.online=false;const r=runtime(t,s)
 await r.start();for(let i=0;i<6;i++){const n=s.attempts.length;while(s.attempts.length===n){mock.timers.tick(1000);await flush()}}
 assert.equal(r.state.status,'reconnecting');s.online=true
 const woke=Date.now();await r.wake();assert.equal(r.state.status,'connected');assert.equal(s.attempts.at(-1).at-woke,0)
})

test('wake on a recently active connection only probes it',async t=>{
 const s=relay(),r=runtime(t,s);await r.start();const first=s.channels[0]
 await r.wake();assert.equal(s.attempts.length,1);assert.equal(first.closed,false);assert.equal(r.state.status,'connected')
})

test('wake after long silence replaces a dead socket 150 ms later and serves requests on the winner',async t=>{
 mock.timers.enable({apis:['setTimeout','setInterval','Date'],now:100000});t.after(()=>mock.timers.reset())
 const s=relay(),r=runtime(t,s);await r.start();await flush();const old=s.channels[0];old.last=Date.now()-60000
 old.probe=()=>new Promise(()=>{}) // half-open: never answers
 const waking=r.wake();await flush();assert.equal(s.attempts.length,1)
 mock.timers.tick(149);await flush();assert.equal(s.attempts.length,1);mock.timers.tick(1);await flush();assert.equal(s.attempts.length,2)
 await waking;const fresh=s.channels[1]
 assert.equal(r.state.status,'connected');assert.equal(old.closed,true,'the loser is closed');assert.equal(s.adopted.at(-1),fresh)
 await flush();assert.equal(r.state.status,'connected','the old socket closing does not tear down the winner')
 fresh.options.onRequest({requestId:'req_after_wake',method:'GET',path:'/mirror/runs',deviceHeaders:{}});await flush()
 assert.equal(fresh.sent.at(-1)?.requestId,'req_after_wake');assert.equal(old.sent.length,0)
})

test('wake keeps the existing socket when it answers before the replacement',async t=>{
 mock.timers.enable({apis:['setTimeout','setInterval','Date'],now:100000});t.after(()=>mock.timers.reset())
 const s=relay(),r=runtime(t,s);await r.start();await flush();const old=s.channels[0];old.last=Date.now()-60000
 let answer;old.probe=()=>new Promise(resolve=>answer=resolve);let release
 s.connect=options=>{s.attempts.push({at:Date.now(),options});return new Promise(resolve=>release=()=>{const c={closed:false,send(){},close(){this.closed=true},revokeDevice(){}};s.channels.push(c);resolve(c)})}
 const waking=r.wake();mock.timers.tick(150);await flush();assert.equal(s.attempts.length,2);answer(true);await waking
 assert.equal(s.attempts[1].options.signal.aborted,true);release();await flush()
 assert.equal(s.channels[1].closed,true,'late replacement closed');assert.equal(old.closed,false);assert.equal(s.adopted.at(-1),old);assert.equal(r.state.status,'connected')
})

test('a timer that fires >=10 s late (machine slept) triggers wake',async t=>{
 mock.timers.enable({apis:['setTimeout','setInterval'],now:0});t.after(()=>mock.timers.reset())
 let now=0;const s=relay(),r=runtime(t,s,{sleepCheckMs:5000,now:()=>now});await r.start();await flush()
 let probes=0;s.channels[0].probe=async()=>{probes++;return true}
 now+=5000;mock.timers.tick(5000);await flush();assert.equal(probes,0)
 now+=5000+15000;mock.timers.tick(5000);await flush();assert.equal(probes,1)
})

test('the relay evicting the old desktop socket while the replacement authenticates keeps the replacement',async t=>{
 mock.timers.enable({apis:['setTimeout','setInterval','Date'],now:100000});t.after(()=>mock.timers.reset())
 const s=relay(),r=runtime(t,s);await r.start();await flush();const old=s.channels[0];old.last=Date.now()-60000;old.probe=()=>new Promise(()=>{})
 const connect=s.connect;s.connect=async options=>{const next=await connect(options);old.close();await flush();return next}
 const waking=r.wake();mock.timers.tick(150);await flush();await waking;await flush()
 assert.equal(r.state.status,'connected');assert.equal(s.adopted.at(-1),s.channels[1]);assert.equal(s.channels[1].closed,false);assert.equal(s.attempts.length,2,'no extra reconnect scheduled')
})
