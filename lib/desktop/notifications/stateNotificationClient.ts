import { codevalancheRunStreamSeats } from "../../client-runtime/codevalancheRunStreamSeats.ts"

/** One native invalidation stream per renderer. Payloads carry no application data. */
export const STATE_SOURCES = ['settings', 'updates', 'unread', 'running', 'automations', 'automation-health', 'approvals', 'files', 'local-ai', 'journal-ready', 'codex-sign-in', 'browser-consent', 'browser-commands'] as const
export const STATE_NOTIFICATION_WATCHDOG_MS = 15_000
export type StateSource = typeof STATE_SOURCES[number]
type WireHandlers = { message: (data: string) => void; error: () => void }
type NotifyChange = (sources?: ReadonlySet<StateSource>, journalVerificationRevision?: string) => void
type Observer = { source: StateSource; change: NotifyChange; availability: (ready: boolean) => void }

export function readJournalVerificationRevision(value: unknown): string | undefined {
  return typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(value)
    ? value.toLowerCase()
    : undefined
}

export function createStateNotificationClient(input: {
  enabled: boolean
  connect: (handlers: WireHandlers) => () => void
  schedule?: (fire: () => void, ms: number) => unknown
  cancel?: (handle: unknown) => void
  watchdogMs?: number
}) {
  const schedule = input.schedule ?? ((fire, ms) => setTimeout(fire, ms))
  const cancel = input.cancel ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  const watchdogMs = input.watchdogMs ?? STATE_NOTIFICATION_WATCHDOG_MS
  const observers = new Set<Observer>()
  const failedSources = new Set<StateSource>()
  const versions = new Map<StateSource, number>()
  const cache = new Map<StateSource, { key: string; version: number; operation: Promise<unknown> }>()
  let ready = false, epoch: string | null = null, sequence = -1, generation = 0
  const verifiedJournalRevisions = new Set<string>()
  let close: (() => void) | null = null, watchdog: unknown = null, retry: unknown = null
  let retryMs = 250

  function invalidate(source: StateSource, sources?: ReadonlySet<StateSource>, journalVerificationRevision?: string) {
    versions.set(source, (versions.get(source) ?? 0) + 1)
    cache.delete(source)
    for (const observer of [...observers]) if (observer.source === source) observer.change(sources, journalVerificationRevision)
  }

  function claimJournalVerification(revision: string): boolean {
    if (verifiedJournalRevisions.has(revision)) return false
    verifiedJournalRevisions.add(revision)
    return true
  }

  function notifyJournalVerified(revision: string) {
    const valid = readJournalVerificationRevision(revision)
    if (input.enabled && valid && claimJournalVerification(valid)) invalidate('journal-ready', undefined, valid)
  }
  function setReady(value: boolean) {
    if (ready === value) return
    ready = value
    for (const observer of [...observers]) observer.availability(value && !failedSources.has(observer.source))
  }
  function clearWatchdog() { if (watchdog !== null) cancel(watchdog); watchdog = null }
  function lost() {
    generation++; close?.(); close = null; clearWatchdog()
    cache.clear(); epoch = null; sequence = -1
    setReady(false)
    if (!input.enabled || !observers.size || retry !== null) return
    retry = schedule(() => { retry = null; open() }, retryMs)
    retryMs = Math.min(10_000, retryMs * 2)
  }
  function open() {
    const own = ++generation
    const arm = () => { clearWatchdog(); watchdog = schedule(lost, watchdogMs) }
    arm()
    try {
      const disconnect = input.connect({
        error: () => { if (own === generation) lost() },
        message(data) {
          if (own !== generation) return
          let value: { type?: unknown; epoch?: unknown; sequence?: unknown; sources?: unknown; journalVerificationRevision?: unknown }
          try { value = JSON.parse(data) } catch { lost(); return }
          if (!value || !['ready', 'heartbeat', 'change'].includes(String(value.type))
            || typeof value.epoch !== 'string' || !value.epoch || value.epoch.length > 128
            || !Number.isSafeInteger(value.sequence) || Number(value.sequence) < 0
            || !Array.isArray(value.sources) || value.sources.some(source => !STATE_SOURCES.includes(source))) { lost(); return }
          if ((epoch !== null && (value.epoch !== epoch || Number(value.sequence) <= sequence))
            || (epoch === null && value.type !== 'ready')) { lost(); return }
          const journalRevision = readJournalVerificationRevision(value.journalVerificationRevision)
          if (value.journalVerificationRevision !== undefined
            && (!journalRevision || value.type !== 'change' || !value.sources.includes('journal-ready'))) { lost(); return }
          epoch = value.epoch; sequence = Number(value.sequence); arm()
          if (value.type === 'ready') {
            cache.clear(); retryMs = 250; setReady(true)
            for (const source of STATE_SOURCES) if (source !== 'journal-ready') invalidate(source)
          } else if (value.type === 'change') {
            const sources = new Set(value.sources as StateSource[])
            if (journalRevision && !claimJournalVerification(journalRevision)) sources.delete('journal-ready')
            for (const source of sources) {
              invalidate(source, sources, source === 'journal-ready' ? journalRevision : undefined)
            }
          }
        },
      })
      if (own === generation) close = disconnect
      else disconnect()
    } catch { if (own === generation) lost() }
  }

  return {
    enabled: input.enabled,
    notifyJournalVerified,
    healthy: (source?: StateSource) => ready && (source === undefined || !failedSources.has(source)),
    reportRead(source: StateSource, succeeded: boolean) {
      const wasFailed = failedSources.has(source)
      if (succeeded) failedSources.delete(source)
      else { failedSources.add(source); cache.delete(source) }
      if (wasFailed === !succeeded) return
      for (const observer of [...observers]) if (observer.source === source) observer.availability(ready && succeeded)
    },
    forget(source: StateSource) { versions.set(source, (versions.get(source) ?? 0) + 1); cache.delete(source) },
    subscribe(source: StateSource, change: NotifyChange, availability: (ready: boolean) => void = () => {}) {
      const observer = { source, change, availability }; observers.add(observer)
      availability(ready && !failedSources.has(source))
      // Whoever subscribes after the stream is ready is told to read once, now. Without it, a change
      // announced between the subscriber's own first read and this call was lost, and only a timer
      // found it. The stream carries no state, so "the current state at subscription" is this read.
      // Journal readiness is an edge from the native verifier, not a current state read.
      if (source !== 'journal-ready' && ready && !failedSources.has(source)) void Promise.resolve().then(() => { if (observers.has(observer)) change() })
      if (input.enabled && observers.size === 1) open()
      return () => {
        observers.delete(observer)
        if (observers.size) return
        generation++; close?.(); close = null; clearWatchdog()
        if (retry !== null) cancel(retry)
        retry = null; ready = false; epoch = null; sequence = -1; cache.clear(); failedSources.clear()
      }
    },
    async read<T>(source: StateSource, key: string, load: () => Promise<T>, accept: (value: T) => boolean = value => (value as { ok?: boolean } | null)?.ok !== false): Promise<T> {
      if (!ready || failedSources.has(source)) return load()
      const version = versions.get(source) ?? 0
      const known = cache.get(source)
      if (known && known.key === key && known.version === version) return known.operation as Promise<T>
      const operation = load()
      const entry = { key, version, operation }; cache.set(source, entry)
      try {
        const value = await operation
        if (!accept(value) && cache.get(source) === entry) cache.delete(source)
        return value
      } catch (error) {
        if (cache.get(source) === entry) cache.delete(source)
        throw error
      }
    },
  }
}

let shared: ReturnType<typeof createStateNotificationClient> | null = null
export function getStateNotificationClient() {
  if (shared) return shared
  shared = createStateNotificationClient({
    // Only the shell served by flag 129 has this immutable marker. SSR and
    // ordinary browser deployments do not probe a new route when flag is off.
    enabled: typeof document !== 'undefined' && document.documentElement?.getAttribute('data-codevalanche-node-on-demand') === '1',
    connect(handlers) {
      const channel = new EventSource('/__codevalanche/state-notifications/v1')
      channel.onmessage = event => handlers.message(event.data)
      channel.onerror = handlers.error
      const releaseSeat = codevalancheRunStreamSeats.holdFixed()
      return () => { channel.close(); releaseSeat() }
    },
  })
  if (typeof window !== 'undefined') window.addEventListener('codevalanche-desktop-settings-changed', () => shared?.forget('settings'))
  return shared
}

/** Switch only the observation driver; the caller retains its original reader. */
export function observeWithStateNotifications(source: StateSource, refresh: () => void, startPolling: () => () => void) {
  let stop: (() => void) | null = null
  const release = getStateNotificationClient().subscribe(source, refresh, ready => {
    if (ready) { stop?.(); stop = null }
    else stop ??= startPolling()
  })
  return () => { release(); stop?.(); stop = null }
}
