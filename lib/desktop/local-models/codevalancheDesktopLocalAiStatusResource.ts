/**
 * ONE Local AI status resource — Lot 4 / 4D.2 and 4D.3.
 *
 * WHAT IT REPLACES. `CodevalancheDesktopSettingsLocalAiSection.tsx` armed two
 * overlapping `setInterval(…, 5_000)` — one keyed on the local `jobs` state, one
 * on `runtime?.status` — re-created the first on every job update, and called the
 * status endpoint with no in-flight guard at all. A machine with a download
 * running and an engine starting therefore had two pollers hitting the same
 * endpoint, each free to overlap itself, and every visited section kept its
 * timers for the rest of the dialog's life.
 *
 * THE THREE RULES IT ENFORCES.
 *
 * 1. At most ONE status request in flight. Overlapping callers join the request
 *    that is already running rather than starting another.
 *
 * 2. A request that FAILS or is CANCELLED releases the slot. This is the reason
 *    the guard is a promise slot cleared in a `finally` and not a boolean set on
 *    success: a boolean left true by an aborted read leaves the panel
 *    permanently stale, with no request in flight and no error on screen — the
 *    exact shape of the "stuck on loading" report this whole area came from.
 *
 * 3. A native Local AI announcement re-reads the status. A dedicated transfer
 *    change confirms coverage on this connection, so only a slower safety read
 *    is needed for fields the notification does not cover, such as ETA.
 *
 * WHY THE JOB IS NOT THE TAB'S (4D.3). Observation continues while a job is queued
 * or running even with no subscriber and no visible section, and the completion
 * announcement is emitted from here, once per job id. A download does not belong
 * to whichever tab happened to start it: hiding Local AI must not abandon it, and
 * returning to Local AI must not re-announce a job that already finished. What
 * visibility DOES gate is the merely-informational watch — a runtime the user is
 * looking at — which stops the moment they look away: another section, OR the
 * window hidden or minimized (D3, 12 Oct 2026: before, a Local AI section left
 * open behind a minimized window kept asking every 5 s for as long as the
 * runtime said "busy"). Coming back to a visible window reads once.
 *
 * STOP CONDITIONS AND IDLE COST. No job and nobody looking: no timer and no
 * request. A queued/running job is tracked until it settles, even while
 * hidden. An optimistic job uses the fallback timer until the server confirms it.
 *
 * NOT AN AUTHORITY. This is presentation state for a panel. It starts no engine,
 * installs nothing and decides no permission.
 */

import { scheduleQuietStateRead, subscribeToKnownStateSource } from "../notifications/observeStateWithQuietFallback.ts"
import type { StateSource } from "../notifications/stateNotificationClient.ts"

type CodevalancheDesktopLocalAiStatusJob = {
  readonly id: string
  readonly modelId?: string
  readonly status: string
  readonly updatedAt?: string
}

export type CodevalancheDesktopLocalAiStatusPayload = {
  readonly ok?: boolean
  readonly jobs?: readonly CodevalancheDesktopLocalAiStatusJob[]
  readonly runtime?: { readonly status?: string } | null
  readonly availabilityPending?: boolean
  readonly [field: string]: unknown
}

type CodevalancheDesktopLocalAiStatusOutcome =
  | { readonly ok: true; readonly payload: CodevalancheDesktopLocalAiStatusPayload; readonly error: null }
  | { readonly ok: false; readonly payload: null; readonly error: string }

export type CodevalancheDesktopLocalAiStatusResourceOptions = {
  readonly fetchStatus: () => Promise<CodevalancheDesktopLocalAiStatusPayload>
  readonly subscribeToChanges?: (
    refresh: (sources?: ReadonlySet<StateSource>) => void,
    availability: (ready: boolean) => void,
  ) => () => void
  readonly scheduleFallback?: typeof scheduleQuietStateRead
  readonly pollIntervalMs?: number
  /** Called once per job that reaches a finished state. */
  readonly announceCompletedJob?: (job: CodevalancheDesktopLocalAiStatusJob) => void
  /** The window's visibility (default: `document`); null means "always visible". */
  readonly visibility?: CodevalancheDesktopLocalAiStatusVisibility | null
}

/** The page's own answer to "is anyone looking?" (a `Document` fits). */
type CodevalancheDesktopLocalAiStatusVisibility = {
  readonly visibilityState: string
  addEventListener(type: "visibilitychange", listener: () => void): void
  removeEventListener(type: "visibilitychange", listener: () => void): void
}

export type CodevalancheDesktopLocalAiStatusResource = {
  /** Receives every settled payload. Returns the unsubscribe. */
  subscribe(listener: (outcome: CodevalancheDesktopLocalAiStatusOutcome) => void): () => void
  refresh(): Promise<CodevalancheDesktopLocalAiStatusOutcome>
  /** Whether the section is the visible one. Gates informational watching only. */
  setVisible(visible: boolean): void
  /**
   * A job the panel started optimistically and the server has not acknowledged
   * yet. Without it, the window between the click and the first acknowledging
   * payload has no reason to poll, and a server that never acknowledges would
   * leave the card frozen — which is what the old interval keyed on local `jobs`
   * state happened to cover.
   */
  setPendingJobHint(jobs: readonly CodevalancheDesktopLocalAiStatusJob[]): void
  /** Counters, so "requests and timers do not grow per visit" is measurable. */
  stats(): {
    readonly requestsStarted: number
    readonly requestsJoined: number
    readonly timersArmed: number
    readonly pollsFired: number
    readonly inFlight: boolean
    readonly polling: boolean
  }
  dispose(): void
}

const CODEVALANCHE_DESKTOP_LOCAL_AI_STATUS_POLL_MS = 5_000
const LOCAL_AI_CONNECTED_TRANSFER_SAFETY_READ_MS = 30_000

const ACTIVE_JOB_STATUSES: ReadonlySet<string> = new Set(["queued", "running"])
const FINISHED_JOB_STATUSES: ReadonlySet<string> = new Set(["succeeded"])
/** A runtime in one of these is changing on its own and will settle. */
const SETTLING_RUNTIME_STATUSES: ReadonlySet<string> = new Set(["starting", "stopping", "busy"])

function describeFailure(error: unknown): string {
  if (error instanceof Error) return error.name === "Error" ? error.message : error.name
  return "local_ai_status_failed"
}

export function createCodevalancheDesktopLocalAiStatusResource(
  options: CodevalancheDesktopLocalAiStatusResourceOptions,
): CodevalancheDesktopLocalAiStatusResource {
  const scheduleFallback = options.scheduleFallback ?? scheduleQuietStateRead
  const pollIntervalMs = options.pollIntervalMs ?? CODEVALANCHE_DESKTOP_LOCAL_AI_STATUS_POLL_MS

  const listeners = new Set<(outcome: CodevalancheDesktopLocalAiStatusOutcome) => void>()
  const announcedJobIds = new Set<string>()
  let inFlight: Promise<CodevalancheDesktopLocalAiStatusOutcome> | null = null
  let cancelFallback: (() => void) | null = null
  let armedPollIntervalMs: number | null = null
  let releaseNotifications: (() => void) | null = null
  let notifications: "unavailable" | "ready" | "observed" = "unavailable"
  let lastReadFailed = false
  let refreshQueued = false
  let visible = false
  type PendingJobHint = { job: CodevalancheDesktopLocalAiStatusJob; observed: Set<string> }
  let pendingJobHints = new Map<string, PendingJobHint>()
  let disposed = false
  let lastPayload: CodevalancheDesktopLocalAiStatusPayload | null = null
  let requestsStarted = 0
  let requestsJoined = 0
  let timersArmed = 0
  let pollsFired = 0
  const windowVisibility = options.visibility === undefined
    ? (typeof document === "undefined" ? null : document)
    : options.visibility
  const windowHidden = () => windowVisibility?.visibilityState === "hidden"
  // Hidden: the informational watch stops (no timer, no request). Visible
  // again with the section on screen: one read, which also re-arms the watch
  // from its answer. A tracked job never stopped, so it needs no extra read.
  function onWindowVisibilityChange(): void {
    if (disposed) return
    reconcileObservation()
    if (!windowHidden() && visible) void refresh()
  }
  windowVisibility?.addEventListener("visibilitychange", onWindowVisibilityChange)

  function hasActiveJob(payload: CodevalancheDesktopLocalAiStatusPayload | null): boolean {
    return (payload?.jobs ?? []).some((job) => ACTIVE_JOB_STATUSES.has(job.status))
  }

  function hasSettlingRuntime(payload: CodevalancheDesktopLocalAiStatusPayload | null): boolean {
    const status = payload?.runtime?.status
    return typeof status === "string" && SETTLING_RUNTIME_STATUSES.has(status)
  }

  function jobVersion(job: CodevalancheDesktopLocalAiStatusJob): string {
    return JSON.stringify([job.id, job.status, job.updatedAt ?? null])
  }

  function matchingJobs(job: CodevalancheDesktopLocalAiStatusJob, payload: CodevalancheDesktopLocalAiStatusPayload | null) {
    return (payload?.jobs ?? []).filter((candidate) => job.id.startsWith("optimistic:")
      ? job.modelId !== undefined && candidate.modelId === job.modelId
      : candidate.id === job.id)
  }

  function acknowledgePendingJobs(payload: CodevalancheDesktopLocalAiStatusPayload, atReadStart: ReadonlySet<PendingJobHint>): void {
    for (const [id, hint] of pendingJobHints) {
      const versions = matchingJobs(hint.job, payload).map(jobVersion)
      if (!atReadStart.has(hint)) {
        // This read predates the click. Its old job is evidence of the baseline,
        // never acknowledgment of the new command, even if returned again later.
        for (const version of versions) hint.observed.add(version)
      } else if (versions.some((version) => !hint.observed.has(version))) {
        pendingJobHints.delete(id)
      }
    }
  }

  /**
   * An active job is tracked regardless of who is looking. A settling runtime is
   * informational, so it is only watched while the section is on screen.
   */
  function tracksChangingStatus(): boolean {
    if (disposed) return false
    if (hasActiveJob(lastPayload) || pendingJobHints.size > 0) return true
    return tracksSettlingRuntime()
  }

  function tracksSettlingRuntime(): boolean {
    return visible && !windowHidden() && hasSettlingRuntime(lastPayload)
  }

  function reconcilePollTimer(): void {
    if (!tracksChangingStatus()) {
      clearPollTimer()
      return
    }
    const confirmedTransferFeed = notifications === "observed" && !lastReadFailed
      && pendingJobHints.size === 0 && !tracksSettlingRuntime()
    const intervalMs = confirmedTransferFeed
      ? Math.max(pollIntervalMs, LOCAL_AI_CONNECTED_TRANSFER_SAFETY_READ_MS)
      : pollIntervalMs
    if (armedPollIntervalMs === intervalMs) return
    clearPollTimer()
    timersArmed += 1
    cancelFallback = scheduleFallback(() => {
      cancelFallback = null
      armedPollIntervalMs = null
      // The current read will re-arm observation when it settles.
      if (inFlight) return
      pollsFired += 1
      void refresh()
    }, intervalMs)
    armedPollIntervalMs = intervalMs
  }

  function clearPollTimer() {
    cancelFallback?.()
    cancelFallback = null
    armedPollIntervalMs = null
  }

  function shouldObserve() {
    return !disposed && (tracksChangingStatus() || (visible && !windowHidden()))
  }

  function refreshOnAnnouncement(sources?: ReadonlySet<StateSource>) {
    if (!shouldObserve()) return
    // Ready and process-wide invalidations also wake this reader. Only a
    // dedicated change proves the native Local AI producer is publishing.
    if (notifications !== "unavailable" && sources?.size === 1 && sources.has("local-ai")) notifications = "observed"
    clearPollTimer()
    if (inFlight) refreshQueued = true
    else void refresh()
  }

  function updateNotificationAvailability(ready: boolean) {
    notifications = ready ? "ready" : "unavailable"
    reconcilePollTimer()
  }

  function reconcileObservation() {
    if (shouldObserve()) {
      releaseNotifications ??= options.subscribeToChanges?.(refreshOnAnnouncement, updateNotificationAvailability) ?? null
    } else {
      releaseNotifications?.()
      releaseNotifications = null
      notifications = "unavailable"
    }
    reconcilePollTimer()
  }

  function announceFinishedJobs(payload: CodevalancheDesktopLocalAiStatusPayload): void {
    for (const job of payload.jobs ?? []) {
      if (!FINISHED_JOB_STATUSES.has(job.status)) continue
      if (announcedJobIds.has(job.id)) continue
      announcedJobIds.add(job.id)
      options.announceCompletedJob?.(job)
    }
  }

  function publish(outcome: CodevalancheDesktopLocalAiStatusOutcome): void {
    for (const listener of [...listeners]) {
      try {
        listener(outcome)
      } catch {
        // One listener's render failure is not the resource's failure, and must
        // not stop the next listener from being told.
      }
    }
  }

  function refresh(): Promise<CodevalancheDesktopLocalAiStatusOutcome> {
    if (disposed) {
      return Promise.resolve({ ok: false, payload: null, error: "local_ai_status_disposed" })
    }
    if (inFlight) {
      requestsJoined += 1
      return inFlight
    }
    requestsStarted += 1
    const pendingAtReadStart = new Set(pendingJobHints.values())
    const operation = options.fetchStatus()
      .then((payload): CodevalancheDesktopLocalAiStatusOutcome => {
        if (!disposed && payload.ok !== false) {
          acknowledgePendingJobs(payload, pendingAtReadStart)
          lastPayload = payload
          announceFinishedJobs(payload)
        }
        return { ok: true, payload, error: null }
      })
      .catch((error): CodevalancheDesktopLocalAiStatusOutcome => ({
        ok: false,
        payload: null,
        // A failed read does NOT discard the last known payload: the panel keeps
        // showing what it knows, with an error beside it.
        error: describeFailure(error),
      }))
      .finally(() => {
        // Released on BOTH paths. A slot held by an aborted read is a panel that
        // never revalidates again.
        if (inFlight === operation) inFlight = null
      })
      .then((outcome) => {
        if (disposed) return outcome
        lastReadFailed = !outcome.ok || outcome.payload.ok === false
        // The request that was already in flight may predate the announcement.
        if (refreshQueued) {
          refreshQueued = false
          if (shouldObserve()) void refresh()
        }
        reconcileObservation()
        publish(outcome)
        return outcome
      })
    inFlight = operation
    return operation
  }

  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    refresh,
    setVisible(next) {
      if (visible === next) return
      visible = next
      reconcileObservation()
    },
    setPendingJobHint(jobs) {
      const next = new Map<string, PendingJobHint>()
      for (const job of jobs) {
        if (!ACTIVE_JOB_STATUSES.has(job.status)) continue
        const known = matchingJobs(job, lastPayload)
        // Server-backed active cards need no optimistic hint: the payload itself
        // keeps polling and will release the timer when the job finishes.
        if (known.some((candidate) => jobVersion(candidate) === jobVersion(job))) continue
        next.set(job.id, pendingJobHints.get(job.id) ?? {
          job: { ...job }, observed: new Set(known.map(jobVersion)),
        })
      }
      pendingJobHints = next
      reconcileObservation()
    },
    stats: () => ({
      requestsStarted,
      requestsJoined,
      timersArmed,
      pollsFired,
      inFlight: inFlight !== null,
      polling: cancelFallback !== null,
    }),
    dispose() {
      disposed = true
      listeners.clear()
      windowVisibility?.removeEventListener("visibilitychange", onWindowVisibilityChange)
      reconcileObservation()
    },
  }
}

/**
 * The process-wide resource the Settings section binds to.
 *
 * Module state on purpose: "one resource" is the requirement, and a resource
 * created per mount would put the request and timer growth straight back. The
 * job tracking and the completion announcement therefore outlive any particular
 * mount of the section, which is exactly 4D.3.
 */
let sharedResource: CodevalancheDesktopLocalAiStatusResource | null = null

export function resolveCodevalancheDesktopLocalAiStatusResource(
  options: CodevalancheDesktopLocalAiStatusResourceOptions,
): CodevalancheDesktopLocalAiStatusResource {
  if (!sharedResource) {
    sharedResource = createCodevalancheDesktopLocalAiStatusResource({
      subscribeToChanges: (refresh, availability) => subscribeToKnownStateSource("local-ai", refresh, undefined, availability),
      ...options,
    })
  }
  return sharedResource
}
