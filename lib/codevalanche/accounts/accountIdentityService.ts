import { AccountOperationError } from './accountOperationsPolicy.ts'
import { createCodevalancheOutboundFetch, type CodevalancheOutboundFetchInit } from '../../runtime/codevalancheOutboundHttpClient.ts'

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- identity records are projected field by field below
type Json = Record<string, any>
class IdentityServiceResponseError extends AccountOperationError {
 readonly upstreamStatus:number
 constructor(upstreamStatus:number) {
  super(upstreamStatus===404?'account_not_found':'identity_service_unavailable',upstreamStatus===404?404:503)
  this.upstreamStatus=upstreamStatus
 }
}
export function accountServiceConfig(env = process.env) {
 const issuer=(env.CODEVALANCHE_OIDC_ISSUER_URL || '').replace(/\/$/,'')
 let url:URL; try {url=new URL(issuer)}catch{throw new AccountOperationError('account_service_unconfigured',503)}
 const local=['localhost','127.0.0.1','[::1]'].includes(url.hostname)
 if(url.username || url.password || url.search || url.hash || (url.protocol!=='https:' && !(local && ['development','test'].includes(env.NODE_ENV || '')))) throw new AccountOperationError('account_service_requires_https',503)
 const match=url.pathname.match(/^(.*)\/realms\/([^/]+)$/)
 if(!match)throw new AccountOperationError('account_issuer_invalid',503)
 const clientId=env.CODEVALANCHE_ACCOUNTS_SERVICE_CLIENT_ID || ''
 const clientSecret=env.CODEVALANCHE_ACCOUNTS_SERVICE_CLIENT_SECRET || ''
 if(!clientId || !clientSecret) throw new AccountOperationError('account_service_unconfigured',503)
 return {issuer,admin:`${url.origin}${match[1]}/admin/realms/${match[2]}`,clientId,clientSecret,audience:env.CODEVALANCHE_ACCOUNTS_API_AUDIENCE || 'codevalanche-accounts'}
}

/** URLs are entirely operator configured; credentials never follow redirects. */
function identityFetch(url:string,init:CodevalancheOutboundFetchInit={}) {
 const local=['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname)
 const kind=local && ['development','test'].includes(process.env.NODE_ENV || '') ? 'loopback_identity' : 'identity_admin'
 return createCodevalancheOutboundFetch(kind)(url,{...init,redirect:'error',cache:'no-store'})
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- raw identity-service JSON, bounded and parsed here, shaped by callers
async function requestJson(url:string,init:CodevalancheOutboundFetchInit={}):Promise<any> {
 const response=await identityFetch(url,{...init,signal:AbortSignal.timeout(8000)})
 if(!response.ok)throw new IdentityServiceResponseError(response.status)
 if(response.status===204)return null
 const reader=response.body?.getReader();if(!reader)return null
 let count=0;const chunks:Uint8Array[]=[]
 while(true){const n=await reader.read();if(n.done)break;count+=n.value.byteLength;if(count>2_000_000){await reader.cancel();throw new AccountOperationError('identity_response_too_large',503)}chunks.push(n.value)}
 return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Keycloak admin JSON; each caller checks the shape it uses
export async function identityAdmin(path:string,method='GET',body?:unknown):Promise<any> {
 return createAccountIdentityAdminRequest()(path,method,body)
}

/** One operation's service credential; user and session verdicts are never cached. */
function createAccountIdentityAdminRequest() {
 const c=accountServiceConfig()
 let credential:Promise<string>|null=null
 const readCredential=() => (credential??=requestJson(`${c.issuer}/protocol/openid-connect/token`,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'client_credentials',client_id:c.clientId,client_secret:c.clientSecret}).toString()}).then(token=>{
   if(typeof token?.access_token!=='string')throw new AccountOperationError('identity_service_unavailable',503)
   return token.access_token as string
  }))
 return async (path:string,method='GET',body?:unknown) => {
  const reused=credential!==null
  const send=async () => {
   const token=await readCredential()
   return requestJson(`${c.admin}${path}`,{method,headers:{authorization:`Bearer ${token}`,...(body?{'content-type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})})
  }
  try { return await send() } catch(error) {
   // A service credential can expire between this operation's two reads.
   // Renew once only for an idempotent GET that actually reused it.
   if(!reused || method!=='GET' || !(error instanceof IdentityServiceResponseError) || error.upstreamStatus!==401)throw error
   credential=null
   return send()
  }
 }
}
export function projectIdentityUser(u:Json) {
 return {id:u.id,email:u.email || null,emailVerified:u.emailVerified===true,displayName:[u.firstName,u.lastName].filter(Boolean).join(' ') || u.username || '',status:u.enabled!==true?'suspended':u.emailVerified===true?'active':'pending_verification',createdAt:typeof u.createdTimestamp==='number'?new Date(u.createdTimestamp).toISOString():null,lastSeenAt:null}
}
function identityClientLabel(id:string):string {
 if(id==='creator-web-test'||id==='codevalanche-web')return 'Codevalanche Web'
 if(id==='creator-desktop'||id==='codevalanche-desktop')return 'Codevalanche desktop app'
 if(id==='creator-ios'||id==='codevalanche-mobile')return 'Codevalanche Mobile'
 return id
}
export function projectIdentityDevice(s:Json) {
 // Keycloak UserSessionRepresentation timestamps are milliseconds, not seconds.
 const iso=(v:unknown)=>typeof v==='number'&&Number.isFinite(v)&&v>0&&v<8.64e15?new Date(v).toISOString():null
 return {id:s.id,platform:'unknown',displayName:Object.values(s.clients||{}).map(id=>identityClientLabel(String(id))).join(', ')||'Signed-in session',lastSeenAt:iso(s.lastAccess),startedAt:iso(s.start)}
}
