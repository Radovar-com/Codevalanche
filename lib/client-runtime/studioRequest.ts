/**
 * The one way the renderer asks the local Codevalanche server for something.
 *
 * Up to 1.1.36 the UI made ~240 raw `fetch(` calls in ~130 files and fewer
 * than half had a time limit, so one hung route could leave a spinner up
 * forever. `studioRequest` gives every call the same three things:
 *
 *  - a time limit (15 s unless the caller says otherwise), combined with the
 *    caller's own cancel signal;
 *  - an answer that never throws: success, or one of five failure kinds a
 *    screen can explain in plain words (`timeout`, `aborted`, `network`,
 *    `http`, `invalid_json`);
 *  - the parsed JSON body on success AND on an HTTP error, so callers can read
 *    the server's own refusal code without a second parse.
 *
 * It owns transport only: no retries, no caching, no interpretation of bodies.
 */

export const STUDIO_REQUEST_TIMEOUT_MS = 15_000

// Probe T03: the same rule as `isCodevalancheRouteRead` in codevalancheRouteRequest.ts, kept here
// without an import (this module is loaded on its own by mounted suites).
function isCodevalancheRouteRead(method: string | undefined): boolean {
  const verb = (method ?? "GET").toUpperCase()
  return verb === "GET" || verb === "HEAD"
}

type StudioRequestFailure = "timeout" | "aborted" | "network" | "http" | "invalid_json"

export type StudioRequestResult<T = unknown> =
  | { readonly ok: true; readonly status: number; readonly body: T; readonly response: Response }
  | {
    readonly ok: false
    readonly failure: StudioRequestFailure
    /** The HTTP status when the server answered; `null` when it never did. */
    readonly status: number | null
    /** The parsed JSON body of an HTTP error, else `null`. */
    readonly body: unknown
    readonly response: Response | null
  }

export type StudioRequestFetch = (input: string, init?: RequestInit) => Promise<Response>

export type StudioRequestInit = {
  readonly method?: string
  readonly headers?: Record<string, string>
  /** Sent as JSON with `content-type: application/json`. */
  readonly json?: unknown
  /** A raw body; ignored when `json` is given. */
  readonly body?: BodyInit
  readonly cache?: RequestCache
  readonly credentials?: RequestCredentials
  readonly keepalive?: boolean
  /** Fetch priority. A read that names none is `low` (probe T03: reads wait behind a Send). */
  readonly priority?: RequestPriority
  /** The caller's own cancel signal; the time limit is added to it. */
  readonly signal?: AbortSignal
  /** Milliseconds; `null` means no limit (only for long-lived streams). */
  readonly timeoutMs?: number | null
  /** `"json"` (default) parses the body; `"none"` leaves it to the caller. */
  readonly parse?: "json" | "none"
  readonly fetchImpl?: StudioRequestFetch
}

/**
 * An abort signal that fires after `timeoutMs`, or when `signal` fires,
 * whichever comes first. `undefined` when neither applies or the platform has
 * no AbortSignal (old test environments).
 */
export function studioRequestSignal(timeoutMs: number | null | undefined, signal?: AbortSignal): AbortSignal | undefined {
  if (typeof AbortSignal === "undefined") return signal
  const timeout = timeoutMs === null || timeoutMs === undefined ? undefined : timeoutSignal(timeoutMs)
  if (!timeout) return signal
  if (!signal) return timeout
  if (typeof AbortSignal.any === "function") return AbortSignal.any([signal, timeout])
  const controller = new AbortController()
  const abort = (source: AbortSignal) => () => controller.abort(source.reason)
  if (signal.aborted) controller.abort(signal.reason)
  else {
    signal.addEventListener("abort", abort(signal), { once: true })
    timeout.addEventListener("abort", abort(timeout), { once: true })
  }
  return controller.signal
}

/**
 * Plain `fetch` with the same time limit (combined with the caller's own
 * signal), for the readers that hand a fetch function to a parser of their
 * own (the run-steps and subagent stores). The answer and its failures are
 * fetch's: a fired limit rejects with a `TimeoutError`.
 */
export function studioFetch(input: string, init: RequestInit = {}, timeoutMs: number | null = STUDIO_REQUEST_TIMEOUT_MS): Promise<Response> {
  const signal = studioRequestSignal(timeoutMs, init.signal ?? undefined)
  if (init.priority === undefined && isCodevalancheRouteRead(init.method)) init = { ...init, priority: "low" }
  return fetch(input, signal ? { ...init, signal } : init)
}

function timeoutSignal(ms: number): AbortSignal {
  if (typeof AbortSignal.timeout === "function") return AbortSignal.timeout(ms)
  const controller = new AbortController()
  setTimeout(() => controller.abort(new DOMException("The operation timed out.", "TimeoutError")), ms)
  return controller.signal
}

function failure(kind: StudioRequestFailure, status: number | null = null, body: unknown = null, response: Response | null = null): StudioRequestResult<never> {
  return { ok: false, failure: kind, status, body, response }
}

export async function studioRequest<T = unknown>(url: string, init: StudioRequestInit = {}): Promise<StudioRequestResult<T>> {
  const fetcher: StudioRequestFetch = init.fetchImpl ?? ((input, requestInit) => fetch(input, requestInit))
  const headers: Record<string, string> = { ...init.headers }
  let body = init.body
  if (init.json !== undefined) {
    headers["content-type"] = "application/json"
    body = JSON.stringify(init.json)
  }
  if ((init.parse ?? "json") === "json" && !Object.keys(headers).some(key => key.toLowerCase() === "accept")) headers.accept = "application/json"
  const signal = studioRequestSignal(init.timeoutMs === undefined ? STUDIO_REQUEST_TIMEOUT_MS : init.timeoutMs, init.signal)
  const requestInit: RequestInit = { method: init.method ?? (body === undefined ? "GET" : "POST"), headers }
  if (body !== undefined) requestInit.body = body
  if (init.cache) requestInit.cache = init.cache
  if (init.credentials) requestInit.credentials = init.credentials
  if (init.keepalive) requestInit.keepalive = true
  const priority = init.priority ?? (isCodevalancheRouteRead(requestInit.method) ? "low" : undefined)
  if (priority) requestInit.priority = priority
  if (signal) requestInit.signal = signal

  let response: Response
  try {
    response = await fetcher(url, requestInit)
  } catch (error) {
    return failure(abortKind(error, init.signal))
  }
  if ((init.parse ?? "json") === "none") {
    return response.ok ? { ok: true, status: response.status, body: undefined as T, response } : failure("http", response.status, null, response)
  }
  let parsed: unknown
  try {
    // Hand-built test doubles often carry only `json()`; real responses carry both.
    if (typeof response.text === "function") {
      const text = await response.text()
      parsed = text === "" ? null : JSON.parse(text)
    } else {
      parsed = await response.json()
    }
  } catch (error) {
    if (isAbort(error)) return failure(abortKind(error, init.signal), response.status, null, response)
    return response.ok ? failure("invalid_json", response.status, null, response) : failure("http", response.status, null, response)
  }
  if (!response.ok) return failure("http", response.status, parsed, response)
  return { ok: true, status: response.status, body: parsed as T, response }
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")
}

function abortKind(error: unknown, callerSignal: AbortSignal | undefined): StudioRequestFailure {
  if (!isAbort(error)) return "network"
  return callerSignal?.aborted ? "aborted" : "timeout"
}
