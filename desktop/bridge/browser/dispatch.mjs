import catalog from './operations.json' with {type:'json'}
import {createHash} from 'node:crypto'
import {createBrowserWorkspaceRootGuard,isBrowserCredentialPath,buildBrowserProtocolRunStartBody} from './securityPolicy.mjs'
import {isCompanionPlainLocalWorkspaceRoot,buildCompanionQuestionAnswerBody} from '../policy.mjs'

export const BROWSER_DISPATCH_PATH = catalog.dispatchPath
export const BROWSER_REQUEST_MAX_BYTES = catalog.maxRequestBytes
export const BROWSER_UPSTREAM_READ_TIMEOUT_MS = 120_000
const operations = new Map(catalog.operations.map(operation=>[operation.operationId,operation]))
const ownObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const forbiddenKeys = new Set(['__proto__','prototype','constructor'])
const safeHeaders = new Set(['content-type','etag','last-modified','retry-after','x-codevalanche-settings-revision'])
const sessionFields = new Set(['tenantId','userId','displayName','email','avatarUrl','authProvider','identitySource',
  'entitlementsSource','sourceVersion','globalRoles','projectRoles','apps','requestId','identityAdapter','enterpriseRequired'])
const refuse = (reason,status=400) => ({ok:false,reason,status})
const hasControlCharacters = value => [...value].some(char=>char.charCodeAt(0)<32 || char.charCodeAt(0)===127)
export function browserOperationAuditFields(raw) {
  const operation=ownObject(raw) && typeof raw.operationId==='string'?operations.get(raw.operationId):undefined
  return operation?.kind==='http'?{operationId:operation.operationId,mutation:operation.method!=='GET'}:{}
}

function boundedJson(value,depth=0,budget={nodes:0}) {
  if (++budget.nodes>12000 || depth>16) return false
  if (value===null || typeof value==='boolean') return true
  if (typeof value==='number') return Number.isFinite(value)
  if (typeof value==='string') return value.length<=catalog.maxRequestBytes
  if (Array.isArray(value)) return value.length<=4096 && value.every(item=>boundedJson(item,depth+1,budget))
  return ownObject(value) && Object.entries(value).every(([key,item])=>!forbiddenKeys.has(key) && boundedJson(item,depth+1,budget))
}

function matches(value,format) {
  if (format==='workspaceRoot') return typeof value==='string' && isCompanionPlainLocalWorkspaceRoot(value)
  if (format.startsWith('query-text:')) return typeof value==='string' && value.length<=Number(format.slice(11)) && !hasControlCharacters(value)
  if (format.startsWith('query-id:')) return typeof value==='string' && value.length<=Number(format.slice(9)) && (value==='' || /^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/u.test(value) && !value.includes('..'))
  if (format==='json') return boundedJson(value)
  if (format==='array') return Array.isArray(value) && boundedJson(value)
  if (format==='nullableString') return value===null || matches(value,'string')
  if (format==='string') return typeof value==='string' && value.length<=catalog.maxRequestBytes
  if (format==='boolean') return typeof value==='boolean'
  if (format==='hash') return typeof value==='string' && /^[a-f0-9]{64}$/u.test(value)
  if (format.startsWith('boundedText:')) return typeof value==='string' && value.length>0 && value.length<=Number(format.slice(12)) && value===value.trim() && !hasControlCharacters(value)
  if (format==='integer') return (typeof value==='number' && Number.isSafeInteger(value) && value>=0)
    || (typeof value==='string' && /^(0|[1-9][0-9]{0,8})$/u.test(value))
  if (format.startsWith('enum:')) return typeof value==='string' && format.slice(5).split(',').includes(value)
  if (format.startsWith('enumOrHash:')) return typeof value==='string' && (value===format.slice(11) || /^[a-f0-9]{64}$/u.test(value))
  if (format==='id') return typeof value==='string' && /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,159}$/u.test(value) && !value.includes('..')
  if (format==='filePath') return typeof value==='string' && value.length>0 && value.length<=4096
    && !/^[/\\]|^[A-Za-z]:/u.test(value) && !hasControlCharacters(value)
    && !value.split(/[/\\]/u).some(part=>part==='..' || part==='.')
  return false
}

function validateFields(value,fields,required) {
  if (!ownObject(value) || Object.keys(value).some(key=>!Object.hasOwn(fields,key))) return false
  for (const [key,format] of Object.entries(fields)) {
    const optional=format.startsWith('?')
    if (!Object.hasOwn(value,key)) {if (!optional && required.includes(key)) return false;continue}
    if (!matches(value[key],optional?format.slice(1):format)) return false
  }
  return true
}

/** Resolves a closed operation, never a caller supplied URL, verb or header. */
export function resolveBrowserOperation(raw,{rootAllowed=createBrowserWorkspaceRootGuard(),registeredRootAllowed=rootAllowed}={}) {
  if (!ownObject(raw) || Object.keys(raw).some(key=>!catalog.envelopeFields.includes(key)) || !boundedJson(raw)) return refuse('browser_dispatch_envelope_invalid')
  if (typeof raw.operationId!=='string' || !operations.has(raw.operationId)) return refuse('browser_operation_unknown',404)
  const operation=operations.get(raw.operationId),params=raw.params??{}
  if (operation.dispatchPath && operation.dispatchPath!==BROWSER_DISPATCH_PATH) return refuse('browser_operation_route_required')
  const requiredParams=Object.keys(operation.params).filter(key=>!operation.params[key].startsWith('?'))
  if (!validateFields(params,operation.params,requiredParams)) return refuse('browser_operation_params_invalid')
  const payload=raw.payload??{}
  if (!validateFields(payload,operation.payload??{},operation.requiredPayload)) return refuse('browser_operation_payload_invalid')
  const checkRoot=raw.operationId==='projects.create'?rootAllowed:registeredRootAllowed
  if (requestRoot(raw.operationId,params,payload) !== undefined && !checkRoot(requestRoot(raw.operationId,params,payload))) return refuse('workspace_root_invalid')
  for(const value of [params.path,params.folder,payload.path,payload.targetPath])if(isBrowserCredentialPath(value))return refuse('protected_workspace_path',403)
  let rebuilt
  if(raw.operationId==='runs.start'){
    rebuilt=buildBrowserProtocolRunStartBody(payload,registeredRootAllowed)
    if(!rebuilt.ok)return refuse(rebuilt.reason)
  }
  // n10 V5: a question takes its answers; an MCP server's form or link its
  // `elicitation`, rebuilt as the phone's is. Never both, never neither.
  if(raw.operationId==='runs.question'){
    if(Object.hasOwn(payload,'elicitation')){
      const answer=buildCompanionQuestionAnswerBody(payload)
      if(!answer.ok)return refuse('browser_operation_payload_invalid')
      rebuilt={body:{...answer.body,...(Object.hasOwn(payload,'id')?{id:payload.id}:{}),...(Object.hasOwn(payload,'timestamp')?{timestamp:payload.timestamp}:{})}}
    }else if(!Object.hasOwn(payload,'answers'))return refuse('browser_operation_payload_invalid')
  }
  if (operation.kind==='unsupported') return refuse('browser_native_panel_unsupported',501)
  let path=operation.path.replace(/\{([A-Za-z]+)\}/gu,(_whole,key)=>encodeURIComponent(params[key]))
  const query=new URLSearchParams()
  for (const key of operation.query) if (Object.hasOwn(params,key)) query.set(key,String(params[key]))
  if (query.size) path+='?'+query.toString()
  // Rebuild into fresh objects: payload DTOs are validated again by their
  // existing PC authorities; no tenant/session override crosses this door.
  return {ok:true,operationId:operation.operationId,method:operation.method,path,
    ...(operation.method==='GET'?{}:{body:rebuilt?.body??JSON.parse(JSON.stringify(payload))})}
}
const requestRoot=(operationId,params,payload)=>operationId==='projects.create'?payload.rootDir:operationId==='runs.list'?params.workspaceRoot:undefined

/** A browser request waits for the actual PC answer, including write failures. */
export async function dispatchBrowserOperation(raw,{target,fetchImpl,headers,authorized,bridgeId,readTimeoutMs=BROWSER_UPSTREAM_READ_TIMEOUT_MS,executeWithDetach,rootAllowed,registeredRootAllowed}) {
  if (!authorized()) return {status:401,text:'{"ok":false,"error":"unauthorized"}',headers:{}}
  const request=resolveBrowserOperation(raw,{rootAllowed,registeredRootAllowed})
  if (!request.ok) return {status:request.status,text:JSON.stringify({ok:false,error:request.reason,...(request.status===501?{state:'unknown'}:{})}),headers:{},...browserOperationAuditFields(raw),auditOutcome:'write_refused'}
  const audit={operationId:request.operationId,mutation:request.method!=='GET',...(typeof raw.params?.runId==='string' && raw.params.runId.length<=128?{runId:raw.params.runId}:{})}
  const outcome=(value,auditOutcome)=>({...value,...audit,auditOutcome:auditOutcome??(value.status>=500?'write_unknown':value.status>=400?'write_refused':'write_relayed')})
  if (request.operationId==='studio.bootstrap' && (typeof bridgeId!=='string' || !/^[a-f0-9]{16}$/u.test(bridgeId)))
    return {status:503,text:'{"ok":false,"error":"browser_pc_identity_unavailable","state":"unknown"}',headers:{}}
  try {
    let response
    if(request.operationId==='runs.execute'){
      if(typeof executeWithDetach!=='function')throw Error('browser_execute_authority_unavailable')
      const result=await executeWithDetach(request.path,request.body)
      if(result.detached){
        const receipt={ok:true,accepted:true,detached:true,runId:audit.runId}
        return outcome({status:202,text:JSON.stringify(receipt),headers:{}},'write_detached')
      }
      response=new Response(result.text,{status:result.status,headers:{'Content-Type':'application/json'}})
    }else response=await fetchImpl(target+request.path,{method:request.method,redirect:'error',
      headers:headers({Accept:'application/json',...(request.method==='GET'?{}:{'Content-Type':'application/json'})}),
      ...(request.method==='GET'?{signal:AbortSignal.timeout(readTimeoutMs)}:{body:JSON.stringify(request.body)})})
    if (!authorized()) {await response.body?.cancel();return outcome({status:401,text:'{"ok":false,"error":"unauthorized"}',headers:{}},'write_unknown')}
    const declared=Number(response.headers.get('content-length'))
    if (Number.isFinite(declared) && declared>catalog.maxResponseBytes) {await response.body?.cancel();throw Error('browser_response_too_large')}
    let size=0;const chunks=[]
    if (response.body) for await (const chunk of response.body) {
      if (!authorized()) return outcome({status:401,text:'{"ok":false,"error":"unauthorized"}',headers:{}},'write_unknown')
      size+=chunk.byteLength
      if (size>catalog.maxResponseBytes) throw Error('browser_response_too_large')
      chunks.push(Buffer.from(chunk))
    }
    if (!authorized()) return outcome({status:401,text:'{"ok":false,"error":"unauthorized"}',headers:{}},'write_unknown')
    let text=Buffer.concat(chunks).toString('utf8')
    // HTML redirects/errors and streaming responses are not fake JSON success.
    let body
    try {body=JSON.parse(text)} catch {throw Error('browser_response_not_json')}
    if (request.operationId==='session.read' && response.status===200) {
      // The existing /auth/session read is a presentation DTO, never a token
      // or cookie carrier. Refuse future accidental additions at this boundary.
      if (!ownObject(body) || body.ok!==true || Object.keys(body).some(key=>!['ok','session'].includes(key))
        || !ownObject(body.session) || Object.keys(body.session).some(key=>!sessionFields.has(key))
        || typeof body.session.tenantId!=='string' || typeof body.session.userId!=='string'
        || !Object.entries(body.session).every(([key,value])=>key==='projectRoles'
          ? ownObject(value) && Object.values(value).every(roles=>Array.isArray(roles) && roles.every(role=>typeof role==='string'))
          : ['globalRoles','apps'].includes(key) ? Array.isArray(value) && value.every(item=>typeof item==='string')
          : key==='enterpriseRequired' ? typeof value==='boolean' : value===null || typeof value==='string'))
        throw Error('browser_session_response_invalid')
    }
    if (request.operationId==='session.read' && response.status>=400) {
      text=JSON.stringify({ok:false,error:'browser_pc_session_unavailable',state:'unknown'})
    }
    if (request.operationId==='studio.bootstrap' && response.status===200) {
      const subject=body?.shellProps?.composerDraftStorageSubject
      if (body?.ok!==true || body?.version!==1 || !ownObject(body.pcIdentity)
        || typeof subject?.tenantId!=='string' || typeof subject?.userId!=='string'
        || body.pcIdentity.tenantId!==subject.tenantId || body.pcIdentity.userId!==subject.userId
        || typeof body.pcIdentity.displayName!=='string') throw Error('browser_bootstrap_response_invalid')
      body.pcIdentity={bridgeId,displayName:body.pcIdentity.displayName,tenantId:subject.tenantId,userId:subject.userId}
      body.revision=createHash('sha256').update(JSON.stringify({pcIdentity:body.pcIdentity,shellProps:body.shellProps}),'utf8').digest('hex')
      text=JSON.stringify(body)
    }
    const replyHeaders={}
    for (const [key,value] of response.headers) if (safeHeaders.has(key.toLowerCase())) replyHeaders[key]=value
    return outcome({status:response.status,text,headers:replyHeaders})
  } catch (error) {
    if (!authorized()) return outcome({status:401,text:'{"ok":false,"error":"unauthorized"}',headers:{}},'write_unknown')
    const code=['browser_response_too_large','browser_response_not_json','browser_session_response_invalid','browser_bootstrap_response_invalid'].includes(error?.message)?error.message:'browser_upstream_unreachable'
    return outcome({status:502,text:JSON.stringify({ok:false,error:code,state:'unknown'}),headers:{}},'write_unknown')
  }
}
