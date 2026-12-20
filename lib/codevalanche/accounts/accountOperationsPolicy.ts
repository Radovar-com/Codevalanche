import { timingSafeEqual } from 'node:crypto'
import { filterCodevalancheFeedbackText } from './codevalancheFeedbackSecretFilter.ts'
import { scanCodevalancheDiagnosticSecrets } from 'creator-desktop/diagnostics'

const INSIGHT_EVENTS = ['website_view','download_clicked','app_opened','login_started','login_succeeded','setup_started','provider_connected','first_success','feedback_submitted'] as const
const PLATFORMS = ['web','windows','macos','linux','ios','android'] as const
export class AccountOperationError extends Error {
 status: number
 constructor(message: string, status = 400) { super(message); this.status = status }
}
export function uuid(value: unknown): string {
 if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) throw new AccountOperationError('invalid_identifier')
 return value
}
function record(value: unknown, keys: string[]): Record<string, unknown> {
 if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k=>!keys.includes(k))) throw new AccountOperationError('invalid_fields')
 return value as Record<string,unknown>
}
function label(value: unknown, max: number, fallback = ''): string {
 if (value === undefined) return fallback
 // eslint-disable-next-line no-control-regex -- labels may contain tab and newline, nothing else below 0x20
 if (typeof value !== 'string' || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) throw new AccountOperationError('invalid_text')
 return value.trim()
}
function platform(value: unknown): string {
 if (!(PLATFORMS as readonly unknown[]).includes(value)) throw new AccountOperationError('invalid_platform')
 return String(value)
}
export function parseInsightEvent(value: unknown) {
 const v=record(value,['eventId','eventName','installationId','platform','appVersion','consent'])
 if(v.consent!==true) throw new AccountOperationError('analytics_consent_required')
 if(!(INSIGHT_EVENTS as readonly unknown[]).includes(v.eventName)) throw new AccountOperationError('invalid_event')
 const appVersion=label(v.appVersion,40)
 if(appVersion && !/^[a-zA-Z0-9.+_-]+$/.test(appVersion)) throw new AccountOperationError('invalid_version')
 return {eventId:uuid(v.eventId),installationId:uuid(v.installationId),eventName:String(v.eventName),platform:platform(v.platform),appVersion}
}
export function parseFeedback(value: unknown) {
 const v=record(value,['description','category','platform','appVersion','screen','errorCode','consent'])
 // S1 rollout, step 3 of 3 (CV-027): feedback is stored only with the
 // person's explicit `consent:true`. A missing field is refused exactly like
 // any value that is not `true`. The desktop client sends the key (step 2) and
 // falls back to the pre-S1 body only when a pre-S1 server refuses the key.
 if(v.consent!==true) throw new AccountOperationError('feedback_consent_required')
 const consentAsserted=true
 const typed=label(v.description,5000)
 if(typed.length<3) throw new AccountOperationError('description_required')
 // S1: older clients sent the text unfiltered; nothing is stored before the secret filter runs.
 const description=filterCodevalancheFeedbackText(typed,5000)
 const category=label(v.category,60,'something_else')
 if(!/^[a-z_]+$/.test(category)) throw new AccountOperationError('invalid_category')
 const screen=label(v.screen,60,'feedback'),errorCode=label(v.errorCode,80),appVersion=label(v.appVersion,40)
 if([screen,errorCode,appVersion].some(v=>v && !/^[a-zA-Z0-9._-]+$/.test(v))) throw new AccountOperationError('invalid_context')
 // S1: these short context fields are stored as sent and clients only ever put
 // constants in them, so a key found there is refused rather than rewritten.
 if([screen,errorCode,appVersion].some(v=>v && scanCodevalancheDiagnosticSecrets(v).length>0)) throw new AccountOperationError('invalid_context')
 return {description,category,platform:platform(v.platform),appVersion,screen,errorCode,consentAsserted}
}
export function authorizeAdmin(request: Request, expected: string | undefined): boolean {
 if(!expected || expected.length<32 || request.headers.has('origin') || request.headers.get('sec-fetch-site')==='cross-site') return false
 const actual=request.headers.get('authorization') || ''
 const target=`Bearer ${expected}`
 return Buffer.byteLength(actual)===Buffer.byteLength(target) && timingSafeEqual(Buffer.from(actual),Buffer.from(target))
}
export function checkAccountOrigin(request:Request,configured:string):boolean {
 try { return request.headers.get('origin')===new URL(configured).origin } catch {return false}
}
export async function boundedJson(request:Request):Promise<unknown> {
 if(!request.headers.get('content-type')?.startsWith('application/json')) throw new AccountOperationError('json_required',415)
 const reader=request.body?.getReader(); if(!reader) throw new AccountOperationError('body_required')
 let bytes=0; const chunks:Uint8Array[]=[]
 while(true){const next=await reader.read();if(next.done)break;bytes+=next.value.byteLength;if(bytes>24_000){await reader.cancel();throw new AccountOperationError('body_too_large',413)}chunks.push(next.value)}
 try{return JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{throw new AccountOperationError('invalid_json')}
}
