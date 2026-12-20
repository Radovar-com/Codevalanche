import { promises as dns } from "node:dns"
import {
  request as requestHttp,
  type ClientRequest,
  type IncomingMessage,
  type RequestOptions,
} from "node:http"
import { request as requestHttps } from "node:https"
import { BlockList, isIP } from "node:net"
import { Readable } from "node:stream"
import { CodevalancheOutboundHttpError } from "./codevalancheOutboundHttpError.ts"

export { CodevalancheOutboundHttpError, type CodevalancheOutboundHttpErrorCode } from "./codevalancheOutboundHttpError.ts"

export const CODEVALANCHE_OUTBOUND_HTTP_CLASSES = [
  "remote_api",
  "identity_admin",
  "loopback_identity",
  "speech_upload",
  "loopback_runtime",
  "loopback_inference",
  "loopback_download",
  "loopback_event_stream",
  "artifact_download",
] as const

export type CodevalancheOutboundHttpClass =
  (typeof CODEVALANCHE_OUTBOUND_HTTP_CLASSES)[number]

/**
 * The whole closed method vocabulary, across every class. Which subset a given
 * class accepts is decided in `normalizeCodevalancheOutboundMethod`; nothing outside
 * this union is ever dispatched.
 */
type CodevalancheOutboundHttpMethod = "GET" | "HEAD" | "POST" | "PUT" | "DELETE"

type CodevalancheOutboundAddressClass = "public" | "loopback" | "forbidden"

type CodevalancheOutboundResolvedAddress = {
  readonly address: string
  readonly family: 4 | 6
}

export type CodevalancheOutboundResolver = (
  hostname: string,
) => Promise<readonly CodevalancheOutboundResolvedAddress[]>

export type CodevalancheOutboundDispatchPlan = {
  readonly url: URL
  readonly hostname: string
  readonly address: string
  readonly family: 4 | 6
  readonly hostHeader: string
  readonly serverName: string | null
  readonly method: CodevalancheOutboundHttpMethod
  readonly headers: Headers
  readonly body: Uint8Array | null
  readonly signal: AbortSignal
}

export type CodevalancheOutboundDispatch = (
  plan: CodevalancheOutboundDispatchPlan,
) => Promise<Response>

export type CodevalancheOutboundFetchInit = {
  readonly method?: string
  readonly headers?: HeadersInit
  readonly body?: string | Uint8Array | ArrayBuffer | FormData | null
  readonly signal?: AbortSignal | null
  readonly redirect?: RequestRedirect
  readonly cache?: RequestCache
  /** Server-owned admission check after queue/DNS preparation, before each dispatch. */
  readonly beforeDispatch?: () => void
}

export type CodevalancheOutboundHttpPolicy = {
  readonly maxConcurrent: number
  readonly maxQueue: number
  readonly queueTimeoutMs: number
  readonly dnsTimeoutMs: number
  readonly responseHeadersTimeoutMs: number
  readonly responseBodyIdleTimeoutMs: number
  readonly responseTotalTimeoutMs: number
  readonly maxRequestBytes: number
  readonly maxResponseBytes: number
  readonly maxRedirects: number
}

type CodevalancheOutboundHttpPolicyOverrides = Partial<CodevalancheOutboundHttpPolicy>

export type CodevalancheOutboundHttpClient = {
  fetch(
    kind: CodevalancheOutboundHttpClass,
    url: string,
    init?: CodevalancheOutboundFetchInit,
  ): Promise<Response>
}

export type CodevalancheOutboundHttpClientOptions = {
  readonly resolve?: CodevalancheOutboundResolver
  readonly dispatch?: CodevalancheOutboundDispatch
  readonly policies?: Partial<Record<CodevalancheOutboundHttpClass, CodevalancheOutboundHttpPolicyOverrides>>
}

const MEBIBYTE = 1024 * 1024
const GIBIBYTE = 1024 * MEBIBYTE
const MAX_OUTBOUND_URL_BYTES = 16 * 1024
const MAX_OUTBOUND_REQUEST_HEADER_BYTES = 64 * 1024
const CODEVALANCHE_SPEECH_UPLOAD_MAX_AUDIO_BYTES = 10 * MEBIBYTE
const CODEVALANCHE_SPEECH_UPLOAD_MULTIPART_OVERHEAD_BYTES = 64 * 1024
export const CODEVALANCHE_OUTBOUND_LOOPBACK_INFERENCE_BODY_IDLE_TIMEOUT_MS = 310_000

// Account token, JWKS and administration requests share short, bounded budgets.
// The loopback variant is selected only by the account service's dev/test config.
const IDENTITY_POLICY: CodevalancheOutboundHttpPolicy = {
  maxConcurrent: 8,
  maxQueue: 32,
  queueTimeoutMs: 8_000,
  dnsTimeoutMs: 5_000,
  responseHeadersTimeoutMs: 8_000,
  responseBodyIdleTimeoutMs: 8_000,
  responseTotalTimeoutMs: 8_000,
  maxRequestBytes: 2_000_000,
  maxResponseBytes: 2_000_000,
  maxRedirects: 0,
}

const DEFAULT_POLICIES: Readonly<Record<CodevalancheOutboundHttpClass, CodevalancheOutboundHttpPolicy>> = {
  identity_admin: IDENTITY_POLICY,
  loopback_identity: IDENTITY_POLICY,
  remote_api: {
    maxConcurrent: 8,
    maxQueue: 32,
    queueTimeoutMs: 10_000,
    dnsTimeoutMs: 5_000,
    responseHeadersTimeoutMs: 35_000,
    responseBodyIdleTimeoutMs: 35_000,
    responseTotalTimeoutMs: 310_000,
    maxRequestBytes: 4 * MEBIBYTE,
    maxResponseBytes: 64 * MEBIBYTE,
    maxRedirects: 0,
  },
  speech_upload: {
    maxConcurrent: 2,
    maxQueue: 0,
    queueTimeoutMs: 10_000,
    dnsTimeoutMs: 5_000,
    responseHeadersTimeoutMs: 90_000,
    responseBodyIdleTimeoutMs: 30_000,
    responseTotalTimeoutMs: 120_000,
    maxRequestBytes:
      CODEVALANCHE_SPEECH_UPLOAD_MAX_AUDIO_BYTES
      + CODEVALANCHE_SPEECH_UPLOAD_MULTIPART_OVERHEAD_BYTES,
    maxResponseBytes: MEBIBYTE,
    maxRedirects: 2,
  },
  loopback_runtime: {
    maxConcurrent: 8,
    maxQueue: 32,
    queueTimeoutMs: 10_000,
    dnsTimeoutMs: 2_000,
    responseHeadersTimeoutMs: 310_000,
    responseBodyIdleTimeoutMs: 130_000,
    responseTotalTimeoutMs: 60 * 60_000,
    maxRequestBytes: 8 * MEBIBYTE,
    maxResponseBytes: 64 * MEBIBYTE,
    maxRedirects: 0,
  },
  /**
   * Local model generation can legitimately spend five minutes before its
   * first response byte. Keep that exceptional silence on the one inference
   * callsite instead of weakening the ordinary 130s loopback runtime class.
   * The invocation layer retains its own 300s abort; this transport budget is
   * ten seconds longer so the caller remains the authoritative timeout owner.
   */
  loopback_inference: {
    maxConcurrent: 8,
    maxQueue: 32,
    queueTimeoutMs: 10_000,
    dnsTimeoutMs: 2_000,
    responseHeadersTimeoutMs: 310_000,
    responseBodyIdleTimeoutMs: CODEVALANCHE_OUTBOUND_LOOPBACK_INFERENCE_BODY_IDLE_TIMEOUT_MS,
    responseTotalTimeoutMs: 60 * 60_000,
    maxRequestBytes: 8 * MEBIBYTE,
    maxResponseBytes: 64 * MEBIBYTE,
    maxRedirects: 0,
  },
  /**
   * Loopback model downloads through the managed engine. A non-streaming
   * `/api/pull` answers only after the engine has finished fetching the model
   * from its upstream — `codevalancheDesktopLocalAiRuntime.ts` budgets
   * 45 * 60_000 ms for that call — and until it completes neither response
   * headers nor a single body byte arrive. Both silent waits are therefore
   * sized to that pull budget plus one minute of slack, as a NAMED class
   * rather than a raised global: `loopback_runtime` keeps its 130_000 ms idle
   * deadline and every other class budget is untouched. Address policy is
   * identical to `loopback_runtime` — the socket may only open toward the
   * loopback range.
   */
  loopback_download: {
    maxConcurrent: 2,
    maxQueue: 8,
    queueTimeoutMs: 30_000,
    dnsTimeoutMs: 2_000,
    responseHeadersTimeoutMs: 46 * 60_000,
    responseBodyIdleTimeoutMs: 46 * 60_000,
    responseTotalTimeoutMs: 60 * 60_000,
    maxRequestBytes: MEBIBYTE,
    maxResponseBytes: 64 * MEBIBYTE,
    maxRedirects: 0,
  },
  /**
   * A loopback agent server's Server-Sent-Events feed (OpenCode's `/event`),
   * held open for one whole agent turn. A turn may sit silent while a native
   * tool runs and its feed re-sends whole message parts, so neither the 130s
   * idle deadline nor the 64 MiB body of `loopback_runtime` fits; that class
   * keeps its budgets and this NAMED class is read-only (GET/HEAD) and pinned
   * to the loopback range. Ordinary JSON calls to the same server stay on
   * `loopback_runtime`.
   */
  loopback_event_stream: {
    maxConcurrent: 8,
    maxQueue: 8,
    queueTimeoutMs: 10_000,
    dnsTimeoutMs: 2_000,
    responseHeadersTimeoutMs: 30_000,
    responseBodyIdleTimeoutMs: 30 * 60_000,
    responseTotalTimeoutMs: 12 * 60 * 60_000,
    maxRequestBytes: MEBIBYTE,
    maxResponseBytes: GIBIBYTE,
    maxRedirects: 0,
  },
  artifact_download: {
    maxConcurrent: 2,
    maxQueue: 8,
    queueTimeoutMs: 30_000,
    dnsTimeoutMs: 5_000,
    responseHeadersTimeoutMs: 30_000,
    responseBodyIdleTimeoutMs: 60_000,
    responseTotalTimeoutMs: 24 * 60 * 60_000,
    maxRequestBytes: MEBIBYTE,
    maxResponseBytes: 32 * GIBIBYTE,
    maxRedirects: 5,
  },
}

const FORBIDDEN_REQUEST_HEADERS = new Set([
  "connection",
  "content-length",
  "expect",
  "host",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
])

const ARTIFACT_CROSS_ORIGIN_SAFE_HEADERS = new Set([
  "accept",
  "accept-encoding",
  "cache-control",
  "if-match",
  "if-modified-since",
  "if-none-match",
  "if-range",
  "if-unmodified-since",
  "pragma",
  "range",
  "user-agent",
])

const SPEECH_UPLOAD_CROSS_ORIGIN_SAFE_HEADERS = new Set([
  "accept",
  "accept-encoding",
  "content-type",
  "user-agent",
])

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

const IPV4_LOOPBACK = new BlockList()
IPV4_LOOPBACK.addSubnet("127.0.0.0", 8, "ipv4")

const IPV4_FORBIDDEN = new BlockList()
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["168.63.129.16", 32],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  IPV4_FORBIDDEN.addSubnet(network, prefix, "ipv4")
}

const IPV6_PUBLIC = new BlockList()
IPV6_PUBLIC.addSubnet("2000::", 3, "ipv6")

const IPV6_FORBIDDEN = new BlockList()
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["::ffff:0:0", 96],
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  IPV6_FORBIDDEN.addSubnet(network, prefix, "ipv6")
}

export function classifyCodevalancheOutboundAddress(address: string): CodevalancheOutboundAddressClass {
  if (address.includes("%")) return "forbidden"
  const family = isIP(address)
  if (family === 4) {
    if (IPV4_LOOPBACK.check(address, "ipv4")) return "loopback"
    return IPV4_FORBIDDEN.check(address, "ipv4") ? "forbidden" : "public"
  }
  if (family === 6) {
    if (address === "::1" || address === "0:0:0:0:0:0:0:1") return "loopback"
    if (IPV6_FORBIDDEN.check(address, "ipv6")) return "forbidden"
    return IPV6_PUBLIC.check(address, "ipv6") ? "public" : "forbidden"
  }
  return "forbidden"
}

export function createCodevalancheOutboundHttpClient(
  options: CodevalancheOutboundHttpClientOptions = {},
): CodevalancheOutboundHttpClient {
  const resolver = options.resolve ?? resolveCodevalancheOutboundHostname
  const dispatch = options.dispatch ?? dispatchCodevalancheOutboundRequest
  const policies = resolvePolicies(options.policies)
  const lanes: Record<CodevalancheOutboundHttpClass, CodevalancheOutboundLane> = {
    remote_api: new CodevalancheOutboundLane(policies.remote_api),
    identity_admin: new CodevalancheOutboundLane(policies.identity_admin),
    loopback_identity: new CodevalancheOutboundLane(policies.loopback_identity),
    speech_upload: new CodevalancheOutboundLane(policies.speech_upload),
    loopback_runtime: new CodevalancheOutboundLane(policies.loopback_runtime),
    loopback_inference: new CodevalancheOutboundLane(policies.loopback_inference),
    loopback_download: new CodevalancheOutboundLane(policies.loopback_download),
    loopback_event_stream: new CodevalancheOutboundLane(policies.loopback_event_stream),
    artifact_download: new CodevalancheOutboundLane(policies.artifact_download),
  }

  return {
    async fetch(kind, rawUrl, init = {}) {
      const beforeDispatch = init.beforeDispatch
      if (!isCodevalancheOutboundHttpClass(kind)) {
        throw new CodevalancheOutboundHttpError("class_invalid", "Outbound class is not recognized.")
      }
      const policy = policies[kind]
      const normalizedRequest = normalizeCodevalancheOutboundRequest(kind, rawUrl, init, policy)
      const request = normalizedRequest instanceof Promise
        ? await normalizedRequest
        : normalizedRequest
      const callerSignal = init.signal ?? undefined
      const releaseLane = await lanes[kind].acquire(callerSignal)
      const operation = createCodevalancheOutboundOperation(callerSignal, policy, releaseLane)
      let dispatchRefused = false
      let dispatchRefusal: unknown
      const guardedDispatch: CodevalancheOutboundDispatch = beforeDispatch
        ? (plan) => {
            try { beforeDispatch() }
            catch (error) { dispatchRefused = true; dispatchRefusal = error; throw error }
            return dispatch(plan)
          }
        : dispatch

      try {
        const response = await dispatchCodevalancheOutboundWithRedirects({
          kind,
          request,
          policy,
          resolver,
          dispatch: guardedDispatch,
          operation,
        })
        return wrapCodevalancheOutboundResponse(response, policy, operation)
      } catch (error) {
        operation.finish()
        // Admission refusal is not a network failure and must not authorize a
        // retry that could repeat a preceding redirect's externally visible work.
        if (dispatchRefused) throw dispatchRefusal
        throw normalizeCodevalancheOutboundFailure(error, operation)
      }
    },
  }
}

let defaultCodevalancheOutboundHttpClient: CodevalancheOutboundHttpClient | null = null

export function createCodevalancheOutboundFetch(
  kind: CodevalancheOutboundHttpClass,
  client: CodevalancheOutboundHttpClient = getDefaultCodevalancheOutboundHttpClient(),
): (url: string, init?: CodevalancheOutboundFetchInit) => Promise<Response> {
  return (url, init) => client.fetch(kind, url, init)
}

/** Discard an unused body under its governed deadline; preserve the caller's HTTP error. */
export async function discardCodevalancheOutboundResponse(response: Response): Promise<void> {
  try {
    await response.body?.cancel()
  } catch {
    // The governed wrapper owns transport/error settlement and lane release.
  }
}

function getDefaultCodevalancheOutboundHttpClient(): CodevalancheOutboundHttpClient {
  defaultCodevalancheOutboundHttpClient ??= createCodevalancheOutboundHttpClient()
  return defaultCodevalancheOutboundHttpClient
}

type NormalizedCodevalancheOutboundRequest = {
  readonly url: URL
  readonly method: CodevalancheOutboundHttpMethod
  readonly headers: Headers
  readonly body: Uint8Array | null
  readonly redirect: RequestRedirect
}

function normalizeCodevalancheOutboundRequest(
  kind: CodevalancheOutboundHttpClass,
  rawUrl: string,
  init: CodevalancheOutboundFetchInit,
  policy: CodevalancheOutboundHttpPolicy,
): NormalizedCodevalancheOutboundRequest | Promise<NormalizedCodevalancheOutboundRequest> {
  const url = parseCodevalancheOutboundUrl(rawUrl)
  assertCodevalancheOutboundScheme(kind, url)
  const method = normalizeCodevalancheOutboundMethod(kind, init.method)
  const normalizedBody = normalizeCodevalancheOutboundRequestBody(
    kind,
    init.body,
    policy.maxRequestBytes,
  )
  if (normalizedBody instanceof Promise) {
    return normalizedBody.then((body) => buildNormalizedCodevalancheOutboundRequest({
      url,
      method,
      redirect: init.redirect ?? "error",
      inputHeaders: init.headers,
      normalizedBody: body,
    }))
  }
  return buildNormalizedCodevalancheOutboundRequest({
    url,
    method,
    redirect: init.redirect ?? "error",
    inputHeaders: init.headers,
    normalizedBody,
  })
}

function buildNormalizedCodevalancheOutboundRequest(input: {
  readonly url: URL
  readonly method: CodevalancheOutboundHttpMethod
  readonly redirect: RequestRedirect
  readonly inputHeaders: HeadersInit | undefined
  readonly normalizedBody: { readonly bytes: Uint8Array | null; readonly contentType: string | null }
}): NormalizedCodevalancheOutboundRequest {
  const body = input.normalizedBody.bytes
  if ((input.method === "GET" || input.method === "HEAD") && body !== null) {
    throw new CodevalancheOutboundHttpError("request_body_forbidden", `${input.method} requests may not carry a body.`)
  }
  const headers = normalizeCodevalancheOutboundHeaders(
    input.inputHeaders,
    body,
    input.normalizedBody.contentType,
  )
  return {
    url: input.url,
    method: input.method,
    headers,
    body,
    redirect: input.redirect,
  }
}

function parseCodevalancheOutboundUrl(rawUrl: string): URL {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) {
    throw new CodevalancheOutboundHttpError("url_invalid", "Outbound URL must be a non-empty string.")
  }
  if (Buffer.byteLength(rawUrl) > MAX_OUTBOUND_URL_BYTES) {
    throw new CodevalancheOutboundHttpError("url_too_long", "Outbound URL exceeds the fixed byte limit.")
  }
  if (rawUrl !== rawUrl.trim() || /\s/u.test(rawUrl)) {
    throw new CodevalancheOutboundHttpError("url_whitespace_forbidden", "Outbound URL may not rely on whitespace normalization.")
  }
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch (error) {
    throw new CodevalancheOutboundHttpError("url_invalid", "Outbound URL must be absolute and valid.", error)
  }
  if (url.username || url.password) {
    throw new CodevalancheOutboundHttpError("url_credentials_forbidden", "Outbound URL credentials are forbidden.")
  }
  if (url.hash) {
    throw new CodevalancheOutboundHttpError("url_fragment_forbidden", "Outbound URL fragments are forbidden.")
  }
  if (!url.hostname || url.hostname.includes("%")) {
    throw new CodevalancheOutboundHttpError("url_invalid", "Outbound URL hostname is invalid.")
  }
  return url
}

function assertCodevalancheOutboundScheme(kind: CodevalancheOutboundHttpClass, url: URL): void {
  if (
    kind === "speech_upload"
    || kind === "loopback_identity"
    || kind === "loopback_runtime"
    || kind === "loopback_inference"
    || kind === "loopback_download"
    || kind === "loopback_event_stream"
  ) {
    if (url.protocol === "http:" || url.protocol === "https:") return
  } else if (url.protocol === "https:") {
    return
  }
  throw new CodevalancheOutboundHttpError("scheme_forbidden", "Outbound URL scheme is forbidden for its class.")
}

/**
 * The method vocabulary stays CLOSED and is widened only by name, per class: a
 * verb outside the explicit acceptances below is refused for every class,
 * always. Identity administration alone adds PUT (user updates) and DELETE
 * (session/consent revocation). The existing runtime DELETE remains scoped to
 * its model-remove endpoint class; generic remote and artifact APIs stay closed.
 */
function normalizeCodevalancheOutboundMethod(
  kind: CodevalancheOutboundHttpClass,
  method: string | undefined,
): CodevalancheOutboundHttpMethod {
  const normalized = (method ?? "GET").toUpperCase()
  if (normalized === "GET" || normalized === "HEAD") return normalized
  if (normalized === "POST" && kind !== "artifact_download" && kind !== "loopback_event_stream") return normalized
  if ((normalized === "PUT" || normalized === "DELETE")
    && (kind === "identity_admin" || kind === "loopback_identity")) return normalized
  if (normalized === "DELETE" && kind === "loopback_runtime") return normalized
  throw new CodevalancheOutboundHttpError("method_forbidden", "Outbound HTTP method is not allowed for its class.")
}

function normalizeCodevalancheOutboundRequestBody(
  kind: CodevalancheOutboundHttpClass,
  body: CodevalancheOutboundFetchInit["body"],
  maxRequestBytes: number,
): { readonly bytes: Uint8Array | null; readonly contentType: string | null }
  | Promise<{ readonly bytes: Uint8Array; readonly contentType: string }> {
  if (body === undefined || body === null) return { bytes: null, contentType: null }
  if (typeof body === "string") {
    if (Buffer.byteLength(body) > maxRequestBytes) {
      throw new CodevalancheOutboundHttpError("request_body_too_large", "Outbound request body exceeds its class limit.")
    }
    return { bytes: new TextEncoder().encode(body), contentType: null }
  }
  if (body instanceof Uint8Array) {
    if (body.byteLength > maxRequestBytes) {
      throw new CodevalancheOutboundHttpError("request_body_too_large", "Outbound request body exceeds its class limit.")
    }
    return { bytes: new Uint8Array(body), contentType: null }
  }
  if (body instanceof ArrayBuffer) {
    if (body.byteLength > maxRequestBytes) {
      throw new CodevalancheOutboundHttpError("request_body_too_large", "Outbound request body exceeds its class limit.")
    }
    return { bytes: new Uint8Array(body.slice(0)), contentType: null }
  }
  if (body instanceof FormData) {
    if (kind !== "speech_upload") {
      throw new CodevalancheOutboundHttpError("request_body_forbidden", "Multipart request bodies require the speech upload class.")
    }
    return encodeCodevalancheSpeechUploadFormData(body, maxRequestBytes)
  }
  throw new CodevalancheOutboundHttpError("request_body_forbidden", "Streaming or ambient request bodies are forbidden.")
}

async function encodeCodevalancheSpeechUploadFormData(
  body: FormData,
  maxRequestBytes: number,
): Promise<{ readonly bytes: Uint8Array; readonly contentType: string }> {
  const snapshot = new FormData()
  let fileBytes = 0
  let estimatedBytes = 0
  let entryCount = 0
  for (const [name, value] of body.entries()) {
    entryCount += 1
    if (entryCount > 32) {
      throw new CodevalancheOutboundHttpError(
        "request_body_too_large",
        "Speech upload multipart field count exceeds its fixed limit.",
      )
    }
    // Bound attacker-shaped names, values, filenames, and per-part framing
    // BEFORE asking the platform encoder to allocate the complete multipart
    // body. The exact encoded size is checked again below.
    estimatedBytes += 512 + Buffer.byteLength(name)
    if (typeof value === "string") {
      estimatedBytes += Buffer.byteLength(value)
      if (estimatedBytes > maxRequestBytes) {
        throw new CodevalancheOutboundHttpError(
          "request_body_too_large",
          "Speech upload multipart fields exceed the class limit.",
        )
      }
      snapshot.append(name, value)
      continue
    }
    fileBytes += value.size
    if (fileBytes > CODEVALANCHE_SPEECH_UPLOAD_MAX_AUDIO_BYTES) {
      throw new CodevalancheOutboundHttpError(
        "request_body_too_large",
        "Speech upload file parts exceed the 10 MiB audio limit.",
      )
    }
    const filename = "name" in value && typeof value.name === "string"
      ? value.name
      : "blob"
    estimatedBytes += value.size + Buffer.byteLength(filename) + Buffer.byteLength(value.type)
    if (estimatedBytes > maxRequestBytes) {
      throw new CodevalancheOutboundHttpError(
        "request_body_too_large",
        "Speech upload multipart body exceeds its class limit.",
      )
    }
    snapshot.append(name, value, filename)
  }

  const encoded = new Response(snapshot)
  const contentType = encoded.headers.get("content-type")
  if (!contentType?.toLowerCase().startsWith("multipart/form-data; boundary=")) {
    throw new CodevalancheOutboundHttpError(
      "request_body_forbidden",
      "Speech upload multipart encoding did not produce a boundary.",
    )
  }
  const bytes = new Uint8Array(await encoded.arrayBuffer())
  if (bytes.byteLength > maxRequestBytes) {
    throw new CodevalancheOutboundHttpError(
      "request_body_too_large",
      "Speech upload multipart body exceeds its class limit.",
    )
  }
  return { bytes, contentType }
}

function normalizeCodevalancheOutboundHeaders(
  input: HeadersInit | undefined,
  body: Uint8Array | null,
  generatedContentType: string | null,
): Headers {
  let headers: Headers
  try {
    headers = new Headers(input)
  } catch (error) {
    throw new CodevalancheOutboundHttpError("request_header_forbidden", "Outbound request headers are invalid.", error)
  }
  for (const name of headers.keys()) {
    if (FORBIDDEN_REQUEST_HEADERS.has(name.toLowerCase())) {
      throw new CodevalancheOutboundHttpError("request_header_forbidden", "Transport-owned request header was supplied.")
    }
  }
  headers.set("Accept-Encoding", "identity")
  if (generatedContentType !== null) headers.set("Content-Type", generatedContentType)
  if (body !== null) headers.set("Content-Length", String(body.byteLength))
  assertCodevalancheOutboundHeaderBudget(headers)
  return headers
}

function assertCodevalancheOutboundHeaderBudget(headers: Headers): void {
  let headerBytes = 0
  for (const [name, value] of headers) {
    headerBytes += Buffer.byteLength(name) + Buffer.byteLength(value) + 4
  }
  if (headerBytes > MAX_OUTBOUND_REQUEST_HEADER_BYTES) {
    throw new CodevalancheOutboundHttpError("request_headers_too_large", "Outbound request headers exceed the fixed limit.")
  }
}

type CodevalancheOutboundOperation = {
  readonly signal: AbortSignal
  readonly callerSignal: AbortSignal | undefined
  readonly internalError: CodevalancheOutboundHttpError | null
  abort(error: CodevalancheOutboundHttpError): void
  retainLane(): () => void
  finish(): void
}

function createCodevalancheOutboundOperation(
  callerSignal: AbortSignal | undefined,
  policy: CodevalancheOutboundHttpPolicy,
  releaseLane: () => void,
): CodevalancheOutboundOperation {
  const controller = new AbortController()
  let internalError: CodevalancheOutboundHttpError | null = null
  let finished = false
  let laneReleased = false
  let laneRetainers = 0
  const releaseLaneWhenSettled = () => {
    if (!finished || laneRetainers !== 0 || laneReleased) return
    laneReleased = true
    releaseLane()
  }
  const onCallerAbort = () => controller.abort(callerSignal?.reason)
  if (callerSignal?.aborted) onCallerAbort()
  else callerSignal?.addEventListener("abort", onCallerAbort, { once: true })

  const totalTimer = setTimeout(() => {
    const error = new CodevalancheOutboundHttpError(
      "response_total_timeout",
      "Outbound request exceeded its total class deadline.",
    )
    internalError = error
    controller.abort(error)
  }, policy.responseTotalTimeoutMs)
  totalTimer.unref?.()

  return {
    signal: controller.signal,
    callerSignal,
    get internalError() {
      return internalError
    },
    abort(error) {
      if (controller.signal.aborted) return
      internalError = error
      controller.abort(error)
    },
    retainLane() {
      if (finished) {
        throw new CodevalancheOutboundHttpError("transport_failed", "Outbound operation is already finished.")
      }
      laneRetainers += 1
      let released = false
      return () => {
        if (released) return
        released = true
        laneRetainers -= 1
        releaseLaneWhenSettled()
      }
    },
    finish() {
      if (finished) return
      finished = true
      clearTimeout(totalTimer)
      callerSignal?.removeEventListener("abort", onCallerAbort)
      releaseLaneWhenSettled()
    },
  }
}

function retainCodevalancheOutboundLaneUntilSettled<T>(
  operation: CodevalancheOutboundOperation,
  task: () => Promise<T>,
): Promise<T> {
  const releaseLane = operation.retainLane()
  const settlement = Promise.resolve().then(task)
  void settlement.then(releaseLane, releaseLane)
  return settlement
}

async function dispatchCodevalancheOutboundWithRedirects(input: {
  readonly kind: CodevalancheOutboundHttpClass
  readonly request: NormalizedCodevalancheOutboundRequest
  readonly policy: CodevalancheOutboundHttpPolicy
  readonly resolver: CodevalancheOutboundResolver
  readonly dispatch: CodevalancheOutboundDispatch
  readonly operation: CodevalancheOutboundOperation
}): Promise<Response> {
  let url = input.request.url
  let headers = new Headers(input.request.headers)
  let redirectCount = 0
  let speechAddressClass: CodevalancheSpeechUploadAddressClass | null = null

  for (;;) {
    const plan = await buildCodevalancheOutboundDispatchPlan({
      kind: input.kind,
      url,
      method: input.request.method,
      headers,
      body: input.request.body,
      resolver: input.resolver,
      operation: input.operation,
      dnsTimeoutMs: input.policy.dnsTimeoutMs,
      requiredAddressClass: speechAddressClass,
    })
    if (input.kind === "speech_upload" && speechAddressClass === null) {
      speechAddressClass = plan.addressClass
    }
    const dispatched = retainCodevalancheOutboundLaneUntilSettled(
      input.operation,
      () => input.dispatch(plan),
    )
    let response: Response
    try {
      response = await awaitCodevalancheOutboundPhase(
        dispatched,
        input.operation,
        input.policy.responseHeadersTimeoutMs,
        "response_headers_timeout",
        "Outbound response headers exceeded their class deadline.",
      )
    } catch (error) {
      // Headers may arrive after abort won the race. Keep their body owned
      // through cancellation even though the caller has already been released.
      const releaseCleanup = input.operation.retainLane()
      void dispatched.then(late => late.body?.cancel()).then(releaseCleanup, releaseCleanup)
      throw error
    }
    const location = REDIRECT_STATUSES.has(response.status)
      ? response.headers.get("location")
      : null
    if (location === null) return response

    const artifactRedirectAllowed = input.kind === "artifact_download"
      && input.request.redirect === "follow"
      && (input.request.method === "GET" || input.request.method === "HEAD")
    const speechRedirectAllowed = input.kind === "speech_upload"
      && input.request.redirect === "follow"
      && input.request.method === "POST"
      && (response.status === 307 || response.status === 308)
    if (!artifactRedirectAllowed && !speechRedirectAllowed) {
      await cancelCodevalancheOutboundRedirectResponse(response, input.operation)
      throw new CodevalancheOutboundHttpError("redirect_forbidden", "Redirects are forbidden for this outbound request.")
    }
    if (redirectCount >= input.policy.maxRedirects) {
      await cancelCodevalancheOutboundRedirectResponse(response, input.operation)
      throw new CodevalancheOutboundHttpError("redirect_limit_exceeded", "Outbound redirect limit was exceeded.")
    }

    let nextUrl: URL
    try {
      nextUrl = parseCodevalancheOutboundUrl(new URL(location, url).href)
      assertCodevalancheOutboundScheme(input.kind, nextUrl)
    } catch (error) {
      await cancelCodevalancheOutboundRedirectResponse(response, input.operation)
      if (error instanceof CodevalancheOutboundHttpError) throw error
      throw new CodevalancheOutboundHttpError("redirect_location_invalid", "Artifact redirect location is invalid.", error)
    }
    await cancelCodevalancheOutboundRedirectResponse(response, input.operation)
    if (nextUrl.origin !== url.origin) {
      headers = input.kind === "speech_upload"
        ? retainSpeechUploadCrossOriginHeaders(headers)
        : retainArtifactCrossOriginHeaders(headers)
    }
    url = nextUrl
    redirectCount += 1
  }
}

type CodevalancheSpeechUploadAddressClass = "public" | "loopback"

type InternalCodevalancheOutboundDispatchPlan = CodevalancheOutboundDispatchPlan & {
  readonly addressClass: CodevalancheSpeechUploadAddressClass
}

async function buildCodevalancheOutboundDispatchPlan(input: {
  readonly kind: CodevalancheOutboundHttpClass
  readonly url: URL
  readonly method: CodevalancheOutboundHttpMethod
  readonly headers: Headers
  readonly body: Uint8Array | null
  readonly resolver: CodevalancheOutboundResolver
  readonly operation: CodevalancheOutboundOperation
  readonly dnsTimeoutMs: number
  readonly requiredAddressClass: CodevalancheSpeechUploadAddressClass | null
}): Promise<InternalCodevalancheOutboundDispatchPlan> {
  const hostname = stripIpv6Brackets(input.url.hostname)
  const headers = new Headers(input.headers)
  headers.set("Host", input.url.host)
  assertCodevalancheOutboundHeaderBudget(headers)
  const literalFamily = isIP(hostname)
  let resolved: readonly CodevalancheOutboundResolvedAddress[]
  if (literalFamily === 4 || literalFamily === 6) {
    resolved = [{ address: hostname, family: literalFamily }]
  } else {
    const resolution = retainCodevalancheOutboundLaneUntilSettled(
      input.operation,
      () => input.resolver(hostname),
    )
    try {
      resolved = await awaitCodevalancheOutboundPhase(
        resolution,
        input.operation,
        input.dnsTimeoutMs,
        "dns_timeout",
        "Outbound DNS resolution exceeded its deadline.",
      )
    } catch (error) {
      if (error instanceof CodevalancheOutboundHttpError) throw error
      throw new CodevalancheOutboundHttpError("dns_resolution_failed", "Outbound DNS resolution failed.", error)
    }
  }
  const addresses = normalizeResolvedAddresses(resolved)
  const resolvedClasses = new Set(
    addresses.map((entry) => classifyCodevalancheOutboundAddress(entry.address)),
  )
  const requiredClass: CodevalancheSpeechUploadAddressClass = input.kind === "speech_upload"
    ? input.requiredAddressClass ?? (
        resolvedClasses.size === 1 && !resolvedClasses.has("forbidden")
          ? resolvedClasses.values().next().value as CodevalancheSpeechUploadAddressClass
          : "public"
      )
    : input.kind === "loopback_runtime" || input.kind === "loopback_inference" || input.kind === "loopback_download" || input.kind === "loopback_identity"
      || input.kind === "loopback_event_stream"
      ? "loopback"
      : "public"
  if (
    resolvedClasses.size !== 1
    || !addresses.every((entry) => classifyCodevalancheOutboundAddress(entry.address) === requiredClass)
  ) {
    throw new CodevalancheOutboundHttpError("address_forbidden", "Resolved address class is forbidden for this outbound class.")
  }
  if (input.kind === "speech_upload" && input.url.protocol === "http:" && requiredClass !== "loopback") {
    throw new CodevalancheOutboundHttpError("scheme_forbidden", "Public speech upload endpoints must use HTTPS.")
  }

  // Codevalanche's contained local services bind 127.0.0.1 by contract. Windows
  // commonly returns ::1 first for `localhost`; prefer the admitted IPv4
  // loopback result while preserving the original Host header and TLS SNI.
  const selected = hostname === "localhost"
    ? addresses.find((entry) => entry.family === 4) ?? addresses[0]
    : addresses[0]
  if (!selected) {
    throw new CodevalancheOutboundHttpError("dns_resolution_invalid", "Outbound DNS resolution returned no addresses.")
  }
  return {
    url: input.url,
    hostname,
    address: selected.address,
    family: selected.family,
    hostHeader: input.url.host,
    serverName: input.url.protocol === "https:" && literalFamily === 0 ? hostname : null,
    method: input.method,
    headers,
    body: input.body,
    signal: input.operation.signal,
    addressClass: requiredClass,
  }
}

function retainArtifactCrossOriginHeaders(headers: Headers): Headers {
  const retained = new Headers()
  for (const [name, value] of headers) {
    if (ARTIFACT_CROSS_ORIGIN_SAFE_HEADERS.has(name.toLowerCase())) {
      retained.set(name, value)
    }
  }
  return retained
}

function retainSpeechUploadCrossOriginHeaders(headers: Headers): Headers {
  const retained = new Headers()
  for (const [name, value] of headers) {
    if (SPEECH_UPLOAD_CROSS_ORIGIN_SAFE_HEADERS.has(name.toLowerCase())) {
      retained.set(name, value)
    }
  }
  return retained
}

function normalizeResolvedAddresses(
  resolved: readonly CodevalancheOutboundResolvedAddress[],
): CodevalancheOutboundResolvedAddress[] {
  // Every address is still classified below. The bound only refuses an absurd
  // answer: a large CDN (registry.npmjs.org) answers two dozen.
  if (!Array.isArray(resolved) || resolved.length === 0 || resolved.length > 64) {
    throw new CodevalancheOutboundHttpError("dns_resolution_invalid", "Outbound DNS result count is invalid.")
  }
  const seen = new Set<string>()
  const normalized: CodevalancheOutboundResolvedAddress[] = []
  for (const entry of resolved) {
    const family = isIP(entry?.address)
    if ((family !== 4 && family !== 6) || entry.family !== family || entry.address.includes("%")) {
      throw new CodevalancheOutboundHttpError("dns_resolution_invalid", "Outbound DNS returned an invalid address.")
    }
    const key = `${family}:${entry.address.toLowerCase()}`
    if (!seen.has(key)) {
      seen.add(key)
      normalized.push({ address: entry.address, family })
    }
  }
  if (normalized.length === 0) {
    throw new CodevalancheOutboundHttpError("dns_resolution_invalid", "Outbound DNS returned no usable addresses.")
  }
  return normalized
}

async function awaitCodevalancheOutboundPhase<T>(
  promise: Promise<T>,
  operation: CodevalancheOutboundOperation,
  timeoutMs: number,
  code: "dns_timeout" | "response_headers_timeout",
  detail: string,
): Promise<T> {
  return awaitCodevalancheOutboundOperation(promise, operation, { timeoutMs, code, detail })
}

async function cancelCodevalancheOutboundRedirectResponse(
  response: Response,
  operation: CodevalancheOutboundOperation,
): Promise<void> {
  const body = response.body
  if (body === null) return
  const cancellation = retainCodevalancheOutboundLaneUntilSettled(
    operation,
    () => body.cancel(),
  )
  await awaitCodevalancheOutboundOperation(cancellation, operation)
}

async function awaitCodevalancheOutboundOperation<T>(
  promise: Promise<T>,
  operation: CodevalancheOutboundOperation,
  deadline?: { timeoutMs: number; code: "dns_timeout" | "response_headers_timeout"; detail: string },
): Promise<T> {
  if (operation.signal.aborted) throw normalizeCodevalancheOutboundFailure(operation.signal.reason, operation)
  let timer: ReturnType<typeof setTimeout> | undefined
  let abortListener!: () => void
  const aborted = new Promise<never>((_resolve, reject) => {
    abortListener = () => reject(normalizeCodevalancheOutboundFailure(operation.signal.reason, operation))
    operation.signal.addEventListener("abort", abortListener, { once: true })
    if (operation.signal.aborted) abortListener()
  })
  const waits: Array<Promise<T>> = [promise, aborted]
  if (deadline) waits.push(new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new CodevalancheOutboundHttpError(deadline.code, deadline.detail)
      operation.abort(error)
      reject(error)
    }, deadline.timeoutMs)
    timer.unref?.()
  }))
  try { return await Promise.race(waits) }
  finally {
    if (timer !== undefined) clearTimeout(timer)
    operation.signal.removeEventListener("abort", abortListener)
  }
}

function wrapCodevalancheOutboundResponse(
  response: Response,
  policy: CodevalancheOutboundHttpPolicy,
  operation: CodevalancheOutboundOperation,
): Response {
  const encoding = response.headers.get("content-encoding")?.trim().toLowerCase()
  if (encoding && encoding !== "identity") {
    cancelCodevalancheOutboundResponseBody(response, operation)
    operation.finish()
    throw new CodevalancheOutboundHttpError("response_encoding_forbidden", "Compressed outbound responses are forbidden.")
  }
  const declaredLength = readNonNegativeIntegerHeader(response.headers.get("content-length"))
  if (declaredLength !== null && declaredLength > policy.maxResponseBytes) {
    cancelCodevalancheOutboundResponseBody(response, operation)
    operation.finish()
    throw new CodevalancheOutboundHttpError("response_body_too_large", "Outbound response exceeds its class byte limit.")
  }
  if (response.body === null) {
    operation.finish()
    return response
  }

  const reader = response.body.getReader()
  let bytesRead = 0
  let closed = false
  let consumerCanceling = false
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null

  const clearIdle = () => {
    if (idleTimer !== undefined) clearTimeout(idleTimer)
    idleTimer = undefined
  }
  const close = () => {
    if (closed) return
    closed = true
    clearIdle()
    operation.signal.removeEventListener("abort", onAbort)
    operation.finish()
  }
  const fail = (error: unknown) => {
    if (closed) return
    try {
      streamController?.error(error)
    } catch {
      // A concurrent consumer cancellation may already have closed the wrapper.
    }
    void retainCodevalancheOutboundLaneUntilSettled(operation, () => reader.cancel(error))
    close()
  }
  const onAbort = () => {
    if (!consumerCanceling) {
      fail(normalizeCodevalancheOutboundFailure(operation.signal.reason, operation))
    }
  }
  const armIdle = () => {
    clearIdle()
    idleTimer = setTimeout(() => {
      const error = new CodevalancheOutboundHttpError(
        "response_body_idle_timeout",
        "Outbound response body exceeded its idle deadline.",
      )
      operation.abort(error)
      fail(error)
    }, policy.responseBodyIdleTimeoutMs)
    idleTimer.unref?.()
  }

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller
      operation.signal.addEventListener("abort", onAbort, { once: true })
      armIdle()
    },
    async pull(controller) {
      try {
        const next = await reader.read()
        if (next.done) {
          if (!consumerCanceling) {
            controller.close()
            close()
          }
          return
        }
        bytesRead += next.value.byteLength
        if (bytesRead > policy.maxResponseBytes) {
          fail(new CodevalancheOutboundHttpError(
            "response_body_too_large",
            "Outbound response exceeded its class byte limit while streaming.",
          ))
          return
        }
        controller.enqueue(next.value)
        armIdle()
      } catch (error) {
        fail(normalizeCodevalancheOutboundFailure(error, operation))
      }
    },
    async cancel(reason) {
      consumerCanceling = true
      clearIdle()
      const cancellation = retainCodevalancheOutboundLaneUntilSettled(
        operation,
        () => reader.cancel(reason),
      )
      try {
        await awaitCodevalancheOutboundOperation(cancellation, operation)
      } catch (error) {
        throw normalizeCodevalancheOutboundFailure(error, operation)
      } finally {
        close()
      }
    },
  })

  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  })
}

function cancelCodevalancheOutboundResponseBody(
  response: Response,
  operation: CodevalancheOutboundOperation,
): void {
  const body = response.body
  if (body === null) return
  void retainCodevalancheOutboundLaneUntilSettled(operation, () => body.cancel())
}

function normalizeCodevalancheOutboundFailure(
  error: unknown,
  operation: CodevalancheOutboundOperation,
): unknown {
  if (operation.internalError) return operation.internalError
  if (operation.callerSignal?.aborted) {
    return operation.callerSignal.reason instanceof Error
      ? operation.callerSignal.reason
      : new DOMException("The operation was aborted.", "AbortError")
  }
  if (error instanceof CodevalancheOutboundHttpError) return error
  if (error instanceof Error && error.name === "AbortError") return error
  return new CodevalancheOutboundHttpError("transport_failed", "Outbound transport failed.", error)
}

function normalizeCodevalancheOutboundCallerAbort(signal: AbortSignal | undefined): Error {
  return signal?.reason instanceof Error
    ? signal.reason
    : new DOMException("The operation was aborted.", "AbortError")
}

class CodevalancheOutboundLane {
  private active = 0
  private readonly waiters: CodevalancheOutboundWaiter[] = []
  private readonly policy: CodevalancheOutboundHttpPolicy

  constructor(policy: CodevalancheOutboundHttpPolicy) {
    this.policy = policy
  }

  async acquire(signal: AbortSignal | undefined): Promise<() => void> {
    if (signal?.aborted) throw normalizeCodevalancheOutboundCallerAbort(signal)
    if (this.active < this.policy.maxConcurrent) {
      this.active += 1
      return this.createRelease()
    }
    if (this.waiters.length >= this.policy.maxQueue) {
      throw new CodevalancheOutboundHttpError("queue_full", "Outbound class queue is full.")
    }

    return await new Promise<() => void>((resolve, reject) => {
      const waiter: CodevalancheOutboundWaiter = { resolve, reject, signal }
      const remove = () => {
        const index = this.waiters.indexOf(waiter)
        if (index >= 0) this.waiters.splice(index, 1)
      }
      waiter.onAbort = () => {
        remove()
        clearTimeout(waiter.timer)
        reject(normalizeCodevalancheOutboundCallerAbort(signal))
      }
      waiter.timer = setTimeout(() => {
        remove()
        signal?.removeEventListener("abort", waiter.onAbort!)
        reject(new CodevalancheOutboundHttpError("queue_timeout", "Outbound class queue wait exceeded its deadline."))
      }, this.policy.queueTimeoutMs)
      waiter.timer.unref?.()
      signal?.addEventListener("abort", waiter.onAbort, { once: true })
      this.waiters.push(waiter)
    })
  }

  private createRelease(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      this.active -= 1
      this.admitNext()
    }
  }

  private admitNext(): void {
    while (this.active < this.policy.maxConcurrent) {
      const waiter = this.waiters.shift()
      if (!waiter) return
      if (waiter.signal?.aborted) {
        clearTimeout(waiter.timer)
        waiter.signal.removeEventListener("abort", waiter.onAbort!)
        waiter.reject(normalizeCodevalancheOutboundCallerAbort(waiter.signal))
        continue
      }
      clearTimeout(waiter.timer)
      waiter.signal?.removeEventListener("abort", waiter.onAbort!)
      this.active += 1
      waiter.resolve(this.createRelease())
    }
  }
}

type CodevalancheOutboundWaiter = {
  readonly resolve: (release: () => void) => void
  readonly reject: (error: unknown) => void
  readonly signal: AbortSignal | undefined
  timer?: ReturnType<typeof setTimeout>
  onAbort?: () => void
}

function resolvePolicies(
  overrides: CodevalancheOutboundHttpClientOptions["policies"],
): Record<CodevalancheOutboundHttpClass, CodevalancheOutboundHttpPolicy> {
  return {
    remote_api: resolvePolicy("remote_api", overrides?.remote_api),
    identity_admin: resolvePolicy("identity_admin", overrides?.identity_admin),
    loopback_identity: resolvePolicy("loopback_identity", overrides?.loopback_identity),
    speech_upload: resolvePolicy("speech_upload", overrides?.speech_upload),
    loopback_runtime: resolvePolicy("loopback_runtime", overrides?.loopback_runtime),
    loopback_inference: resolvePolicy("loopback_inference", overrides?.loopback_inference),
    loopback_download: resolvePolicy("loopback_download", overrides?.loopback_download),
    loopback_event_stream: resolvePolicy("loopback_event_stream", overrides?.loopback_event_stream),
    artifact_download: resolvePolicy("artifact_download", overrides?.artifact_download),
  }
}

function resolvePolicy(
  kind: CodevalancheOutboundHttpClass,
  overrides: CodevalancheOutboundHttpPolicyOverrides | undefined,
): CodevalancheOutboundHttpPolicy {
  const defaults = DEFAULT_POLICIES[kind]
  const policy = { ...defaults, ...overrides }
  for (const [name, value] of Object.entries(policy)) {
    const mayBeZero = name === "maxQueue" || name === "maxRedirects"
    if (!Number.isSafeInteger(value) || value < 0 || (!mayBeZero && value === 0)) {
      throw new CodevalancheOutboundHttpError("class_invalid", `Outbound policy ${name} has an invalid bounded value.`)
    }
    const defaultValue = defaults[name as keyof CodevalancheOutboundHttpPolicy]
    if (value > defaultValue) {
      throw new CodevalancheOutboundHttpError("class_invalid", `Outbound policy ${name} may only tighten its class budget.`)
    }
  }
  return policy
}

async function resolveCodevalancheOutboundHostname(
  hostname: string,
): Promise<readonly CodevalancheOutboundResolvedAddress[]> {
  try {
    const result = await dns.lookup(hostname, { all: true, verbatim: true })
    return result.map((entry) => ({
      address: entry.address,
      family: entry.family === 6 ? 6 : 4,
    }))
  } catch (error) {
    throw new CodevalancheOutboundHttpError("dns_resolution_failed", "Outbound DNS resolution failed.", error)
  }
}

async function dispatchCodevalancheOutboundRequest(
  plan: CodevalancheOutboundDispatchPlan,
): Promise<Response> {
  return await new Promise<Response>((resolve, reject) => {
    const headers: Record<string, string> = {}
    for (const [name, value] of plan.headers) headers[name] = value
    const options: RequestOptions = {
      protocol: plan.url.protocol,
      hostname: plan.hostname,
      port: plan.url.port || undefined,
      path: `${plan.url.pathname}${plan.url.search}`,
      method: plan.method,
      headers,
      agent: false,
      maxHeaderSize: 64 * 1024,
      lookup: createPinnedLookup(plan.address, plan.family),
      signal: plan.signal,
      ...(plan.serverName ? { servername: plan.serverName } : {}),
    }
    let request: ClientRequest
    try {
      const requestFunction = plan.url.protocol === "https:" ? requestHttps : requestHttp
      request = requestFunction(options, (incoming) => {
        try {
          resolve(responseFromIncomingMessage(plan.method, incoming))
        } catch (error) {
          incoming.destroy()
          reject(error)
        }
      })
    } catch (error) {
      reject(error)
      return
    }
    request.once("error", reject)
    request.end(plan.body === null ? undefined : Buffer.from(plan.body))
  })
}

function responseFromIncomingMessage(
  method: CodevalancheOutboundDispatchPlan["method"],
  incoming: IncomingMessage,
): Response {
  const status = incoming.statusCode ?? 0
  if (status < 200 || status > 599) {
    throw new CodevalancheOutboundHttpError("transport_failed", "Outbound transport returned an invalid HTTP status.")
  }
  const headers = new Headers()
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item)
    } else if (value !== undefined) {
      headers.set(name, value)
    }
  }
  const hasBody = method !== "HEAD" && status !== 204 && status !== 205 && status !== 304
  if (!hasBody) {
    incoming.resume()
    return new Response(null, {
      status,
      ...(incoming.statusMessage === undefined ? {} : { statusText: incoming.statusMessage }),
      headers,
    })
  }
  const body = Readable.toWeb(incoming) as ReadableStream<Uint8Array>
  return new Response(body, {
    status,
    ...(incoming.statusMessage === undefined ? {} : { statusText: incoming.statusMessage }),
    headers,
  })
}

type PinnedLookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | { address: string; family: number }[],
  family?: number,
) => void

/**
 * Minted ONLY by `createPinnedLookup` below, and handed to `node:http`/`node:https`
 * on every dispatch. It is a capability, not a name: an observer at the socket
 * layer that finds this mark on `options.lookup` knows the connection was
 * planned by this module — address-classified, header-budgeted, lane-accounted —
 * whatever the calling code looked like in source. No raw transport can acquire
 * it by accident, because no raw transport passes this module's lookup.
 *
 * Registered on the global symbol registry so an observer does not have to
 * import this module (and therefore cannot be defeated by a second copy of it
 * being loaded under a different specifier).
 */
export const CODEVALANCHE_OUTBOUND_DOOR_PINNED_LOOKUP = Symbol.for("codevalanche.outbound.doorPinnedLookup")

function createPinnedLookup(address: string, family: 4 | 6) {
  const lookup = (
    _hostname: string,
    options: number | { readonly all?: boolean | undefined },
    callback: PinnedLookupCallback,
  ): void => {
    if (typeof options === "object" && options.all) {
      callback(null, [{ address, family }])
      return
    }
    callback(null, address, family)
  }
  Object.defineProperty(lookup, CODEVALANCHE_OUTBOUND_DOOR_PINNED_LOOKUP, {
    value: true,
    enumerable: false,
    writable: false,
    configurable: false,
  })
  return lookup
}

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname
}

function readNonNegativeIntegerHeader(value: string | null): number | null {
  if (value === null || !/^(0|[1-9]\d*)$/.test(value)) return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) ? parsed : null
}

function isCodevalancheOutboundHttpClass(value: unknown): value is CodevalancheOutboundHttpClass {
  return typeof value === "string" &&
    (CODEVALANCHE_OUTBOUND_HTTP_CLASSES as readonly string[]).includes(value)
}
