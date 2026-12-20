import test,{mock} from 'node:test';import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';
import {reconnectDelay,ReconnectBackoff,raceReconnect,RECONNECT_POLICY} from '../../cloudflare/companion/reconnect.mjs';
import {CompanionEncryptedTransport} from '../../cloudflare/companion/transport.mjs';

const text=path=>readFileSync(new URL(`../../${path}`,import.meta.url),'utf8').replace(/\r\n/g,'\n');
const flush=async(n=20)=>{for(let i=0;i<n;i++)await Promise.resolve();};

test('desktop relay copies stay byte-identical to the canonical companion endpoint files',()=>{
 for(const name of ['reconnect.mjs','transport.mjs'])assert.equal(text(`desktop/bridge/relay/${name}`),text(`cloudflare/companion/${name}`),name);
});

test('jittered backoff starts at 1 s, doubles, and never exceeds 5 min',()=>{
 assert.equal(RECONNECT_POLICY.minDelayMs,1000);assert.equal(RECONNECT_POLICY.maxDelayMs,300000);
 for(const r of [0,0.5,1]){assert.ok(reconnectDelay(0,{random:()=>r})>=1000);assert.ok(reconnectDelay(0,{random:()=>r})<=1200);}
 assert.equal(reconnectDelay(3,{random:()=>0.5}),8000);
 assert.equal(reconnectDelay(40,{random:()=>1}),300000);assert.equal(reconnectDelay(40,{random:()=>0}),240000);
 const spread=new Set(Array.from({length:20},(_,i)=>reconnectDelay(4,{random:()=>i/19})));assert.ok(spread.size>10,'delays are jittered');
});

test('backoff resets only after 30 s of stable connection',()=>{
 let now=0;const b=new ReconnectBackoff({random:()=>0.5,now:()=>now});
 assert.deepEqual([b.next(),b.next(),b.next()],[1000,2000,4000]);
 b.connected();now+=29999;assert.equal(b.next(),8000,'a connection shorter than 30 s does not reset');
 b.connected();now+=30000;assert.equal(b.next(),1000,'30 s stable resets to 1 s');
});

function timers(){let t=0;const q=[];return {now:()=>t,setTimer:(fn,ms)=>{const h={at:t+ms,fn,done:false};q.push(h);return h;},clearTimer:h=>{if(h)h.done=true;},async advance(ms){const end=t+ms;for(;;){const next=q.filter(h=>!h.done&&h.at<=end).sort((a,b)=>a.at-b.at)[0];if(!next)break;t=next.at;next.done=true;next.fn();await flush();}t=end;await flush();}};}
function deferred(){let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};}

test('wake after a short idle only probes the existing connection',async()=>{
 const clock=timers();let replaced=0;
 const result=await raceReconnect({probe:async()=>true,replace:async()=>{replaced++;},idleMs:9999,...clock});
 assert.deepEqual(result,{winner:'existing'});await clock.advance(1000);assert.equal(replaced,0);
});

test('wake after >=10 s idle starts a replacement at 150 ms and keeps whichever answers first',async()=>{
 // Replacement first: the silent old socket is abandoned.
 {const clock=timers(),probe=deferred(),starts=[];const replacement={close(){this.closed=true;}};
  const racing=raceReconnect({probe:()=>probe.promise,replace:signal=>{starts.push(clock.now());return Promise.resolve(replacement);},idleMs:10000,...clock});
  await clock.advance(149);assert.deepEqual(starts,[]);await clock.advance(1);assert.deepEqual(starts,[150]);
  assert.deepEqual(await racing,{winner:'replacement',channel:replacement});probe.resolve(true);await flush();assert.equal(replacement.closed,undefined);}
 // Existing answers after the replacement started: replacement aborted, late channel closed.
 {const clock=timers(),probe=deferred(),opened=deferred();let signal;const late={close(){this.closed=true;}};
  const racing=raceReconnect({probe:()=>probe.promise,replace:s=>{signal=s;return opened.promise;},idleMs:60000,...clock});
  await clock.advance(150);assert.ok(signal);probe.resolve(true);assert.deepEqual(await racing,{winner:'existing'});assert.equal(signal.aborted,true);
  opened.resolve(late);await flush();assert.equal(late.closed,true,'the losing replacement is closed cleanly');}
 // Existing answers before 150 ms: no replacement is opened at all.
 {const clock=timers(),probe=deferred();let replaced=0;
  const racing=raceReconnect({probe:()=>probe.promise,replace:async()=>{replaced++;},idleMs:60000,...clock});
  await clock.advance(100);probe.resolve(true);assert.deepEqual(await racing,{winner:'existing'});await clock.advance(1000);assert.equal(replaced,0);}
});

test('a failed probe replaces at once; both failing rejects',async()=>{
 const clock=timers(),fresh={close(){}};const starts=[];
 assert.deepEqual(await raceReconnect({probe:async()=>false,replace:async()=>{starts.push(clock.now());return fresh;},idleMs:0,...clock}),{winner:'replacement',channel:fresh});assert.deepEqual(starts,[0]);
 await assert.rejects(raceReconnect({probe:async()=>false,replace:async()=>{throw Error('offline');},idleMs:60000,...clock}),/offline|relay_probe_failed/);
});

// Phone-role transport over a scripted socket: the relay answers authenticate
// with ready, and answers 'ping' with 'pong' only while `answering` is true.
function scriptedSocket(){
 const state={answering:true,sent:[],sockets:[]};
 class Socket extends EventTarget{readyState=0;constructor(){super();state.sockets.push(this);queueMicrotask(()=>{this.readyState=1;this.dispatchEvent(new Event('open'));});}
  send(s){state.sent.push(s);if(this.readyState!==1)throw Error('closed');if(s==='ping'){if(state.answering)queueMicrotask(()=>this.dispatchEvent(new MessageEvent('message',{data:'pong'})));return;}const m=JSON.parse(s);if(m.type==='authenticate')queueMicrotask(()=>this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({type:'ready',role:'phone',roomId:'room-a',deviceId:'dev_a',epoch:1,keyKind:'device',nextSendSequence:1})})));}
  close(){if(this.readyState===3)return;this.readyState=3;queueMicrotask(()=>this.dispatchEvent(new Event('close')));}}
 return {state,Socket};
}
async function phone(t){
 const {state,Socket}=scriptedSocket();let closed=0;
 const transport=new CompanionEncryptedTransport({enabled:true,url:'wss://relay.example/v1/companion-relay/room-a',roomId:'room-a',device:{roomId:'room-a',deviceId:'dev_a',epoch:1,keyKind:'device',secret:'a'.repeat(64)},replayStore:{load:()=>0,save:()=>{}},WebSocketImpl:Socket});
 const channel=await transport.connect({onResponse(){},onClose(){closed++;}});
 t.after(()=>channel.close());
 return {state,channel,get closed(){return closed;}};
}

test('transport sends a heartbeat after 20 s idle and drops a socket that stays silent 10 s more',async t=>{
 mock.timers.enable({apis:['setTimeout','setInterval','Date'],now:1_000_000});t.after(()=>mock.timers.reset());
 const f=await phone(t);mock.timers.tick(0);await flush();
 const pings=()=>f.state.sent.filter(s=>s==='ping').length;
 mock.timers.tick(19999);await flush();assert.equal(pings(),0,'no ping before 20 s idle');
 mock.timers.tick(1);await flush();assert.equal(pings(),1,'ping at 20 s idle');
 mock.timers.tick(10000);await flush();assert.equal(f.closed,0,'answered heartbeat keeps the socket');
 mock.timers.tick(10000);await flush();assert.equal(pings(),2,'next heartbeat 20 s after the pong');
 f.state.answering=false;
 mock.timers.tick(20000);await flush();assert.equal(pings(),3);
 mock.timers.tick(9999);await flush();assert.equal(f.closed,0);
 mock.timers.tick(1);await flush();assert.equal(f.closed,1,'silent socket closed so the owner reconnects');
});

test('transport probe answers true on pong, false on silence, and reports last activity',async t=>{
 mock.timers.enable({apis:['setTimeout','setInterval','Date'],now:2_000_000});t.after(()=>mock.timers.reset());
 const f=await phone(t);mock.timers.tick(0);await flush();
 assert.equal(typeof f.channel.probe,'function');assert.equal(f.channel.lastActivityAt(),2_000_000);
 mock.timers.tick(5000);assert.equal(await f.channel.probe(),true);assert.equal(f.channel.lastActivityAt(),2_005_000);
 f.state.answering=false;const silent=f.channel.probe({timeoutMs:2000});mock.timers.tick(2000);assert.equal(await silent,false);
 f.channel.close();assert.equal(await f.channel.probe(),false);
});
