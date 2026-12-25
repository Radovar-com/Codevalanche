/**
 * The one place a screen asks a Codevalanche route for something when no
 * narrower helper fits (27 Nov 2026).
 *
 * It answers what `fetch` answered, with the same address and the caller's
 * own `init` fields, plus one thing every screen shares (28 Nov 2026): a time
 * limit. A route that never answers used to leave a spinner up forever; now
 * the request is stopped and rejects with `CodevalancheRouteTimeoutError`,
 * whose message is a plain sentence the localized-failure reader says in the
 * person's language (`studio.failure.appBusy`, by the code
 * `native_request_timeout`).
 *
 * - Reads (GET, HEAD) wait at most one minute.
 * - Changes (POST, PUT, PATCH, DELETE) wait at most five minutes: the engine's
 *   own steps end well before. A git fetch, pull or push has no limit here:
 *   the engine ends it after two minutes of silence.
 * - `timeoutMs` chooses another limit; `null` means no limit, only for a
 *   long-lived stream. The daily screens (28 Nov 2026) pass one of the two
 *   below: a local read normally answers in under a second (git on a
 *   20k-file repo: 0.08-0.58 s), so a minute of spinner is far too long.
 *   - `CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS`, 35 s: past the engine's own
 *     30 s limit on one git command, so the engine's refusal, with its
 *     reason, arrives first; the blind limit only catches an engine that
 *     never answers.
 *   - `CODEVALANCHE_ROUTE_NETWORK_READ_TIMEOUT_MS`, 40 s: past the engine's
 *     35 s wait for GitHub's first answer.
 * - The caller's own `signal` (the screen going away) still stops the request
 *   as before, with fetch's own `AbortError`.
 *
 * A workspace route scoped to the open agent copy has its own helper,
 * `requestCodevalancheWorkspace` in
 * `app/studio/_components/codevalancheStudioWorkspaceRequest.ts`, which comes
 * through here.
 */
const CODEVALANCHE_ROUTE_READ_TIMEOUT_MS = 60_000
export const CODEVALANCHE_ROUTE_WRITE_TIMEOUT_MS = 300_000
export const CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS = 35_000
export const CODEVALANCHE_ROUTE_NETWORK_READ_TIMEOUT_MS = 40_000

/**
 * Spread into a request's fields (`{ ...fields, ...CODEVALANCHE_ROUTE_NO_LIMIT }`) for the few
 * operations that must not be cut by the door's limit: a live stream, an install that downloads,
 * a sign-in that waits for the person. Each use is listed with its reason in
 * scripts/disciplina/garduri/cereri-directe.json („faraTermen”). A plain `fetch` ignores it.
 */
export const CODEVALANCHE_ROUTE_NO_LIMIT = Object.freeze({ timeoutMs: null })

export type CodevalancheRouteRequestInit = RequestInit & {
  /** Milliseconds; `null` means no limit (only for long-lived streams). */
  readonly timeoutMs?: number | null
}

// The English source of `studio.failure.appBusy`, so a screen that shows the
// message as it is still shows words, never a code. The test pins it to the
// bundle. No import: screens' mounted tests load this file on its own.
const TIMEOUT_SOURCE_SENTENCE = "Codevalanche was too busy to answer in time. Wait a moment, then try again."

class CodevalancheRouteTimeoutError extends Error {
  override readonly name = "TimeoutError"
  /** The code the localized-failure reader turns into the person's words. */
  readonly code = "native_request_timeout"
  readonly route: string
  readonly timeoutMs: number
  constructor(route: string, timeoutMs: number) {
    super(TIMEOUT_SOURCE_SENTENCE)
    this.route = route
    this.timeoutMs = timeoutMs
  }
}

function codevalancheRouteTimeoutMs(init: CodevalancheRouteRequestInit | undefined): number | null {
  if (init?.timeoutMs !== undefined) return init.timeoutMs
  const method = (init?.method ?? "GET").toUpperCase()
  return method === "GET" || method === "HEAD" ? CODEVALANCHE_ROUTE_READ_TIMEOUT_MS : CODEVALANCHE_ROUTE_WRITE_TIMEOUT_MS
}

/**
 * Probe T03 (1.1.85.2): a read waits behind a Send, never the other way round.
 *
 * The page reaches the app over loopback HTTP/1.1, six connections per address. A reloaded
 * conversation issues about forty reads in its first 300 ms (git, drafts, conversations,
 * accounts, usage, inventory, release history...); the browser served them first come, first
 * served, so a Send's draft write and run start, issued at the click, waited behind all of them
 * (request start 100-160 ms after creation, no answer 309 ms after Send) and a kill lost the
 * words. A read that does not name its priority is now `low`; a change keeps fetch's default
 * (high), and a read the first prompt waits for says `high` itself (permissions, model catalog).
 * Among reads the order is unchanged.
 */
export function isCodevalancheRouteRead(method: string | undefined): boolean {
  const verb = (method ?? "GET").toUpperCase()
  return verb === "GET" || verb === "HEAD"
}

/**
 * A text cut through an emoji ends in half of it, which JSON.stringify writes as `\ud83d`. JavaScript
 * reads that back, but the engine (Rust text is always whole characters) refuses the entire request
 * for it. The half becomes U+FFFD, as fetch does with plain text. Whole pairs and an escaped
 * backslash (`\\ud83d`, words in a text) stay as written.
 */
function withoutHalfCharacters(body: string): string {
  if (!/^\s*[[{]/u.test(body) || !/\\ud[89a-f]/iu.test(body)) return body
  return body.replace(/\\(?:ud[89ab][0-9a-f]{2}\\ud[c-f][0-9a-f]{2}|(ud[89a-f][0-9a-f]{2})|[^])/giu,
    (written, half?: string) => half ? "\\ufffd" : written)
}

export async function requestCodevalancheRoute(input: RequestInfo | URL, init?: CodevalancheRouteRequestInit): Promise<Response> {
  let route: string
  let bodySource: Request | undefined
  if (typeof input === "string") route = input
  else if (input instanceof URL) route = input.href
  else {
    route = input.url
    // Let fetch inherit or replace the body. Extracting a stream into init
    // would change its upload semantics and can require a duplex option.
    if (input.body !== null) bodySource = input
    const { method = input.method, headers = input.headers, signal = input.signal, ...rest } = init ?? {}
    init = { method, headers, signal, ...rest }
  }
  const limit = codevalancheRouteTimeoutMs(init)
  const { timeoutMs: _ignored, ...fields } = init ?? {}
  if (typeof fields.body === "string") fields.body = withoutHalfCharacters(fields.body)
  if (fields.priority === undefined && isCodevalancheRouteRead(fields.method)) fields.priority = "low"
  const caller = fields.signal
  const timer = limit === null || typeof AbortController === "undefined" ? null : new AbortController()
  if (timer && limit !== null) {
    // The limit also covers reading the body; past it, aborting a finished request does nothing.
    const handle = setTimeout(() => timer.abort(new CodevalancheRouteTimeoutError(route, limit)), limit) as unknown as { unref?: () => void }
    handle.unref?.()
    fields.signal = caller ? eitherSignal(caller, timer.signal) : timer.signal
  }
  try {
    return await fetch(bodySource ?? route, fields)
  } catch (error) {
    if (timer?.signal.aborted && !caller?.aborted) throw timer.signal.reason
    throw error
  }
}

/**
 * The same door in `fetch`'s own shape, for a helper that takes a fetch to use
 * (`fetchImpl`). It keeps the door's limits: one minute for a read, five for a
 * change. A Request supplies its body, method, headers and signal unless
 * the caller overrides them in init.
 */
export const codevalancheRouteFetch: typeof fetch = requestCodevalancheRoute

/** Use the same fetch inputs with a caller-selected deadline. */
export function codevalancheRouteFetchWithin(timeoutMs?: number | null): typeof fetch {
  return (input, init) => requestCodevalancheRoute(input, { ...init, timeoutMs })
}

function eitherSignal(caller: AbortSignal, limit: AbortSignal): AbortSignal {
  if (typeof AbortSignal.any === "function") return AbortSignal.any([caller, limit])
  const controller = new AbortController()
  const forward = (source: AbortSignal) => () => controller.abort(source.reason)
  if (caller.aborted) controller.abort(caller.reason)
  else {
    caller.addEventListener("abort", forward(caller), { once: true })
    limit.addEventListener("abort", forward(limit), { once: true })
  }
  return controller.signal
}
