import test from 'node:test';
import assert from 'node:assert/strict';
import {createBrowserRemoteTransport} from '../../lib/browser-remote/browserRemoteTransport.ts';
import {browserRemoteNodeFixture} from '../_helpers/browserRemoteNodeFixture.mjs';

// In-process protocol fixture and test vault; no live PC/Chrome qualification.
const until=async predicate=>{const end=Date.now()+2000;while(!predicate()&&Date.now()<end)await new Promise(resolve=>setImmediate(resolve));assert.ok(predicate(),'controlled protocol condition did not arrive');};
const setup=async(options={})=>{const fixture=await browserRemoteNodeFixture();let attempts=0;class Socket extends fixture.Socket{constructor(url){super(url);attempts++;}}const transport=createBrowserRemoteTransport({pairingStore:fixture.vault,WebSocketImpl:Socket,reconnectDelayMs:5,...options}),states=[];transport.subscribe(state=>states.push(state.status));await transport.connect(fixture.pairing);return {fixture,transport,states,attempts:()=>attempts};};
const write=(requestId,path='/held')=>({method:'POST',path,body:{text:requestId},requestId});

test('HTTP503 stays local to its request while a concurrent write and later read use the same channel',async()=>{
 const {fixture,transport,states,attempts}=await setup();
 try{fixture.holdPath('/held');const pending=transport.request(write('held-through-503')).catch(error=>error);await until(()=>fixture.requests.length===1);fixture.setStatus(503);for(let i=0;i<3;i++)assert.equal((await transport.request({method:'GET',path:'/status'})).status,503);assert.equal(transport.state.status,'connected');assert.equal(attempts(),1);assert.equal(states.includes('unavailable'),false);fixture.setStatus(200);assert.equal((await transport.request({method:'GET',path:'/status'})).status,200);await fixture.releaseReplies();assert.equal((await pending).status,200);assert.equal(attempts(),1);assert.equal(fixture.requests.filter(packet=>packet.path==='/held').length,1);}
 finally{transport.disconnect();await fixture.close();}
});

test('caller abort reports unknown for its delivered write without cancelling another write or reconnecting',async()=>{
 const {fixture,transport,states,attempts}=await setup(),controller=new AbortController();
 try{fixture.holdReplies();const aborted=transport.request({...write('caller-abort','/aborted'),signal:controller.signal}).catch(error=>error),other=transport.request(write('other-write','/other')).catch(error=>error);await until(()=>fixture.requests.length===2);controller.abort();const error=await aborted;assert.equal(error.code,'browser_remote_aborted');assert.equal(error.delivery,'unknown');assert.equal(transport.state.status,'connected');assert.equal(attempts(),1);assert.equal(states.includes('unavailable'),false);await fixture.releaseReplies();assert.equal((await other).status,200);await assert.rejects(transport.request({...write('caller-abort','/aborted')}),error=>error.code==='browser_remote_intent_already_used');assert.equal(fixture.requests.length,2);}
 finally{transport.disconnect();await fixture.close();}
});

test('individual read timeout leaves a later concurrent write on the same channel',async t=>{
 const {fixture,transport,states,attempts}=await setup({timeoutMs:1000});
 try{fixture.holdReplies();t.mock.timers.enable({apis:['setTimeout']});const timed=transport.request({method:'GET',path:'/slow'}).catch(error=>error);await until(()=>fixture.requests.length===1);t.mock.timers.tick(500);const other=transport.request(write('after-slow-read','/other')).catch(error=>error);await until(()=>fixture.requests.length===2);t.mock.timers.tick(500);const error=await timed;assert.equal(error.code,'browser_remote_request_timeout');assert.equal(error.delivery,'refused');assert.equal(transport.state.status,'connected');assert.equal(attempts(),1);assert.equal(states.includes('unavailable'),false);await fixture.releaseReplies();assert.equal((await other).status,200);assert.equal(attempts(),1);}
 finally{transport.disconnect();t.mock.timers.reset();await fixture.close();}
});

test('a real socket close still reports unavailable and reconnects without redispatching its unknown write',async()=>{
 const {fixture,transport,states,attempts}=await setup();
 try{fixture.holdReplies();const pending=transport.request(write('socket-loss')).catch(error=>error);await until(()=>fixture.requests.length===1);fixture.dropPhones();assert.equal((await pending).delivery,'unknown');await until(()=>transport.state.status==='connected'&&attempts()===2);assert.equal(states.includes('unavailable'),true);await assert.rejects(transport.request(write('socket-loss')),error=>error.code==='browser_remote_intent_already_used');assert.equal(fixture.requests.length,1);}
 finally{transport.disconnect();await fixture.close();}
});

test('a local vault failure before socket creation is disconnected and does not manufacture a channel failure',async()=>{
 const fixture=await browserRemoteNodeFixture();let attempts=0;class Socket extends fixture.Socket{constructor(url){super(url);attempts++;}}fixture.vault.save=async()=>{throw Error('owned vault failure');};const transport=createBrowserRemoteTransport({pairingStore:fixture.vault,WebSocketImpl:Socket,reconnectDelayMs:5}),states=[];transport.subscribe(state=>states.push(state.status));
 try{await assert.rejects(transport.connect(fixture.pairing));assert.equal(transport.state.status,'disconnected');assert.equal(states.includes('unavailable'),false);assert.equal(attempts,0);}
 finally{transport.disconnect();await fixture.close();}
});
