import {deriveCredentials,fragment,Reassembler,seal,open,id,validateCryptoProvider} from './crypto.mjs';
function config(c){const u=new URL(c.url);if(u.protocol!=='wss:'||u.username||u.password||u.search||u.hash||u.pathname!==`/v1/companion-relay/${c.roomId}`||!id(c.roomId))throw Error('relay_config_invalid');}
function deferred(){let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return {promise,resolve,reject};}
/** Endpoint channel; maintained WebCrypto and injected standard WebSocket.
 * Owner config/registry supplies keys. No received packet can enroll a device.
 * D4 owns retries and bridge authorization; this channel never retries sends. */
export class CompanionEncryptedTransport{
 constructor({enabled=false,WebSocketImpl=globalThis.WebSocket,...options}){config(options);this.options=options;this.WebSocket=WebSocketImpl;this.enabled=enabled;Object.defineProperty(this,'cryptoProvider',{value:options.cryptoProvider??globalThis.crypto});}
 async connect({signal,onRequest=()=>{},onCancel=()=>{},onClose=()=>{},onResponse=this.options.onResponse}={}){
  if(!this.enabled||signal?.aborted)throw Error('relay_off');
  const c=this.options,provider=validateCryptoProvider(this.cryptoProvider);if(typeof c.replayStore?.load!=='function'||typeof c.replayStore?.save!=='function')throw Error('relay_replay_store_required');
  const role=c.device?'phone':'desktop',socket=new this.WebSocket(c.url),ready=deferred(),pendingControls=new Map(),keys=new Map(),sequences=new Map(),routes=new Map(),assembly=new Reassembler({cryptoProvider:provider}),pairReplies=new Map(),acceptedPairs=new Map(),consumedPairs=new Map(),phonePairRequests=new Set();
  const sendDirection=role==='desktop'?'desktop_to_phone':'phone_to_desktop',receiveDirection=role==='desktop'?'phone_to_desktop':'desktop_to_phone';
  async function remembered(d,direction){const value=await c.replayStore.load(d.roomId,d.deviceId,d.epoch,direction);if(!Number.isSafeInteger(value)||value<0)throw Error('relay_replay_store_invalid');return value;}
  let closed=false,active=false,sendChain=Promise.resolve(),readChain=Promise.resolve(),staged=[],stagedBytes=0,sendBytes=0,sendCount=0,activationTimer,connectTimer,pingTimer,lastInbound=Date.now(),inbound=0;const probes=new Set();
  const fail=()=>{
   if(closed)return;closed=true;clearTimeout(activationTimer);clearTimeout(connectTimer);clearTimeout(pingTimer);for(const p of [...probes])p(false);signal?.removeEventListener('abort',fail);
   ready.reject(Error('relay_disconnected'));for(const p of pendingControls.values()){clearTimeout(p.timer);p.reject(Error('relay_disconnected'));}for(const p of pairReplies.values()){p.active=false;p.received.reject(Error('relay_disconnected'));}for(const p of acceptedPairs.values()){p.active=false;clearTimeout(p.timer);}acceptedPairs.clear();pairReplies.clear();phonePairRequests.clear();pendingControls.clear();keys.clear();routes.clear();assembly.clear();staged=[];stagedBytes=0;
   try{socket.close();}catch{}try{onClose();}catch{}
  };
  signal?.addEventListener('abort',fail,{once:true});socket.addEventListener('close',fail);socket.addEventListener('error',fail);
  function raw(packet){if(closed||socket.readyState!==1)throw Error('relay_disconnected');socket.send(JSON.stringify(packet));}
  function control(packet){const d=deferred(),controlId=provider.randomUUID();d.timer=setTimeout(()=>{pendingControls.delete(controlId);d.reject(Error('relay_control_timeout'));fail();},8000);pendingControls.set(controlId,d);try{raw({...packet,controlId});}catch{fail();}return d.promise;}
  async function enroll(d){
   if(d.roomId!==c.roomId)throw Error('relay_device_room');const credential=await deriveCredentials(d,provider);
   const m=await control({type:'device.register',deviceId:d.deviceId,epoch:d.epoch,keyKind:d.keyKind,routeTokenHash:credential.routeTokenHash,...(d.keyKind==='pair'?{expiresAtMs:d.expiresAtMs}:{})});
   if(m.type!=='registered'||m.device.deviceId!==d.deviceId||m.device.epoch!==d.epoch||!Number.isSafeInteger(m.device.nextSendSequence)||m.device.nextSendSequence<1)throw Error('relay_registration_invalid');
   keys.set(d.deviceId,structuredClone(d));sequences.set(d.deviceId,Math.max(m.device.nextSendSequence,await remembered(d,sendDirection)+1));
  }
  async function syncDevices(existing=[]){
   const devices=await c.getDevices();if(!Array.isArray(devices)||devices.length>256)throw Error('relay_registry_invalid');
   const ids=new Set(devices.map(d=>d.deviceId));if(ids.size!==devices.length)throw Error('relay_registry_invalid');
   for(const old of existing)if(!ids.has(old.deviceId))await control({type:'device.revoke',deviceId:old.deviceId,epoch:old.epoch});
   for(const d of devices){if(pairReplies.has(d.deviceId)||(consumedPairs.get(d.deviceId)?.epoch??0)>=d.epoch)continue;const previous=keys.get(d.deviceId);if(!previous||JSON.stringify(previous)!==JSON.stringify(d))await enroll(d);}
   for(const [deviceId,d]of keys)if(!ids.has(deviceId)){
    const pending=d.keyKind==='pair'?[...acceptedPairs.values()].filter(p=>p.active&&p.key===d):[];
    for(const p of pending)p.sequence=sequences.get(deviceId);
    keys.delete(deviceId);sequences.delete(deviceId);
    if(pending.length){consumedPairs.set(deviceId,d);continue;}
    await control({type:'device.revoke',deviceId,epoch:d.epoch});
   }
  }
  function releaseAccepted(requestId){const p=acceptedPairs.get(requestId);if(!p)return;clearTimeout(p.timer);p.active=false;acceptedPairs.delete(requestId);}
  function currentKey(d){return Boolean(d)&&!closed&&keys.get(d.deviceId)===d;}
  function transmit(d,requestId,payload,requestSignal,pairReply){
   const live=()=>pairReply?!closed&&pairReply.active&&pairReply.accepted.active&&currentKey(pairReply.deviceKey)&&pairReplies.get(d.deviceId)===pairReply&&pairReply.key===d&&pairReply.requestId===requestId&&pairReply.packet===payload:currentKey(d);
   const bytes=new TextEncoder().encode(JSON.stringify(payload)).length;
   if(bytes>24*1024*1024||sendCount>=32||sendBytes+bytes>64*1024*1024)return Promise.reject(Error('relay_send_capacity'));
   sendBytes+=bytes;sendCount++;
   const job=sendChain.then(async()=>{
    if(!d||!live())throw Error('relay_device_revoked');
    const parts=['cancel','pair.received'].includes(payload.kind)?[payload]:await fragment(payload,provider);
    if(!live())throw Error('relay_device_revoked');
    for(const part of parts){if(requestSignal?.aborted)throw Error('relay_request_cancelled');const seq=pairReply?pairReply.sequence:sequences.get(d.deviceId);if(!Number.isSafeInteger(seq)||seq<1)throw Error('relay_sequence_missing');const frame=await seal(d,seq,sendDirection,requestId,part,provider);if(!live())throw Error('relay_device_revoked');await c.replayStore.save(d.roomId,d.deviceId,d.epoch,sendDirection,seq);if(!live())throw Error('relay_device_revoked');if(pairReply)pairReply.sequence=seq+1;else sequences.set(d.deviceId,seq+1);if(requestSignal?.aborted)throw Error('relay_request_cancelled');raw(frame);}
   });sendChain=job.catch(()=>{});return job.catch(e=>{if(e.message!=='relay_request_cancelled')fail();throw e;}).finally(()=>{sendBytes-=bytes;sendCount--;});
  }
  function deliver(packet,d){
   if(!currentKey(d))return;const deviceId=d.deviceId;
   if(!active){const bytes=new TextEncoder().encode(JSON.stringify(packet)).length;if(staged.length>=32||stagedBytes+bytes>64*1024*1024)throw Error('relay_staging_capacity');staged.push({packet,key:d});stagedBytes+=bytes;return;}
   if(role==='phone'){onResponse?.(packet);return;}
   if(routes.has(packet.requestId)){void transmit(d,packet.requestId,{requestId:packet.requestId,status:409,contentType:'application/json',responseHeaders:{},bodyBase64:btoa('{"ok":false,"error":"companion_relay_request_already_seen"}')}).catch(()=>{});return;}
   if(routes.size>=32)throw Error('relay_request_capacity');
   let pair;
   if(d.keyKind==='pair'&&packet.method==='POST'&&packet.path==='/pair'){
    pair={key:d,active:true,sequence:sequences.get(deviceId)};
    const lifetime=Math.max(1,Math.min(d.expiresAtMs-Date.now(),packet.timeoutMs??300000));
    pair.timer=setTimeout(()=>{releaseAccepted(packet.requestId);routes.delete(packet.requestId);onCancel(packet.requestId);const reply=pairReplies.get(deviceId);if(reply?.accepted===pair){reply.active=false;reply.received.reject(Error('relay_pair_request_expired'));}if(!closed&&!keys.has(deviceId)&&![...acceptedPairs.values()].some(p=>p.active&&p.key===d)&&!pairReplies.has(deviceId))void control({type:'device.revoke',deviceId,epoch:d.epoch}).catch(fail);},lifetime);pair.timer.unref?.();acceptedPairs.set(packet.requestId,pair);
   }
   routes.set(packet.requestId,{deviceId,path:packet.path,key:d,pair});onRequest(packet);
  }
  async function receive(message){
   if(closed)return;if(message==='pong')return;if(typeof message!=='string'||message.length>450*1024)throw Error('relay_message_invalid');const m=JSON.parse(message);
   if(m.type==='ready'){ready.resolve(m);return;}
   if(m.type==='registered'||m.type==='revoked'){const p=pendingControls.get(m.controlId);if(!p)throw Error('relay_unexpected_control');pendingControls.delete(m.controlId);clearTimeout(p.timer);p.resolve(m);return;}
   if(m.type!=='opaque'||m.direction!==(role==='desktop'?'phone_to_desktop':'desktop_to_phone'))throw Error('relay_message_invalid');
   const reply=pairReplies.get(m.deviceId);
   if(reply){
    // Consumed QR is no longer an application route. Its captured key can
    // authenticate ONLY receipt of the one original encrypted pair response.
    if(!reply.active||m.requestId!==reply.requestId||m.epoch!==reply.key.epoch)return;
    const live=()=>!closed&&reply.active&&reply.accepted.active&&currentKey(reply.deviceKey)&&pairReplies.get(m.deviceId)===reply;
    if(!live())return;
    const receipt=await open(reply.key,m,provider);if(!live())return;
    const previous=await remembered(reply.key,receiveDirection);if(!live())return;
    if(m.sequence<=previous)throw Error('relay_endpoint_replay');
    await c.replayStore.save(reply.key.roomId,reply.key.deviceId,reply.key.epoch,receiveDirection,m.sequence);if(!live())return;
    if(receipt.kind==='pair.received'&&receipt.requestId===reply.requestId&&Object.keys(receipt).length===2)reply.received.resolve();return;
   }
   const d=keys.get(m.deviceId);if(!d){if(consumedPairs.has(m.deviceId))return;throw Error('relay_unknown_device');}const plain=await open(d,m,provider);
   if(closed||keys.get(m.deviceId)!==d)return;
   if(m.sequence<=await remembered(d,receiveDirection))throw Error('relay_endpoint_replay');
   if(closed||keys.get(m.deviceId)!==d)return;
   await c.replayStore.save(d.roomId,d.deviceId,d.epoch,receiveDirection,m.sequence);if(closed||keys.get(m.deviceId)!==d)return;
   if(plain.kind==='cancel'){
    if(role!=='desktop'||plain.requestId!==m.requestId||Object.keys(plain).some(k=>!['kind','requestId'].includes(k)))throw Error('relay_cancel_invalid');
    const route=routes.get(m.requestId);if(!route)return;if(route.key!==d)throw Error('relay_cancel_invalid');releaseAccepted(m.requestId);routes.delete(m.requestId);onCancel(m.requestId);return;
   }
   const packet=await assembly.accept(plain,JSON.stringify([m.deviceId,m.epoch,m.requestId]));if(!packet||!currentKey(d))return;
   if(packet.requestId!==m.requestId||!id(packet.requestId))throw Error('relay_request_mismatch');
   if(role==='desktop'&&(d.keyKind==='device'?packet.deviceHeaders?.['x-codevalanche-device-id']!==m.deviceId:packet.path!=='/pair'||Object.keys(packet.deviceHeaders??{}).length!==0))throw Error('relay_device_mismatch');
   if(role==='phone'&&d.keyKind==='pair'&&phonePairRequests.delete(packet.requestId)&&packet.status===200){
    await transmit(d,packet.requestId,{kind:'pair.received',requestId:packet.requestId});if(!currentKey(d))return;
   }
   deliver(packet,d);
  }
  // Heartbeat: after 20 s with nothing received, ping; the relay edge answers
  // 'pong' without waking the room. Nothing within 10 s more = dead socket.
  const heartbeat=()=>{if(closed)return;const idle=Date.now()-lastInbound;if(idle<20000){pingTimer=setTimeout(heartbeat,20000-idle);return;}const seen=inbound;try{socket.send('ping');}catch{fail();return;}pingTimer=setTimeout(()=>{if(inbound===seen)fail();else heartbeat();},10000);};
  socket.addEventListener('message',event=>{
   lastInbound=Date.now();inbound++;for(const p of [...probes])p(true);
   // Membership ACKs must not wait behind decryption/storage; revocation can
   // invalidate the key while an opaque packet is still awaiting crypto.
   let type;try{if(typeof event.data==='string'&&event.data.length<=450*1024)type=JSON.parse(event.data).type;}catch{}
   if(['ready','registered','revoked'].includes(type))void receive(event.data).catch(fail);
   else readChain=readChain.then(()=>receive(event.data)).catch(fail);
  });
  socket.addEventListener('open',()=>{void(async()=>{try{const routeToken=role==='desktop'?c.hostToken:(await deriveCredentials(c.device,provider)).routeToken;if(role==='phone')keys.set(c.device.deviceId,structuredClone(c.device));raw({type:'authenticate',role,routeToken,...(role==='phone'?{deviceId:c.device.deviceId}:{})});}catch{fail();}})();});
  connectTimer=setTimeout(fail,10000);
  try{
   const m=await ready.promise;if(closed||m.role!==role||m.roomId!==c.roomId)throw Error('relay_ready_invalid');
   if(role==='desktop'){if(!Array.isArray(m.devices))throw Error('relay_ready_invalid');await syncDevices(m.devices);}else{if(m.deviceId!==c.device.deviceId||m.epoch!==c.device.epoch||!Number.isSafeInteger(m.nextSendSequence)||m.nextSendSequence<1)throw Error('relay_ready_invalid');sequences.set(m.deviceId,Math.max(m.nextSendSequence,await remembered(c.device,sendDirection)+1));}
   if(closed)throw Error('relay_disconnected');clearTimeout(connectTimer);heartbeat();
   // Runtime must have installed the returned channel before callbacks arrive.
   activationTimer=setTimeout(()=>{if(closed)return;active=true;const saved=staged;staged=[];stagedBytes=0;try{for(const item of saved)deliver(item.packet,item.key);}catch{fail();}},0);
   return {
    close:fail,
    // Wake check: true when this socket answers a ping within timeoutMs.
    probe({timeoutMs=2000}={}){if(closed)return Promise.resolve(false);return new Promise(resolve=>{let timer;const done=ok=>{clearTimeout(timer);probes.delete(done);resolve(ok&&!closed);};probes.add(done);timer=setTimeout(()=>done(false),timeoutMs);try{socket.send('ping');}catch{done(false);}});},
    lastActivityAt:()=>lastInbound,
    async send(packet,{signal:requestSignal}={}){
     if(role==='phone'){if(c.device.keyKind==='pair'&&packet.path==='/pair'){if(phonePairRequests.size>=32)throw Error('relay_request_capacity');phonePairRequests.add(packet.requestId);}try{return await transmit(keys.get(c.device.deviceId),packet.requestId,packet,requestSignal);}catch(e){phonePairRequests.delete(packet.requestId);throw e;}}
     const route=routes.get(packet.requestId);if(!route)throw Error('relay_response_unknown');routes.delete(packet.requestId);
     const d=route.key,pairSuccess=d.keyKind==='pair'&&route.path==='/pair'&&packet.status===200;
     if(!currentKey(d)&&!(pairSuccess&&route.pair?.active&&consumedPairs.get(d.deviceId)===d))throw Error('relay_device_revoked');
     // Actual QR bridge creates the device; registry callback sees it and
     // enrolls its routing hash before the encrypted pair response is sent.
     if(pairSuccess){
      const issued=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Uint8Array.from(atob(packet.bodyBase64),ch=>ch.charCodeAt(0))));
      if(!id(issued.deviceId)||!/^[a-f0-9]{64}$/.test(issued.deviceSecret)||!route.pair?.active)throw Error('relay_pair_result_invalid');
      const reply={key:d,requestId:packet.requestId,packet:structuredClone(packet),sequence:sequences.get(d.deviceId)??route.pair.sequence,accepted:route.pair,issuedDeviceId:issued.deviceId,deviceKey:null,active:true,received:deferred()};void reply.received.promise.catch(()=>{});
      pairReplies.set(d.deviceId,reply);consumedPairs.set(d.deviceId,d);keys.delete(d.deviceId);sequences.delete(d.deviceId);
      for(const [id,pending]of routes)if(pending.key===d){releaseAccepted(id);routes.delete(id);onCancel(id);}
      let timer;
      try{await syncDevices();const roster=await c.getDevices();if(!reply.active||!reply.accepted.active||closed)throw Error('relay_device_revoked');const member=roster.find(p=>p.deviceId===issued.deviceId&&p.secret===issued.deviceSecret&&p.keyKind==='device'&&p.roomId===d.roomId),key=keys.get(issued.deviceId);if(!member||!key||key.epoch!==member.epoch||key.secret!==issued.deviceSecret)throw Error('relay_device_revoked');reply.deviceKey=key;await transmit(d,reply.requestId,reply.packet,requestSignal,reply);timer=setTimeout(()=>reply.received.reject(Error('relay_pair_receipt_timeout')),8000);await reply.received.promise;}
      finally{clearTimeout(timer);releaseAccepted(reply.requestId);reply.active=false;pairReplies.delete(d.deviceId);if(!closed)await control({type:'device.revoke',deviceId:d.deviceId,epoch:d.epoch});}
      return;
     }
     try{return await transmit(d,packet.requestId,packet);}finally{releaseAccepted(packet.requestId);}
    },
    async cancel(requestId){if(role!=='phone')throw Error('relay_cancel_role');return transmit(keys.get(c.device.deviceId),requestId,{kind:'cancel',requestId});},
    async revokeDevice(deviceId){if(role!=='desktop')throw Error('relay_revoke_role');const reply=pairReplies.get(deviceId),retained=[...acceptedPairs.values()].find(p=>p.key.deviceId===deviceId);for(const p of pairReplies.values())if(p.key.deviceId===deviceId||p.issuedDeviceId===deviceId){p.active=false;p.received.reject(Error('relay_device_revoked'));}const d=keys.get(deviceId)??reply?.key??retained?.key;keys.delete(deviceId);sequences.delete(deviceId);for(const [r,route]of routes)if(route.deviceId===deviceId){releaseAccepted(r);routes.delete(r);onCancel(r);}if(d)await control({type:'device.revoke',deviceId,epoch:d.epoch});},
    refreshDevices:()=>syncDevices()
   };
  }catch(e){fail();throw e;}
 }
}
