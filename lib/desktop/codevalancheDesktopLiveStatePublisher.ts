import { isDeepStrictEqual } from "node:util"
import type { CodevalancheDesktopLiveStateMessage } from "./codevalancheDesktopBackendLifecycleClient.ts"

/**
 * Astra 131: publishes the state only this process holds in memory to the
 * shell's live-state register (desktop/src-tauri/src/proxy/http_ingress/live_state.rs),
 * over the signed lifecycle callback. The shell answers a migrated GET route
 * natively only from a value settled here, leased and of the current generation;
 * everything else relays to this process, which answers from its own memory.
 *
 * Rules (wire format: tests/fixtures/astra131/live-state-messages.json):
 * 1. Before a published value changes in memory, the key is fenced and the
 *    shell's ack awaited; the change is applied, then settled with the new value.
 * 2. A fence that is not acked stops every lease. The change is applied only
 *    once every lease this process may have extended has run out, so the shell
 *    can hold no value for it any more.
 * 3. While nothing is pending, published keys are leased every heartbeat. The
 *    shell answers which keys it extended; every other one is fenced and
 *    settled again at once.
 *
 * A settle or lease carries `sentAtMs`, this process's monotonic time since
 * it saw the generation. The shell counts the lease from there on its own
 * clock, from its earlier install of the generation, so a value it holds runs
 * out no later than a lease after the send, however late the message lands.
 *
 * A change that leaves the published value as it is applies at once, and so
 * does every change while the publisher is not started (the shell's lifecycle
 * bootstrap did not ask for live state, or none was ever bound): there is
 * then nothing to fence.
 */

export type CodevalancheDesktopLiveStateKey = "journalPreparation" | "phoneCompanionRemoteDisabled" | "icuProfile" | "supabaseSessions"
export type CodevalancheDesktopLiveStateValue = string | boolean | Readonly<Record<string, unknown>>
/** Applies `apply` once the shell can no longer answer from the value `preview` replaces. */
export type CodevalancheDesktopLiveStateChange = (
  apply: () => void,
  preview: () => CodevalancheDesktopLiveStateValue | undefined,
) => Promise<void> | undefined
export type CodevalancheDesktopLiveStateTransport = Readonly<{
  generation: () => string | null | Promise<string | null>
  send: (message: CodevalancheDesktopLiveStateMessage) => Promise<Readonly<Record<string, unknown>>>
}>

const CODEVALANCHE_DESKTOP_LIVE_STATE_KEYS: readonly CodevalancheDesktopLiveStateKey[] =
  ["journalPreparation", "phoneCompanionRemoteDisabled", "icuProfile", "supabaseSessions"]
/** The shell's lease (`LEASE` in live_state.rs); a heartbeat renews it three times over. */
const CODEVALANCHE_DESKTOP_LIVE_STATE_LEASE_MS = 10_000
const CODEVALANCHE_DESKTOP_LIVE_STATE_HEARTBEAT_MS = 3_000

type Published = { seq: number; value: CodevalancheDesktopLiveStateValue; extendedAt: number }

function createCodevalancheDesktopLiveStatePublisher(input: {
  transport: CodevalancheDesktopLiveStateTransport
  pid?: number
  leaseMs?: number
  heartbeatMs?: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  onFenceFailure?: (key: CodevalancheDesktopLiveStateKey) => void
}) {
  const leaseMs = input.leaseMs ?? CODEVALANCHE_DESKTOP_LIVE_STATE_LEASE_MS
  const heartbeatMs = input.heartbeatMs ?? CODEVALANCHE_DESKTOP_LIVE_STATE_HEARTBEAT_MS
  const pid = input.pid ?? process.pid
  const now = input.now ?? (() => performance.now())
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms) }))
  const sources = new Map<CodevalancheDesktopLiveStateKey, () => CodevalancheDesktopLiveStateValue | undefined>()
  const seqs = new Map<CodevalancheDesktopLiveStateKey, number>()
  const published = new Map<CodevalancheDesktopLiveStateKey, Published>()
  const counters = { fenceFailures: 0, leaseLapses: 0 }
  let generation: string | null = null
  // When this process saw `generation`: the origin of every `sentAtMs`.
  let generationSeenAt = 0
  // Until when the shell may still hold a value this process settled or leased.
  let holdUntil = Number.NEGATIVE_INFINITY
  let chain: Promise<void> = Promise.resolve()
  let pending = 0
  let started = false
  let timer: ReturnType<typeof setInterval> | null = null

  const read = (key: CodevalancheDesktopLiveStateKey) => {
    try { return sources.get(key)?.() } catch { return undefined }
  }
  const enqueue = (task: () => Promise<void>): Promise<void> => {
    pending += 1
    const run = chain.then(task)
    chain = run.catch(() => undefined).finally(() => { pending -= 1 })
    return run
  }
  const send = async (message: CodevalancheDesktopLiveStateMessage) => {
    try { return await input.transport.send(message) } catch { return { ok: false } }
  }
  const currentGeneration = async () => {
    let next: string | null
    try { next = await input.transport.generation() } catch { next = null }
    // A new generation starts with every key unknown in the shell.
    if (next !== generation) {
      published.clear()
      generationSeenAt = now()
    }
    generation = next
    return next
  }
  /** A settle or lease, sent now: the shell may hold its value until a lease from this send. */
  const extend = async (message: (sentAtMs: number) => CodevalancheDesktopLiveStateMessage) => {
    const sentAt = now()
    holdUntil = Math.max(holdUntil, sentAt + leaseMs)
    const answer = await send(message(Math.max(0, Math.floor(sentAt - generationSeenAt))))
    return { answer, sentAt }
  }
  const fence = async (current: string, key: CodevalancheDesktopLiveStateKey): Promise<number | null> => {
    const seq = (seqs.get(key) ?? 0) + 1
    seqs.set(key, seq)
    published.delete(key)
    const answer = await send({ kind: "liveStateFence", protocolVersion: 1, generation: current, pid, key, seq })
    return answer.ok === true ? seq : null
  }
  const settle = async (current: string, key: CodevalancheDesktopLiveStateKey, seq: number) => {
    const value = read(key)
    if (value === undefined) return
    const { answer, sentAt } = await extend((sentAtMs) =>
      ({ kind: "liveStateSettle", protocolVersion: 1, generation: current, pid, key, seq, value, sentAtMs }))
    if (answer.ok === true) published.set(key, { seq, value, extendedAt: sentAt })
  }
  /** Leases every key the shell holds, then publishes every other one. Runs on the chain. */
  const refresh = async () => {
    const current = await currentGeneration()
    if (!current) return
    const seqsToLease: Partial<Record<CodevalancheDesktopLiveStateKey, number>> = {}
    for (const key of CODEVALANCHE_DESKTOP_LIVE_STATE_KEYS) {
      const value = read(key)
      const held = published.get(key)
      if (value !== undefined && held && isDeepStrictEqual(held.value, value) && now() < held.extendedAt + leaseMs) {
        seqsToLease[key] = held.seq
      }
    }
    const leased = Object.entries(seqsToLease) as Array<[CodevalancheDesktopLiveStateKey, number]>
    if (leased.length) {
      const { answer, sentAt } = await extend((sentAtMs) =>
        ({ kind: "liveStateLease", protocolVersion: 1, generation: current, pid, seqs: seqsToLease, sentAtMs }))
      // The shell names what it still held and extended: an expired value,
      // or one it forgot, is published again below.
      const extended = answer.ok === true && Array.isArray(answer.extended) ? answer.extended : []
      for (const [key, seq] of leased) {
        const held = published.get(key)
        if (!held || held.seq !== seq) continue
        if (extended.includes(key)) held.extendedAt = sentAt
        else { published.delete(key); counters.leaseLapses += 1 }
      }
    }
    for (const key of CODEVALANCHE_DESKTOP_LIVE_STATE_KEYS) {
      if (read(key) === undefined || seqsToLease[key] !== undefined && published.has(key)) continue
      const seq = await fence(current, key)
      if (seq !== null) await settle(current, key, seq)
    }
  }
  const unchanged = (key: CodevalancheDesktopLiveStateKey, preview: () => CodevalancheDesktopLiveStateValue | undefined) => {
    const value = read(key)
    return value === undefined || isDeepStrictEqual(preview(), value)
  }

  return {
    registerLiveStateSource(key: CodevalancheDesktopLiveStateKey, source: () => CodevalancheDesktopLiveStateValue | undefined): void {
      sources.set(key, source)
      if (started) void enqueue(refresh)
    },
    change(key: CodevalancheDesktopLiveStateKey, apply: () => void, preview: () => CodevalancheDesktopLiveStateValue | undefined): Promise<void> | undefined {
      if (!started || unchanged(key, preview)) {
        apply()
        return undefined
      }
      return enqueue(async () => {
        if (unchanged(key, preview)) return apply()
        const current = await currentGeneration()
        const seq = current ? await fence(current, key) : null
        if (current && seq !== null) {
          apply()
          return settle(current, key, seq)
        }
        // Rule 2: no lease leaves this process until the change is applied,
        // and the change waits until the shell can hold none of the old values.
        published.clear()
        if (current) {
          counters.fenceFailures += 1
          try { input.onFenceFailure?.(key) } catch { /* A diagnostic sink is not the fence. */ }
        }
        // A timer may fire a little early; the hold is re-read until it has passed.
        for (let wait = holdUntil - now(); wait > 0; wait = holdUntil - now()) await sleep(Math.ceil(wait))
        apply()
        return refresh()
      })
    },
    /**
     * A source moved only in the direction the shell may lag behind (it now
     * answers from less than this process would): publish it now instead of
     * at the next heartbeat. A change the shell must not lag goes through
     * `change`.
     */
    republish(): void {
      if (started) void enqueue(refresh)
    },
    /** Publishes every registered key now and heartbeats from then on. */
    start(): void {
      started = true
      if (!timer) {
        timer = setInterval(() => { if (pending === 0) void enqueue(refresh) }, heartbeatMs)
        timer.unref?.()
      }
      void enqueue(refresh)
    },
    stop(): void {
      started = false
      if (timer) clearInterval(timer)
      timer = null
    },
    started: (): boolean => started,
    /** Resolves once every queued fence, settle and lease has been answered. */
    idle: (): Promise<void> => chain,
    counters: (): Readonly<typeof counters> => ({ ...counters }),
  }
}

type CodevalancheDesktopLiveStatePublisher = ReturnType<typeof createCodevalancheDesktopLiveStatePublisher>

const CELL = Symbol.for("codevalanche.desktop.liveStatePublisher.v1")
const TRANSPORT = Symbol.for("codevalanche.desktop.liveStatePublisher.transport.v1")
// A store that must stay off the readiness graph (the journal preparation)
// reaches this publisher through CELL instead of importing it, and leaves its
// source here while the publisher does not exist yet.
const PENDING_SOURCES = Symbol.for("codevalanche.desktop.liveStatePublisher.pendingSources.v1")
const cells = globalThis as typeof globalThis & {
  [CELL]?: CodevalancheDesktopLiveStatePublisher
  [TRANSPORT]?: CodevalancheDesktopLiveStateTransport
  [PENDING_SOURCES]?: Map<CodevalancheDesktopLiveStateKey, () => CodevalancheDesktopLiveStateValue | undefined>
}

// The lifecycle client hands its signed lane over when it starts the publisher.
// This module imports none of the stores it publishes nor the client, so they
// can all import it without an import cycle; the stores register their sources.
const installedTransport: CodevalancheDesktopLiveStateTransport = {
  generation: () => cells[TRANSPORT]?.generation() ?? null,
  send: async (message) => cells[TRANSPORT]?.send(message) ?? { ok: false, error: "backend_lifecycle_not_ready" },
}

async function logFenceFailure(key: CodevalancheDesktopLiveStateKey): Promise<void> {
  const { createLogger } = await import("../observability/logger.ts")
  createLogger("desktop.live-state").warn({ code: "live_state_fence_unacknowledged", key }, "Live state change waits for the shell's lease to run out")
}

/** Shared by every server chunk, like the stores whose values it publishes. */
function getCodevalancheDesktopLiveStatePublisher(): CodevalancheDesktopLiveStatePublisher {
  if (cells[CELL]) return cells[CELL]
  const publisher = cells[CELL] = createCodevalancheDesktopLiveStatePublisher({
    transport: installedTransport,
    onFenceFailure: (key) => { void logFenceFailure(key).catch(() => undefined) },
  })
  for (const [key, source] of cells[PENDING_SOURCES] ?? []) publisher.registerLiveStateSource(key, source)
  delete cells[PENDING_SOURCES]
  return publisher
}

/** The change hook a store calls for `key` on the process-wide publisher. */
export function codevalancheDesktopLiveStateChangeFor(key: CodevalancheDesktopLiveStateKey): CodevalancheDesktopLiveStateChange {
  return (apply, preview) => getCodevalancheDesktopLiveStatePublisher().change(key, apply, preview)
}

/** A store publishes its value on the process-wide publisher (the phase-2 ICU profile too). */
export function registerLiveStateSource(key: CodevalancheDesktopLiveStateKey, source: () => CodevalancheDesktopLiveStateValue | undefined): void {
  getCodevalancheDesktopLiveStatePublisher().registerLiveStateSource(key, source)
}

/**
 * Called by the lifecycle client after a bootstrap that asks for live state,
 * with its signed lane. The shell asks only when its proxy answers native
 * routes from the register (both flags on, a canonical profile); otherwise it
 * never reads the register, and nothing is fenced.
 */
export function startCodevalancheDesktopLiveStatePublisher(transport: CodevalancheDesktopLiveStateTransport): void {
  cells[TRANSPORT] = transport
  getCodevalancheDesktopLiveStatePublisher().start()
}

/** A bootstrap that does not ask for live state: every change applies at once again. */
export function stopCodevalancheDesktopLiveStatePublisher(): void {
  cells[CELL]?.stop()
}
