import {writeFile} from 'node:fs/promises'
import type {Page,Response,TestInfo} from '@playwright/test'
import {assertPlainPath} from '../../lib/report-files.mjs'

const ENDPOINT='/api/codevalanche-desktop/permissions'
const MAX_RESPONSES=32,MAX_BODY=65_536,MAX_TOTAL_BODY=262_144
// Native handler allowlist: native_route_extensions/agents_permission_diagnostic.rs.
// Outer-ingress errors: proxy/http_ingress/native.rs. No dynamic error text passes.
const ERRORS=new Set([
 'workspace_root_required','workspace_root_not_authorized','codevalanche_agent_run_caller_required',
 'native_workspace_unavailable','native_metadata_unavailable','native_metadata_invalid',
 'native_metadata_harness_unavailable','native_metadata_launch_unavailable','native_metadata_containment_unverified',
 'native_command_metadata_unavailable','native_connection_unavailable','exact_native_account_unavailable',
 'native_account_home_missing','native_account_home_stale','native_account_credentials_stale','native_credentials_stale',
 'native_credential_generation_missing','native_executable_unavailable','native_executable_stale','native_path_unrepresentable',
 'permission_binding_unavailable','permission_binding_changed','permission_cache_unavailable','permission_discovery_busy',
 'permission_discovery_cancelled','permission_discovery_superseded','permission_discovery_unavailable',
 'codex_permissions_unavailable','claude_permission_discovery_unavailable','gemini_permission_discovery_unavailable',
 'native_route_unavailable','native_request_timeout','session_changed','request_body_too_large','request_body_refused',
])
type Receipt=Record<string,string|number|boolean|null>
type Info=Pick<TestInfo,'outputPath'|'attach'> & {annotations?:Array<{type:string;description?:string}>}

function requestProjection(url:URL,status:number):Receipt {
 const query=url.searchParams,connection=query.get('connectionId')?.trim()??'',choice=query.get('modelChoice')??''
 let sourceRefPresent:boolean|null=false
 if(choice){
  sourceRefPresent=null
  if(Buffer.byteLength(choice,'utf8')<=4096)try{const value=JSON.parse(choice);sourceRefPresent=typeof value?.options?.nativeSourceRef==='string'&&value.options.nativeSourceRef.trim().length>0}catch{/* Unknown is not proof of absence. */}
 }
 const harness=query.get('harnessId')?.trim()??''
 return {status,part:query.get('part')==='harness-mode'?'harness-mode':'catalog',boot:query.get('boot')==='1',
  harness:['codex','claude-code','gemini-cli','zcode'].includes(harness)?harness:harness?'other':'none',
  connectionClass:!connection?'none':connection.startsWith('cvconn_')?'configured':/^[0-9a-f]{32}$/.test(connection)?'legacy_hex':'other',
  modelChoicePresent:choice.trim().length>0,sourceRefPresent,read:'pending',error:null}
}

/** Read-only observer: no requests, retries, route interception, or scenario waits. */
export async function withPermissionsWitness<T>(page:Page,info:Info,body:()=>Promise<T>):Promise<T> {
 const responses:Receipt[]=[],pending=new Set<Promise<void>>()
 let closed=false,partial=false,truncated=false,totalBytes=0,origin=''
 const warning=()=>{try{info.annotations?.push({type:'warning',description:'Permissions witness unavailable or incomplete.'})}catch{/* Preserve the journey error. */}}
 try{origin=new URL(page.url()).origin}catch{partial=true}
 const listener=(response:Response)=>{
  if(closed)return
  try{
   const raw=response.url();if(raw.length>32_768){truncated=true;return}
   const url=new URL(raw)
   if(url.origin!==origin||url.pathname!==ENDPOINT||url.hash||response.request().method()!=='GET')return
   if(responses.length>=MAX_RESPONSES){truncated=true;return}
   const status=response.status();if(!Number.isInteger(status)||status<100||status>599)return
   const receipt=requestProjection(url,status);responses.push(receipt)
   let task:Promise<void>
   task=(async()=>{
    try{
     const header=await response.headerValue('content-length');if(closed)return
     if(header===null||!/^\d{1,8}$/.test(header)){receipt.read='body_length_unknown';partial=true;return}
     const length=Number(header)
     if(length>MAX_BODY||totalBytes+length>MAX_TOTAL_BODY){receipt.read='body_too_large';truncated=true;return}
     totalBytes+=length
     const bytes=await response.body();if(closed)return
     if(bytes.length!==length||bytes.length>MAX_BODY){receipt.read='body_length_refused';partial=true;return}
     const payload=JSON.parse(bytes.toString('utf8')),error=payload?.error
     receipt.error=typeof error==='string'&&ERRORS.has(error)?error:error!==undefined||status>=400?'unrecognized':null
     receipt.read='projected'
    }catch{if(!closed){receipt.read='body_unavailable';partial=true}}
   })().finally(()=>pending.delete(task));pending.add(task)
  }catch{partial=true}
 }
 try{page.on('response',listener)}catch{partial=true}
 const dispose=()=>{closed=true;try{page.off('response',listener)}catch{partial=true}}
 try{return await body()}catch(original){
  let readTimer:ReturnType<typeof setTimeout>|undefined,finishTimer:ReturnType<typeof setTimeout>|undefined,expired=false
  const capture=async()=>{
   await Promise.race([Promise.allSettled([...pending]),new Promise<void>(resolve=>{readTimer=setTimeout(resolve,1000)})]);clearTimeout(readTimer)
   partial ||= pending.size>0;dispose()
   for(const receipt of responses)if(receipt.read==='pending')receipt.read='body_unavailable'
   const file=info.outputPath('permissions-witness.json');await assertPlainPath(file);if(expired)return
   await writeFile(file,JSON.stringify({schema:'playlist.permissions-witness.v1',partial,truncated,responses},null,2)+'\n',{flag:'wx'})
   if(!expired)await info.attach('Permissions response witness',{path:file,contentType:'application/json'})
  }
  try{await Promise.race([capture(),new Promise<void>(resolve=>{finishTimer=setTimeout(()=>{expired=true;warning();resolve()},2000)})])}catch{warning()}finally{clearTimeout(readTimer);clearTimeout(finishTimer)}
  throw original
 }finally{dispose()}
}
