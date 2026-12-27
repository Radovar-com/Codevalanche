import type { EventAcknowledgement } from '../../generated/contracts/event-receipt.ts'
import { getCodevalancheSessionSnapshot, subscribeToCodevalancheSession } from './codevalancheSessionStore.ts'
import { accountUserIdOf } from './codevalancheAccountSession.ts'
import { subscribeToCodevalancheWake } from '../../ui/codevalancheWakeSignal.ts'
import { readDesktopAccountSignalContext, restoreDesktopAccountSignalConsent, recordDesktopAccountSignalActivity, clearWithdrawnDesktopAccountSignalActivity, flushDesktopAccountSignalActivity, hasPendingDesktopAccountSignalActivity, withdrawDesktopAccountSignalConsentLocally, isDesktopAccountSignalsEnabled, subscribeDesktopAnalyticsWithdrawal, hasDesktopAccountDeviceConsent, desktopAccountSignalActivityRevision, hasRefusedDesktopAccountSignalActivity } from './codevalancheDesktopAccountSignalsClient.ts'
import { resolveFeedbackServiceOrigin } from "./codevalancheServiceOrigin.ts"
import { announceCodevalancheDurableRendererPreference } from "../../ui/codevalancheDurableRendererPreferenceEvents.ts"

// Renderer-owned transport: the server outbound door imports Node networking
// and cannot enter this browser dependency graph. Consent, configured HTTPS,
// credential omission and redirect refusal remain enforced before every send.
type AnalyticsStorage = Pick<Storage,"getItem"|"setItem"|"removeItem">
const localWithdrawn = new WeakSet<AnalyticsStorage>()
const CONSENT = "codevalanche.analytics.consent"
const INSTALLATION = "codevalanche.analytics.installation"
const ANALYTICS_KEYS = [CONSENT, INSTALLATION, "codevalanche.analytics.first-success", "codevalanche.analytics.account-device-choices"] as const
const legacy=new WeakMap<AnalyticsStorage,{epoch:number;pending:Set<AbortController>}>()
function legacyCell(storage:AnalyticsStorage){let value=legacy.get(storage);if(!value){value={epoch:0,pending:new Set()};legacy.set(storage,value);const held=value;subscribeDesktopAnalyticsWithdrawal(storage,()=>{held.epoch++;localWithdrawn.add(storage);for(const request of held.pending)request.abort();held.pending.clear()})}return value}
export function readDesktopAnalyticsConsent(storage?: AnalyticsStorage): boolean {
  try { const selected = storage ?? globalThis.localStorage; return Boolean(selected && !localWithdrawn.has(selected) && selected.getItem(CONSENT) === "true") } catch { return false }
}
/**
 * Takes back what an older build kept about usage statistics: the "yes", the
 * accounts it was given for and the installation's code. The keys are removed,
 * here and from the disk, rather than set to "false", so a return to an older
 * build finds no answer at all. Returns whether there was anything.
 */
export function forgetDesktopAnalytics(storage: AnalyticsStorage = globalThis.localStorage): boolean {
  if (ANALYTICS_KEYS.every((key) => storage.getItem(key) === null)) return false
  localWithdrawn.add(storage)
  withdrawDesktopAccountSignalConsentLocally(storage)
  for (const key of ANALYTICS_KEYS) {
    storage.removeItem(key)
    announceCodevalancheDurableRendererPreference(key, null)
  }
  return true
}
async function recordLegacyDesktopAccountEvent(eventName: "app_opened"|"login_started"|"login_succeeded"|"first_success", deps?: {
  localStorage: AnalyticsStorage; origin: string; fetch: typeof fetch; randomUUID: ()=>string
}): Promise<boolean> {
  try {
    const storage = deps?.localStorage ?? globalThis.localStorage
    if (!readDesktopAnalyticsConsent(storage)) return false
    const origin = resolveFeedbackServiceOrigin(deps?.origin ?? process.env.NEXT_PUBLIC_CODEVALANCHE_ACCOUNTS_ORIGIN)
    if (!origin) return false
    const randomUUID = deps?.randomUUID ?? (()=>globalThis.crypto.randomUUID())
    let installationId = storage.getItem(INSTALLATION)
    if (!installationId) { installationId=randomUUID();storage.setItem(INSTALLATION,installationId);announceCodevalancheDurableRendererPreference(INSTALLATION,installationId) }
    // One first success per consented installation, never a conversation or
    // project identifier. A declined/reaccepted consent starts a new identity.
    const firstSuccessKey = 'codevalanche.analytics.first-success'
    if(eventName === 'first_success' && storage.getItem(firstSuccessKey) === installationId) return true
    const lease=legacyCell(storage),epoch=lease.epoch,controller=new AbortController();lease.pending.add(controller)
    let response:Response
    try { response = await (deps?.fetch ?? fetch)(`${origin}/api/codevalanche/accounts/events`,{
      method:"POST",credentials:"omit",redirect:"error",keepalive:true,headers:{"Content-Type":"application/json"},
      signal:controller.signal,
      body:JSON.stringify({eventId:eventName==='first_success'?installationId:randomUUID(),installationId,eventName,platform:"web",consent:true}),
    }) } catch {lease.pending.delete(controller);return false}
    if (!response.ok||controller.signal.aborted||lease.epoch!==epoch||!readDesktopAnalyticsConsent(storage)) {lease.pending.delete(controller);return false}
    let result:unknown
    try {result=await response.json()}finally{lease.pending.delete(controller)}
    if(controller.signal.aborted||lease.epoch!==epoch||!readDesktopAnalyticsConsent(storage))return false
    const key='ok' satisfies keyof EventAcknowledgement
    const recorded=typeof result==='object'&&result!==null&&key in result&&result[key]===true
    if(recorded && eventName === 'first_success' && readDesktopAnalyticsConsent(storage)) { storage.setItem(firstSuccessKey,installationId); announceCodevalancheDurableRendererPreference(firstSuccessKey,installationId) }
    return recorded
  } catch { return false }
}

type ActivityDeps = { localStorage: AnalyticsStorage; origin: string; fetch: typeof fetch; randomUUID: () => string; expectedUserId?: string }
const recordedOpen = new WeakMap<AnalyticsStorage,string>()
const refusedOpen = new WeakMap<AnalyticsStorage,WeakMap<typeof fetch,string>>()
const opening = new WeakMap<AnalyticsStorage,{key:string;promise:Promise<boolean>}>()
const automatic = new WeakMap<AnalyticsStorage,()=>void>()
function eligible(): string | null {
  if(!isDesktopAccountSignalsEnabled())return null
  const snapshot=getCodevalancheSessionSnapshot()
  return snapshot.authorized && snapshot.session?.identitySource==='supabase-account' ? JSON.stringify([snapshot.sessionGeneration,accountUserIdOf(snapshot.session),snapshot.session.sourceVersion]) : null
}
async function recordCommittedOpen(storage:AnalyticsStorage,fetcher:typeof fetch,randomUUID?:()=>string):Promise<boolean>{
  const activityKey=()=>{const identity=eligible();return identity===null?null:JSON.stringify([identity,desktopAccountSignalActivityRevision()])}
  const key=activityKey(),snapshot=getCodevalancheSessionSnapshot()
  if(!key||!snapshot.session||!hasDesktopAccountDeviceConsent(accountUserIdOf(snapshot.session),storage))return false
  if(refusedOpen.get(storage)?.get(fetcher)===key||hasRefusedDesktopAccountSignalActivity(storage,fetcher))return false
  if(recordedOpen.get(storage)===key)return true
  const held=opening.get(storage);if(held?.key===key)return held.promise
  const user=accountUserIdOf(snapshot.session)
  const promise=(async()=>{const context=await readDesktopAccountSignalContext(user,fetcher)
    if(activityKey()!==key||!context)return false
    if(!context.analyticsConsent||!restoreDesktopAccountSignalConsent(context,storage)){
      let refused=refusedOpen.get(storage);if(!refused){refused=new WeakMap();refusedOpen.set(storage,refused)}
      refused.set(fetcher,key)
      return false
    }
    const accepted=await recordDesktopAccountSignalActivity(context,storage,fetcher,randomUUID)
    if(activityKey()===key&&(accepted||hasPendingDesktopAccountSignalActivity(storage)))recordedOpen.set(storage,key)
    return activityKey()===key&&accepted
  })();const pending={key,promise};opening.set(storage,pending)
  try{return await promise}finally{if(opening.get(storage)===pending)opening.delete(storage)}
}
/** Existing Sidebar app_opened caller installs the existing session/wake subscription;
 * no protected Sidebar/session-store source edit or new auth manager is needed. */
export function bindDesktopAccountActivity(selectedStorage?:AnalyticsStorage,fetcher:typeof fetch=fetch):()=>void{
  if(!isDesktopAccountSignalsEnabled())return()=>{}
  let storage:AnalyticsStorage;try{storage=selectedStorage??globalThis.localStorage;if(!storage)return()=>{}}catch{return()=>{}}
  let stopped=false,observed:string|null=eligible()
  const record=()=>{if(!stopped)void recordCommittedOpen(storage,fetcher)}
  const stopSession=subscribeToCodevalancheSession(()=>{clearWithdrawnDesktopAccountSignalActivity(storage);const key=eligible();if(key!==observed){observed=key;if(key)record()}})
  const stopWake=subscribeToCodevalancheWake(async({signal})=>{if(stopped||!eligible())return;if(hasPendingDesktopAccountSignalActivity(storage))await flushDesktopAccountSignalActivity(storage,fetcher,signal);else record()})
  record();return()=>{stopped=true;stopSession();stopWake()}
}
export async function recordDesktopAccountEvent(eventName:'app_opened'|'login_started'|'login_succeeded'|'first_success',deps?:ActivityDeps):Promise<boolean>{
  let storage:AnalyticsStorage;try{storage=deps?.localStorage??globalThis.localStorage;if(!storage)return false}catch{return false}
  const fetcher=deps?.fetch??fetch,snapshot=getCodevalancheSessionSnapshot()
  if(!isDesktopAccountSignalsEnabled())return recordLegacyDesktopAccountEvent(eventName,deps)
  if(eventName==='app_opened'&&!automatic.has(storage))automatic.set(storage,bindDesktopAccountActivity(storage,fetcher))
  if(snapshot.session?.identitySource==='supabase-account'){
    // A renderer label is neither provider login proof nor a native final result.
    if(eventName!=='app_opened'||!snapshot.authorized||(deps?.expectedUserId&&deps.expectedUserId!==accountUserIdOf(snapshot.session)))return false
    return recordCommittedOpen(storage,fetcher,deps?.randomUUID)
  }
  // Preserve ONLY the explicit legacy transport. Never fall back from a failed
  // Supabase context to legacy omission or a client-derived authority.
  return recordLegacyDesktopAccountEvent(eventName,deps)
}
