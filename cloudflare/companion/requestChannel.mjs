import {CompanionEncryptedTransport} from './transport.mjs';
const headerNames=['x-codevalanche-device-id','x-codevalanche-device-timestamp','x-codevalanche-device-signature'];
const responseNames=['x-codevalanche-fingerprint','x-codevalanche-long-poll','x-codevalanche-latest-seq'];
const exact=(value,names)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).sort().join(',')===[...names].sort().join(',');
const safeHeader=value=>typeof value==='string'&&value.length<=8192&&!/[\r\n\0]/.test(value);
// The decoded round-trip retains unused-bit validation; this bounded shape scan
// has constant auxiliary space and does not recurse on large valid payloads.
function base64Shape(value){
 if(value.length%4!==0)return false;
 let end=value.length;
 if(end&&value.charCodeAt(end-1)===61){end--;if(end&&value.charCodeAt(end-1)===61)end--;}
 for(let i=0;i<end;i++){
  const code=value.charCodeAt(i);
  if(!(code>=65&&code<=90||code>=97&&code<=122||code>=48&&code<=57||code===43||code===47))return false;
 }
 return true;
}
function canonicalBase64(value,limit){if(typeof value!=='string'||value.length>Math.ceil(limit/3)*4||!base64Shape(value))throw Error('relay_bytes_invalid');const decoded=atob(value);if(decoded.length>limit||btoa(decoded)!==value)throw Error('relay_bytes_invalid');}
/** Exact b668 byte port: canonical bodyBase64 and owned requestId/exact5 reply.
 * The actual encrypted transport owns QR binding and the captured crypto
 * provider. This producer never brands an arbitrary fetch as TLS-pinned. */
export async function createAuthenticatedRelayChannel(transport,{signal}={}){
 if(!(transport instanceof CompanionEncryptedTransport)||!transport.options.device)throw Error('relay_phone_transport_required');
 const pending=new Map(),provider=transport.cryptoProvider;let closed=false;
 const onResponse=packet=>{
  const p=pending.get(packet.requestId);if(!p)return;
  try{if(!exact(packet,['requestId','status','contentType','responseHeaders','bodyBase64'])||!Number.isSafeInteger(packet.status)||packet.status<100||packet.status>599||packet.contentType!==null&&!safeHeader(packet.contentType)||!packet.responseHeaders||typeof packet.responseHeaders!=='object'||Array.isArray(packet.responseHeaders)||Object.entries(packet.responseHeaders).some(([name,value])=>!responseNames.includes(name)||!safeHeader(value)))throw Error('relay_response_invalid');canonicalBase64(packet.bodyBase64,16*1024*1024);p.resolve(structuredClone(packet));}catch(e){p.reject(e);}
 };
 const channel=await transport.connect({signal,onResponse,onClose:()=>{closed=true;for(const p of [...pending.values()])p.reject(Error('relay_disconnected'));}});
 return {
  openRequest(request,{signal:requestSignal,timeoutMs=8000}={}){
   if(closed||pending.size>=32||!exact(request,['method','path','headers','bodyBase64'])||!['GET','POST'].includes(request.method)||typeof request.path!=='string'||!request.path.startsWith('/')||request.path.startsWith('//')||/[\\#\r\n\0]/.test(request.path)||request.path.length>8192||request.method==='GET'&&request.bodyBase64!==''||!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>300000)throw Error('relay_request_invalid');
   canonicalBase64(request.bodyBase64,14*1024*1024);
   const headers=request.headers;if(!headers||typeof headers!=='object'||Array.isArray(headers)||Object.entries(headers).some(([name,value])=>!headerNames.includes(name)&&name!=='content-type'||!safeHeader(value)||name==='content-type'&&value.toLowerCase()!=='application/json'))throw Error('relay_request_invalid');
   const deviceHeaders={};for(const name of headerNames)if(headers[name]!==undefined)deviceHeaders[name]=headers[name];
   if(!exact(deviceHeaders,headerNames)&&!(exact(deviceHeaders,[])&&transport.options.device.keyKind==='pair'&&request.path==='/pair'))throw Error('relay_request_invalid');
   const requestId=provider.randomUUID(),controller=new AbortController();let resolve,reject,done=false,sent=false,timer;
   const response=new Promise((a,b)=>{resolve=a;reject=b});
   const finish=(fn,value)=>{if(done)return;done=true;clearTimeout(timer);requestSignal?.removeEventListener('abort',abort);pending.delete(requestId);fn(value);};
   const cancel=reason=>{if(done)return;controller.abort();finish(reject,reason instanceof Error?reason:Error('relay_request_cancelled'));if(sent)void channel.cancel(requestId).catch(()=>{});};
   const abort=()=>cancel(requestSignal.reason);pending.set(requestId,{resolve:value=>finish(resolve,value),reject:error=>finish(reject,error)});requestSignal?.addEventListener('abort',abort,{once:true});timer=setTimeout(()=>cancel(Error('relay_request_timeout')),timeoutMs);
   if(requestSignal?.aborted)abort();else void channel.send({requestId,method:request.method,path:request.path,deviceHeaders,bodyBase64:request.bodyBase64,timeoutMs},{signal:controller.signal}).then(()=>{sent=true;if(done&&controller.signal.aborted)void channel.cancel(requestId).catch(()=>{});},error=>finish(reject,error));
   return {requestId,response,cancel};
  },
  close(){closed=true;channel.close();}
 };
}
