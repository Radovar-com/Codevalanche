import { BROWSER_REMOTE_READ_OPERATION_IDS, BrowserRemoteTransportError, type BrowserRemoteResponse, type BrowserRemoteTransport } from "./browserRemoteTransportContracts.ts"
import { createBrowserRemoteFilesFetch } from "./browserRemoteFiles.ts"

const readOperations = new Set<string>(BROWSER_REMOTE_READ_OPERATION_IDS)
const readRecoveryAttempts = 3
const readRecoveryDelayMs = 1000

export type BrowserRemoteDispatch = {
  operationId: string
  params?: Record<string, unknown>
  payload?: unknown
}
export type BrowserRemoteApplicationRequest = {
  method: string
  path: string
  query: URLSearchParams
  body: unknown
}
type BrowserRemoteOperationResolver = (request: BrowserRemoteApplicationRequest) => BrowserRemoteDispatch | null
export type BrowserRemoteFetchOptions = {
  transport: Pick<BrowserRemoteTransport, "request">
  resolveOperation: BrowserRemoteOperationResolver
  localFetch: typeof fetch
  origin: string
  getBinding?: () => string | null
  localApplicationRequest?: (request: BrowserRemoteApplicationRequest) => Response | null
}

export function createBrowserRemoteFetch(options: BrowserRemoteFetchOptions): typeof fetch {
  const origin = new URL(options.origin).origin
  const fetchFiles = createBrowserRemoteFilesFetch({ transport: options.transport, origin, getBinding: options.getBinding })
  return async (input, init) => {
    // The PC this call was made for, read before the first await: a binding
    // that changes while the files adapter or the body capture is pending must
    // refuse the original call, never redirect it to the new PC.
    const binding = options.getBinding?.()
    const url = new URL(input instanceof Request ? input.url : String(input), origin)
    const applicationApi = url.pathname === "/api" || url.pathname.startsWith("/api/")
    const foreignLoopback = url.origin !== origin && isLoopback(url.hostname)
    // Capture before even the files adapter yields: callers retain ownership
    // of their Request and may reuse RequestInit as soon as fetch returns.
    const request = applicationApi && url.origin === origin && !url.username && !url.password
      ? new Request(input instanceof Request ? input.clone() : url, init)
      : null
    const fileReply = await fetchFiles(request ?? input, request ? undefined : init)
    if (fileReply) return fileReply
    if (!applicationApi && !foreignLoopback) return options.localFetch(input, init)
    if (!request) return refusal(501, "browser_remote_operation_unavailable")

    // A Request belongs to its caller. Capture a clone before awaits so changes
    // to the UI, a reconnect or reuse of that Request cannot alter this intent.
    request.signal.throwIfAborted()
    const method = request.method.toUpperCase()
    let body: unknown = undefined
    if (request.body) {
      const contentType = request.headers.get("content-type") || ""
      if (contentType && !contentType.startsWith("application/json") && !contentType.startsWith("text/plain")) {
        return refusal(415, "browser_remote_body_unsupported")
      }
      const text = await request.text()
      if (text.length > 1_048_576) return refusal(413, "browser_remote_body_too_large")
      if (text) {
        try { body = JSON.parse(text) } catch { return refusal(400, "browser_remote_invalid_json") }
      }
    }
    request.signal.throwIfAborted()
    if (options.getBinding && options.getBinding() !== binding) return refusal(409, "browser_remote_binding_changed")
    const applicationRequest = { method, path: url.pathname, query: url.searchParams, body }
    const localResponse = options.localApplicationRequest?.(applicationRequest)
    if (localResponse) return localResponse
    const dispatch = options.resolveOperation(applicationRequest)
    if (!dispatch) return refusal(501, "browser_remote_operation_unavailable")
    // The relay carrier is POST even for native GET operations. Recovery is
    // authorized by the original GET and closed read catalog, never the carrier
    // status alone. A write's 503 or unknown delivery must remain one attempt.
    const recoverRead = method === "GET" && isRegisteredRead(dispatch)
    const capturedDispatch = recoverRead ? structuredClone(dispatch) : dispatch
    for (let attempt = 1; ; attempt++) {
      request.signal.throwIfAborted()
      if (options.getBinding && options.getBinding() !== binding) return refusal(409, "browser_remote_binding_changed")
      let reply: BrowserRemoteResponse
      try {
        reply = await options.transport.request({
          method: "POST", path: "/companion/browser/dispatch",
          body: recoverRead ? structuredClone(capturedDispatch) : capturedDispatch, signal: request.signal,
        })
      } catch (error) {
        request.signal.throwIfAborted()
        // The transport retains pairing and owns reconnect. A refused read
        // while its channel is absent can be displayed as unavailable; do not
        // turn security errors, unknown delivery or write failures into retries.
        if (!recoverRead || !(error instanceof BrowserRemoteTransportError)
          || error.code !== "browser_remote_disconnected" || error.delivery !== "refused") throw error
        reply = { status: 503, headers: { "cache-control": "no-store", "content-type": "application/json" }, body: { ok: false, error: error.code } }
      }
      request.signal.throwIfAborted()
      if (recoverRead && options.getBinding && options.getBinding() !== binding) return refusal(409, "browser_remote_binding_changed")
      if (recoverRead && reply.status === 503 && attempt < readRecoveryAttempts) {
        await waitForReadRecovery(request.signal)
        continue
      }
      const noBody = [204, 205, 304].includes(reply.status)
      const headers = new Headers(reply.headers)
      if (reply.body !== null && typeof reply.body === "object" && !headers.has("content-type")) headers.set("content-type", "application/json")
      return new Response(noBody ? null : typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body ?? null), {
        status: reply.status, headers,
      })
    }
  }
}
export function installBrowserRemoteFetch(host: { fetch: typeof fetch }, remoteFetch: typeof fetch): () => void {
  const previous = host.fetch
  host.fetch = remoteFetch
  return () => { if (host.fetch === remoteFetch) host.fetch = previous }
}

function refusal(status: number, error: string): Response {
  return Response.json({ ok: false, error }, { status, headers: { "cache-control": "no-store" } })
}
function isRegisteredRead(dispatch: BrowserRemoteDispatch): boolean {
  return readOperations.has(dispatch.operationId) && dispatch.payload === undefined
    && Object.keys(dispatch).every(key => ["operationId", "params", "payload"].includes(key))
    && (dispatch.params === undefined || dispatch.params !== null && typeof dispatch.params === "object" && !Array.isArray(dispatch.params))
}
function waitForReadRecovery(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const done = () => { signal.removeEventListener("abort", abort); resolve() }
    const timer = setTimeout(done, readRecoveryDelayMs)
    const abort = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); reject(signal.reason) }
    signal.addEventListener("abort", abort, { once: true })
  })
}
function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "[::1]" || /^127\./u.test(hostname) || hostname === "0.0.0.0"
}
