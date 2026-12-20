// Cloudflare SQLite Durable Object. No companion payload decryption keys here.
import {deriveCompanionRelayRoomId,isDerivedCompanionRelayRoomId} from './room.mjs';
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(v);
const integer=v=>Number.isSafeInteger(v)&&v>0;
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
function closed(value,required,optional=[]){if(!value||typeof value!=='object'||Array.isArray(value)||required.some(k=>!Object.hasOwn(value,k))||Object.keys(value).some(k=>!required.includes(k)&&!optional.includes(k)))throw Error('invalid_message');}
async function hash(token){return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(token))),b=>b.toString(16).padStart(2,'0')).join('');}
function token(v){return typeof v==='string'&&/^[A-Za-z0-9_-]{43,128}$/.test(v);}
function send(socket,packet){socket.send(JSON.stringify(packet));}
// Room kinds. legacy = the one operator room (env ROOM_ID + HOST_TOKEN_SHA256),
// kept byte-compatible for already configured clients. derived = one room per
// desktop pairing, id = deriveCompanionRelayRoomId(hostToken) (see room.mjs).
// The Worker alone sets these headers (client copies are overwritten).
const ROOM_KIND='x-codevalanche-relay-kind',ROOM_NAME='x-codevalanche-relay-room',ROOM_IP='x-codevalanche-relay-ip';
const legacyConfigured=env=>id(env.ROOM_ID)&&hex(env.HOST_TOKEN_SHA256);
const MAX_SOCKETS=64,MAX_PENDING=8,MAX_SOCKETS_PER_IP=16,MAX_PENDING_PER_IP=4;
const pendingRole=a=>['pending','authenticating'].includes(a?.role);
export class CompanionRoom{
 constructor(ctx,env){
  this.ctx=ctx;this.env=env;this.sql=ctx.storage.sql;this.schema();
  if(typeof WebSocketRequestResponsePair!=='undefined')ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping','pong'));
 }
 schema(){
  this.wiped=false;
  this.sql.exec('CREATE TABLE IF NOT EXISTS host (id INTEGER PRIMARY KEY CHECK(id=1), generation TEXT NOT NULL)');
  this.sql.exec("INSERT OR IGNORE INTO host VALUES (1,'')");
  this.sql.exec('CREATE TABLE IF NOT EXISTS room (id INTEGER PRIMARY KEY CHECK(id=1), kind TEXT NOT NULL, roomId TEXT NOT NULL)');
  this.sql.exec('CREATE TABLE IF NOT EXISTS devices (deviceId TEXT PRIMARY KEY, epoch INTEGER NOT NULL, keyKind TEXT NOT NULL, tokenHash TEXT NOT NULL, active INTEGER NOT NULL, expires INTEGER, generation TEXT NOT NULL, up INTEGER NOT NULL, down INTEGER NOT NULL)');
  this.sql.exec('CREATE TABLE IF NOT EXISTS receipts (deviceId TEXT NOT NULL, epoch INTEGER NOT NULL, direction TEXT NOT NULL, sequence INTEGER NOT NULL, frameId TEXT NOT NULL, nonce TEXT NOT NULL, PRIMARY KEY(deviceId,epoch,direction,sequence), UNIQUE(deviceId,epoch,frameId), UNIQUE(deviceId,epoch,nonce))');
 }
 row(sql,...args){return this.sql.exec(sql,...args).toArray()[0];}
 // Room identity: the persisted binding, else the one this socket was admitted
 // for (kept in its attachment, survives hibernation), else the legacy room
 // (objects created before room binding existed).
 room(a){if(this.bound)return this.bound;const stored=this.row('SELECT kind,roomId FROM room WHERE id=1');if(stored)return this.bound=stored;return a?.room??this.admitted??{kind:'legacy',roomId:this.env.ROOM_ID};}
 /** Validates the Worker-set routing headers, checks the room identity, and
  * applies room-wide and per-address socket caps. null = admit. The legacy
  * room (one operator-configured object) is bound at once; a derived room is
  * bound only when its own desktop authenticates, so an unauthenticated
  * upgrade on a made-up room id leaves nothing behind (see alarm). */
 admit(request){
  if(request.method!=='GET'||request.headers.get('Upgrade')?.toLowerCase()!=='websocket')return new Response('websocket_required',{status:426});
  const kind=request.headers.get(ROOM_KIND),roomId=request.headers.get(ROOM_NAME),ip=request.headers.get(ROOM_IP)||'unknown';
  if(!((kind==='legacy'&&legacyConfigured(this.env)&&roomId===this.env.ROOM_ID)||(kind==='derived'&&isDerivedCompanionRelayRoomId(roomId))))return new Response('room_invalid',{status:400});
  const persisted=this.row('SELECT kind,roomId FROM room WHERE id=1'),stored=persisted??this.admitted;
  if(stored&&(stored.kind!==kind||stored.roomId!==roomId))return new Response('room_conflict',{status:409});
  const all=this.sockets().map(s=>s.deserializeAttachment()),mine=all.filter(a=>a?.ip===ip);
  if(all.length>=MAX_SOCKETS||all.filter(pendingRole).length>=MAX_PENDING||mine.length>=MAX_SOCKETS_PER_IP||mine.filter(pendingRole).length>=MAX_PENDING_PER_IP)return new Response('capacity',{status:503});
  if(!persisted&&kind==='legacy')this.sql.exec('INSERT INTO room VALUES (1,?,?)',kind,roomId);
  this.admitted={kind,roomId};this.ip=ip;return null;
 }
 devices(){return this.sql.exec('SELECT * FROM devices WHERE active=1').toArray().filter(d=>!d.expires||d.expires>Date.now());}
 device(deviceId){return this.row('SELECT * FROM devices WHERE deviceId=?',deviceId);}
 metadata(d,role='desktop'){return {deviceId:d.deviceId,epoch:d.epoch,keyKind:d.keyKind,nextSendSequence:(role==='desktop'?d.down:d.up)+1};}
 live(a){if(a?.role==='desktop')return a.generation===this.row('SELECT generation FROM host WHERE id=1').generation;if(a?.role==='phone'){const d=this.device(a.deviceId);return d?.active===1&&d.epoch===a.epoch&&d.generation===a.generation&&(!d.expires||d.expires>Date.now());}return false;}
 sockets(){return this.ctx.getWebSockets();}
 async scheduleAlarm(deadline){const current=await this.ctx.storage.getAlarm();if(current===null||deadline<current)await this.ctx.storage.setAlarm(deadline);}
 closeMatching(predicate,except){for(const ws of this.sockets())if(ws!==except&&predicate(ws.deserializeAttachment()))try{ws.close(4001,'replaced_or_revoked');}catch{}}
 async fetch(request){
  if(this.wiped)this.schema();
  const refused=this.admit(request);if(refused)return refused;
  const pair=new WebSocketPair(),client=pair[0],server=pair[1];
  server.serializeAttachment({role:'pending',deadline:Date.now()+10000,ip:this.ip,room:this.admitted});this.ctx.acceptWebSocket(server);await this.scheduleAlarm(Date.now()+10000);
  return new Response(null,{status:101,webSocket:client});
 }
 async alarm(){
  if(this.wiped)return;
  const all=this.sockets(),closedNow=new Set();let derived=this.admitted?.kind==='derived';
  for(const ws of all){const a=ws.deserializeAttachment();if(a?.room?.kind==='derived')derived=true;if(['pending','authenticating'].includes(a?.role)&&a.deadline<=Date.now()){ws.close(4001,'authentication_required');closedNow.add(ws);}else if(a?.role==='phone'&&!this.live(a)){ws.close(4001,'expired_or_revoked');closedNow.add(ws);}}
  // A room whose desktop never authenticated holds no binding and no devices:
  // once no socket is left, remove everything it stored (tables, host row,
  // alarm), so made-up room ids cost no permanent storage. A bound room (legacy,
  // or derived after its desktop authenticated) is never removed here.
  const open=all.filter(ws=>!closedNow.has(ws)&&ws.readyState!==2&&ws.readyState!==3);
  if(!open.length&&(derived||!all.length)&&!this.row('SELECT 1 AS x FROM room WHERE id=1')&&!this.row('SELECT count(*) AS n FROM devices').n){
   await this.ctx.storage.deleteAlarm();await this.ctx.storage.deleteAll();this.bound=undefined;this.admitted=undefined;this.wiped=true;return;
  }
  const deadlines=this.sockets().map(s=>s.deserializeAttachment()).filter(a=>['pending','authenticating'].includes(a?.role)&&a.deadline>Date.now()).map(a=>a.deadline);
  for(const d of this.devices())if(d.expires)deadlines.push(d.expires);if(deadlines.length)await this.ctx.storage.setAlarm(Math.min(...deadlines));
 }
 async authenticate(ws,m,a){
  closed(m,['type','role','routeToken'],m.role==='phone'?['deviceId']:[]);
  if(a.role!=='pending'||a.deadline<=Date.now()||!token(m.routeToken))throw Error('authentication_failed');
  const attempt=crypto.randomUUID(),ip=a.ip,room=this.room(a);ws.serializeAttachment({role:'authenticating',deadline:a.deadline,attempt,ip,room:a.room});
  const digest=await hash(m.routeToken),derivedRoom=room.kind==='derived'&&m.role==='desktop'?await deriveCompanionRelayRoomId(m.routeToken):null,generation=crypto.randomUUID(),current=ws.deserializeAttachment();
  if(ws.readyState!==1||current?.role!=='authenticating'||current.attempt!==attempt||current.deadline<=Date.now())throw Error('authentication_failed');
  if(m.role==='desktop'){
   if(room.kind==='derived'?derivedRoom!==room.roomId:(!hex(this.env.HOST_TOKEN_SHA256)||digest!==this.env.HOST_TOKEN_SHA256))throw Error('authentication_failed');
   // First successful desktop authentication binds a derived room for good.
   this.ctx.storage.transactionSync(()=>{if(room.kind==='derived')this.sql.exec('INSERT OR IGNORE INTO room VALUES (1,?,?)',room.kind,room.roomId);this.sql.exec('UPDATE host SET generation=? WHERE id=1',generation);});
   if(room.kind==='derived')this.bound=undefined;ws.serializeAttachment({role:'desktop',generation,ip});
   this.closeMatching(x=>x?.role==='desktop',ws);send(ws,{type:'ready',role:'desktop',roomId:room.roomId,devices:this.devices().map(d=>this.metadata(d))});
  }else if(m.role==='phone'){
   if(!id(m.deviceId))throw Error('authentication_failed');const d=this.device(m.deviceId);
   if(!d?.active||digest!==d.tokenHash||(d.expires&&d.expires<=Date.now()))throw Error('authentication_failed');
   this.sql.exec('UPDATE devices SET generation=? WHERE deviceId=?',generation,d.deviceId);ws.serializeAttachment({role:'phone',deviceId:d.deviceId,epoch:d.epoch,generation,ip});
   this.closeMatching(x=>x?.role==='phone'&&x.deviceId===d.deviceId,ws);send(ws,{type:'ready',role:'phone',roomId:room.roomId,...this.metadata(d,'phone')});
  }else throw Error('authentication_failed');
 }
 register(ws,m){
  closed(m,['type','controlId','deviceId','epoch','keyKind','routeTokenHash'],['expiresAtMs']);
  if(!id(m.controlId)||!id(m.deviceId)||!integer(m.epoch)||!['pair','device'].includes(m.keyKind)||!hex(m.routeTokenHash)|| (m.keyKind==='pair'&&(!integer(m.expiresAtMs)||m.expiresAtMs<=Date.now()||m.expiresAtMs>Date.now()+300000))||(m.keyKind==='device'&&m.expiresAtMs!==undefined))throw Error('invalid_registration');
  const old=this.device(m.deviceId);
  if(old&&(m.epoch<old.epoch||(m.epoch===old.epoch&&(!old.active||old.tokenHash!==m.routeTokenHash||old.keyKind!==m.keyKind||old.expires!==(m.expiresAtMs??null)))||(m.epoch>old.epoch&&old.tokenHash===m.routeTokenHash)))throw Error('epoch_conflict');
  if(!old||m.epoch>old.epoch){
   if(!old&&this.row('SELECT count(*) AS n FROM devices').n>=256)throw Error('device_capacity');
   this.ctx.storage.transactionSync(()=>{this.sql.exec('INSERT OR REPLACE INTO devices VALUES (?,?,?,?,1,?,?,0,0)',m.deviceId,m.epoch,m.keyKind,m.routeTokenHash,m.expiresAtMs??null,'');this.sql.exec('DELETE FROM receipts WHERE deviceId=?',m.deviceId);});
   this.closeMatching(a=>a?.role==='phone'&&a.deviceId===m.deviceId);
  }
  if(m.expiresAtMs)this.ctx.waitUntil(this.scheduleAlarm(m.expiresAtMs));
  send(ws,{type:'registered',controlId:m.controlId,device:this.metadata(this.device(m.deviceId))});
 }
 revoke(ws,m){
  closed(m,['type','controlId','deviceId','epoch']);if(!id(m.controlId)||!id(m.deviceId)||!integer(m.epoch))throw Error('invalid_revocation');
  const d=this.device(m.deviceId);if(d&&d.epoch!==m.epoch)throw Error('epoch_conflict');
  if(d)this.sql.exec('UPDATE devices SET active=0,generation=? WHERE deviceId=?','',m.deviceId);
  this.closeMatching(a=>a?.role==='phone'&&a.deviceId===m.deviceId);send(ws,{type:'revoked',controlId:m.controlId,deviceId:m.deviceId,epoch:m.epoch});
 }
 opaque(ws,m,a,raw){
  closed(m,['type','v','roomId','deviceId','epoch','direction','sequence','frameId','requestId','nonce','ciphertext']);
  const direction=a.role==='phone'?'phone_to_desktop':'desktop_to_phone';
  if(m.v!==1||m.roomId!==this.room().roomId||!id(m.deviceId)||!integer(m.epoch)||m.direction!==direction||!integer(m.sequence)||!id(m.requestId)||typeof m.frameId!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(m.frameId)||typeof m.nonce!=='string'||!/^[A-Za-z0-9_-]{16}$/.test(m.nonce)||typeof m.ciphertext!=='string'||m.ciphertext.length<22||m.ciphertext.length>410*1024||!/^[A-Za-z0-9_-]+$/.test(m.ciphertext)||m.ciphertext.length%4===1||(a.role==='phone'&&a.deviceId!==m.deviceId))throw Error('invalid_opaque');
  const d=this.device(m.deviceId),column=a.role==='phone'?'up':'down';
  if(!d?.active||d.epoch!==m.epoch||(d.expires&&d.expires<=Date.now())||m.sequence<=d[column])throw Error('stale_or_replayed');
  const target=this.sockets().find(s=>s!==ws&&s.readyState===1&&this.live(s.deserializeAttachment())&&(a.role==='phone'?s.deserializeAttachment().role==='desktop':s.deserializeAttachment().role==='phone'&&s.deserializeAttachment().deviceId===m.deviceId));
  if(!target)throw Error('destination_unavailable');
  // Commit replay tombstone before forwarding. No payload persistence, queue or
  // delivery ACK: a lost response must never cause automatic write redispatch.
  this.ctx.storage.transactionSync(()=>{this.sql.exec('INSERT INTO receipts VALUES (?,?,?,?,?,?)',m.deviceId,m.epoch,m.direction,m.sequence,m.frameId,m.nonce);this.sql.exec(`UPDATE devices SET ${column}=? WHERE deviceId=?`,m.sequence,m.deviceId);});
  target.send(raw);
 }
 async webSocketMessage(ws,message){
  try{
   if(typeof message!=='string'||message.length>450*1024)throw Error('invalid_message');const m=JSON.parse(message),a=ws.deserializeAttachment();
   if(m.type==='authenticate'){await this.authenticate(ws,m,a);return;}
   if(!this.live(a))throw Error('stale_connection');
   if(m.type==='opaque')this.opaque(ws,m,a,message);
   else if(m.type==='device.register'&&a.role==='desktop')this.register(ws,m);
   else if(m.type==='device.revoke'&&a.role==='desktop')this.revoke(ws,m);
   else throw Error('invalid_message');
  }catch{try{ws.close(1008,'relay_message_refused');}catch{}}
 }
 webSocketClose(ws){try{ws.close();}catch{}}
 webSocketError(ws){try{ws.close(1011,'relay_connection_failed');}catch{}}
}
// Per-address limit on relay requests: Cloudflare rate-limit binding when bound
// (wrangler.toml RELAY_IP_LIMITER), else a best-effort per-isolate window. A
// failing binding falls back to the local window rather than refusing everyone.
const IP_WINDOW_MS=60000,IP_LIMIT=120,IP_TRACKED=10000,ipWindows=new Map();
function clientIp(request){const ip=request.headers.get('CF-Connecting-IP');return typeof ip==='string'&&ip.length<=64&&/^[0-9A-Fa-f:.]+$/.test(ip)?ip:'unknown';}
function localIpAllowed(ip,now=Date.now()){
 let w=ipWindows.get(ip);
 if(!w||now-w.start>=IP_WINDOW_MS){
  if(!w&&ipWindows.size>=IP_TRACKED){for(const [k,v] of ipWindows)if(now-v.start>=IP_WINDOW_MS)ipWindows.delete(k);if(ipWindows.size>=IP_TRACKED)ipWindows.delete(ipWindows.keys().next().value);}
  w={start:now,count:0};ipWindows.set(ip,w);
 }
 return ++w.count<=IP_LIMIT;
}
async function ipAllowed(env,ip){if(typeof env.RELAY_IP_LIMITER?.limit==='function'){try{return (await env.RELAY_IP_LIMITER.limit({key:ip}))?.success!==false;}catch{}}return localIpAllowed(ip);}
// Browser Origin check on the upgrade (cross-site WebSocket hijacking). Native
// clients (desktop host; Android sends the relay's own origin) are admitted: the relay
// authenticates every socket by token anyway. A present Origin must exactly match
// one of env ALLOWED_ORIGINS (comma separated, same list as the browser remote
// allowedViewerOrigins); "null" and unlisted origins are refused. The legacy
// room had no Origin check before: while ALLOWED_ORIGINS is left empty it keeps
// that behaviour, so a deploy without the list cannot cut off its browser clients.
function allowedOrigins(env){const out=new Set();for(const raw of String(env.ALLOWED_ORIGINS??'').split(/[\s,]+/)){if(!raw)continue;try{const u=new URL(raw);if((u.protocol==='https:'||u.protocol==='http:')&&!u.username&&!u.password&&!u.search&&!u.hash&&u.pathname==='/')out.add(u.origin);}catch{}}return out;}
// The relay's own https origin counts as native: Expo/React Native on Android
// always sends `Origin: https://<relay host>`, and the relay serves no page from
// that origin, so no browser script can run there to abuse it.
function ownOrigin(request){try{const u=new URL(request.url);return `https://${u.host}`;}catch{return null;}}
function originAllowed(request,env,kind){const origin=request.headers.get('Origin'),allowed=allowedOrigins(env);return origin===null||origin===ownOrigin(request)||(kind==='legacy'&&allowed.size===0)||allowed.has(origin);}
export default {async fetch(request,env){
 const url=new URL(request.url),roomId=/^\/v1\/companion-relay\/([A-Za-z0-9_-]{1,128})$/.exec(url.pathname)?.[1];
 let kind=null;
 if(roomId&&legacyConfigured(env)&&roomId===env.ROOM_ID)kind='legacy';else if(isDerivedCompanionRelayRoomId(roomId))kind='derived';
 if(!kind&&!legacyConfigured(env))return new Response('not_configured',{status:503});
 if(!kind||url.search)return new Response('not_found',{status:404});
 if(!originAllowed(request,env,kind))return new Response('origin_refused',{status:403});
 const ip=clientIp(request);if(!await ipAllowed(env,ip))return new Response('rate_limited',{status:429,headers:{'Retry-After':'60'}});
 const headers=new Headers(request.headers);headers.set(ROOM_KIND,kind);headers.set(ROOM_NAME,roomId);headers.set(ROOM_IP,ip);
 // Legacy keeps its original Durable Object name (stored devices/tombstones);
 // derived names carry a prefix outside the room-id charset, so they never collide.
 const name=kind==='legacy'?roomId:`room-v2:${roomId}`;
 return env.COMPANION_ROOMS.get(env.COMPANION_ROOMS.idFromName(name)).fetch(new Request(request.url,{method:request.method,headers}));
}};
