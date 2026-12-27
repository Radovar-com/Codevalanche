import { isRecord } from "../../../../lib/isRecord.ts"
import { codevalancheRouteFetch } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { summarizeCodevalancheDesktopBootRequestPath } from "../../../../lib/desktop/codevalancheDesktopBootRequestTiming.ts"

/** Read-only recovery. The owning route/revision supplies the cancellation signal. */
export class StudioReadFailure extends Error {
  readonly status: number
  readonly code: string
  /** The route's shape (ids starred), for the boot receipt; never a URL. */
  readonly route: string
  /** The native refusal's own `reason` (e.g. `state_changed`), when it sent one. */
  readonly detail: string
  /** The project whose own read failed: the window can open without it. */
  workspaceId?: string
  constructor(status: number, reason: string, where: { route?: string; detail?: string; code?: string } = {}) {
    super(reason)
    this.status = status
    this.code = where.code ?? ""
    this.name = "StudioReadFailure"
    this.route = where.route ?? ""
    this.detail = where.detail ?? ""
  }
}

/**
 * The project read when the window opens. Right after a start the backend is
 * still opening its journal and taking the account from its offline snapshot
 * to online for about 25 s, and each read can take 7 s (1.1.72.12, 21 Nov
 * 2026: the first start showed "could not be loaded" until Try again). Keep
 * asking for about 20 s, within one minute, while the screen says it is loading.
 */
export const STUDIO_BOOTSTRAP_RECOVERY = Object.freeze({
  // 26 Nov 2026: the owner's slow starts (24 Nov x3, 26 Nov) all showed the
  // project ~20 s in: five quick refusals in the first ~7 s, then nothing was
  // asked until the 5 s and 8 s waits ran out. The same ~18.5 s window is now
  // asked about once a second after the first three, so the project shows
  // within a second of the backend answering instead of up to 8 s later. A
  // kept answer (codevalancheStudioBootstrapAnswers) is not asked again, so a
  // retry costs only the read that failed.
  delays: Object.freeze([250, 500, 750, ...Array.from({ length: 17 }, () => 1000)]),
  budgetMs: 60_000,
})

/**
 * WHY A START WAITED (26 Nov 2026). The slow starts' log said only that the
 * project read was retried; neither the native ingress nor the renderer named
 * the answer it got. Each bootstrap retry is kept here as
 * `pageMs:status:code[/reason]@route`, bounded, and the `studio.interactive`
 * boot milestone carries it to main.log as `bootRetries`. Codes and route
 * shapes only: ids are starred, no text from a body beyond its error code.
 */
const BOOT_RETRY_TRACE_LIMIT = 24
const BOOT_RETRY_TRACE_MAX_CHARS = 500
const bootRetryTrace: string[] = []

function traceCode(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]/gu, "").slice(0, 40)
}

export function recordStudioBootstrapRetry(error: unknown, atMs: number = globalThis.performance?.now?.() ?? -1): void {
  if (bootRetryTrace.length >= BOOT_RETRY_TRACE_LIMIT) return
  let entry: string
  if (error instanceof StudioReadFailure) {
    entry = `${error.status}:${traceCode(error.message)}${error.detail ? "/" + traceCode(error.detail) : ""}${error.route ? "@" + error.route : ""}`
  } else if (error instanceof Error && error.message === "studio_bootstrap_selection_missing") {
    entry = "missing"
  } else {
    entry = `x:${traceCode(error instanceof Error ? error.name : typeof error)}`
  }
  bootRetryTrace.push(`${Math.round(atMs)}:${entry}`)
}

/** The kept retries, oldest first, cut to what one milestone string admits. */
export function readStudioBootstrapRetryTrace(): string {
  let out = ""
  for (const entry of bootRetryTrace) {
    const next = out ? `${out},${entry}` : entry
    if (next.length > BOOT_RETRY_TRACE_MAX_CHARS) break
    out = next
  }
  return out
}

/** Test seam. */
export function resetStudioBootstrapRetryTrace(): void {
  bootRetryTrace.length = 0
}

export function isTransientStudioReadFailure(error: unknown): boolean {
  return error instanceof StudioReadFailure && [0, 408, 425, 429, 500, 502, 503, 504].includes(error.status)
}

export function isPermanentlyDeletedConversation(status: number, code: unknown): boolean {
  return status === 410 && code === "conversation_permanently_deleted"
}

/** Sign-in refusals, missing routes and confirmed deletions cannot recover on a retry. */
export function isRetryableStudioBootstrapFailure(error: unknown): boolean {
  if (!(error instanceof StudioReadFailure)) return false
  return ![401, 403, 404, 405].includes(error.status) && !isPermanentlyDeletedConversation(error.status, error.code)
}

/** The accepted answer, still to be read by its own reader: only `ok` was checked here. */
export async function readStudioJson(url: string, init: Omit<RequestInit, "method"> & { method?: "GET" },
  fetcher: (url: string, init: RequestInit) => Promise<Response> = codevalancheRouteFetch): Promise<Record<string, unknown>> {
  if (init.method && init.method !== "GET") throw new StudioReadFailure(405, "studio_read_method_refused")
  init.signal?.throwIfAborted()
  let response: Response
  try { response = await fetcher(url, { ...init, method: "GET" }) }
  catch { init.signal?.throwIfAborted(); throw new StudioReadFailure(0, "studio_read_transport_failed", { route: readRoute(url) }) }
  init.signal?.throwIfAborted()
  const answer: unknown = await response.json().catch(() => null)
  const body = isRecord(answer) ? answer : null
  init.signal?.throwIfAborted()
  if (!response.ok || body?.ok !== true) {
    throw new StudioReadFailure(response.status, typeof body?.error === "string" ? body.error : "studio_read_response_invalid", {
      route: readRoute(url),
      detail: typeof body?.reason === "string" ? body.reason : undefined,
      code: typeof body?.code === "string" ? body.code : undefined,
    })
  }
  return body
}

function readRoute(url: string): string {
  try { return summarizeCodevalancheDesktopBootRequestPath(new URL(url, "http://route.invalid").pathname) } catch { return "" }
}

function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => { cleanup(); reject(signal.reason) }
    const cleanup = () => signal.removeEventListener("abort", abort)
    signal.addEventListener("abort", abort, { once: true })
    pending.then(value => { cleanup(); resolve(value) }, error => { cleanup(); reject(error) })
    if (signal.aborted) abort()
  })
}

/** Three read attempts at most, within one finite budget; never a mutation retry. */
export async function recoverStudioRead<T>(read: (signal: AbortSignal) => Promise<T>, input: {
  signal?: AbortSignal
  shouldRetry?: (error: unknown) => boolean
  /** A pending read may settle during the existing backoff. Never wait beyond it. */
  stopBeforeRetry?: (error: unknown) => (() => boolean) | undefined
  onRetry?: (error: unknown) => void
  budgetMs?: number
  delays?: readonly number[]
} = {}): Promise<T> {
  const lifetime = new AbortController()
  const cancel = () => lifetime.abort(input.signal?.reason)
  input.signal?.addEventListener("abort", cancel, { once: true })
  if (input.signal?.aborted) cancel()
  const budget = setTimeout(() => lifetime.abort(new StudioReadFailure(408, "studio_read_deadline")), input.budgetMs ?? 30_000)
  const delays = input.delays ?? [250, 750]
  try {
    for (let attempt = 0; ; attempt++) {
      lifetime.signal.throwIfAborted()
      const current = new AbortController()
      const abort = () => current.abort(lifetime.signal.reason)
      lifetime.signal.addEventListener("abort", abort, { once: true })
      const finish = () => {
        lifetime.signal.removeEventListener("abort", abort)
        current.abort()
      }
      let stop: (() => boolean) | undefined
      let failure: unknown
      try {
        return await abortable(Promise.resolve().then(() => read(current.signal)), current.signal)
      } catch (error) {
        lifetime.signal.throwIfAborted()
        if (attempt >= delays.length || !(input.shouldRetry ?? isTransientStudioReadFailure)(error)) throw error
        failure = error
        stop = input.stopBeforeRetry?.(error)
      } finally {
        if (!stop) finish()
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        input.onRetry?.(failure)
        await abortable(new Promise<void>(resolve => { timer = setTimeout(resolve, delays[attempt]) }), lifetime.signal)
        lifetime.signal.throwIfAborted()
        if (stop?.()) throw failure
      } finally {
        clearTimeout(timer)
        if (stop) finish()
      }
    }
  } finally {
    clearTimeout(budget)
    input.signal?.removeEventListener("abort", cancel)
    lifetime.abort()
  }
}
