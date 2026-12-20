import http from 'node:http'
import https from 'node:https'
import {createHash,X509Certificate} from 'node:crypto'
import {DEVICE_ID_HEADER,DEVICE_TIMESTAMP_HEADER,DEVICE_SIGNATURE_HEADER} from './pairing.mjs'
import {COMPANION_RELAY_RESPONSE_MAX_BYTES} from './relayLimits.mjs'

const deviceHeaderNames=[DEVICE_ID_HEADER,DEVICE_TIMESTAMP_HEADER,DEVICE_SIGNATURE_HEADER]
const responseHeaderNames=['x-codevalanche-fingerprint','x-codevalanche-long-poll','x-codevalanche-latest-seq']
const exact=(value,fields)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).sort().join(',')===[...fields].sort().join(',')
const invalid=()=>Error('companion_relay_request_invalid')
const BODY_MAX=14*1024*1024,RESPONSE_MAX=COMPANION_RELAY_RESPONSE_MAX_BYTES
// Scan bounded input without a nested quantified regex. The existing decoded
// round-trip below still enforces canonical unused bits as well as byte limits.
function base64Shape(value){
 if(value.length%4!==0)return false
 let end=value.length
 if(end&&value.charCodeAt(end-1)===61){end--;if(end&&value.charCodeAt(end-1)===61)end--}
 for(let i=0;i<end;i++){
  const code=value.charCodeAt(i)
  if(!(code>=65&&code<=90||code>=97&&code<=122||code>=48&&code<=57||code===43||code===47))return false
 }
 return true
}

/** Transport only. Existing bridge receives the ORIGINAL signed request and
 * decides QR pairing, HMAC, single-use writes, routes and revocation. The relay
 * cannot supply an upstream target, local session, launch token or scope. */
export class CompanionRelayAdapter {
 #bridge;#ca;#pending=new Set();#closed=false;#timers;#agent
 constructor({bridge,localCa,requestTimers={setTimeout,clearTimeout}}={}){
  if(!bridge?.server?.listening||typeof bridge?.state?.listDevices!=='function')throw Error('companion_relay_bridge_unavailable')
  const address=bridge.server.address()
  if(!address||typeof address==='string'||!Number.isInteger(address.port)||address.port<1)throw Error('companion_relay_bridge_unavailable')
  if(bridge.state.tlsSpkiSha256&&(!localCa||!Buffer.isBuffer(localCa)))throw Error('companion_relay_local_tls_unavailable')
  if(typeof requestTimers?.setTimeout!=='function'||typeof requestTimers?.clearTimeout!=='function')throw Error('companion_relay_runtime_invalid')
  this.#bridge=bridge;this.#ca=localCa?Buffer.from(localCa):null;this.#timers=requestTimers
  // The existing satellite publishes SPKI identity, not a DNS/IP SAN. Use a
  // fresh TLS handshake for every fixed-loopback request so the exact native
  // pin is checked before HTTP headers/body; no cached TLS session skips it.
  this.#agent=new https.Agent({keepAlive:false,maxCachedSessions:0})
 }
 async dispatch(packet,{signal}={}){
  if(this.#closed)throw Error('companion_relay_closed')
  const fields=['requestId','method','path','deviceHeaders','bodyBase64']
  if((!exact(packet,fields)&&!exact(packet,[...fields,'timeoutMs']))||('timeoutMs' in packet&&(!Number.isSafeInteger(packet.timeoutMs)||packet.timeoutMs<1||packet.timeoutMs>300000))||typeof packet.requestId!=='string'||! /^[a-zA-Z0-9_-]{1,128}$/.test(packet.requestId)||!['GET','POST'].includes(packet.method)||typeof packet.path!=='string'||packet.path.length>8192||!packet.path.startsWith('/')||packet.path.startsWith('//')||/[\\\r\n#]/.test(packet.path)||typeof packet.bodyBase64!=='string'||packet.bodyBase64.length>Math.ceil(BODY_MAX/3)*4||!base64Shape(packet.bodyBase64))throw invalid()
  if(!exact(packet.deviceHeaders,[])&&!exact(packet.deviceHeaders,deviceHeaderNames))throw invalid()
  for(const value of Object.values(packet.deviceHeaders))if(typeof value!=='string'||value.length>256||/[\r\n]/.test(value))throw invalid()
  const body=Buffer.from(packet.bodyBase64,'base64')
  if(body.length>BODY_MAX||body.toString('base64')!==packet.bodyBase64||(packet.method==='GET'&&body.length!==0))throw invalid()
  const address=this.#bridge.server.address()
  if(!this.#bridge.server.listening||!address||typeof address==='string')throw Error('companion_relay_bridge_unavailable')
  const tlsPin=this.#bridge.state.tlsSpkiSha256,headers={...packet.deviceHeaders,...(packet.method==='POST'?{'content-type':'application/json','content-length':body.length}:{})}
  const requestId=packet.requestId
  return new Promise((resolve,reject)=>{
   let finished=false,request,timer
   const finish=(error,value)=>{if(finished)return;finished=true;this.#timers.clearTimeout(timer);signal?.removeEventListener('abort',cancel);this.#pending.delete(cancel);error?reject(error):resolve(value)}
   const cancel=()=>{request?.destroy();finish(Error('companion_relay_closed'))};this.#pending.add(cancel)
   if(signal?.aborted)return cancel();signal?.addEventListener('abort',cancel,{once:true})
   try{
    const options={hostname:'127.0.0.1',port:address.port,path:packet.path,method:packet.method,headers,...(tlsPin?{agent:this.#agent,ca:this.#ca,rejectUnauthorized:true,checkServerIdentity:(_host,cert)=>{const pin=createHash('sha256').update(new X509Certificate(cert.raw).publicKey.export({type:'spki',format:'der'})).digest('base64');if(pin!==tlsPin)return Error('companion_relay_local_tls_unavailable')}}:{})}
    request=(tlsPin?https:http).request(options,response=>{
     const chunks=[];let bytes=0
     response.on('data',chunk=>{bytes+=chunk.length;if(bytes>RESPONSE_MAX){response.destroy();finish(Error('companion_relay_response_too_large'))}else chunks.push(chunk)})
     response.once('aborted',()=>finish(Error('companion_relay_bridge_unavailable')));response.once('error',()=>finish(Error('companion_relay_bridge_unavailable')))
     response.once('end',()=>{if(this.#closed||signal?.aborted)return cancel();const responseHeaders={};for(const name of responseHeaderNames)if(typeof response.headers[name]==='string')responseHeaders[name]=response.headers[name];finish(null,{requestId,status:response.statusCode,contentType:typeof response.headers['content-type']==='string'?response.headers['content-type']:'application/octet-stream',responseHeaders,bodyBase64:Buffer.concat(chunks).toString('base64')})})
    })
    request.once('error',()=>finish(Error('companion_relay_bridge_unavailable')))
    // New clients send their actual bounded deadline (approval may take300s).
    // Older packets use the same absolute cap; the owned channel's cancel
    // still aborts immediately. Missing metadata never forces a45s truncation.
    timer=this.#timers.setTimeout(()=>{request.destroy();finish(Error('companion_relay_request_timeout'))},packet.timeoutMs??300000)
    request.end(body)
   }catch{finish(Error('companion_relay_bridge_unavailable'))}
  })
 }
 close(){if(this.#closed)return;this.#closed=true;for(const cancel of [...this.#pending])cancel();this.#pending.clear();this.#agent.destroy()}
}
