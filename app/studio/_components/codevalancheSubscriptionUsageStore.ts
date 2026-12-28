/**
 * codevalancheSubscriptionUsageStore.ts
 *
 * ONE client store for every surface that shows subscription usage, so the
 * usage route is read once for all of them instead of once per ring.
 *
 * WHAT IT READS, per refresh (four independent GETs, each best-effort):
 *   - `/api/codevalanche-desktop/usage`            the windows (zero-turn probes included)
 *   - `/api/codevalanche-desktop/providers/inventory`  whether each provider's primary account is signed in
 *   - `/api/codevalanche-desktop/claude/accounts`  additional Claude accounts
 *   - `/api/codevalanche-desktop/codex/accounts`   additional Codex accounts
 * A failed read keeps the last good answer of THAT read; nothing is zeroed on
 * a transport error, and the windows carry their own observation stamps, so an
 * answer that stops refreshing ages out on screen by itself.
 *
 * WHEN IT READS (the lifetime is the subscribers'):
 *   - when the first consumer mounts (not again for a second one, not again
 *     within a few seconds of the last read: a remount is not news);
 *   - every minute, but only while the document is visible. The loop is a
 *     chain of timeouts that PARKS itself on the first tick that finds the
 *     document hidden, so a hidden window runs no timer and makes no request;
 *   - on a wake (the window shown or focused again, back online), through the
 *     shared coalesced wake signal rather than raw focus listeners, at most
 *     once per `wakeMinIntervalMs` so an alt-tab storm is one read;
 *   - when this window signs a provider in or out (the provider-runtime event).
 * When the last consumer leaves, the timer, the wake subscription and any read
 * in flight are cancelled.
 *
 * Every read waits for the first prompt to be admissible (the boot barrier), and
 * every wake read is handed the wake's AbortSignal so it holds its admission
 * slot only as long as it runs.
 *
 * `nowMs` in the published state is the moment the state was last published
 * (read, tick, wake). Ages and countdowns are computed against it by the model.
 */

import { codevalancheRouteFetch } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { backgroundDemandHeaders, backgroundRetryMs } from "../../../lib/client-runtime/backgroundDemand.ts"
import { joinRuntimeInventoryChange } from "../../../lib/desktop/codevalancheDesktopRuntimeInventoryClient.ts"
import { runAfterCodevalancheStudioBootAdmission } from "../../../lib/ui/codevalancheStudioBackgroundReads.ts"
import { subscribeToCodevalancheWake } from "../../../lib/ui/codevalancheWakeSignal.ts"
import { subscribeCodevalancheDesktopProviderRuntimeChanged } from "../settings/_components/codevalancheDesktopProviderRuntimeEvents.ts"
import {
  assembleCodevalancheSubscriptionAccounts,
  EMPTY_CODEVALANCHE_SUBSCRIPTION_FACTS,
  type CodevalancheSubscriptionAccount,
  type CodevalancheSubscriptionFacts,
  type CodevalancheSubscriptionPeerRow,
  type CodevalancheSubscriptionProvider,
  type CodevalancheSubscriptionRuntimeStatus,
  type CodevalancheSubscriptionUsagePayload,
} from "./codevalancheSubscriptionAccounts.ts"
import { isRecord } from "../../../lib/isRecord.ts"
import { readAntigravityQuotaFromUsageRow, readAntigravityQuotaSnapshot } from "./codevalancheAntigravityQuota.ts"
import { ANTIGRAVITY_CONSUMER_TOS_STRICT } from "../../../lib/ai/antigravityPolicy.ts"
import type { CliAccountList } from "../../../lib/generated/contracts/workspace-routes/cli-account-list.ts"
import { CODEVALANCHE_LINKED_ACCOUNT_ROUTES } from "../../../lib/desktop/onboarding/codevalancheOnboardingLinkedAccounts.ts"
import type { UsageAnswer, UsageFields } from "../../../lib/generated/contracts/workspace-routes/usage-limits.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

export const CODEVALANCHE_SUBSCRIPTION_USAGE_ENDPOINTS = {
  // `antigravity=1`: the route also asks the person's `agy` for Antigravity's quota (at most every 2 minutes,
  // 5 after a failure), only while Google's consumer-terms switch is off.
  usage: ANTIGRAVITY_CONSUMER_TOS_STRICT ? codevalancheRoutePath("/api/codevalanche-desktop/usage") : `${codevalancheRoutePath("/api/codevalanche-desktop/usage")}?antigravity=1`,
  inventory: codevalancheRoutePath("/api/codevalanche-desktop/providers/inventory"),
  claudeAccounts: CODEVALANCHE_LINKED_ACCOUNT_ROUTES["claude-code"],
  codexAccounts: CODEVALANCHE_LINKED_ACCOUNT_ROUTES.codex,
} as const

/** Between two reads while the document stays visible. */
export const CODEVALANCHE_SUBSCRIPTION_USAGE_REFRESH_MS = 60_000
/** How often the published `nowMs` moves, so ages and countdowns stay true between reads. */
export const CODEVALANCHE_SUBSCRIPTION_USAGE_TICK_MS = 60_000
/** The least time between two reads that a WAKE may start. */
export const CODEVALANCHE_SUBSCRIPTION_USAGE_WAKE_MIN_INTERVAL_MS = 30_000
/** A remount inside this window reuses the answer on hand. */
export const CODEVALANCHE_SUBSCRIPTION_USAGE_MOUNT_REUSE_MS = 10_000
/**
 * Timer and wake reads are background polls: a Node started on demand answers them only while it is
 * already running, and they never count as activity, so a refresh as long as the idle window cannot
 * keep Node awake. A refused read leaves the last answer standing.
 */
export const CODEVALANCHE_SUBSCRIPTION_USAGE_BACKGROUND_HEADERS = backgroundDemandHeaders

export type CodevalancheSubscriptionUsageState = {
  /** The usage route has answered at least once. */
  readonly loaded: boolean
  readonly facts: CodevalancheSubscriptionFacts
  /** The connected accounts that get a ring, in display order. */
  readonly accounts: readonly CodevalancheSubscriptionAccount[]
  readonly nowMs: number
}

const EMPTY_STATE: CodevalancheSubscriptionUsageState = {
  loaded: false,
  facts: EMPTY_CODEVALANCHE_SUBSCRIPTION_FACTS,
  accounts: [],
  nowMs: 0,
}

type WakeListener = (info: { readonly signal: AbortSignal }) => unknown

type CodevalancheSubscriptionUsageStoreDeps = {
  readonly fetchImpl?: (input: string, init?: { method?: string; cache?: RequestCache; signal?: AbortSignal; headers?: Readonly<Record<string, string>> }) => Promise<{ ok: boolean; json(): Promise<unknown> } & Partial<Pick<Response, "headers" | "status">>>
  readonly now?: () => number
  readonly setTimer?: (callback: () => void, ms: number) => unknown
  readonly clearTimer?: (handle: unknown) => void
  readonly isVisible?: () => boolean
  readonly subscribeWake?: (listener: WakeListener) => () => void
  readonly subscribeChanges?: (listener: (change?: Event) => void) => () => void
  readonly afterBoot?: <T>(read: () => Promise<T>, signal?: AbortSignal) => Promise<T>
  readonly refreshMs?: number
  readonly tickMs?: number
  readonly wakeMinIntervalMs?: number
  readonly mountReuseMs?: number
}

function parseUsage(body: unknown): CodevalancheSubscriptionUsagePayload | null {
  if (!isRecord(body) || body.ok === false) return null
  const answer: UsageFields<UsageAnswer> = body
  return {
    ...(process.env.NODE_ENV === "development" && "antigravityQuota" in body
      ? { antigravityQuota: readAntigravityQuotaSnapshot(body.antigravityQuota) }
      : isRecord(answer.providers) && isRecord(answer.providers.antigravity)
        ? { antigravityQuota: readAntigravityQuotaFromUsageRow(answer.providers.antigravity) } : {}),
    ...(isRecord(answer.codexResetCredits) ? { codexResetCredits: answer.codexResetCredits } : {}),
    ...(isRecord(answer.providers) ? { providers: answer.providers as CodevalancheSubscriptionUsagePayload["providers"] } : {}),
    ...(isRecord(answer.connections) ? { connections: answer.connections as CodevalancheSubscriptionUsagePayload["connections"] } : {}),
  }
}

type RuntimeFacts = NonNullable<CodevalancheSubscriptionFacts["runtime"]>

function parseRuntime(body: unknown): RuntimeFacts | null {
  if (!isRecord(body) || body.ok === false || !isRecord(body.inventory) || !Array.isArray(body.inventory.providers)) return null
  const providers: readonly unknown[] = body.inventory.providers
  const find = (providerId: string): CodevalancheSubscriptionRuntimeStatus | null => {
    const entry = providers.find((candidate) => isRecord(candidate) && candidate.providerId === providerId)
    return isRecord(entry) && isRecord(entry.runtime) ? entry.runtime as CodevalancheSubscriptionRuntimeStatus : null
  }
  return { claude: find("anthropic-cli"), codex: find("codex") }
}

type DisplayPeers = CliAccountList<CodevalancheSubscriptionPeerRow>["accounts"]

function parsePeers(body: unknown): DisplayPeers | null {
  if (!isRecord(body) || !Array.isArray(body.accounts)) return null
  return body.accounts.filter(isRecord) as DisplayPeers
}

export function createCodevalancheSubscriptionUsageStore(deps: CodevalancheSubscriptionUsageStoreDeps = {}) {
  const now = deps.now ?? Date.now
  const elapsed = deps.now ?? (() => performance.now())
  const setTimer = deps.setTimer ?? ((callback, ms) => globalThis.setTimeout(callback, ms))
  const clearTimer = deps.clearTimer ?? ((handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>))
  const isVisible = deps.isVisible ?? (() => typeof document === "undefined" || document.visibilityState !== "hidden")
  const subscribeWake = deps.subscribeWake ?? ((listener) => subscribeToCodevalancheWake(listener))
  const subscribeChanges = deps.subscribeChanges ?? ((listener) => subscribeCodevalancheDesktopProviderRuntimeChanged(listener))
  const afterBoot = deps.afterBoot ?? runAfterCodevalancheStudioBootAdmission
  const refreshMs = deps.refreshMs ?? CODEVALANCHE_SUBSCRIPTION_USAGE_REFRESH_MS
  const tickMs = deps.tickMs ?? CODEVALANCHE_SUBSCRIPTION_USAGE_TICK_MS
  const wakeMinIntervalMs = deps.wakeMinIntervalMs ?? CODEVALANCHE_SUBSCRIPTION_USAGE_WAKE_MIN_INTERVAL_MS
  const mountReuseMs = deps.mountReuseMs ?? CODEVALANCHE_SUBSCRIPTION_USAGE_MOUNT_REUSE_MS
  const fetchImpl = deps.fetchImpl ?? codevalancheRouteFetch

  const listeners = new Set<() => void>()
  let state: CodevalancheSubscriptionUsageState = EMPTY_STATE
  let started = false
  let timer: unknown = null
  let controller: AbortController | null = null
  let inFlight: Promise<void> | null = null
  let lastReadStartedAtMs = Number.NEGATIVE_INFINITY
  let lastAnsweredAtMs = Number.NEGATIVE_INFINITY
  let nextPollMs = refreshMs
  let retryAt: number | null = null
  let unsubscribeWake: (() => void) | null = null
  let unsubscribeChanges: (() => void) | null = null
  let reads = 0

  const publish = (next: CodevalancheSubscriptionUsageState) => {
    state = next
    for (const listener of [...listeners]) listener()
  }

  const publishFacts = (facts: CodevalancheSubscriptionFacts, loaded: boolean) => {
    publish({ loaded, facts, accounts: assembleCodevalancheSubscriptionAccounts(facts), nowMs: now() })
  }

  /** Moves the clock the model ages against; silent while there is nothing on screen to age. */
  const publishClock = () => {
    if (state.accounts.length === 0 && !state.facts.usage?.antigravityQuota) return
    publish({ ...state, nowMs: now() })
  }

  const readJson = async (url: string, signal: AbortSignal, background: boolean, change?: Event): Promise<unknown | undefined> => {
    try {
      return await afterBoot(async () => {
        if (change && !deps.fetchImpl) {
          // Let both listeners run, even when usage subscribed before Studio.
          await Promise.resolve()
          if (signal.aborted) return undefined
          const shared = joinRuntimeInventoryChange(change, signal)
          if (shared) return shared
        }
        const response = await fetchImpl(url, background
          ? { method: "GET", cache: "no-store", signal, headers: CODEVALANCHE_SUBSCRIPTION_USAGE_BACKGROUND_HEADERS }
          : { method: "GET", cache: "no-store", signal })
        if (background && !signal.aborted && controller?.signal === signal) {
          const delay = backgroundRetryMs(response)
          if (delay !== undefined) retryAt = Math.max(retryAt ?? 0, elapsed() + delay)
        }
        return response.ok ? response.json() : undefined
      }, signal)
    } catch {
      // Aborted, offline, or unreadable: the last answer of this read stands.
      return undefined
    }
  }

  /**
   * A provider change (including a CLI update) requires a fresh inventory.
   * A cached answer can predate the change, and a ring must not outlive its account.
   */
  function read(wakeSignal?: AbortSignal, fresh = false, background = false, change?: Event): Promise<void> {
    if (!started) return Promise.resolve()
    // Reads that overlap share one request round.
    if (inFlight) return inFlight
    const own = new AbortController()
    controller = own
    const forward = () => own.abort(wakeSignal?.reason)
    if (wakeSignal?.aborted) own.abort(wakeSignal.reason)
    else wakeSignal?.addEventListener("abort", forward, { once: true })
    lastReadStartedAtMs = now()
    nextPollMs = refreshMs
    retryAt = null
    reads += 1
    // 1.1.70.4 Astra #10: after a sign-in or sign-out the old account's usage
    // is not this account's. It is dropped at once (shown as unknown), and a
    // read that fails afterwards never brings it back.
    if (fresh && state.facts.usage !== null) {
      publishFacts({ ...state.facts, usage: null }, state.loaded)
    }
    const operation = (async () => {
      const previous = state.facts
      const landed: { usage?: unknown; inventory?: unknown; claude?: unknown; codex?: unknown } = {}
      const compose = (): { facts: CodevalancheSubscriptionFacts; usageParsed: boolean } => {
        const parsedUsage = landed.usage === undefined ? null : parseUsage(landed.usage)
        const parsedRuntime = landed.inventory === undefined ? null : parseRuntime(landed.inventory)
        const parsedClaude = landed.claude === undefined ? null : parsePeers(landed.claude)
        const parsedCodex = landed.codex === undefined ? null : parsePeers(landed.codex)
        const peers: Partial<Record<CodevalancheSubscriptionProvider, DisplayPeers | null>> = {
          claude: parsedClaude ?? previous.peers.claude ?? null,
          codex: parsedCodex ?? previous.peers.codex ?? null,
        }
        return {
          facts: { usage: parsedUsage ?? (fresh ? null : previous.usage), runtime: parsedRuntime ?? previous.runtime, peers },
          usageParsed: parsedUsage !== null,
        }
      }
      // 1.1.70.4 Astra #12: each answer is shown as it lands; a slow provider
      // no longer holds back the others.
      const land = (key: keyof typeof landed) => (value: unknown) => {
        if (value === undefined || own.signal.aborted || !started || controller !== own) return
        landed[key] = value
        const { facts, usageParsed } = compose()
        publishFacts(facts, state.loaded || usageParsed)
      }
      await Promise.all([
        readJson(CODEVALANCHE_SUBSCRIPTION_USAGE_ENDPOINTS.usage, own.signal, background).then(land("usage")),
        readJson(fresh ? `${CODEVALANCHE_SUBSCRIPTION_USAGE_ENDPOINTS.inventory}?fresh=1` : CODEVALANCHE_SUBSCRIPTION_USAGE_ENDPOINTS.inventory, own.signal, background, change).then(land("inventory")),
        readJson(CODEVALANCHE_SUBSCRIPTION_USAGE_ENDPOINTS.claudeAccounts, own.signal, background).then(land("claude")),
        readJson(CODEVALANCHE_SUBSCRIPTION_USAGE_ENDPOINTS.codexAccounts, own.signal, background).then(land("codex")),
      ])
      // Stopped (or superseded) while reading: nobody is looking at this answer.
      if (own.signal.aborted || !started || controller !== own) return
      if (retryAt !== null && !Object.keys(landed).length) return
      lastAnsweredAtMs = now()
      const { facts, usageParsed } = compose()
      publishFacts(facts, state.loaded || usageParsed)
      // Only slow down discovery when every owner replied and there is no
      // quota to age. Wake and account-change events still read immediately.
      if (usageParsed && parseRuntime(landed.inventory) && parsePeers(landed.claude) && parsePeers(landed.codex)
        && isRecord(landed.claude) && landed.claude.ok !== false && isRecord(landed.codex) && landed.codex.ok !== false
        && !state.accounts.length && !facts.usage?.antigravityQuota) {
        nextPollMs = Math.max(refreshMs, 5 * 60_000)
      }
    })().catch(() => undefined).finally(() => {
      wakeSignal?.removeEventListener("abort", forward)
      if (inFlight === operation) inFlight = null
      if (controller === own) {
        controller = null
        if (retryAt !== null) {
          if (timer !== null) clearTimer(timer)
          timer = null
          arm()
        }
      }
    })
    inFlight = operation
    return operation
  }

  function arm() {
    if (!started || timer !== null || !isVisible()) return
    // Continue aging the display while the four reads share one retry.
    const delay = retryAt === null || inFlight ? tickMs : Math.min(tickMs, Math.max(0, Math.ceil(retryAt - elapsed())))
    timer = setTimer(onTick, delay)
  }

  function onTick() {
    timer = null
    if (!started) return
    // PARKED while hidden: no request, and no timer left running. A wake resumes it.
    if (!isVisible()) return
    publishClock()
    if (retryAt === null ? now() - lastReadStartedAtMs >= nextPollMs : elapsed() >= retryAt) void read(undefined, false, true)
    arm()
  }

  function onWake(info: { readonly signal: AbortSignal }): unknown {
    if (!started || !isVisible()) return undefined
    publishClock()
    arm()
    if (now() - lastReadStartedAtMs < wakeMinIntervalMs) return undefined
    // Returned so the wake's admission slot is held until the read lands.
    return read(info.signal, false, true)
  }

  function start() {
    started = true
    unsubscribeWake = subscribeWake(onWake)
    unsubscribeChanges = subscribeChanges((change) => {
      if (!started) return
      // A sign-in or sign-out in this window: the connected set may have changed.
      if (inFlight) {
        // The round in flight started before the change; ask again after it.
        void inFlight.then(() => { if (started) void read(undefined, true) })
        return
      }
      void read(undefined, true, false, change)
    })
    if (!isVisible()) return
    // Reuse an answer that has LANDED a moment ago (a remount). One that was cut short does not count.
    if (now() - lastAnsweredAtMs >= mountReuseMs) void read()
    arm()
  }

  function stop() {
    started = false
    if (timer !== null) { clearTimer(timer); timer = null }
    unsubscribeWake?.(); unsubscribeWake = null
    unsubscribeChanges?.(); unsubscribeChanges = null
    if (inFlight) lastReadStartedAtMs = Number.NEGATIVE_INFINITY // a cut-short round is not a read
    controller?.abort()
    controller = null
    inFlight = null
  }

  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      if (listeners.size === 1) start()
      return () => {
        if (!listeners.delete(listener)) return
        if (listeners.size === 0) stop()
      }
    },
    getSnapshot: (): CodevalancheSubscriptionUsageState => state,
    getServerSnapshot: (): CodevalancheSubscriptionUsageState => EMPTY_STATE,
    /** For tests and the lane's evidence: what the store has done and is holding. */
    inspect: () => ({
      subscribers: listeners.size,
      started,
      timerArmed: timer !== null,
      reads,
      inFlight: inFlight !== null,
    }),
  }
}

export type CodevalancheSubscriptionUsageStore = ReturnType<typeof createCodevalancheSubscriptionUsageStore>

let sharedStore: CodevalancheSubscriptionUsageStore | null = null

/** The one store every consumer in this window shares. */
export function getCodevalancheSubscriptionUsageStore(): CodevalancheSubscriptionUsageStore {
  return sharedStore ??= createCodevalancheSubscriptionUsageStore()
}
