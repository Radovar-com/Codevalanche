import { codevalancheRouteFetchWithin } from "../client-runtime/codevalancheRouteRequest.ts"
import type { CodevalancheDesktopRuntimeInventory } from "./codevalancheDesktopRuntimeInventory.ts"
import {readCodevalancheDesktopCliRecommendation} from "./codevalancheDesktopCliUpdateAvailability.ts"
import {
  buildCodevalancheDesktopCliUnavailableUpdateRoute,
  CODEVALANCHE_DESKTOP_CLI_IDS,
  verifyCodevalancheDesktopCliUpdateRouteDerivation,
  type CodevalancheDesktopCliId,
} from "./codevalancheDesktopCliQualification.ts"
import { inventoryReply, inventoryFailure, inventoryStatus } from "../generated/contracts/workspace-routes/provider-displays.ts"
import { codevalancheRoutePath } from "../generated/contracts/workspace-routes/index.ts"

const CODEVALANCHE_DESKTOP_RUNTIME_INVENTORY_PATH = codevalancheRoutePath("/api/codevalanche-desktop/providers/inventory")
/**
 * Lane C8: the least time between two reads a WAKE may start (the window shown
 * again, focused again, back online). It replaces the period of a timer that
 * asked `?fresh=1` every 60 s for as long as Studio was open, hidden or not.
 *
 * Short on purpose: a wake read is an ordinary read, and the server answers it
 * with a `stat` pass (~2 ms) unless something changed — in which case it
 * observes, and a CLI updated in a terminal shows as soon as the window is
 * looked at again. The interval only keeps an alt-tab storm to one read.
 */
export const CODEVALANCHE_DESKTOP_RUNTIME_INVENTORY_WAKE_MIN_INTERVAL_MS = 10_000
const CODEVALANCHE_DESKTOP_RUNTIME_INVENTORY_WAKE_MIN_INTERVAL_FLOOR_MS = 1_000
const CODEVALANCHE_DESKTOP_RUNTIME_INVENTORY_WAKE_MIN_INTERVAL_CEILING_MS = 30 * 60_000
let runtimeInventoryWarmInFlight: ReturnType<typeof fetchCodevalancheDesktopRuntimeInventory> | null = null

export type CodevalancheDesktopPostPaintScheduler = {
  readonly requestAnimationFrame: (callback: () => void) => number
  readonly cancelAnimationFrame: (handle: number) => void
  readonly setTimeout: (callback: () => void, delayMs: number) => unknown
  readonly clearTimeout: (handle: unknown) => void
}

const postPaintInventoryTasks = new Set<() => void>()
let cancelPostPaintInventoryFlush: (() => void) | null = null

export type CodevalancheDesktopRuntimeInventoryFetch = (input: string, init?: {
  readonly method?: string
  readonly cache?: RequestCache
  readonly signal?: AbortSignal
}) => Promise<{ readonly ok: boolean; readonly status?: number; json(): Promise<unknown> }>

/**
 * Starts the presentation-only inventory path when Studio mounts. The server
 * may answer from its persisted warm snapshot while it refreshes live evidence
 * in the background. This result is never used as dispatch authority.
 */
export function warmCodevalancheDesktopRuntimeInventory(
  fetchImpl?: CodevalancheDesktopRuntimeInventoryFetch,
) {
  if (runtimeInventoryWarmInFlight) return runtimeInventoryWarmInFlight
  const operation = fetchCodevalancheDesktopRuntimeInventory({
    ...(fetchImpl ? { fetchImpl } : {}),
    refresh: false,
  })
  runtimeInventoryWarmInFlight = operation
  // Both Studio owners mount in one React effect flush. Share that burst, then
  // release the slot even if fetch itself stalls so a later remount can retry.
  queueMicrotask(() => {
    if (runtimeInventoryWarmInFlight === operation) runtimeInventoryWarmInFlight = null
  })
  return operation
}

/**
 * Schedules presentation-only inventory I/O after the browser has had a chance
 * to paint the server-rendered Studio. The zero-delay task is intentionally
 * armed from an animation frame: work performed directly in that frame would
 * still run before the paint it is meant to yield to.
 */
export function scheduleCodevalancheDesktopRuntimeInventoryAfterFirstPaint(
  task: () => void,
  scheduler: CodevalancheDesktopPostPaintScheduler = {
    requestAnimationFrame: (callback) => globalThis.requestAnimationFrame(callback),
    cancelAnimationFrame: (handle) => globalThis.cancelAnimationFrame(handle),
    setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
    clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
  },
): () => void {
  postPaintInventoryTasks.add(task)
  if (!cancelPostPaintInventoryFlush) {
    let timer: unknown = null
    const frame = scheduler.requestAnimationFrame(() => {
      if (postPaintInventoryTasks.size === 0) return
      timer = scheduler.setTimeout(() => {
        timer = null
        cancelPostPaintInventoryFlush = null
        const tasks = [...postPaintInventoryTasks]
        postPaintInventoryTasks.clear()
        for (const pendingTask of tasks) pendingTask()
      }, 0)
    })
    cancelPostPaintInventoryFlush = () => {
      scheduler.cancelAnimationFrame(frame)
      if (timer !== null) scheduler.clearTimeout(timer)
    }
  }
  return () => {
    postPaintInventoryTasks.delete(task)
    if (postPaintInventoryTasks.size > 0 || !cancelPostPaintInventoryFlush) return
    cancelPostPaintInventoryFlush()
    cancelPostPaintInventoryFlush = null
  }
}

export type CodevalancheDesktopRuntimeInventoryReadResult =
  Awaited<ReturnType<typeof fetchCodevalancheDesktopRuntimeInventory>>

/**
 * Keeps Studio's presentation inventory current WITHOUT a timer (lane C8).
 *
 * The Studio used to arm `setInterval(…, 60 s)` here and ask `?fresh=1` on
 * every tick, hidden or idle, and throw the answer away. Each tick made the
 * sidecar run every CLI's version probe, `claude auth status` and three
 * registry reads: ~1.9 s of CPU and ~20 processes a minute on the owner's
 * machine while nobody was using the app (`sidecar.log`, 0.2.7811).
 *
 * The inventory now changes on screen when something can have changed it:
 *  - a WAKE (the window shown, focused, restored, back online — the coalesced
 *    `subscribeToCodevalancheWake`), at most once per `minIntervalMs`, as an
 *    ordinary read: the server re-serves its observation while the files it
 *    was derived from are unchanged and observes again the moment they are not
 *    (a CLI updated in a terminal, a sign-in elsewhere);
 *  - a CHANGE this window made (a sign-in, a key saved: the provider-runtime
 *    event), as an explicit re-check;
 *  - `refresh()`, the explicit re-check a caller asks for.
 * Nothing runs while the window is hidden or nobody looks at it. Reads are
 * coalesced; this never grants dispatch authority.
 */
export function startCodevalancheDesktopRuntimeInventoryWakeRefresh(input: {
  /** The coalesced wake signal (`subscribeToCodevalancheWake`). */
  readonly subscribeWake: (listener: (info: { readonly signal: AbortSignal }) => unknown) => () => void
  /** Something this window changed that the inventory describes. */
  readonly subscribeChanges?: (listener: (change?: Event) => void) => () => void
  /** Receives the answer of every read a wake or a change starts. */
  readonly onInventory: (result: CodevalancheDesktopRuntimeInventoryReadResult) => void
  readonly fetchImpl?: CodevalancheDesktopRuntimeInventoryFetch
  readonly minIntervalMs?: number
  readonly now?: () => number
}): {
  /** An explicit re-check (`?fresh=1`). Its answer is returned, not handed to `onInventory`. */
  readonly refresh: () => Promise<CodevalancheDesktopRuntimeInventoryReadResult>
  /**
   * A read made elsewhere (the Studio's warm-up) counts toward the wake
   * interval; given its answer, an identical later answer is not re-delivered.
   */
  readonly noteRead: (inventory?: Pick<CodevalancheDesktopRuntimeInventory, "observedAt"> | null) => void
  readonly stop: () => void
} {
  const minIntervalMs = Math.min(
    CODEVALANCHE_DESKTOP_RUNTIME_INVENTORY_WAKE_MIN_INTERVAL_CEILING_MS,
    Math.max(
      CODEVALANCHE_DESKTOP_RUNTIME_INVENTORY_WAKE_MIN_INTERVAL_FLOOR_MS,
      input.minIntervalMs ?? CODEVALANCHE_DESKTOP_RUNTIME_INVENTORY_WAKE_MIN_INTERVAL_MS,
    ),
  )
  const now = input.now ?? Date.now
  let lastReadAtMs = Number.NEGATIVE_INFINITY
  let stopped = false
  let ordinaryInFlight: Promise<CodevalancheDesktopRuntimeInventoryReadResult> | null = null
  let freshInFlight: Promise<CodevalancheDesktopRuntimeInventoryReadResult> | null = null

  const read = (fresh: boolean, signal?: AbortSignal, change?: Event) => {
    const current = fresh ? freshInFlight : ordinaryInFlight
    if (current) return current
    lastReadAtMs = now()
    // #148: a wake that lands while another reader's request for the same
    // answer is in flight waits for that one instead of asking a second time.
    // Its own signal still ends ITS wait (the wake's slot), not the other read.
    const shared = signal ? joinCodevalancheDesktopRuntimeInventoryReadInFlight(fresh, input.fetchImpl, signal) : null
    const operation = (shared ?? fetchCodevalancheDesktopRuntimeInventory({
      ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
      refresh: fresh,
      change,
      ...(signal ? { signal } : {}),
    })).finally(() => {
      if (fresh && freshInFlight === operation) freshInFlight = null
      if (!fresh && ordinaryInFlight === operation) ordinaryInFlight = null
    })
    if (fresh) freshInFlight = operation
    else ordinaryInFlight = operation
    return operation
  }
  // One delivery per read, however many triggers joined it — and none for an
  // answer the caller already holds: the server re-serves an unchanged
  // observation (same `observedAt`), and handing it over again would re-render
  // the whole Studio for nothing. A failed read keeps what is on screen.
  let lastObservedAt: string | null = null
  const delivering = new WeakMap<Promise<CodevalancheDesktopRuntimeInventoryReadResult>, Promise<void>>()
  const deliver = (operation: Promise<CodevalancheDesktopRuntimeInventoryReadResult>) => {
    const existing = delivering.get(operation)
    if (existing) return existing
    const delivery = operation.then((result) => {
      if (stopped || !result.ok || !result.inventory) return
      if (lastObservedAt !== null && result.inventory.observedAt <= lastObservedAt) return
      lastObservedAt = result.inventory.observedAt
      input.onInventory(result)
    })
    delivering.set(operation, delivery)
    return delivery
  }

  const unsubscribeWake = input.subscribeWake(({ signal }) => {
    if (stopped || now() - lastReadAtMs < minIntervalMs) return undefined
    // Returned so the wake's admission slot is held until the read lands.
    return deliver(read(false, signal))
  })
  const unsubscribeChanges = input.subscribeChanges?.((change) => {
    if (stopped) return
    void deliver(read(true, undefined, change))
  }) ?? null

  return {
    refresh: () => read(true).then((result) => {
      // The caller shows this answer itself; a later identical one is not news.
      if (result.ok && result.inventory) lastObservedAt = result.inventory.observedAt
      return result
    }),
    noteRead: (inventory) => {
      lastReadAtMs = now()
      if (inventory) lastObservedAt = inventory.observedAt
    },
    stop: () => {
      if (stopped) return
      stopped = true
      unsubscribeWake()
      unsubscribeChanges?.()
    },
  }
}

/** After this limit a new caller retries instead of joining a stalled read. */
const CODEVALANCHE_DESKTOP_RUNTIME_INVENTORY_SHARED_READ_STALL_MS = 30_000
const readRuntimeInventoryRoute = codevalancheRouteFetchWithin(CODEVALANCHE_DESKTOP_RUNTIME_INVENTORY_SHARED_READ_STALL_MS)
const runtimeInventoryReadsInFlight = new Map<boolean, {
  readonly change?: Event
  readonly operation: ReturnType<typeof requestCodevalancheDesktopRuntimeInventory>
  readonly fetchImpl: CodevalancheDesktopRuntimeInventoryFetch | undefined
  readonly startedAtMs: number
}>()

/**
 * Reads that overlap share one request. Studio's warm-up, the Settings dialog,
 * the sidebar notice and the providers panel each read the inventory on their
 * own schedule, and in different tasks that was four identical GETs in a burst
 * (twice). One slot per refresh flag: a `?fresh=1` read is the expensive
 * re-check and must reach the server, so it joins only another fresh read. The
 * slot is released when the read settles, whatever it returned, so a failure
 * is never replayed to a later call. A read with its own abort signal, or
 * through another fetch, is not shared: one caller's cancel must not fail the
 * read of the others.
 */
export function fetchCodevalancheDesktopRuntimeInventory(
  input: Parameters<typeof requestCodevalancheDesktopRuntimeInventory>[0],
): ReturnType<typeof requestCodevalancheDesktopRuntimeInventory> {
  if (input.signal) return requestCodevalancheDesktopRuntimeInventory(input)
  const shared = runtimeInventoryReadsInFlight.get(input.refresh)
  if (shared && shared.fetchImpl === input.fetchImpl
    && Date.now() - shared.startedAtMs < CODEVALANCHE_DESKTOP_RUNTIME_INVENTORY_SHARED_READ_STALL_MS) return shared.operation
  const operation: ReturnType<typeof requestCodevalancheDesktopRuntimeInventory> = requestCodevalancheDesktopRuntimeInventory(input).finally(() => {
    if (runtimeInventoryReadsInFlight.get(input.refresh)?.operation === operation) runtimeInventoryReadsInFlight.delete(input.refresh)
  })
  runtimeInventoryReadsInFlight.set(input.refresh, { operation, change: input.change, fetchImpl: input.fetchImpl, startedAtMs: Date.now() })
  return operation
}

/** Only this change's own read can answer usage. An older one may describe another account. */
export function joinRuntimeInventoryChange(change: Event, signal: AbortSignal) {
  if (runtimeInventoryReadsInFlight.get(true)?.change !== change) return null
  return joinCodevalancheDesktopRuntimeInventoryReadInFlight(true, undefined, signal)
}

/**
 * #148: the shared read of this kind already in flight, awaited only until
 * `signal` aborts. Null when there is none to join (or it is stalled, or was
 * made through another fetch), so the caller makes its own read as before. The
 * shared read is never cancelled from here: it belongs to the caller that made it.
 */
function joinCodevalancheDesktopRuntimeInventoryReadInFlight(
  refresh: boolean,
  fetchImpl: CodevalancheDesktopRuntimeInventoryFetch | undefined,
  signal: AbortSignal,
): ReturnType<typeof requestCodevalancheDesktopRuntimeInventory> | null {
  const shared = runtimeInventoryReadsInFlight.get(refresh)
  if (!shared || shared.fetchImpl !== fetchImpl || signal.aborted
    || Date.now() - shared.startedAtMs >= CODEVALANCHE_DESKTOP_RUNTIME_INVENTORY_SHARED_READ_STALL_MS) return null
  return new Promise((resolve) => {
    const onAbort = () => resolve({ ok: false, inventory: null, error: "runtime_inventory_read_aborted" })
    signal.addEventListener("abort", onAbort, { once: true })
    void shared.operation.then((result) => {
      signal.removeEventListener("abort", onAbort)
      resolve(result)
    })
  })
}

async function requestCodevalancheDesktopRuntimeInventory(input: {
  readonly change?: Event
  readonly fetchImpl?: CodevalancheDesktopRuntimeInventoryFetch
  readonly refresh: boolean
  readonly signal?: AbortSignal
}): Promise<{
  readonly ok: boolean
  readonly inventory: CodevalancheDesktopRuntimeInventory | null
  readonly error: string | null
  readonly kind?: "refused" | "unavailable" | "invalid"
}> {
  try {
    const path = input.refresh
      ? `${CODEVALANCHE_DESKTOP_RUNTIME_INVENTORY_PATH}?fresh=1`
      : CODEVALANCHE_DESKTOP_RUNTIME_INVENTORY_PATH
    const init = { method: "GET", cache: "no-store" as const, ...(input.signal ? { signal: input.signal } : {}) }
    const fetchImpl = input.fetchImpl ?? readRuntimeInventoryRoute
    const response = await fetchImpl(path, init)
    const body: unknown = await response.json().catch(() => undefined)
    if (!response.ok) {
      const refusal = inventoryFailure.safeParse(body).data
      const kind = response.status === 405 ? "unavailable" : refusal ? "refused" : "invalid"
      // Older hosts may omit ok. Preserve the message without accepting an untyped reply.
      const legacyError = isRecord(body) && !Object.hasOwn(body, "ok") && typeof body.error === "string" ? body.error : undefined
      return { ok: false, inventory: null, kind, error: refusal?.error ?? legacyError ?? "runtime_inventory_unavailable" }
    }
    const payload = inventoryReply.safeParse(body).data
    const inventory = payload && (response.status === undefined || response.status === inventoryStatus)
      ? readCodevalancheDesktopRuntimeInventory(payload.inventory) : null
    if (inventory) return { ok: true, inventory, error: null }
    return { ok: false, inventory: null, kind: "invalid", error: "runtime_inventory_unavailable" }
  } catch (error) {
    return {
      ok: false,
      inventory: null,
      kind: "unavailable",
      error: error instanceof Error ? error.message : "runtime_inventory_unavailable",
    }
  }
}

export function readCodevalancheDesktopRuntimeInventory(value: unknown): CodevalancheDesktopRuntimeInventory | null {
  if (!isRecord(value)
    || (value.schema !== "creator.desktop.runtime-inventory@1"
      && value.schema !== "codevalanche.desktop.runtime-inventory@1"
      && value.schema !== "codevalanche.desktop.runtime-inventory@2")
    || typeof value.observedAt !== "string"
    || !Number.isFinite(Date.parse(value.observedAt))
    || !isRecord(value.freshness)
    || !isRecord(value.settings)
    || !Array.isArray(value.providers)) return null
  const legacy = value.schema === "creator.desktop.runtime-inventory@1"
    || value.schema === "codevalanche.desktop.runtime-inventory@1"
  const providers: CodevalancheDesktopRuntimeInventory["providers"][number][] = []
  for (const provider of value.providers) {
    if (!isRecord(provider) || typeof provider.providerId !== "string" || typeof provider.label !== "string") return null
    if (provider.cli === null) {
      providers.push(provider as CodevalancheDesktopRuntimeInventory["providers"][number])
      continue
    }
    if (!isRecord(provider.cli) || typeof provider.cli.cliId !== "string") return null
    // A tool this Studio does not know yet stays out of the list. The known ones are still shown.
    if (!(CODEVALANCHE_DESKTOP_CLI_IDS as readonly unknown[]).includes(provider.cli.cliId)) continue
    const executablePath = typeof provider.cli.executablePath === "string" ? provider.cli.executablePath : null
    const detectedVersion = typeof provider.cli.detectedVersion === "string" ? provider.cli.detectedVersion : null
    const updateRoute = legacy
      ? buildCodevalancheDesktopCliUnavailableUpdateRoute({
        cliId: provider.cli.cliId as CodevalancheDesktopCliId,
        executablePath,
        detectedVersion,
        reason: "legacy_unverified",
        detail: "Legacy runtime inventory did not carry canonical update ownership evidence.",
      })
      : verifyCodevalancheDesktopCliUpdateRouteDerivation(provider.cli.updateRoute)
        ? provider.cli.updateRoute
        : null
    if (!updateRoute) return null
    providers.push({
      ...provider,
      cli: {
        ...provider.cli,
        executablePath,
        detectedVersion,
        qualifiedTarget: typeof provider.cli.qualifiedTarget === "string" ? provider.cli.qualifiedTarget : null,
        installableNewer: !legacy && provider.cli.installableNewer === true,
        ...(provider.cli.recommendation!==undefined?{recommendation:readCodevalancheDesktopCliRecommendation(provider.cli.recommendation)}:{}),
        ...(provider.cli.runtimeSource==="bundled"||provider.cli.runtimeSource==="active-pack"?{runtimeSource:provider.cli.runtimeSource}:{}),
        ...(provider.cli.runtimeFallbackReason==="runtime_pack_verification_failed"?{runtimeFallbackReason:provider.cli.runtimeFallbackReason}:{}),
        updateRoute,
        updateRunnable: legacy ? false : updateRoute.kind !== "unavailable",
      },
    } as CodevalancheDesktopRuntimeInventory["providers"][number])
  }
  return {
    ...value,
    schema: "codevalanche.desktop.runtime-inventory@2",
    providers,
  } as unknown as CodevalancheDesktopRuntimeInventory
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}
