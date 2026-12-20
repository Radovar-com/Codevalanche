import {DatabaseSync} from 'node:sqlite';
import {CompanionRoom} from '../../cloudflare/companion/worker.mjs';
import {CompanionEncryptedTransport} from '../../cloudflare/companion/transport.mjs';
import {tokenHash} from '../../cloudflare/companion/crypto.mjs';
import {verifySignedRequest} from '../../desktop/bridge/pairing.mjs';
import {computeBrowserRemoteAuthStamp} from '../../lib/browser-remote/browserRemoteCrypto.ts';

export async function browserRemoteNodeFixture(){
 const db=new DatabaseSync(':memory:'),sockets=[],wire=[],requests=[],jobs=[];
 let alarm=null,status=200,host,held=false,holdPath=null,responseBody=null,responseContentType='application/json';const heldRequests=[],cancelled=new Set();
 const roomId='browser-node-room',url=`wss://relay.example/v1/companion-relay/${roomId}`,secret='a'.repeat(64),deviceId='dev_node';
 const pin=Buffer.alloc(32,1).toString('base64'),pairing={version:1,bridgeId:'0101010101010101',baseUrl:'https://pc.example',tlsSpkiSha256:pin,deviceId,deviceSecret:secret,relay:{v:1,url,roomId,epoch:1}};
 const counters=new Map(),intents=new Map(),stamps=new Map();let selected=null,selectionRevision='0',revoked=false;
 const replay={load:(...key)=>counters.get(JSON.stringify(key))??0,save:(...args)=>{const sequence=args.pop(),key=JSON.stringify(args);if(sequence<=(counters.get(key)??0))throw Error('counter_regression');counters.set(key,sequence);}};
 const vault={replayStore:replay,async load(){return selected&&structuredClone(selected);},async save(value){selected=structuredClone(value);selectionRevision=crypto.randomUUID();return selectionRevision;},async revoke(){revoked=true;selected=null;},async isRevoked(){return revoked;},
  async claimIntent(device,id,captureHash){const previous=intents.get(id);if(previous?.captureHash!==undefined&&previous.captureHash!==captureHash)throw Error('browser_remote_intent_body_mismatch');if(previous&&previous.outcome!=='refused')throw Error('browser_remote_intent_already_used');intents.set(id,{captureHash,outcome:'unknown'});},
  async settleIntent(device,id,outcome){intents.get(id).outcome=outcome;},
  async reserveAuthStamp(identity,revision){if(revoked||selected?.deviceId!==identity.deviceId||selected?.relay.roomId!==identity.roomId||selected?.relay.epoch!==identity.epoch||revision!==selectionRevision)throw Error('browser_remote_authstamp_selection_changed');const key=JSON.stringify(identity),next=computeBrowserRemoteAuthStamp(Date.now(),stamps.get(key)??0);stamps.set(key,next);return next;},
  async selectionRevision(id){return selected?.deviceId===id?selectionRevision:null;},
  replayStoreForSelection(id,revision){const current=()=>{if(selected?.deviceId!==id||selectionRevision!==revision)throw Error('browser_remote_selection_changed');};return {load:(...args)=>{current();return replay.load(...args);},save:(...args)=>{current();return replay.save(...args);}};},
 };
 const ctx={storage:{sql:{exec(sql,...args){const rows=db.prepare(sql).all(...args);return {toArray:()=>rows};}},getAlarm:async()=>alarm,setAlarm:async value=>{alarm=value;},transactionSync(fn){db.exec('BEGIN');try{const result=fn();db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}}},getWebSockets:()=>sockets.filter(s=>s.readyState===1),setWebSocketAutoResponse(){},waitUntil:job=>jobs.push(job)};
 const hostToken='h'.repeat(43),room=new CompanionRoom(ctx,{ROOM_ID:roomId,HOST_TOKEN_SHA256:await tokenHash(hostToken)});
 class Socket extends EventTarget{
  readyState=0;
  constructor(){super();let attachment={role:'pending',deadline:Date.now()+10000};this.server={readyState:1,deserializeAttachment:()=>structuredClone(attachment),serializeAttachment:value=>{attachment=structuredClone(value);},send:value=>{wire.push(value);queueMicrotask(()=>{if(this.readyState===1)this.dispatchEvent(new MessageEvent('message',{data:value}));});},close:()=>this.close()};sockets.push(this.server);queueMicrotask(()=>{this.readyState=1;this.dispatchEvent(new Event('open'));});}
  send(value){wire.push(value);if(this.readyState!==1)throw Error('closed');if(value==='ping'){queueMicrotask(()=>this.dispatchEvent(new MessageEvent('message',{data:'pong'})));return;}void room.webSocketMessage(this.server,value);}
  close(){if(this.readyState===3)return;this.readyState=3;this.server.readyState=3;queueMicrotask(()=>this.dispatchEvent(new Event('close')));}
 }
 const hostCounters=new Map(),hostStore={load:(...args)=>hostCounters.get(JSON.stringify(args))??0,save:(...args)=>{const sequence=args.pop();hostCounters.set(JSON.stringify(args),sequence);}};
 const sendReply=packet=>cancelled.has(packet.requestId)?Promise.resolve():host.send({requestId:packet.requestId,status,contentType:responseContentType,responseHeaders:{},bodyBase64:Buffer.from(typeof responseBody==='string'?responseBody:JSON.stringify(responseBody??{ok:status===200})).toString('base64')});
 host=await new CompanionEncryptedTransport({enabled:true,url,roomId,hostToken,getDevices:()=>[{roomId,deviceId,epoch:1,keyKind:'device',secret}],replayStore:hostStore,WebSocketImpl:Socket}).connect({onCancel:requestId=>cancelled.add(requestId),onRequest:packet=>{
  const body=Buffer.from(packet.bodyBase64,'base64').toString('utf8');
  if(!verifySignedRequest({devices:[{deviceId,secret}]},{method:packet.method,path:packet.path,body,headers:packet.deviceHeaders}).ok)throw Error('fixture HMAC not authenticated');
  requests.push(packet);if(held||packet.path===holdPath){heldRequests.push(packet);return;}
  jobs.push(sendReply(packet));
 }});
 return {pairing,vault,Socket,requests,wire,phoneCount:()=>sockets.filter(s=>s.readyState===1&&s.deserializeAttachment().role==='phone').length,setStatus:value=>{status=value;responseBody=null;responseContentType='application/json';},setResponse:(value,body,contentType='application/json')=>{status=value;responseBody=body;responseContentType=contentType;},holdReplies:()=>{held=true;},holdPath:value=>{holdPath=value;},async releaseReplies(){held=false;holdPath=null;for(const packet of heldRequests.splice(0))await sendReply(packet);},dropPhones(){for(const socket of sockets)if(socket.deserializeAttachment().role==='phone')socket.close();},async close(){host.close();for(const socket of sockets)socket.close();await Promise.allSettled(jobs);db.close();}};
}
