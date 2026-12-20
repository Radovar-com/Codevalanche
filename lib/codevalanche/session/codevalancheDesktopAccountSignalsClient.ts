import { beginCodevalancheSessionBoundRequest, mayCodevalancheSessionBoundRequestPublish, getCodevalancheSessionSnapshot, subscribeToCodevalancheSession, type CodevalancheSessionBoundRequest } from './codevalancheSessionStore.ts'
import { announceCodevalancheDurableRendererPreference } from '../../ui/codevalancheDurableRendererPreferenceEvents.ts'
import { AccountActivityQueue } from './codevalancheAccountActivityQueue.ts'
import { parseAccountRetryAfter } from '../accounts/accountRetryAfter.ts'
import { filterCodevalancheFeedbackText } from '../accounts/codevalancheFeedbackSecretFilter.ts'
import { codevalancheRoutePath } from '../../generated/contracts/workspace-routes/index.ts'

export type DesktopAccountSignalContext = Readonly<{ userId: string; sessionId: string; sourceVersion: string | null; viewEpoch: number; analyticsConsent: boolean; consentGeneration: number | null; identity: CodevalancheSessionBoundRequest }>
export type DesktopAnalyticsStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
const CONSENT = 'codevalanche.analytics.consent'
const DEVICE_CHOICES = 'codevalanche.analytics.account-device-choices'
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
type DeviceChoice = { userId: string; generation: number }
// Local preferences only: no session, installation identity, token or authority.
// Server consent/current identity are always revalidated before restoring them.
function deviceChoices(storage: DesktopAnalyticsStorage): DeviceChoice[] {
  try {
    const raw = storage.getItem(DEVICE_CHOICES)
    if (!raw || raw.length > 8192) return []
    const value = JSON.parse(raw)
    if (!value || Array.isArray(value) || Object.keys(value).length !== 2 || value.version !== 1 || !Array.isArray(value.choices) || value.choices.length > 32) return []
    const seen = new Set<string>()
    for (const choice of value.choices) {
      if (!choice || Array.isArray(choice) || Object.keys(choice).length !== 2 || !uuid(choice.userId) || !Number.isSafeInteger(choice.generation) || choice.generation < 1 || seen.has(choice.userId)) return []
      seen.add(choice.userId)
    }
    return value.choices
  } catch { return [] }
}
function persistDeviceChoice(storage: DesktopAnalyticsStorage, userId: string, generation: number | null): void {
  const choices = deviceChoices(storage).filter(choice => choice.userId !== userId)
  if (generation !== null) choices.push({ userId, generation })
  if (choices.length) {
    const serialized = JSON.stringify({ version: 1, choices: choices.slice(-32) })
    storage.setItem(DEVICE_CHOICES, serialized)
    announceCodevalancheDurableRendererPreference(DEVICE_CHOICES, serialized)
  } else {
    storage.removeItem(DEVICE_CHOICES)
    announceCodevalancheDurableRendererPreference(DEVICE_CHOICES, null)
  }
}
function restorePreference(storage: DesktopAnalyticsStorage, key: string, previous: string | null): void {
  try { if (previous === null) storage.removeItem(key); else storage.setItem(key, previous) }
  catch { try { storage.removeItem(key) } catch { /* Current in-memory consent remains off. */ } }
}
export const isDesktopAccountSignalsEnabled = (): boolean => process.env.CODEVALANCHE_ACCOUNT_V2_ENABLED === '1'
type Cell = { epoch: number; context: DesktopAccountSignalContext | null; enabled: boolean; withdrawnUsers: Set<string>; localAcknowledged: Map<string,number>; tail: Promise<void>; installation: string | null; installationKey: string | null; activity: AccountActivityQueue; refusedActivity: WeakMap<typeof fetch, string> }
const cells = new WeakMap<DesktopAnalyticsStorage, Cell>()
const withdrawalListeners=new WeakMap<DesktopAnalyticsStorage,Set<()=>void>>()
export function subscribeDesktopAnalyticsWithdrawal(storage:DesktopAnalyticsStorage,listener:()=>void):()=>void{let set=withdrawalListeners.get(storage);if(!set){set=new Set();withdrawalListeners.set(storage,set)}set.add(listener);return()=>{set!.delete(listener)}}
function cancelLocalActivity(storage:DesktopAnalyticsStorage):void{for(const listener of withdrawalListeners.get(storage)??[])listener()}
function cell(storage: DesktopAnalyticsStorage): Cell {
  let value = cells.get(storage)
    if (!value) { value = { epoch: 0, context: null, enabled: false, withdrawnUsers: new Set(), localAcknowledged: new Map(), tail: Promise.resolve(), installation: null, installationKey: null, activity: new AccountActivityQueue(), refusedActivity: new WeakMap() }; cells.set(storage, value) }
  return value
}
let viewEpoch = 0, observedView: string | null = null, stopViewObservation: (() => void) | null = null
function observeView(): void {
  const snapshot = getCodevalancheSessionSnapshot(), session = snapshot.session
  const key = JSON.stringify([snapshot.authorized, snapshot.sessionGeneration, session?.tenantId, session?.userId, session?.identitySource, session?.sourceVersion])
  if (key !== observedView) { observedView = key; viewEpoch++ }
}
function captureViewEpoch(): number {
  observeView()
  // Observe the existing store, without changing or deciding its authority.
  // One subscription records intervening same-user credential changes; comparing
  // only the final reference would miss A -> B -> A. Rebind on capture so a
  // remounted/reset store does not retain an observer on its abandoned instance.
  stopViewObservation?.()
  stopViewObservation = subscribeToCodevalancheSession(observeView)
  return viewEpoch
}
function current(context: DesktopAccountSignalContext): boolean { observeView();const snapshot=getCodevalancheSessionSnapshot();return isDesktopAccountSignalsEnabled()&&context.viewEpoch===viewEpoch&&snapshot.authorized&&snapshot.session?.userId===context.userId&&snapshot.session.identitySource==='supabase-account'&&snapshot.session.sourceVersion===context.sourceVersion&&mayCodevalancheSessionBoundRequestPublish(context.identity) }
export const isDesktopAccountSignalContextCurrent = current
const expected = (context: DesktopAccountSignalContext) => ({ userId: context.userId, sessionId: context.sessionId })
async function request(path: string, body: unknown, fetcher: typeof fetch, timeoutMs = 8_000, signal?: AbortSignal, valid:()=>boolean=()=>true): Promise<Record<string, unknown>> {
  if(!valid())throw Error('account_signal_context_changed')
  const timeout = AbortSignal.timeout(timeoutMs)
  const response = await fetcher(path, { method: 'POST', credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  if(!valid())throw Error('account_signal_context_changed')
  if (!response.ok) throw Object.assign(new Error('account_signal_unavailable'), { status: response.status,
    retryAfterMs: [429,503].includes(response.status) ? parseAccountRetryAfter(response.headers?.get('retry-after') ?? null) : undefined })
  const reply = await response.json()
  if(!valid())throw Error('account_signal_context_changed')
  if (!reply || typeof reply !== 'object' || Array.isArray(reply) || reply.ok !== true) throw new Error('account_signal_unconfirmed')
  return reply
}
let consentRevision=0
export type DesktopAccountSignalContextResult =
  | { readonly state: 'ready'; readonly context: DesktopAccountSignalContext }
  | { readonly state: 'unconfigured' | 'retryable' | 'auth-refused' | 'stale' }
const negativeContexts=new WeakMap<typeof fetch,Map<string,'unconfigured'|'auth-refused'>>()
export function invalidateDesktopAccountSignalContext():void {consentRevision++}
/** Refusals expire on an actual consent revision or any intervening session view. */
export function desktopAccountSignalActivityRevision(): string {
  observeView()
  return JSON.stringify([viewEpoch, consentRevision])
}
export function hasRefusedDesktopAccountSignalActivity(storage: DesktopAnalyticsStorage, fetcher: typeof fetch): boolean {
  return cell(storage).refusedActivity.get(fetcher) === desktopAccountSignalActivityRevision()
}
export function readDesktopAccountSignalContext(expectedUserId: string, fetcher?: typeof fetch): Promise<DesktopAccountSignalContext | null>
export function readDesktopAccountSignalContext(expectedUserId: string, fetcher: typeof fetch, options: { detailed: true }): Promise<DesktopAccountSignalContextResult>
export async function readDesktopAccountSignalContext(expectedUserId: string, fetcher: typeof fetch = fetch, options?: { detailed: true }): Promise<DesktopAccountSignalContext | null | DesktopAccountSignalContextResult> {
  const result = await readDesktopAccountSignalContextResult(expectedUserId, fetcher)
  return options?.detailed ? result : result.state === 'ready' ? result.context : null
}
async function readDesktopAccountSignalContextResult(expectedUserId: string, fetcher: typeof fetch): Promise<DesktopAccountSignalContextResult> {
  if (!isDesktopAccountSignalsEnabled()) return { state: 'unconfigured' }
  if (!uuid(expectedUserId)) return { state: 'auth-refused' }
  const snapshot=getCodevalancheSessionSnapshot()
  if(!snapshot.authorized||snapshot.session?.userId!==expectedUserId||snapshot.session.identitySource!=='supabase-account')return { state: 'auth-refused' }
  const identity = beginCodevalancheSessionBoundRequest()
  const capturedViewEpoch = captureViewEpoch()
  const sourceVersion = snapshot.session.sourceVersion
  const memoKey=JSON.stringify([expectedUserId,sourceVersion,identity.generation,capturedViewEpoch,consentRevision])
  let negative=negativeContexts.get(fetcher);if(!negative){negative=new Map();negativeContexts.set(fetcher,negative)}
  const cached = negative.get(memoKey)
  if(cached)return { state: cached }
  const unchanged = () => { observeView();const now=getCodevalancheSessionSnapshot();return isDesktopAccountSignalsEnabled()&&capturedViewEpoch===viewEpoch&&now.authorized&&now.session?.identitySource==='supabase-account'&&now.session?.sourceVersion===sourceVersion&&mayCodevalancheSessionBoundRequestPublish(identity) }
  const refused=(state:'unconfigured'|'auth-refused'):DesktopAccountSignalContextResult=>{if(!unchanged())return {state:'stale'};if(negative!.size>=32)negative!.delete(negative!.keys().next().value!);negative!.set(memoKey,state);return {state}}
  try {
    const response = await fetcher(codevalancheRoutePath("/api/codevalanche/accounts"), { credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(8_000) })
    if (!unchanged()) return { state: 'stale' }
    if (!response.ok) return [401, 403].includes(response.status) ? refused('auth-refused') : { state: 'retryable' }
    const body = await response.json()
    // The actual Account BFF selects backend:supabase only for the same
    // CODEVALANCHE_ACCOUNT_V2_ENABLED === '1' deployment gate. Provider/session
    // selection alone cannot activate signals; no separate renderer flag exists.
    if (!unchanged()) return { state: 'stale' }
    if (body?.ok === true && typeof body.backend === 'string' && body.backend !== 'supabase') return refused('unconfigured')
    if (body?.ok !== true || body.backend !== 'supabase' || !body.user || !body.principal
      || !uuid(body.principal.sessionId) || typeof body.analyticsConsent !== 'boolean'
      || !(body.consentGeneration===null||(Number.isSafeInteger(body.consentGeneration)&&body.consentGeneration>=1))) return { state: 'retryable' }
    if (body.user.id !== expectedUserId || body.principal.userId !== expectedUserId) return refused('auth-refused')
    return { state: 'ready', context: Object.freeze({ userId: expectedUserId, sessionId: body.principal.sessionId, sourceVersion, viewEpoch: capturedViewEpoch, analyticsConsent: body.analyticsConsent, consentGeneration: body.consentGeneration, identity: Object.freeze(identity) }) }
  } catch { return { state: unchanged() ? 'retryable' : 'stale' } }
}
export function readDesktopAccountSignalConsent(storage: DesktopAnalyticsStorage): boolean {
  const value = cell(storage)
  try {
    const enabled = value.enabled && value.context !== null && value.context.analyticsConsent && value.context.consentGeneration!==null && value.localAcknowledged.get(value.context.userId)===value.context.consentGeneration && !value.withdrawnUsers.has(value.context.userId) && current(value.context) && storage.getItem(CONSENT) === 'true'
    if (!enabled) value.activity.clear()
    return enabled
  } catch { value.enabled = false; value.activity.clear(); return false }
}
export function hasDesktopAccountDeviceConsent(userId:string,storage:DesktopAnalyticsStorage):boolean{
  const value=cell(storage)
  try{return !value.withdrawnUsers.has(userId)&&storage.getItem(CONSENT)==='true'&&(value.localAcknowledged.has(userId)||deviceChoices(storage).some(choice=>choice.userId===userId))}catch{return false}
}
/** A local decline clears account work even without a qualified context or writable storage. */
export function withdrawDesktopAccountSignalConsentLocally(storage: DesktopAnalyticsStorage): void {
  const value = cell(storage), session = getCodevalancheSessionSnapshot().session
  value.epoch++; value.enabled = false; value.activity.clear()
  cancelLocalActivity(storage)
  invalidateDesktopAccountSignalContext()
  const userId = session?.identitySource === 'supabase-account' ? session.userId : value.context?.userId
  if (userId) {value.withdrawnUsers.add(userId);value.localAcknowledged.delete(userId);try{persistDeviceChoice(storage,userId,null)}catch{/* In-memory withdrawal already holds. */}}
  value.installation = null; value.installationKey = null
  for(const key of ['codevalanche.analytics.installation','codevalanche.analytics.first-success'])try{storage.removeItem(key);announceCodevalancheDurableRendererPreference(key,null)}catch{/* In-memory withdrawal already holds. */}
}
export function restoreDesktopAccountSignalConsent(context: DesktopAccountSignalContext, storage: DesktopAnalyticsStorage): boolean {
  const value = cell(storage)
  if (!current(context)) return false
  try {
  if (value.context?.userId !== context.userId || value.context.sessionId !== context.sessionId
    || value.context.consentGeneration !== context.consentGeneration || value.context.identity.generation !== context.identity.generation || value.context.sourceVersion !== context.sourceVersion || value.context.viewEpoch !== context.viewEpoch) {
    value.epoch++; value.installation = null
    value.activity.clear()
    value.installationKey = null
  }
  value.context = context
  if (context.analyticsConsent && context.consentGeneration !== null && storage.getItem(CONSENT) === 'true'
    && deviceChoices(storage).some(choice => choice.userId === context.userId && choice.generation === context.consentGeneration)) {
    value.localAcknowledged.set(context.userId, context.consentGeneration)
  }
  value.enabled = !value.withdrawnUsers.has(context.userId) && context.analyticsConsent && context.consentGeneration!==null && value.localAcknowledged.get(context.userId)===context.consentGeneration && storage.getItem(CONSENT)==='true'
  return value.enabled
  } catch { value.enabled = false; return false }
}
export function setDesktopAccountSignalConsent(enabled: boolean, context: DesktopAccountSignalContext, storage: DesktopAnalyticsStorage, fetcher: typeof fetch = fetch): Promise<boolean> {
  const value = cell(storage), epoch = ++value.epoch
  value.enabled = false // Both opt-in pending and opt-out are immediately off.
  value.activity.clear()
  invalidateDesktopAccountSignalContext()
  if (!enabled) {value.withdrawnUsers.add(context.userId);value.localAcknowledged.delete(context.userId);cancelLocalActivity(storage);try{persistDeviceChoice(storage,context.userId,null)}catch{}}
  value.context = context
  if(enabled){
    // Verify this device can retain a preference without writing consent:true
    // before server acknowledgement. The probe contains no account identity.
    try{storage.setItem('codevalanche.analytics.storage-probe','');storage.removeItem('codevalanche.analytics.storage-probe')}catch{return Promise.resolve(false)}
  }
  try {
  if(!enabled){storage.setItem(CONSENT,'false');announceCodevalancheDurableRendererPreference(CONSENT,'false')}
  if (!enabled) {
    value.installation = null; value.installationKey = null
  }
  } catch { /* A decline is already effective in memory. */ }
  if(!enabled)for(const key of ['codevalanche.analytics.installation','codevalanche.analytics.first-success'])try{storage.removeItem(key);announceCodevalancheDurableRendererPreference(key,null)}catch{}
  const work = value.tail.then(async () => {
    if (!current(context) || epoch !== value.epoch) return false
    try {
      const reply = await request(codevalancheRoutePath("/api/codevalanche/accounts"), { action: 'analytics_consent', analytics: enabled, expectedIdentity: expected(context) }, fetcher,8000,undefined,()=>current(context)&&epoch===value.epoch)
      if (!current(context) || epoch !== value.epoch || typeof reply.analyticsConsent !== 'boolean' || reply.analyticsConsent !== enabled
        || !Number.isSafeInteger(reply.consentGeneration) || Number(reply.consentGeneration) < 1) return false
      value.context = Object.freeze({ ...context, analyticsConsent: enabled, consentGeneration: Number(reply.consentGeneration) })
      if(enabled){
        const previousConsent=storage.getItem(CONSENT),previousChoices=storage.getItem(DEVICE_CHOICES)
        try { storage.setItem(CONSENT,'true');persistDeviceChoice(storage,context.userId,Number(reply.consentGeneration)) }
        catch { restorePreference(storage,CONSENT,previousConsent);restorePreference(storage,DEVICE_CHOICES,previousChoices);return false }
        announceCodevalancheDurableRendererPreference(CONSENT,'true');value.localAcknowledged.set(context.userId,Number(reply.consentGeneration))
      }
      value.enabled = enabled
      if (enabled) value.withdrawnUsers.delete(context.userId) // Only this actor's explicit acknowledged opt-in clears withdrawal.
      return true
    } catch { return false }
  })
  value.tail = work.then(() => undefined, () => undefined)
  return work
}
export async function recordDesktopAccountSignalActivity(context: DesktopAccountSignalContext, storage: DesktopAnalyticsStorage, fetcher: typeof fetch = fetch, randomUUID: () => string = () => globalThis.crypto.randomUUID()): Promise<boolean> {
  const value = cell(storage), epoch = value.epoch
  if (!current(context) || !readDesktopAccountSignalConsent(storage) || value.context?.userId !== context.userId || value.context.sessionId !== context.sessionId) return false
  const confirmed = value.context
  const key = `codevalanche.analytics.installation.${context.userId}.${context.sessionId}.${confirmed.consentGeneration}`
  try {
    if (value.installationKey !== key) { value.installationKey = key; value.installation = null }
    const installationId = value.installation ?? randomUUID()
    if (!uuid(installationId)) return false
    value.installation = installationId
    const eventId = randomUUID()
    if (!uuid(eventId) || !current(context) || epoch !== value.epoch || !readDesktopAccountSignalConsent(storage)) return false
    if (!value.activity.enqueue(activityScope(confirmed), { eventId, installationId, eventName: 'app_opened', occurredAt: new Date().toISOString(), appVersion: '' })) return false
    return (await flushDesktopAccountSignalActivity(storage, fetcher)).has(eventId)
  } catch { return false }
}
function activityScope(context: DesktopAccountSignalContext): string {
  return JSON.stringify([context.userId, context.sessionId, context.consentGeneration, context.identity.generation, context.sourceVersion, context.viewEpoch])
}
export function clearWithdrawnDesktopAccountSignalActivity(storage: DesktopAnalyticsStorage): void {
  const value = cell(storage)
  if (value.context && !current(value.context)) { value.enabled = false; value.activity.clear() }
}
export function hasPendingDesktopAccountSignalActivity(storage: DesktopAnalyticsStorage): boolean {
  return readDesktopAccountSignalConsent(storage) && cell(storage).activity.size > 0
}
export async function flushDesktopAccountSignalActivity(storage: DesktopAnalyticsStorage, fetcher: typeof fetch = fetch, signal?: AbortSignal): Promise<Set<string>> {
  const value = cell(storage), context = value.context, epoch = value.epoch
  if (!context || signal?.aborted || !readDesktopAccountSignalConsent(storage)) return new Set()
  const scope = activityScope(context)
  const revision = desktopAccountSignalActivityRevision()
  return value.activity.flush(scope, async (event, timeoutMs) => {
    try {
      if (signal?.aborted) throw signal.reason
      const reply = await request(codevalancheRoutePath("/api/codevalanche/accounts/events"), { expectedIdentity: expected(context), consentGeneration: context.consentGeneration, event }, fetcher, timeoutMs, signal,()=>epoch===value.epoch&&current(context)&&readDesktopAccountSignalConsent(storage)&&value.context!==null&&activityScope(value.context)===scope)
      if (typeof reply.accepted !== 'boolean') throw Error('account_signal_unconfirmed')
      if (!reply.accepted && revision === desktopAccountSignalActivityRevision()) value.refusedActivity.set(fetcher, revision)
      return reply.accepted
    } catch (error) {
      if ((error as { status?: number })?.status && [401, 403].includes((error as { status: number }).status)
        && epoch === value.epoch && current(context) && value.context !== null && activityScope(value.context) === scope) {
        if (revision === desktopAccountSignalActivityRevision()) value.refusedActivity.set(fetcher, revision)
        value.enabled = false; value.activity.clear()
      }
      throw error
    }
  }, () => epoch === value.epoch && current(context) && readDesktopAccountSignalConsent(storage)
    && value.context !== null && activityScope(value.context) === scope)
}
export async function sendDesktopAccountSignalFeedback(context: DesktopAccountSignalContext, input: { description: string; category: string; consent: boolean }, fetcher: typeof fetch = fetch): Promise<string | null> {
  if (!current(context) || input.consent !== true || !input.description.trim() || input.description.length > 4000) throw new Error('account_signal_refused')
  const reply = await request(codevalancheRoutePath("/api/codevalanche/accounts/feedback"), { expectedIdentity: expected(context), description: filterCodevalancheFeedbackText(input.description, 4000), category: input.category, consent: true }, fetcher,8000,undefined,()=>current(context))
  if (!current(context) || reply.backend !== 'supabase' || reply.delivery !== 'confirmed' || reply.id !== null) throw new Error('account_signal_unconfirmed')
  return null // The common service confirms delivery without a reference ID.
}
