import {
  CODEVALANCHE_EXTERNAL_IMAGE_PROXY_MAX_BYTES,
  CODEVALANCHE_EXTERNAL_IMAGE_PROXY_TIMEOUT_MS,
  CODEVALANCHE_EXTERNAL_IMAGE_PROXY_MAX_REDIRECTS,
  CODEVALANCHE_EXTERNAL_IMAGE_PROXY_MAX_URL_CHARACTERS,
  imageMedia,
  type ExternalImageType,
} from "../generated/contracts/image-response.ts"
import {
  CodevalancheOutboundHttpError,
  createCodevalancheOutboundHttpClient,
  type CodevalancheOutboundHttpClient,
  type CodevalancheOutboundHttpErrorCode,
  type CodevalancheOutboundHttpPolicy,
} from "../runtime/codevalancheOutboundHttpClient.ts"

/**
 * THE IMAGE PROXY (owner decision, 13 Oct 2026: answers draw their images).
 *
 * An `![photo](https://...)` in an answer is model output, so the URL is
 * untrusted. The Studio never hands it to the browser: the `<img>` asks
 * `/api/codevalanche-desktop/image-proxy?url=...`, and this module fetches the
 * bytes on the server through the governed egress door
 * (`lib/runtime/codevalancheOutboundHttpClient.ts`, class `artifact_download`):
 *
 *  - https only; an `http:` address is asked for over https instead, because
 *    the door's public classes do not speak plain http (a host without TLS is
 *    "unavailable", never fetched in clear);
 *  - the host is resolved and EVERY address must be public -- loopback,
 *    private, link-local, CGNAT, multicast, reserved, unspecified, IPv4-mapped
 *    IPv6 and the rest of the door's list are refused before a socket opens --
 *    and the socket is pinned to the vetted address;
 *  - redirects are followed only inside this module's budget (3), each hop
 *    re-resolved and re-vetted by the door;
 *  - no cookies (the door has no jar), no credentials (refused in the URL), no
 *    Referer, and no request header but `Accept` and `User-Agent`;
 *  - 10 s for the whole exchange, 8 MiB counted while the body streams;
 *  - the answer is an image only if its first bytes say so: PNG, JPEG, GIF,
 *    WebP or AVIF. SVG is refused whatever it is labelled -- it is a document
 *    that can carry script, not a picture.
 *
 * What the route answers with is the sniffed type, never the upstream label.
 * A small bounded cache spares repeat fetches when a conversation is reopened.
 */

export { CODEVALANCHE_EXTERNAL_IMAGE_PROXY_MAX_BYTES }

/**
 * The door's `artifact_download` budget, tightened to an image. The door only
 * lets an override TIGHTEN a class, so this cannot widen what it admits.
 */
export const CODEVALANCHE_EXTERNAL_IMAGE_PROXY_OUTBOUND_POLICY: CodevalancheOutboundHttpPolicy = {
  maxConcurrent: 2,
  maxQueue: 8,
  queueTimeoutMs: CODEVALANCHE_EXTERNAL_IMAGE_PROXY_TIMEOUT_MS,
  dnsTimeoutMs: 5_000,
  responseHeadersTimeoutMs: CODEVALANCHE_EXTERNAL_IMAGE_PROXY_TIMEOUT_MS,
  responseBodyIdleTimeoutMs: CODEVALANCHE_EXTERNAL_IMAGE_PROXY_TIMEOUT_MS,
  responseTotalTimeoutMs: CODEVALANCHE_EXTERNAL_IMAGE_PROXY_TIMEOUT_MS,
  maxRequestBytes: 1024,
  maxResponseBytes: CODEVALANCHE_EXTERNAL_IMAGE_PROXY_MAX_BYTES,
  maxRedirects: CODEVALANCHE_EXTERNAL_IMAGE_PROXY_MAX_REDIRECTS,
}

const CODEVALANCHE_EXTERNAL_IMAGE_PROXY_REQUEST_HEADERS = {
  Accept: "image/avif,image/webp,image/png,image/jpeg,image/gif;q=0.9",
  "User-Agent": "Codevalanche-Desktop/1.0 (image preview)",
} as const

export type CodevalancheExternalImageType = ExternalImageType

type CodevalancheExternalImageRefusal =
  | "url_invalid"
  | "address_forbidden"
  | "upstream_status"
  | "upstream_failed"
  | "type_forbidden"
  | "too_large"
  | "timeout"
  | "busy"

export type CodevalancheExternalImageResult =
  | { readonly ok: true; readonly bytes: Uint8Array; readonly contentType: CodevalancheExternalImageType; readonly cached: boolean }
  | { readonly ok: false; readonly status: number; readonly code: CodevalancheExternalImageRefusal; readonly doorCode?: CodevalancheOutboundHttpErrorCode }

export type CodevalancheExternalImageProxy = {
  fetchImage(rawUrl: unknown): Promise<CodevalancheExternalImageResult>
  readCacheStats(): { readonly entries: number; readonly bytes: number }
}

export type CodevalancheExternalImageProxyOptions = {
  /** The door client. Tests inject one built with their own resolver and dispatch. */
  readonly client?: CodevalancheOutboundHttpClient
  readonly now?: () => number
  readonly cache?: { readonly maxEntries?: number; readonly maxBytes?: number; readonly ttlMs?: number }
}

const DEFAULT_CACHE = { maxEntries: 64, maxBytes: 32 * 1024 * 1024, ttlMs: 15 * 60_000 } as const

/**
 * The address actually requested, or `null`. Only http(s) with a host and no
 * credentials; `http:` becomes `https:`; the fragment is dropped (it never
 * reaches a server). A non-default port survives the upgrade as written.
 */
export function normalizeCodevalancheExternalImageUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== "string") return null
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.length > CODEVALANCHE_EXTERNAL_IMAGE_PROXY_MAX_URL_CHARACTERS) return null
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return null
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null
  if (url.username || url.password || !url.hostname) return null
  if (url.protocol === "http:") url.protocol = "https:"
  url.hash = ""
  return url.href
}

/**
 * The image type the bytes declare, or `null`. Read from the leading magic
 * bytes only: the upstream `Content-Type` is a claim, this is the evidence.
 */
export function sniffCodevalancheExternalImageType(bytes: Uint8Array): CodevalancheExternalImageType | null {
  const starts = (signature: readonly number[], offset = 0) =>
    bytes.length >= offset + signature.length && signature.every((value, index) => bytes[offset + index] === value)
  const ascii = (text: string, offset: number) => starts([...text].map((character) => character.charCodeAt(0)), offset)
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return imageMedia.PNG
  if (starts([0xff, 0xd8, 0xff])) return imageMedia.JPEG
  if (ascii("GIF87a", 0) || ascii("GIF89a", 0)) return imageMedia.GIF
  if (ascii("RIFF", 0) && ascii("WEBP", 8)) return imageMedia.WEBP
  if (ascii("ftyp", 4)) {
    // ISO-BMFF: the `ftyp` box names a major brand and its compatible brands.
    const boxSize = ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0
    const end = Math.min(bytes.length, boxSize, 64)
    for (let offset = 8; offset + 4 <= end; offset += 4) {
      if (offset === 12) continue // minor version, not a brand
      if (ascii("avif", offset) || ascii("avis", offset)) return imageMedia.AVIF
    }
  }
  return null
}

/**
 * Whether an upstream label rules the body out before it is read. An image/*
 * label (other than SVG), a generic binary label or none at all go on to the
 * byte sniff; markup, text, script and JSON never do.
 */
function isAdmissibleUpstreamContentType(value: string | null): boolean {
  const type = value?.split(";")[0]?.trim().toLowerCase() ?? ""
  if (!type) return true
  if (type.includes("svg")) return false
  return type.startsWith("image/") || type === "application/octet-stream" || type === "binary/octet-stream"
}

function refusalForDoorError(error: unknown): CodevalancheExternalImageResult {
  if (!(error instanceof CodevalancheOutboundHttpError)) {
    if (error instanceof Error && error.name === "AbortError") return { ok: false, status: 504, code: "timeout" }
    return { ok: false, status: 502, code: "upstream_failed" }
  }
  const doorCode = error.code
  switch (doorCode) {
    case "address_forbidden":
      return { ok: false, status: 403, code: "address_forbidden", doorCode }
    case "response_body_too_large":
      return { ok: false, status: 413, code: "too_large", doorCode }
    case "dns_timeout":
    case "response_headers_timeout":
    case "response_body_idle_timeout":
    case "response_total_timeout":
      return { ok: false, status: 504, code: "timeout", doorCode }
    case "queue_full":
    case "queue_timeout":
      return { ok: false, status: 503, code: "busy", doorCode }
    default:
      return { ok: false, status: 502, code: "upstream_failed", doorCode }
  }
}

async function readBoundedBody(response: Response): Promise<Uint8Array | "too_large"> {
  if (!response.body) return new Uint8Array(0)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const next = await reader.read()
    if (next.done) break
    total += next.value.byteLength
    if (total > CODEVALANCHE_EXTERNAL_IMAGE_PROXY_MAX_BYTES) {
      await reader.cancel().catch(() => undefined)
      return "too_large"
    }
    chunks.push(next.value)
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

type CachedImage = { readonly bytes: Uint8Array; readonly contentType: CodevalancheExternalImageType; readonly expiresAt: number }

export function createCodevalancheExternalImageProxy(
  options: CodevalancheExternalImageProxyOptions = {},
): CodevalancheExternalImageProxy {
  const client = options.client ?? createCodevalancheOutboundHttpClient({
    policies: { artifact_download: CODEVALANCHE_EXTERNAL_IMAGE_PROXY_OUTBOUND_POLICY },
  })
  const now = options.now ?? Date.now
  const maxEntries = options.cache?.maxEntries ?? DEFAULT_CACHE.maxEntries
  const maxBytes = options.cache?.maxBytes ?? DEFAULT_CACHE.maxBytes
  const ttlMs = options.cache?.ttlMs ?? DEFAULT_CACHE.ttlMs
  // Insertion order is recency: a hit is deleted and re-set, the oldest key
  // is evicted first.
  const cache = new Map<string, CachedImage>()
  let cachedBytes = 0
  const inFlight = new Map<string, Promise<CodevalancheExternalImageResult>>()

  function forget(key: string) {
    const entry = cache.get(key)
    if (!entry) return
    cache.delete(key)
    cachedBytes -= entry.bytes.byteLength
  }

  function remember(key: string, bytes: Uint8Array, contentType: CodevalancheExternalImageType) {
    if (maxEntries <= 0 || bytes.byteLength > maxBytes) return
    forget(key)
    cache.set(key, { bytes, contentType, expiresAt: now() + ttlMs })
    cachedBytes += bytes.byteLength
    while (cache.size > maxEntries || cachedBytes > maxBytes) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      forget(oldest)
    }
  }

  async function fetchUncached(url: string): Promise<CodevalancheExternalImageResult> {
    let response: Response
    try {
      response = await client.fetch("artifact_download", url, {
        method: "GET",
        redirect: "follow",
        headers: CODEVALANCHE_EXTERNAL_IMAGE_PROXY_REQUEST_HEADERS,
      })
    } catch (error) {
      return refusalForDoorError(error)
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      return { ok: false, status: 502, code: "upstream_status" }
    }
    if (!isAdmissibleUpstreamContentType(response.headers.get("content-type"))) {
      await response.body?.cancel().catch(() => undefined)
      return { ok: false, status: 415, code: "type_forbidden" }
    }
    let bytes: Uint8Array | "too_large"
    try {
      bytes = await readBoundedBody(response)
    } catch (error) {
      return refusalForDoorError(error)
    }
    if (bytes === "too_large") return { ok: false, status: 413, code: "too_large" }
    const contentType = sniffCodevalancheExternalImageType(bytes)
    if (!contentType) return { ok: false, status: 415, code: "type_forbidden" }
    remember(url, bytes, contentType)
    return { ok: true, bytes, contentType, cached: false }
  }

  return {
    async fetchImage(rawUrl) {
      const url = normalizeCodevalancheExternalImageUrl(rawUrl)
      if (!url) return { ok: false, status: 400, code: "url_invalid" }
      const hit = cache.get(url)
      if (hit) {
        if (hit.expiresAt > now()) {
          cache.delete(url)
          cache.set(url, hit)
          return { ok: true, bytes: hit.bytes, contentType: hit.contentType, cached: true }
        }
        forget(url)
      }
      // One fetch per address at a time: a message that shows the same image
      // twice, or a re-render while it loads, shares the first request.
      const pending = inFlight.get(url)
      if (pending) return await pending
      const request = fetchUncached(url).finally(() => inFlight.delete(url))
      inFlight.set(url, request)
      return await request
    },
    readCacheStats() {
      return { entries: cache.size, bytes: cachedBytes }
    },
  }
}

let defaultCodevalancheExternalImageProxy: CodevalancheExternalImageProxy | null = null

/** The served proxy: one door client with the image budget, one cache. */
export function fetchCodevalancheExternalImage(rawUrl: unknown): Promise<CodevalancheExternalImageResult> {
  defaultCodevalancheExternalImageProxy ??= createCodevalancheExternalImageProxy()
  return defaultCodevalancheExternalImageProxy.fetchImage(rawUrl)
}

/**
 * Headers for a proxied image. The type is the sniffed one; `nosniff` keeps
 * the browser from second-guessing it; the policy and `sandbox` make the
 * response inert if it is ever opened as a document of its own.
 */
export function buildCodevalancheExternalImageResponseHeaders(input: {
  readonly contentType: CodevalancheExternalImageType
  readonly byteLength: number
}): Record<string, string> {
  return {
    "Cache-Control": "private, max-age=3600",
    "Content-Disposition": "inline",
    "Content-Length": String(input.byteLength),
    "Content-Security-Policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
    "Content-Type": input.contentType,
    "Cross-Origin-Resource-Policy": "same-origin",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  }
}
