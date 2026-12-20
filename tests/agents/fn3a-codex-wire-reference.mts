import "../_helpers/codevalancheTestSandboxIsolate.mts"
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { CodevalancheDesktopCodexCliAppServerSession } from '../../lib/desktop/codevalancheDesktopCodexCliAppServerProcess.ts'
let data='';for await(const chunk of process.stdin)data+=chunk
const cases=JSON.parse(data), results=[]
for(const entry of cases){
 const events=[],writes=[]
 const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),pid:123,kill(){queueMicrotask(()=>child.emit('close',0,null));return true}})
 child.stdin.on('data',chunk=>writes.push(JSON.parse(chunk.toString())))
 const session=new CodevalancheDesktopCodexCliAppServerSession({args:[],cwd:process.cwd(),env:{},executablePath:'fixture',platform:'win32',spawnImpl:()=>child,terminateProcessTree:()=>{child.kill();return true},onNotification:(method,params)=>events.push({kind:'notification',method,params:params??null}),...(entry.interactive?{onServerRequest:(id,method,params)=>events.push({kind:'server_request',id,method,params:params??null})}:{}),onFatal:error=>events.push({kind:'fatal',code:error.code})})
 const pending=(entry.requests??[]).map(r=>session.request(r.method,r.params).then(result=>({kind:'response',id:writes.find(w=>w.method===r.method)?.id,result}),error=>({kind:'request_error',code:error.code,requestErrorKind:error.requestErrorKind,requestMethod:error.requestMethod,protocolErrorCode:error.protocolErrorCode})))
 for(const chunk of entry.chunks??[]) {child.stdout.write(Buffer.from(chunk,'base64'));await new Promise(resolve=>setImmediate(resolve))}
 if(entry.end)child.stdout.end()
 await new Promise(resolve=>setImmediate(resolve))
 await session.dispose()
 results.push({writes,events,responses:await Promise.all(pending)})
}
process.stdout.write(JSON.stringify(results))
