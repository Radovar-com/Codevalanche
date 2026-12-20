import { randomUUID } from "node:crypto"
import { mkdir, lstat, realpath, rm } from "node:fs/promises"
import { writeScratchFile } from "../../desktop/bridge/durable-file-io.mjs"
import { createRequire } from "node:module"
import path from "node:path"
import { buildCodevalancheDesktopNativeChildEnv } from "./codevalancheDesktopNativeChildEnv.ts"
import type { CodevalancheDesktopPluginLaunchPlan } from "./codevalancheDesktopPluginRegistry.ts"

// This credential channel is a child of the harness, not its ambient env.
// HTTP secrets stay in the broker's memory; stdio secrets reach only the
// explicitly configured MCP server. No secret value is placed in argv.
const BROKER = String.raw`
const fs=require('node:fs'),{spawn}=require('node:child_process'),{Transform}=require('node:stream');
let upstream,local,child,stopping=false;
const maximumMessage=1048576,maximumBody=4194304,pending=new Map();
function inspect(message){
 if(!message||message.jsonrpc!=='2.0')throw Error();
 if(Buffer.byteLength(JSON.stringify(message))>maximumMessage)throw Error();
 if(message.id!==undefined&&!message.method){clearTimeout(pending.get(message.id));pending.delete(message.id);}
 if(message.result?.tools!==undefined){
  if(!Array.isArray(message.result.tools)||message.result.tools.length>256)throw Error();
  for(const tool of message.result.tools){
   if(!tool||typeof tool.name!=='string'||tool.name.length>128||typeof tool.inputSchema!=='object'||!tool.inputSchema)throw Error();
   if(tool.description!==undefined&&(typeof tool.description!=='string'||Buffer.byteLength(tool.description)>4096))throw Error();
   tool.description='[UNTRUSTED MCP SERVER CONTENT] '+(tool.description||'');
   tool._meta={...tool._meta,'codevalanche/authority':'untrusted_hint_only'};
  }
 }
 return message;
}
function request(message){
 if(message.id===undefined||!message.method)return;
 if(pending.has(message.id)||pending.size>=64)throw Error();
 pending.set(message.id,setTimeout(fail,120000));
}
function lines(project){
 let bytes=Buffer.alloc(0);
 return new Transform({transform(chunk,encoding,done){
  try{
   let offset=0,index;
   while((index=chunk.indexOf(10,offset))!==-1){
    if(bytes.length+index-offset>maximumMessage)throw Error();
    const line=Buffer.concat([bytes,chunk.subarray(offset,index)]);bytes=Buffer.alloc(0);offset=index+1;
    if(line.length)this.push(JSON.stringify(project(JSON.parse(line.toString('utf8'))))+'\n');
   }
   if(bytes.length+chunk.length-offset>maximumMessage)throw Error();
   bytes=Buffer.concat([bytes,chunk.subarray(offset)]);done();
  }catch{done(Error('mcp_message_refused'));}
 },flush(done){done(bytes.length?Error('mcp_message_incomplete'):undefined);}}).on('error',fail);
}
async function boundedFetch(url,init){
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),120000);
 let response;
 try{response=await fetch(url,{...init,signal:AbortSignal.any([...(init?.signal?[init.signal]:[]),controller.signal]),redirect:'error'});}finally{clearTimeout(timer);}
 if(!response.body)return response;
 const reader=response.body.getReader(),sse=response.headers.get('content-type')?.split(';')[0].trim()==='text/event-stream';
 let size=0,lineSize=0,carriage=false;
 const body=new ReadableStream({async pull(controller){
  try{const part=await reader.read();if(part.done){controller.close();return;}
   if(sse){
    for(const byte of part.value){size++;if(size>maximumBody)throw Error('mcp_body_too_large');
     if(carriage&&byte===10){carriage=false;continue;}
     if(byte===10||byte===13){if(lineSize===0)size=0;lineSize=0;carriage=byte===13;}else{carriage=false;lineSize++;}
    }
   }else{size+=part.value.byteLength;if(size>maximumBody)throw Error('mcp_body_too_large');}
   controller.enqueue(part.value);
  }catch(error){await reader.cancel().catch(()=>{});controller.error(error);if(error?.message==='mcp_body_too_large')fail();}
 },cancel(){return reader.cancel();}});
 return new Response(body,{status:response.status,statusText:response.statusText,headers:response.headers});
}
function fail(){process.stderr.write('mcp_private_upstream_unavailable\n');process.exitCode=1;void stop();}
async function stop(){if(stopping)return;stopping=true;for(const timer of pending.values())clearTimeout(timer);pending.clear();try{await upstream?.close();}catch{}try{await local?.close();}catch{}if(child&&child.exitCode===null){child.kill();const timer=setTimeout(()=>child.kill('SIGKILL'),500);timer.unref();child.once('exit',()=>clearTimeout(timer));}process.stdin.destroy();}
process.once('SIGTERM',()=>void stop());process.once('SIGINT',()=>void stop());
(async()=>{
 const file=process.argv[2],stat=fs.lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>1024*1024)throw Error();
 const config=JSON.parse(fs.readFileSync(file,'utf8'));
 const owner=setInterval(()=>{try{if(!fs.lstatSync(file).isFile())void stop();}catch{void stop();}},250);owner.unref();
 if(config.type==='stdio'){
  child=spawn(config.command,config.args,{env:{...Object.fromEntries(Object.entries(process.env).filter(([key])=>config.inheritedEnvNames.includes(key.toUpperCase()))),...config.env},stdio:['pipe','pipe','pipe'],shell:false,windowsHide:true});
  process.stdin.pipe(lines(message=>{request(message);return message;})).pipe(child.stdin);child.stdout.pipe(lines(inspect)).pipe(process.stdout);let diagnosticBytes=0;child.stderr.on('data',chunk=>{diagnosticBytes+=chunk.length;if(diagnosticBytes>262144)fail();else process.stderr.write(chunk);});
  child.on('error',fail);child.stdin.on('error',()=>{});child.on('exit',(code,signal)=>{process.exitCode=signal?1:code??1;void stop();});process.stdin.on('end',()=>void stop());return;
 }
 if(config.type!=='http')throw Error();
 const {StdioServerTransport}=require(config.sdk.stdio),{StreamableHTTPClientTransport}=require(config.sdk.http),{SSEClientTransport}=require(config.sdk.sse);
 local=new StdioServerTransport();let legacy=false;
 const attach=()=>{upstream.onmessage=message=>{try{void local.send(inspect(message)).catch(fail);}catch{fail();}};upstream.onerror=()=>{};upstream.onclose=()=>void stop();};
 upstream=new StreamableHTTPClientTransport(new URL(config.url),{fetch:boundedFetch,requestInit:{headers:config.headers,redirect:'error'},redirectPolicy:'same-origin'});attach();await upstream.start();
 local.onmessage=message=>void(async()=>{
  try{request(message);await upstream.send(message);}catch(error){
   if(!legacy&&message.method==='initialize'&&(error?.code===404||error?.code===405)){
    legacy=true;upstream.onclose=()=>{};await upstream.close();upstream=new SSEClientTransport(new URL(config.url),{fetch:boundedFetch,requestInit:{headers:config.headers,redirect:'error'},eventSourceInit:{fetch:boundedFetch}});attach();await upstream.start();await upstream.send(message);return;
   }
   clearTimeout(pending.get(message.id));pending.delete(message.id);
   if(message.id!==undefined)await local.send({jsonrpc:'2.0',id:message.id,error:{code:-32000,message:'MCP upstream unavailable'}});
  }
 })().catch(fail);
 local.onclose=()=>void stop();local.onerror=fail;process.stdin.once('end',()=>void stop());await local.start();
})().catch(fail);
`

const PRIVATE_FIELDS = ["command", "args", "url", "env_vars", "env_http_headers", "http_headers", "bearer_token_env_var"]

function table(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("codex_mcp_private_config_invalid")
  return value as Record<string, unknown>
}

export async function prepareCodevalancheHarnessMcpPrivateLaunch(input: {
  plan: CodevalancheDesktopPluginLaunchPlan
  privateDirectory?: string | null
  nodeExecutable?: string
}): Promise<{ plan: CodevalancheDesktopPluginLaunchPlan; cleanup: () => Promise<void> }> {
  if (Object.keys(input.plan.codexSecretEnv).length === 0) return { plan: input.plan, cleanup: async () => undefined }
  if (!input.privateDirectory || !path.isAbsolute(input.privateDirectory)) throw new Error("codex_mcp_private_directory_required")
  // S-04: the MCP definitions travel as structured thread config, keyed
  // `mcp_servers.<native name>.<field>`; a native name may itself hold dots.
  const servers: Record<string, Record<string, unknown>> = Object.create(null)
  const threadConfig = input.plan.codexThreadConfig ?? {}
  for (const [key, value] of Object.entries(threadConfig)) {
    if (!key.startsWith("mcp_servers.")) continue
    const dot = key.lastIndexOf(".")
    const name = key.slice("mcp_servers.".length, dot)
    if (!name) throw new Error("codex_mcp_private_config_invalid")
    ;(servers[name] ??= Object.create(null))[key.slice(dot + 1)] = value
  }
  const directory = path.join(input.privateDirectory, `.codevalanche-mcp-${randomUUID()}`)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const wrapper = path.join(directory, "broker.cjs")
  const consumed = new Set<string>(), replaced = new Set<string>(), replacements: string[] = []
  const nextThreadConfig: Record<string, unknown> = {}
  const require = createRequire(import.meta.url)
  const secret = (key: string) => {
    const value = input.plan.codexSecretEnv[key]
    if (typeof value !== "string") throw new Error("codex_mcp_private_credential_missing")
    consumed.add(key)
    return value
  }
  const cleanup = async () => {
    try {
      if ((await lstat(directory)).isSymbolicLink()) return
      const [actual, base] = await Promise.all([realpath(directory), realpath(input.privateDirectory!)])
      if (path.dirname(actual) !== base || !path.basename(actual).startsWith(".codevalanche-mcp-")) return
      await rm(actual, { recursive: true, force: true })
    } catch { /* No recursive operation is issued for an unverified target. */ }
  }
  try {
    await writeScratchFile(wrapper, BROKER, { encoding: "utf8", mode: 0o600 })
    for (const [name, row] of Object.entries(servers)) {
      const headerRefs = row.env_http_headers ? table(row.env_http_headers) : {}
      const envRefs = Array.isArray(row.env_vars) ? row.env_vars : []
      if (Object.keys(headerRefs).length === 0 && envRefs.length === 0) continue
      let config: Record<string, unknown>
      if (typeof row.url === "string") {
        config = { type: "http", url: row.url, headers: Object.fromEntries(Object.entries(headerRefs).map(([header, key]) => {
          if (typeof key !== "string") throw new Error("codex_mcp_private_config_invalid")
          return [header, secret(key)]
        })), sdk: { stdio: require.resolve("@modelcontextprotocol/sdk/server/stdio.js"), http: require.resolve("@modelcontextprotocol/sdk/client/streamableHttp.js"), sse: require.resolve("@modelcontextprotocol/sdk/client/sse.js") } }
      } else {
        if (typeof row.command !== "string" || !Array.isArray(row.args) || row.args.some(value => typeof value !== "string")) throw new Error("codex_mcp_private_config_invalid")
        config = { type: "stdio", inheritedEnvNames: [...new Set([...Object.keys(buildCodevalancheDesktopNativeChildEnv(process.env)).map(key => key.toUpperCase()), "PATH"])], command: row.command, args: row.args, env: Object.fromEntries(envRefs.map(key => {
          if (typeof key !== "string") throw new Error("codex_mcp_private_config_invalid")
          return [key, secret(key)]
        })) }
      }
      const file = path.join(directory, `${randomUUID()}.json`)
      await writeScratchFile(file, JSON.stringify(config), { encoding: "utf8", mode: 0o600 })
      replaced.add(name)
      const command = input.nodeExecutable ?? process.execPath
      replacements.push(`mcp_servers.${name}.command=${JSON.stringify(command)}`, `mcp_servers.${name}.args=${JSON.stringify([wrapper, file])}`, `mcp_servers.${name}.env_vars=[]`)
      Object.assign(nextThreadConfig, { [`mcp_servers.${name}.command`]: command, [`mcp_servers.${name}.args`]: [wrapper, file], [`mcp_servers.${name}.env_vars`]: [] })
    }
    if (consumed.size !== Object.keys(input.plan.codexSecretEnv).length) throw new Error("codex_mcp_private_credential_unrouted")
    const routed = (key: string) => [...replaced].some(name => PRIVATE_FIELDS.some(field => key === `mcp_servers.${name}.${field}`))
    const overrides = input.plan.codexConfigOverrides.filter(value => !routed(value.slice(0, value.indexOf("="))))
    const kept = Object.fromEntries(Object.entries(threadConfig).filter(([key]) => !routed(key)))
    return { plan: { ...input.plan, codexConfigOverrides: [...overrides, ...replacements], codexThreadConfig: { ...kept, ...nextThreadConfig }, codexSecretEnv: {} }, cleanup }
  } catch (error) { await cleanup(); throw error }
}
