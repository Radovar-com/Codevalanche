export type AccountActivityEvent = Readonly<{ eventId: string; installationId: string; eventName: 'app_opened'; occurredAt: string; appVersion: string }>
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value)
import { MAX_HONOURED_ACCOUNT_RETRY_AFTER_MS } from '../accounts/accountRetryAfter.ts'
const MAX_AGE = 86_400_000
// Coarse client activity only. Memory is scoped to the current native/session
// generation; this queue does not claim durable native run evidence.
export class AccountActivityQueue {
  private readonly now: () => number
  private readonly retryJitter: () => number
  private scope: string | null = null
  private revision = 0
  private events: AccountActivityEvent[] = []
  private delivered = new Set<string>()
  private retryAt = 0
  private failures = 0
  private lastNow = -Infinity
  private tail: Promise<void> = Promise.resolve()
  private pending: { revision: number; promise: Promise<Set<string>> } | null = null
  constructor(now: () => number = Date.now, retryJitter: () => number = Math.random) { this.now = now; this.retryJitter = retryJitter }
  clear(): void {
    this.revision++; this.scope = null; this.events = []; this.delivered.clear(); this.retryAt = 0; this.failures = 0
  }
  get size(): number { return this.events.length }
  private time(): number | null {
    const now = this.now()
    if (!Number.isFinite(now) || now < this.lastNow) { this.clear(); return null }
    this.lastNow = now
    this.events = this.events.filter(event => { const at = Date.parse(event.occurredAt); return at <= now && now - at <= MAX_AGE })
    return now
  }
  private select(scope: string): boolean {
    if (typeof scope !== 'string' || !scope || scope.length > 512) { this.clear(); return false }
    if (scope !== this.scope) { this.clear(); this.scope = scope }
    return true
  }
  enqueue(scope: string, input: AccountActivityEvent): boolean {
    if (!this.select(scope)) return false
    const now = this.time()
    if (now === null || !input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).sort().join(',') !== 'appVersion,eventId,eventName,installationId,occurredAt'
      || !uuid(input.eventId) || !uuid(input.installationId) || input.eventName !== 'app_opened'
      || typeof input.appVersion !== 'string' || !/^[A-Za-z0-9.+_-]{0,64}$/.test(input.appVersion)
      || typeof input.occurredAt !== 'string' || !Number.isFinite(Date.parse(input.occurredAt))
      || Date.parse(input.occurredAt) > now || now - Date.parse(input.occurredAt) > MAX_AGE
      || this.delivered.has(input.eventId) || this.events.some(event => event.eventId === input.eventId) || this.events.length >= 100) return false
    this.events.push(Object.freeze({ eventId: input.eventId, installationId: input.installationId, eventName: input.eventName, occurredAt: input.occurredAt, appVersion: input.appVersion }))
    return true
  }
  async flush(scope: string, send: (event: AccountActivityEvent, timeoutMs: number) => Promise<boolean>, current: () => boolean): Promise<Set<string>> {
    if (!this.select(scope)) return new Set()
    const revision = this.revision
    if (this.pending?.revision === revision) return new Set(await this.pending.promise)
    const valid = () => {
      if (revision !== this.revision || scope !== this.scope) return false
      try { if (current()) return true } catch {}
      this.clear(); return false
    }
    const promise = this.tail.then(async () => {
      const accepted = new Set<string>(), started = performance.now()
      for (let count = 0; count < 8; count++) {
        if (!valid()) break
        const now = this.time(), elapsed = performance.now() - started
        if (now === null || !this.events.length || now < this.retryAt || !Number.isFinite(elapsed) || elapsed < 0 || elapsed >= 8000) break
        const event = this.events[0]!
        try {
          const result = await send(event, Math.max(1, Math.floor(8000 - elapsed)))
          if (!valid()) break
          this.events = this.events.filter(queued => queued.eventId !== event.eventId); this.delivered.add(event.eventId)
          if (this.delivered.size > 1000) this.delivered.delete(this.delivered.values().next().value!)
          this.failures = 0; this.retryAt = 0
          if (result === true) accepted.add(event.eventId)
        } catch (error) {
          if (valid()) {
            const after = this.time()
            if (after !== null) {
              // Keep a one-second minimum. The local window saturates at 30–60s,
              // so clients still spread out at the cap instead of forming a herd.
              const width = Math.min(30_000, 1000 * 2 ** this.failures)
              this.failures = Math.min(this.failures + 1, 6)
              let sample = 0.5, serverFloor = 0
              try { const value=this.retryJitter();if(Number.isFinite(value))sample=Math.max(0,Math.min(1,value)) } catch {}
              try { const value=(error as {retryAfterMs?:unknown}|null)?.retryAfterMs;if(typeof value==='number'&&Number.isFinite(value)&&value>=0)serverFloor=Math.min(MAX_HONOURED_ACCOUNT_RETRY_AFTER_MS,Math.ceil(value)) } catch {}
              // A server floor is not shortened by our local cap, but a huge Retry-After is
              // honoured only up to one hour (queue events live 24h); jitter after
              // that floor also avoids synchronizing every 429/503 recipient.
              this.retryAt = Math.min(Number.MAX_SAFE_INTEGER, after + Math.max(width, serverFloor) + Math.floor(sample * width))
            }
          }
          break
        }
      }
      return accepted
    })
    const pending = { revision, promise }; this.pending = pending
    this.tail = promise.then(() => undefined, () => undefined)
    try { return new Set(await promise) } finally { if (this.pending === pending) this.pending = null }
  }
}
