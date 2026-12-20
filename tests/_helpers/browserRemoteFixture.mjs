import {createServer} from 'node:https';
import {createServer as createSourceServer} from 'node:http';
import {mkdtempSync,readFileSync,existsSync} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {requireBrowserRemoteExecutable} from './browserRemoteTestPrerequisites.mjs';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import ts from 'typescript';
import {chromium} from 'playwright';
import WebSocket,{WebSocketServer} from 'ws';
import {CompanionRoom} from '../../cloudflare/companion/worker.mjs';
import {CompanionEncryptedTransport} from '../../cloudflare/companion/transport.mjs';
import {tokenHash} from '../../cloudflare/companion/crypto.mjs';
import {enrolDevice,mintPairingCode,evaluatePairingRedemption,verifySignedRequest} from '../../desktop/bridge/pairing.mjs';

const sourceRoot=fileURLToPath(new URL('../../',import.meta.url));
let browserContext;
export async function closeBrowserRemoteTestBrowser(){const context=await browserContext;await context?.close();browserContext=undefined;}
const replayStore=()=>{const counters=new Map();return {load:(...key)=>counters.get(JSON.stringify(key))??0,save:(...args)=>{const sequence=args.pop(),key=JSON.stringify(args);if(sequence<=(counters.get(key)??0))throw Error('counter_regression');counters.set(key,sequence);}};};
export async function startBrowserRemoteFixture({trace=()=>{},sourceViaRoute=false}={}){
 const started=Date.now(),mark=phase=>trace({phase,elapsedMs:Date.now()-started});mark('fixture-start');
 const openssl=requireBrowserRemoteExecutable('CODEVALANCHE_TEST_OPENSSL'),executablePath=requireBrowserRemoteExecutable('CODEVALANCHE_TEST_CHROME');
 const outputRoot=process.env.CODEVALANCHE_BROWSER_TEST_OUTPUT??os.tmpdir();
 if(!path.isAbsolute(outputRoot)||!existsSync(outputRoot))throw Error('owned browser test output directory required');
 const root=mkdtempSync(path.join(outputRoot,'sol2-fixture-')),keyPath=path.join(root,'fixture.key'),certPath=path.join(root,'fixture.crt');
 const generated=spawnSync(openssl,['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost,IP:127.0.0.1','-keyout',keyPath,'-out',certPath],{windowsHide:true,env:{...process.env,MSYS_NO_PATHCONV:'1'},encoding:'utf8'});
 if(generated.status!==0)throw Error('fixture certificate generation failed');
 mark('certificate-ready');
 const db=new DatabaseSync(':memory:'),sockets=[],wire=[],requests=[],hostJobs=[],requestWaiters=[];
 let alarm=null,closed=false,replyStatus=200,replyBody=null,hold=false,held=[],host,context;
 const ctx={storage:{sql:{exec(sql,...args){const rows=db.prepare(sql).all(...args);return {toArray:()=>rows};}},getAlarm:async()=>alarm,setAlarm:async value=>{alarm=value;},transactionSync(fn){db.exec('BEGIN');try{const result=fn();db.exec('COMMIT');return result;}catch(e){db.exec('ROLLBACK');throw e;}}},getWebSockets:()=>sockets.filter(s=>s.readyState===1),waitUntil:job=>hostJobs.push(job.catch(()=>{})),setWebSocketAutoResponse(){}};
 const hostToken='h'.repeat(43),roomId='browser-test-room',room=new CompanionRoom(ctx,{ROOM_ID:roomId,HOST_TOKEN_SHA256:await tokenHash(hostToken)}),faults=[];
 for(const name of ['authenticate','register']){const original=room[name].bind(room);room[name]=function(...args){try{const value=original(...args);return value?.catch?value.catch(error=>{faults.push(name+':'+error.message);throw error;}):value;}catch(error){faults.push(name+':'+error.message);throw error;}};}
 const sourceRequests=[];
 const serve=(req,res)=>{
  sourceRequests.push(req.url);
  if(req.url==='/'){res.setHeader('content-type','text/html');res.end('<!doctype html><title>SOL2 owned protocol fixture</title><body>Browser remote protocol fixture</body>');return;}
  const url=new URL(req.url,'https://localhost');
  if(!/^\/(lib\/browser-remote\/|cloudflare\/companion\/)/.test(url.pathname)||! /\.(ts|mjs|json)$/.test(url.pathname)){res.writeHead(404);res.end();return;}
  const file=path.resolve(sourceRoot,'.'+decodeURIComponent(url.pathname));
  if(!file.startsWith(sourceRoot)||!existsSync(file)){res.writeHead(404);res.end();return;}
  let body=readFileSync(file,'utf8');
  if(file.endsWith('.ts'))body=ts.transpileModule(body,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
  res.setHeader('content-type',file.endsWith('.json')?'application/json':'text/javascript');res.end(body);
 };
 const server=createServer({key:readFileSync(keyPath),cert:readFileSync(certPath)},serve),sourceServer=createSourceServer(serve);
 const wsServer=new WebSocketServer({server});
 wsServer.on('connection',socket=>{
  let attachment={role:'pending',deadline:Date.now()+10000};socket.deserializeAttachment=()=>structuredClone(attachment);socket.serializeAttachment=value=>{attachment=structuredClone(value);};sockets.push(socket);
  const send=socket.send.bind(socket);socket.send=data=>{wire.push(String(data));send(data);};
  socket.on('message',data=>{const value=data.toString();wire.push(value);if(value==='ping'){socket.send('pong');return;}void room.webSocketMessage(socket,value);});
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 await new Promise(resolve=>sourceServer.listen(0,'127.0.0.1',resolve));
 mark('servers-ready');
 // Loopback HTTP is a real Chrome secure context for fixture source modules;
 // endpoint traffic still uses TLS WebSockets and the actual opaque relay.
 const origin=`http://127.0.0.1:${sourceServer.address().port}`,url=`wss://127.0.0.1:${server.address().port}/v1/companion-relay/${roomId}`;
 const pin=createHash('sha256').update('SOL2 synthetic stable PC identity').digest('base64'),bridgeId=Buffer.from(pin,'base64').subarray(0,8).toString('hex');
 let registry={version:1,devices:[]};const enrolled=enrolDevice(registry,{name:'Browser fixture',entropy:size=>Buffer.alloc(size,size===8?1:2)});registry=enrolled.registry;
 const second=enrolDevice(registry,{name:'Second browser fixture',entropy:size=>Buffer.alloc(size,size===8?4:5)});registry=second.registry;
 const descriptor={roomId,deviceId:enrolled.deviceId,epoch:1,keyKind:'device',secret:enrolled.deviceSecret};
 const pending=mintPairingCode({random:()=>123456,entropy:size=>Buffer.alloc(size,3)}),pairDescriptor={roomId,deviceId:'pair_browser',epoch:1,keyKind:'pair',secret:pending.nonce,expiresAtMs:pending.expiresAt},roster=[descriptor,{roomId,deviceId:second.deviceId,epoch:1,keyKind:'device',secret:second.deviceSecret},pairDescriptor];
 const pairing={version:1,bridgeId,baseUrl:'https://pc.example',tlsSpkiSha256:pin,deviceId:descriptor.deviceId,deviceSecret:descriptor.secret,relay:{v:1,url,roomId,epoch:1}};
 const envelope=JSON.stringify({v:3,bridgeId,tls:{spkiSha256:pin},endpoints:['https://pc.example'],nonce:pending.nonce,code:pending.code,expiresAt:pending.expiresAt,relay:{...pairing.relay,pairDeviceId:pairDescriptor.deviceId}});
 class FixtureSocket extends WebSocket{constructor(value){super(value,{rejectUnauthorized:false});}}
 const sendReply=async packet=>{
  const body=Buffer.from(packet.bodyBase64,'base64').toString('utf8');
  if(packet.path==='/pair'){
   const parsed=JSON.parse(body);if(!evaluatePairingRedemption(pending,{nonce:parsed.nonce}).ok)throw Error('fixture actual pairing refused');
   const issued=enrolDevice(registry,{name:parsed.name});registry=issued.registry;pending.redeemed=true;
   roster.splice(roster.indexOf(pairDescriptor),1);roster.push({roomId,deviceId:issued.deviceId,epoch:1,keyKind:'device',secret:issued.deviceSecret});
   await host.send({requestId:packet.requestId,status:200,contentType:'application/json',responseHeaders:{},bodyBase64:Buffer.from(JSON.stringify({ok:true,deviceId:issued.deviceId,deviceSecret:issued.deviceSecret,relay:pairing.relay,host:'Fixture PC'})).toString('base64')});return;
  }
  const authenticated=verifySignedRequest(registry,{method:packet.method,path:packet.path,body,headers:packet.deviceHeaders});
  const status=authenticated.ok?replyStatus:401;
  await host.send({requestId:packet.requestId,status,contentType:'application/json',responseHeaders:{'x-codevalanche-fingerprint':'fixture-pc','x-codevalanche-latest-seq':'7'},bodyBase64:Buffer.from(replyBody??JSON.stringify({ok:status===200,echo:body?JSON.parse(body):null,path:packet.path})).toString('base64')});
 };
 const scheduleReply=packet=>{const job=sendReply(packet);hostJobs.push(job.catch(error=>{if(!closed)throw error;}));};
 mark('host-connect-start');
 try{host=await new CompanionEncryptedTransport({enabled:true,url,roomId,hostToken,getDevices:()=>roster,replayStore:replayStore(),WebSocketImpl:FixtureSocket}).connect({onRequest:packet=>{
  const body=Buffer.from(packet.bodyBase64,'base64').toString('utf8');
  const authorized=packet.path==='/pair'?evaluatePairingRedemption(pending,{nonce:JSON.parse(body).nonce}).ok:verifySignedRequest(registry,{method:packet.method,path:packet.path,body,headers:packet.deviceHeaders}).ok;
  if(authorized){requests.push(packet);for(const waiter of requestWaiters.splice(0))waiter();}
  if(hold)held.push(packet);else scheduleReply(packet);
 }});}catch(error){for(const socket of sockets)socket.terminate();await new Promise(resolve=>wsServer.close(resolve));await new Promise(resolve=>server.close(resolve));await new Promise(resolve=>sourceServer.close(resolve));db.close();throw Error(error.message+' '+faults.join(','));}
 mark('host-connected');
 let page;const errors=[];
 try{mark('browser-launch-start');browserContext??=chromium.launchPersistentContext(path.join(root,'chrome'),{executablePath,headless:true,ignoreHTTPSErrors:true,args:['--ignore-certificate-errors','--no-proxy-server'],downloadsPath:path.join(root,'downloads')});context=await browserContext;mark('browser-launched');
  page=context.pages().find(candidate=>candidate.url()==='about:blank')??await context.newPage();mark('page-ready');page.on('pageerror',error=>errors.push(error.message));
  if(sourceViaRoute)await page.route(origin+'/**',async route=>{
    const pathname=new URL(route.request().url()).pathname;
    if(pathname==='/'){await route.fulfill({contentType:'text/html',body:'<!doctype html><title>Own native IndexedDB source fixture</title>'});return;}
    const file=path.resolve(sourceRoot,'.'+decodeURIComponent(pathname));
    if(!/^\/(lib\/browser-remote\/|cloudflare\/companion\/)/.test(pathname)||!file.startsWith(sourceRoot)||!existsSync(file)){await route.fulfill({status:404,body:''});return;}
    const raw=readFileSync(file,'utf8'),body=file.endsWith('.ts')?ts.transpileModule(raw,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText:raw;
    await route.fulfill({contentType:'text/javascript',body});
  });
  await page.goto(origin);mark('page-navigated');
 }catch(error){mark('startup-failed');const diagnostic=`source requests=${JSON.stringify(sourceRequests)}, page=${page?.url()}`;closed=true;mark('startup-page-close-start');await page?.close();mark('startup-page-closed');host.close();for(const socket of sockets)socket.terminate();await new Promise(resolve=>wsServer.close(resolve));await new Promise(resolve=>server.close(resolve));await new Promise(resolve=>sourceServer.close(resolve));db.close();throw Error(error.message+'; '+diagnostic);}
 return {root,page,context,origin,pairing,secondPairing:{...pairing,deviceId:second.deviceId,deviceSecret:second.deviceSecret},envelope,requests,wire,errors,
  setStatus:status=>{replyStatus=status;},setResponseBody:body=>{replyBody=body;},holdReplies(){hold=true;},async releaseReplies(){hold=false;const values=held;held=[];for(const packet of values)await sendReply(packet);},
  async injectResponseFrame(frame){sockets.find(s=>s.deserializeAttachment().role==='phone')?.send(JSON.stringify(frame));},
  async revoke(){await host.revokeDevice(descriptor.deviceId);},
  dropPhoneConnections(){for(const socket of sockets)if(socket.deserializeAttachment().role==='phone')socket.close(1012,'owned_PC_restart_fixture');},
  phoneCount(){return sockets.filter(socket=>socket.readyState===1&&socket.deserializeAttachment().role==='phone').length;},
  waitForRequestCount(count){return new Promise(resolve=>{const check=()=>{if(requests.length>=count)resolve();else requestWaiters.push(check);};check();});},
  async close(){mark('teardown-start');closed=true;await page?.close();mark('page-closed');host?.close();for(const socket of sockets)socket.terminate();await new Promise(resolve=>wsServer.close(resolve));server.closeAllConnections();sourceServer.closeAllConnections();await new Promise(resolve=>server.close(resolve));await new Promise(resolve=>sourceServer.close(resolve));await Promise.allSettled(hostJobs);db.close();mark('teardown-complete');}
 };
}
