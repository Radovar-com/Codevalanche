import {CompanionRelayAdapter} from './outboundRelay.mjs'
import {DEVICE_ID_HEADER} from './pairing.mjs'
import {ReconnectBackoff,raceReconnect,RECONNECT_POLICY} from './relay/reconnect.mjs'

const id=value=>typeof value==='string'&&/^[a-zA-Z0-9_-]{1,128}$/.test(value)
const response=(requestId,status,error)=>({requestId,status,contentType:'application/json',responseHeaders:{},bodyBase64:Buffer.from(JSON.stringify({ok:false,error})).toString('base64')})
const REQUEST_MEMORY_MS=10*60*1000

/** Outbound lifecycle only. transport owns its authenticated encrypted wire;
 * this runtime forwards original companion HTTP packets to the existing bridge.
 * No transport callback, channel state or payload creates device authority.
 * A lost write response stays unknown: there is no write queue or resend. */
export class CompanionOutboundRelayRuntime {
 #bridge;#transport;#localCa;#adapter=null;#channel=null;#enabled=false;#epoch=0;#status='off';#lastError=null
 #connecting=null;#connectAbort=null;#connectReject=null;#connectTimer=null;#retryTimer=null;#retryDelay;#backoff;#random;#now;#waking=null;#wakeEpoch=null;#diedDuringWake=false;#sleepCheckMs;#sleepTimer=null;#lastTick=0
 #tasks=new Map();#bytes=0;#seen=new Map();#maxInFlight;#maxBytes;#maxSeen;#adapterFactory
 constructor({bridge,transport,localCa,adapterFactory,reconnectDelayMs=RECONNECT_POLICY.minDelayMs,maxInFlight=32,maxPendingBytes=64*1024*1024,maxSeenRequests=4096,random=Math.random,now=()=>Date.now(),sleepCheckMs=5000}={}){
  if((adapterFactory===undefined?(!bridge?.server||!bridge?.state):typeof adapterFactory!=='function')||typeof transport?.connect!=='function')throw Error('companion_relay_runtime_invalid')
  if(!Number.isSafeInteger(reconnectDelayMs)||reconnectDelayMs<10||reconnectDelayMs>15000||!Number.isSafeInteger(maxInFlight)||maxInFlight<1||maxInFlight>32||!Number.isSafeInteger(maxPendingBytes)||maxPendingBytes<1024||maxPendingBytes>64*1024*1024||!Number.isSafeInteger(maxSeenRequests)||maxSeenRequests<1||maxSeenRequests>4096||typeof random!=='function'||typeof now!=='function'||!Number.isSafeInteger(sleepCheckMs)||sleepCheckMs<0)throw Error('companion_relay_runtime_invalid')
  this.#bridge=bridge;this.#transport=transport;this.#localCa=localCa;this.#adapterFactory=adapterFactory;this.#retryDelay=reconnectDelayMs;this.#random=random;this.#now=now;this.#sleepCheckMs=sleepCheckMs;this.#backoff=this.#newBackoff();this.#maxInFlight=maxInFlight;this.#maxBytes=maxPendingBytes;this.#maxSeen=maxSeenRequests
 }
 get state(){return Object.freeze({enabled:this.#enabled,status:this.#status,connectionEpoch:this.#epoch,inFlight:this.#tasks.size,queuedWrites:0,lastError:this.#lastError})}
 start(){
  if(this.#enabled)return this.#connecting??Promise.resolve()
  this.#adapter=this.#adapterFactory?this.#adapterFactory():new CompanionRelayAdapter({bridge:this.#bridge,localCa:this.#localCa});if(typeof this.#adapter?.dispatch!=='function'||typeof this.#adapter?.close!=='function')throw Error('companion_relay_runtime_invalid');this.#enabled=true;this.#lastError=null;this.#backoff=this.#newBackoff();this.#watchSleep()
  return this.#connect()
 }
 #live(epoch,channel){return this.#enabled&&epoch===this.#epoch&&channel===this.#channel&&this.#status==='connected'}
 #connect(){
  if(!this.#enabled)return Promise.resolve()
  clearTimeout(this.#retryTimer);this.#retryTimer=null
  const epoch=++this.#epoch,controller=new AbortController();this.#connectAbort=controller;this.#status='connecting'
  let fail
  const timeout=new Promise((_,reject)=>{fail=reject;this.#connectTimer=setTimeout(()=>{controller.abort();reject(Error('companion_relay_connect_timeout'))},10000)})
  this.#connectReject=fail
  const opening=Promise.resolve().then(()=>this.#transport.connect({signal:controller.signal,...this.#callbacks({epoch},()=>{controller.abort();fail(Error('companion_relay_disconnected'))})}))
  opening.then(channel=>{if(!this.#enabled||epoch!==this.#epoch||controller.signal.aborted)this.#closeChannel(channel)},()=>{})
  let acquired
  const operation=(async()=>{
   try{
    const channel=acquired=await Promise.race([opening,timeout])
    if(!this.#enabled||epoch!==this.#epoch||controller.signal.aborted)return
    if(!channel||typeof channel.send!=='function'||typeof channel.close!=='function'||typeof channel.revokeDevice!=='function')throw Error('companion_relay_channel_invalid')
    this.#channel=channel;this.#status='connected';this.#backoff.connected();this.#lastError=null;this.#adopt(channel)
   }catch(error){this.#closeChannel(acquired);if(this.#enabled&&epoch===this.#epoch){this.#lastError=error?.message==='companion_relay_connect_timeout'?'companion_relay_connect_timeout':'companion_relay_disconnected';this.#lost(epoch)}}
   finally{if(epoch===this.#epoch){clearTimeout(this.#connectTimer);this.#connectTimer=null;this.#connecting=null;this.#connectReject=null}}
  })()
  this.#connecting=operation;return operation
 }
 #newBackoff(){return new ReconnectBackoff({baseMs:this.#retryDelay,random:this.#random,now:this.#now})}
 #adopt(channel){try{this.#transport.adopt?.(channel)}catch{}}
 /** Transport callbacks for one connection. holder.epoch is the runtime epoch
  * that owns it (null while a wake replacement has not won yet). */
 #callbacks(holder,onLost=()=>{}){
  return {
   onRequest:packet=>{if(this.#enabled&&holder.epoch!==null&&holder.epoch===this.#epoch&&this.#channel)this.#request(holder.epoch,this.#channel,packet)},
   onCancel:requestId=>{if(holder.epoch!==null&&holder.epoch===this.#epoch)this.#cancel(requestId)},
   // While a wake race runs, the relay evicting the old socket (the replacement
   // authenticated) must not tear down the replacement: the race decides.
   onClose:()=>{if(holder.epoch!==null&&holder.epoch===this.#epoch){if(this.#wakeEpoch===holder.epoch){this.#diedDuringWake=true;return}onLost();this.#lost(holder.epoch)}},
  }
 }
 /** Resume from sleep, network change or app focus. A pending retry runs at
  * once. A live connection is probed; after >=10 s of silence a replacement
  * starts 150 ms later and whichever answers first is kept. */
 wake(){
  if(!this.#enabled)return Promise.resolve(this.state)
  if(this.#status==='reconnecting'){clearTimeout(this.#retryTimer);this.#retryTimer=null;return this.#connect().then(()=>this.state)}
  if(this.#status!=='connected')return (this.#connecting??Promise.resolve()).then(()=>this.state)
  if(this.#waking)return this.#waking
  const epoch=this.#epoch,channel=this.#channel
  if(typeof channel?.probe!=='function')return Promise.resolve(this.state)
  const idleMs=this.#now()-(Number(channel.lastActivityAt?.())||0)
  const holder={epoch:null}
  const replace=signal=>Promise.resolve(this.#transport.connect({signal,...this.#callbacks(holder)})).then(next=>{if(signal.aborted){this.#closeChannel(next);throw Error('companion_relay_closed')}if(!next||typeof next.send!=='function'||typeof next.close!=='function'||typeof next.revokeDevice!=='function'){this.#closeChannel(next);throw Error('companion_relay_channel_invalid')}return next})
  this.#wakeEpoch=epoch;this.#diedDuringWake=false
  this.#waking=raceReconnect({probe:()=>channel.probe(),replace,idleMs,discard:next=>this.#closeChannel(next)}).then(result=>{
   if(!this.#live(epoch,channel)){this.#wakeEpoch=null;if(result.winner==='replacement')this.#closeChannel(result.channel);return}
   if(result.winner==='existing'){this.#wakeEpoch=null;if(this.#diedDuringWake){this.#lost(epoch);return}this.#adopt(channel);return}
   const next=++this.#epoch;holder.epoch=next;this.#channel=result.channel;this.#lastError=null
   for(const task of this.#tasks.values())if(task.epoch===epoch)task.controller.abort()
   this.#backoff.connected();this.#adopt(result.channel);this.#closeChannel(channel)
  },()=>{this.#wakeEpoch=null;if(this.#live(epoch,channel)){this.#lastError='companion_relay_disconnected';this.#lost(epoch)}}).then(()=>this.state).finally(()=>{this.#waking=null;this.#wakeEpoch=null;this.#diedDuringWake=false})
  return this.#waking
 }
 /** A timer that fires late by >=10 s means the machine slept: wake. */
 #watchSleep(){
  clearInterval(this.#sleepTimer);this.#sleepTimer=null
  if(!this.#sleepCheckMs)return
  this.#lastTick=this.#now()
  this.#sleepTimer=setInterval(()=>{const t=this.#now(),late=t-this.#lastTick-this.#sleepCheckMs;this.#lastTick=t;if(late>=RECONNECT_POLICY.longSleepMs)void this.wake()},this.#sleepCheckMs);this.#sleepTimer.unref?.()
 }
 #closeChannel(channel){try{const result=channel?.close();result?.catch?.(()=>{})}catch{}}
 #lost(epoch){
  if(epoch!==this.#epoch)return
  ++this.#epoch;clearTimeout(this.#connectTimer);this.#connectTimer=null;this.#connectAbort?.abort();this.#connectReject?.(Error('companion_relay_disconnected'));this.#connectReject=null;this.#connectAbort=null;this.#connecting=null
  const channel=this.#channel;this.#channel=null;this.#adopt(null);this.#closeChannel(channel)
  for(const task of this.#tasks.values())task.controller.abort()
  if(!this.#enabled){this.#status='off';return}
  this.#status='reconnecting'
  const delay=this.#backoff.next()
  this.#retryTimer=setTimeout(()=>{if(this.#enabled)void this.#connect()},delay)
 }
 #send(epoch,channel,value){
  if(!this.#live(epoch,channel))return
  // Sending does not confirm delivery. A failed or lost ACK never resends the
  // request or response on a different connection.
  try{Promise.resolve(channel.send(value)).catch(()=>{if(this.#live(epoch,channel))this.#lost(epoch)})}catch{this.#lost(epoch)}
 }
 #request(epoch,channel,input){
  if(!this.#live(epoch,channel))return
  if(!input||!id(input.requestId))return
  const requestId=input.requestId
  for(const [key,expires] of this.#seen)if(expires<=Date.now())this.#seen.delete(key)
  if(this.#seen.has(requestId)){this.#send(epoch,channel,response(requestId,409,'companion_relay_request_already_seen'));return}
  let packet,bytes
  try{bytes=Buffer.byteLength(JSON.stringify(input));if(bytes>20*1024*1024)throw Error();packet=structuredClone(input)}catch{this.#send(epoch,channel,response(requestId,400,'companion_relay_request_invalid'));return}
  if(this.#tasks.size>=this.#maxInFlight||this.#bytes+bytes>this.#maxBytes||this.#seen.size>=this.#maxSeen){this.#send(epoch,channel,response(requestId,503,'companion_relay_busy'));return}
  // Tombstone BEFORE any bridge call. Retain through reconnect and disable so
  // an ACK-lost POST cannot quietly acquire another execution attempt.
  this.#seen.set(requestId,Date.now()+REQUEST_MEMORY_MS)
  const controller=new AbortController(),task={controller,bytes,deviceId:packet.deviceHeaders?.[DEVICE_ID_HEADER],epoch};this.#tasks.set(requestId,task);this.#bytes+=bytes
  void (async()=>{
   try{
    const result=await this.#adapter.dispatch(packet,{signal:controller.signal})
    if(!controller.signal.aborted)this.#send(epoch,channel,result)
   }catch(error){if(!controller.signal.aborted&&this.#live(epoch,channel)){const code=error?.message==='companion_relay_request_invalid'?'companion_relay_request_invalid':'companion_relay_bridge_unavailable';this.#send(epoch,channel,response(requestId,code==='companion_relay_request_invalid'?400:502,code))}}
   finally{if(this.#tasks.get(requestId)===task){this.#tasks.delete(requestId);this.#bytes-=bytes}}
  })()
 }
 #cancel(requestId){if(id(requestId))this.#tasks.get(requestId)?.controller.abort()}
 deviceRevoked(deviceId){
  if(typeof deviceId!=='string'||!deviceId)return
  for(const task of this.#tasks.values())if(task.deviceId===deviceId)task.controller.abort()
  try{const result=this.#channel?.revokeDevice(deviceId);result?.catch?.(()=>{})}catch{}
 }
 stop(){
  this.#enabled=false;++this.#epoch;this.#status='off';clearTimeout(this.#retryTimer);clearInterval(this.#sleepTimer);this.#sleepTimer=null;clearTimeout(this.#connectTimer);this.#retryTimer=null;this.#connectTimer=null;this.#connectAbort?.abort();this.#connectReject?.(Error('companion_relay_closed'));this.#connectReject=null;this.#connectAbort=null
  const channel=this.#channel;this.#channel=null;this.#adopt(null);this.#closeChannel(channel);this.#adapter?.close();this.#adapter=null;this.#connecting=null
  for(const task of this.#tasks.values())task.controller.abort()
 }
}
