import type { z } from "zod"
import { ConnectorSignInStart, ConnectorSignInState } from "../generated/contracts/connector-sign-in-view.ts"
import type { ConnectorAction } from "../generated/contracts/workspace-routes/plugin-operations.ts"

/** The desktop keeps a connector session for ten minutes and long-polls for
 * 25 s. A fast "pending" must not produce a busy loop, and a stalled bridge
 * may not honour an AbortSignal until after it has already answered. */
const LIFETIME_MS = 600_000
const POLL_TIMEOUT_MS = 30_000
const MAX_POLLS = 128

export type ConnectorReply = {
  ok: boolean
  status?: number
  retryAfter?: string | null
  payload: Record<string, unknown>
}
type Post = (body: ConnectorAction, signal: AbortSignal) => Promise<ConnectorReply>
type Outcome = { state: "connected" | "cancelled" | "expired" | "browserFailed" | "failed"; error?: string }

/** A refusal carries only its error; an answer of another kind says nothing. */
function readState(reply: ConnectorReply): Partial<z.infer<typeof ConnectorSignInState>> {
  return ConnectorSignInState.partial().safeParse(reply.payload).data ?? {}
}

async function bounded<T>(ms: number, caller: AbortSignal | undefined, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  caller?.throwIfAborted()
  const controller = new AbortController()
  const abort = () => controller.abort(caller?.reason)
  caller?.addEventListener("abort", abort, { once: true })
  const timer = setTimeout(() => controller.abort(), ms)
  const stopped = new Promise<never>((_, reject) => {
    controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true })
  })
  try {
    return await Promise.race([run(controller.signal), stopped])
  } finally {
    clearTimeout(timer)
    caller?.removeEventListener("abort", abort)
  }
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", abort, { once: true })
  })
}

function retryDelay(value: string | null | undefined): number {
  if (!value) return 0
  if (/^\d+$/.test(value.trim())) return Number(value) * 1000
  // Date.parse also accepts numbers like "1.5" as old calendar dates.
  // An ambiguous value must not shorten a service's requested pause.
  if (!/\bGMT$/i.test(value.trim())) return Infinity
  const at = Date.parse(value)
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : Infinity
}

export async function connectDesktopService(input: {
  connectorId: string
  post: Post
  open: (url: string) => Promise<boolean>
  onPending: (id: string) => void
  signal?: AbortSignal
}): Promise<Outcome> {
  const { signal, post } = input
  const elapsedClock = () => globalThis.performance?.now() ?? Date.now()
  let end = Date.now() + LIFETIME_MS
  let steadyEnd = elapsedClock() + LIFETIME_MS
  const remaining = () => Math.min(end - Date.now(), steadyEnd - elapsedClock())
  let cancelId: string | undefined
  try {
    // Registration and cancellation have effects. Neither is ever replayed.
    const start = await bounded(60_000, signal, s => post({ action: "connect", connectorId: input.connectorId }, s))
    const { pendingId, authorizationUrl, expiresAt } = ConnectorSignInStart.partial().safeParse(start.payload).data ?? {}
    if (!start.ok || !pendingId) return { state: "failed", error: readState(start).error ?? undefined }
    cancelId = pendingId
    const expiry = expiresAt ? Date.parse(expiresAt) : NaN
    if (Number.isFinite(expiry)) {
      end = Math.min(end, expiry)
      steadyEnd = Math.min(steadyEnd, elapsedClock() + (end - Date.now()))
    }
    if (remaining() <= 0) return { state: "expired" }
    signal?.throwIfAborted()
    input.onPending(pendingId)
    if (!authorizationUrl ||
      !await bounded(Math.min(remaining(), 30_000), signal, () => input.open(authorizationUrl))) {
      return { state: "browserFailed" }
    }

    let failures = 0
    let fastPolls = 0
    for (let n = 0; n < MAX_POLLS && remaining() > 0; n++) {
      const before = Date.now()
      let reply: ConnectorReply | undefined
      try {
        reply = await bounded(Math.min(remaining(), POLL_TIMEOUT_MS), signal, s => post({ action: "wait", pendingId }, s))
      } catch {
        signal?.throwIfAborted()
      }
      signal?.throwIfAborted()
      if (remaining() <= 0) return { state: "expired" }
      let delay: number
      if (!reply?.ok) {
        if (reply && ![408, 429, 500, 502, 503, 504].includes(reply.status ?? 0)) return { state: "failed" }
        if (++failures >= 3) return { state: "failed" }
        delay = 500 * 2 ** (failures - 1)
      } else {
        const { state, error } = readState(reply)
        if (state !== "pending") {
          if (state === "connected" || state === "unknown" || state === "failed") cancelId = undefined
          if (state === "connected") return { state }
          if (state === "unknown" || error === "timeout") return { state: "expired" }
          if (error === "cancelled") return { state: "cancelled" }
          return { state: "failed", error: error ?? undefined }
        }
        failures = 0
        // Normal long polls can be renewed immediately.
        fastPolls = Date.now() - before < 1000 ? Math.min(fastPolls + 1, 5) : 0
        delay = fastPolls * 1000
      }
      delay = Math.max(delay, retryDelay(reply?.retryAfter))
      if (delay >= remaining()) return { state: "expired" }
      if (delay > 0) await pause(delay, signal)
    }
    return { state: "expired" }
  } catch {
    return { state: signal?.aborted ? "cancelled" : remaining() <= 0 ? "expired" : "failed" }
  } finally {
    const pendingId = cancelId
    if (pendingId) {
      void bounded(5000, undefined, s => post({ action: "cancel", pendingId }, s)).catch(() => undefined)
    }
  }
}
