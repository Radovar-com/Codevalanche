import type { PreviewDisplay } from "../../../lib/generated/contracts/computer-preview.ts"
/**
 * WHAT THE COMPUTER USE PiP ASKS FOR, AND WHEN (lot E, E2 — the Studio's 5 s
 * poll law).
 *
 * The PiP window shows the screenshot the agent took most recently. It asked
 * the sidecar for it — a full base64 image each time — every 0.9 s through a
 * `setTimeout` chain, for as long as the window existed: hidden or not, and on
 * after the session had ended. RETIRED HERE. Now it asks:
 *  - at most once every 5 s while the session is active. A fallback: the
 *    agent's screenshots are not pushed to this window (lot F brings a
 *    long-poll, "wait for a newer screenshot");
 *  - never while the window is hidden;
 *  - never again once the sidecar says the session is no longer active;
 *  - once at once when the window comes back (shown, focused, restored, back
 *    online), through the Studio's coalesced wake signal. PiP is opened by
 *    the person. Reading never moves focus, but the native `show` still
 *    focuses an already-open PiP (computer_use.rs, `window.set_focus()`):
 *    "Show/update without taking focus" (UX03) is NOT implemented yet.
 */
import { isRecord } from "../../../lib/isRecord.ts"
import { codevalancheRouteFetch } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { subscribeToCodevalancheWake } from "../../../lib/ui/codevalancheWakeSignal.ts"
import {
  COMPUTER_USE_PREVIEW_NO_SESSION, compareComputerUseCursor, isComputerUseTerminalProjection, readComputerUseAuthorityUiSnapshot,
  type ComputerUseAuthorityUiSnapshot,
} from "../../../lib/desktop/computerUseProjection.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

export const COMPUTER_USE_PIP_FALLBACK_POLL_MS = 5_000

export type ComputerUsePipPreview = Readonly<{
  sessionId?: string
  sessionTitle: string
  observationId: string
  imageUrl: string
  capturedAtMs?: number
  targetId?: string
}>

/**
 * What one read found: the session is active (with its latest screenshot), the
 * sidecar says it is no longer active, or the read itself failed.
 */
type ComputerUsePipReadingValue =
  | { readonly outcome: "active"; readonly preview: ComputerUsePipPreview }
  | { readonly outcome: "ended" }
  | { readonly outcome: "unavailable" }

export type ComputerUsePipReading = ComputerUsePipReadingValue & Readonly<{ authority?: ComputerUseAuthorityUiSnapshot }>

export type ComputerUsePipReadOutcome = ComputerUsePipReading["outcome"]

/** A failed/missing image is not a native Stop receipt. Legacy payloads can never prove terminality. */
export async function readComputerUsePipPreview(input: {
  signal?: AbortSignal
  fetchImpl?: typeof fetch
} = {}): Promise<ComputerUsePipReading> {
  const fetchImpl = input.fetchImpl ?? codevalancheRouteFetch
  try {
    const response = await fetchImpl(codevalancheRoutePath("/api/codevalanche-desktop/computer-use"), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "preview", request: {} }), cache: "no-store",
      ...(input.signal ? { signal: input.signal } : {}),
    })
    const body: unknown = await response.json()
    if (!response.ok || !body || typeof body !== "object") return { outcome: "unavailable" }
    const record = body as Partial<Record<keyof PreviewDisplay<unknown, unknown> | "error", unknown>>
    if (record.ok === false && record.error === COMPUTER_USE_PREVIEW_NO_SESSION && record.session === null) {
      // No live session to preview: only the canonical authority it carries can say ended.
      const authority = readComputerUseAuthorityUiSnapshot(record.authority)
      if (!authority) return { outcome: "unavailable" }
      return { outcome: isComputerUseTerminalProjection(authority, null) ? "ended" : "unavailable", authority }
    }
    if (record.ok === false) return { outcome: "unavailable" }
    const authority = readComputerUseAuthorityUiSnapshot(record.authority)
    if (record.authority !== undefined && !authority) return { outcome: "unavailable" }
    const canonical = authority ? { authority } : {}
    if (isComputerUseTerminalProjection(authority, record.session)) return { outcome: "ended", ...canonical }
    if (authority?.appliedState === "stopped" || !isComputerUsePipPreviewResponse(body)) return { outcome: "unavailable", ...canonical }
    const observation = body.observation
    if (authority && (typeof body.session.id !== "string" || !body.session.id || !body.session.target.id || !observation.id || observation.targetId !== body.session.target.id)) return { outcome: "unavailable", ...canonical }
    const capturedAtMs = typeof observation.capturedAtMs === "number" && Number.isFinite(observation.capturedAtMs) && observation.capturedAtMs >= 0 && observation.capturedAtMs <= 8_640_000_000_000_000
      ? observation.capturedAtMs : undefined
    if (authority && capturedAtMs === undefined) return { outcome: "unavailable", ...canonical }
    return {
      outcome: "active", ...canonical,
      preview: {
        ...(typeof body.session.id === "string" ? { sessionId: body.session.id } : {}),
        sessionTitle: body.session.target.title || "Approved application",
        observationId: observation.id,
        imageUrl: `data:${observation.screenshot.mimeType};base64,${observation.screenshot.dataBase64}`,
        ...(capturedAtMs === undefined ? {} : { capturedAtMs }),
        ...(typeof observation.targetId === "string" ? { targetId: observation.targetId } : {}),
      },
    }
  } catch { return { outcome: "unavailable" } }
}

/** Per-mount read generation plus the W01 authority cursor; no independent policy owner. */
export function createComputerUsePipReader(input: { fetchImpl?: typeof fetch } = {}) {
  let generation = 0
  let disposed = false
  let last: ComputerUsePipReading | null = null
  const pending = new Set<AbortController>()
  function invalidate() {
    generation++
    for (const controller of pending) controller.abort()
    pending.clear()
    // Drop the image, retaining the ordering fence against old or duplicate reads.
    last = last?.authority ? { outcome: "unavailable", authority: last.authority } : null
  }
  return {
    async read(signal?: AbortSignal): Promise<ComputerUsePipReading> {
      if (disposed || signal?.aborted) return { outcome: "unavailable" }
      const requestGeneration = ++generation
      const controller = new AbortController()
      const abort = () => controller.abort()
      signal?.addEventListener("abort", abort, { once: true })
      pending.add(controller)
      try {
        const reading = await readComputerUsePipPreview({ fetchImpl: input.fetchImpl, signal: controller.signal })
        if (disposed || controller.signal.aborted || requestGeneration !== generation) return { outcome: "unavailable" }
        if (last?.authority) {
          if (!reading.authority) return { outcome: "unavailable" }
          // Epoch/seq order only within one runtime instance: a restarted
          // sidecar counts from 0 again and is followed, never "older" forever.
          if (last.authority.instanceId !== null && reading.authority.instanceId === null) return { outcome: "unavailable" }
          if (reading.authority.instanceId === last.authority.instanceId) {
            const order = compareComputerUseCursor(reading.authority, last.authority)
            if (order < 0) return { outcome: "unavailable" }
            if (order === 0) return last
          }
        }
        if (reading.authority) last = reading
        return reading
      } finally {
        pending.delete(controller)
        signal?.removeEventListener("abort", abort)
      }
    },
    invalidate,
    dispose() {
      disposed = true
      invalidate()
    },
  }
}

/** Elapsed last-capture time; deliberately not a claim of live video. */
export function formatComputerUsePipCaptureAge(capturedAtMs: number | undefined, nowMs = Date.now()): string | null {
  if (capturedAtMs === undefined || !Number.isFinite(capturedAtMs) || capturedAtMs < 0 || capturedAtMs > 8_640_000_000_000_000 || !Number.isFinite(nowMs)) return null
  const total = Math.floor(Math.max(0, nowMs - capturedAtMs) / 1_000)
  const seconds = String(total % 60).padStart(2, "0")
  const minutes = String(Math.floor(total / 60) % 60).padStart(2, "0")
  const hours = Math.floor(total / 3_600)
  return hours ? `${String(hours).padStart(2, "0")}:${minutes}:${seconds}` : `${minutes}:${seconds}`
}
/**
 * #199 (13 Oct 2026): WHAT THE PiP'S STOP MAY CLAIM. Computer Use moves the
 * person's mouse and keyboard, so "Stopped" is a safety statement. The button
 * used to say it after any answer at all -- a refusal, a server that did not
 * answer, a network error -- and cleared the screenshot as if control had
 * ended. Now it is "stopped" only when the sidecar answered OK AND reports no
 * live session after the host confirmed the stop (`activeSessionId: null`).
 * Anything else is "failed": the session may still be running.
 */
export type ComputerUsePipStopOutcome = "stopped" | "failed"

export async function requestComputerUsePipStop(input: {
  fetchImpl?: typeof fetch
} = {}): Promise<ComputerUsePipStopOutcome> {
  const fetchImpl = input.fetchImpl ?? codevalancheRouteFetch
  try {
    const response = await fetchImpl(codevalancheRoutePath("/api/codevalanche-desktop/computer-use"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "stop", request: null }),
    })
    if (!response.ok) return "failed"
    const body: unknown = await response.json()
    return isRecord(body) && body.ok === true && body.activeSessionId === null ? "stopped" : "failed"
  } catch {
    return "failed"
  }
}

/**
 * Starts the PiP's reads: one at once (unless hidden or parked), then the
 * 5 s fallback while the session is active, and one at every wake. Returns the
 * disposer. Pure wiring over injectable sources, so it runs in a test without
 * a DOM.
 */
export function startComputerUsePipPolling(input: {
  read: (signal?: AbortSignal) => Promise<ComputerUsePipReadOutcome>
  /** A confirmed Stop parks this window until its next wake. */
  waitForWake?: boolean
  isHidden?: () => boolean
  /** Defaults to the Studio's coalesced wake signal. */
  subscribeWake?: (listener: (signal?: AbortSignal) => unknown) => () => void
  schedule?: (callback: () => void, delayMs: number) => unknown
  cancel?: (handle: unknown) => void
}): () => void {
  const isHidden = input.isHidden
    ?? (() => typeof document !== "undefined" && document.visibilityState === "hidden")
  const subscribeWake = input.subscribeWake
    ?? ((listener: (signal?: AbortSignal) => unknown) => subscribeToCodevalancheWake(({ signal }) => listener(signal)))
  const schedule = input.schedule
    ?? ((callback: () => void, delayMs: number) => globalThis.setTimeout(callback, delayMs))
  const cancel = input.cancel
    ?? ((handle: unknown) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>))
  let stopped = false
  let timer: unknown = null
  let inFlight: Promise<void> | null = null

  const disarm = () => {
    if (timer === null) return
    cancel(timer)
    timer = null
  }
  const arm = () => {
    disarm()
    if (stopped) return
    timer = schedule(() => {
      timer = null
      void readNow()
    }, COMPUTER_USE_PIP_FALLBACK_POLL_MS)
  }
  const readNow = (signal?: AbortSignal): Promise<void> => {
    if (stopped) return Promise.resolve()
    if (inFlight) return inFlight
    disarm()
    // Hidden: nothing is on screen, so nothing is asked. The next wake reads.
    if (isHidden()) return Promise.resolve()
    let current!: Promise<void>
    current = input.read(signal)
      .catch((): ComputerUsePipReadOutcome => "unavailable")
      .then((outcome) => {
        if (stopped) return
        // Ended: nothing to ask for until a wake. Active, or a failed read:
        // the fallback asks again in 5 s.
        if (outcome !== "ended") arm()
      })
      .finally(() => {
        if (inFlight === current) inFlight = null
      })
    inFlight = current
    return current
  }

  // The returned read holds its wake slot until it settles.
  const stopWake = subscribeWake((signal) => readNow(signal))
  if (!input.waitForWake) void readNow()
  return () => {
    stopped = true
    disarm()
    stopWake()
  }
}

function isComputerUsePipPreviewResponse(value: unknown): value is Pick<PreviewDisplay<
  { id?: string; target: { id?: string; title: string | null } },
  {
    id: string
    targetId?: string
    capturedAtMs?: number
    screenshot: { mimeType: "image/png" | "image/jpeg"; dataBase64: string }
  }
>, "session" | "observation"> {
  if (!value || typeof value !== "object") return false
  const candidate = value as Record<string, unknown>
  const session = candidate.session as { target?: { title?: unknown } } | undefined
  const observation = candidate.observation as {
    id?: unknown
    screenshot?: { mimeType?: unknown; dataBase64?: unknown }
  } | undefined
  return Boolean(
    session?.target
    && (session.target.title === null || typeof session.target.title === "string")
    && typeof observation?.id === "string"
    && (observation.screenshot?.mimeType === "image/png" || observation.screenshot?.mimeType === "image/jpeg")
    && typeof observation.screenshot.dataBase64 === "string" && observation.screenshot.dataBase64.length > 0,
  )
}
