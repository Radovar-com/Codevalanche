import assert from "node:assert/strict"
import http from "node:http"
import type { AddressInfo } from "node:net"
import test from "node:test"

import {
  CODEVALANCHE_EXTERNAL_IMAGE_PROXY_MAX_BYTES,
  CODEVALANCHE_EXTERNAL_IMAGE_PROXY_OUTBOUND_POLICY,
  buildCodevalancheExternalImageResponseHeaders,
  createCodevalancheExternalImageProxy,
  fetchCodevalancheExternalImage,
  normalizeCodevalancheExternalImageUrl,
  sniffCodevalancheExternalImageType,
} from "../../lib/desktop/codevalancheDesktopExternalImageProxy.ts"
import {
  createCodevalancheOutboundHttpClient,
  type CodevalancheOutboundDispatchPlan,
  type CodevalancheOutboundResolver,
} from "../../lib/runtime/codevalancheOutboundHttpClient.ts"
import { CODEVALANCHE_STUDIO_EXTERNAL_IMAGE_PROXY_ROUTE } from "../../app/studio/_components/codevalancheStudioAssistantMarkdownImage.ts"

/**
 * THE IMAGE PROXY'S SSRF DEFENCES, DRIVEN.
 *
 * No test here reaches the internet. The door client is built with an
 * injected resolver and dispatch, so every "host" below is a fixture; the one
 * real socket is a server on 127.0.0.1, which exists to prove that it is
 * NEVER reached -- whether it is named by an IP literal or by a hostname the
 * injected resolver points at it.
 */

const PNG = Uint8Array.from(Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
))
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
const GIF = new TextEncoder().encode("GIF89a\x01\x00\x01\x00")
const WEBP = new TextEncoder().encode("RIFF\x24\x00\x00\x00WEBPVP8 ")
const AVIF = Uint8Array.from([0, 0, 0, 0x1c, ...Buffer.from("ftypavif"), 0, 0, 0, 0, ...Buffer.from("avifmif1miaf")])
const AVIF_COMPATIBLE = Uint8Array.from([0, 0, 0, 0x18, ...Buffer.from("ftypmif1"), 0, 0, 0, 0, ...Buffer.from("mif1avif")])
const SVG = new TextEncoder().encode("<svg xmlns=\"http://www.w3.org/2000/svg\" onload=\"alert(1)\"></svg>")
const HTML = new TextEncoder().encode("<!doctype html><script>alert(1)</script>")

const PUBLIC_V4 = "93.184.216.34"
const PUBLIC_V6 = "2606:2800:220:1:248:1893:25c8:1946"

type CodevalancheOutboundResolvedAddress = Awaited<ReturnType<CodevalancheOutboundResolver>>[number]

type Upstream = (plan: CodevalancheOutboundDispatchPlan) => Response | Promise<Response>

function harness(input: {
  readonly hosts?: Record<string, readonly CodevalancheOutboundResolvedAddress[]>
  readonly upstream?: Upstream
  readonly policy?: Partial<typeof CODEVALANCHE_EXTERNAL_IMAGE_PROXY_OUTBOUND_POLICY>
  readonly cache?: { maxEntries?: number; maxBytes?: number; ttlMs?: number }
  readonly now?: () => number
} = {}) {
  const resolved: string[] = []
  const plans: CodevalancheOutboundDispatchPlan[] = []
  const hosts = input.hosts ?? {}
  const client = createCodevalancheOutboundHttpClient({
    policies: { artifact_download: { ...CODEVALANCHE_EXTERNAL_IMAGE_PROXY_OUTBOUND_POLICY, ...input.policy } },
    resolve: async (hostname) => {
      resolved.push(hostname)
      const answer = hosts[hostname] ?? [{ address: PUBLIC_V4, family: 4 as const }]
      return answer
    },
    dispatch: async (plan) => {
      plans.push(plan)
      return await (input.upstream ?? (() => imageResponse(PNG, "image/png")))(plan)
    },
  })
  const proxy = createCodevalancheExternalImageProxy({ client, cache: input.cache, now: input.now })
  return { proxy, resolved, plans }
}

function imageResponse(bytes: Uint8Array, contentType: string | null, extra: Record<string, string> = {}): Response {
  const headers: Record<string, string> = { ...extra }
  if (contentType) headers["content-type"] = contentType
  return new Response(bytes, { status: 200, headers })
}

function redirect(location: string, status = 302): Response {
  return new Response(null, { status, headers: { location } })
}

test("the client and the server agree on where the proxy lives", () => {
  assert.equal(CODEVALANCHE_STUDIO_EXTERNAL_IMAGE_PROXY_ROUTE, "/api/codevalanche-desktop/image-proxy")
})

test("the image budget is the door's artifact class, tightened: 3 redirects, 8 MiB, 10 s", () => {
  assert.equal(CODEVALANCHE_EXTERNAL_IMAGE_PROXY_OUTBOUND_POLICY.maxRedirects, 3)
  assert.equal(CODEVALANCHE_EXTERNAL_IMAGE_PROXY_OUTBOUND_POLICY.maxResponseBytes, 8 * 1024 * 1024)
  assert.equal(CODEVALANCHE_EXTERNAL_IMAGE_PROXY_OUTBOUND_POLICY.responseTotalTimeoutMs, 10_000)
  // The door refuses an override that widens a class; this one is accepted.
  assert.doesNotThrow(() => createCodevalancheOutboundHttpClient({
    policies: { artifact_download: CODEVALANCHE_EXTERNAL_IMAGE_PROXY_OUTBOUND_POLICY },
  }))
})

test("only http(s) addresses with a host and no credentials are asked for, over https", () => {
  assert.equal(normalizeCodevalancheExternalImageUrl("https://images.example.org/a.png"), "https://images.example.org/a.png")
  assert.equal(normalizeCodevalancheExternalImageUrl("http://images.example.org/a.png?w=1#frag"), "https://images.example.org/a.png?w=1")
  for (const raw of [
    null,
    "",
    "ftp://images.example.org/a.png",
    "file:///C:/secret.png",
    "data:image/png;base64,AAAA",
    "javascript:alert(1)",
    "https://user:pass@images.example.org/a.png",
    "/api/codevalanche-desktop/models",
    `https://images.example.org/${"a".repeat(2100)}`,
  ]) {
    assert.equal(normalizeCodevalancheExternalImageUrl(raw), null, String(raw).slice(0, 60))
  }
})

test("the type is read from the magic bytes: PNG, JPEG, GIF, WebP, AVIF -- and never SVG or markup", () => {
  assert.equal(sniffCodevalancheExternalImageType(PNG), "image/png")
  assert.equal(sniffCodevalancheExternalImageType(JPEG), "image/jpeg")
  assert.equal(sniffCodevalancheExternalImageType(GIF), "image/gif")
  assert.equal(sniffCodevalancheExternalImageType(WEBP), "image/webp")
  assert.equal(sniffCodevalancheExternalImageType(AVIF), "image/avif")
  assert.equal(sniffCodevalancheExternalImageType(AVIF_COMPATIBLE), "image/avif")
  for (const bytes of [SVG, HTML, new Uint8Array(0), Uint8Array.from([0x89, 0x50]), new TextEncoder().encode("RIFF\x24\x00\x00\x00WAVE")]) {
    assert.equal(sniffCodevalancheExternalImageType(bytes), null)
  }
})

test("a public image is fetched from the vetted, pinned address with no ambient credentials", async () => {
  const { proxy, plans, resolved } = harness({ hosts: { "images.example.org": [{ address: PUBLIC_V4, family: 4 }] } })
  const result = await proxy.fetchImage("http://images.example.org/colosseum.png")
  assert.equal(result.ok, true)
  assert.equal(result.ok && result.contentType, "image/png")
  assert.deepEqual(resolved, ["images.example.org"])
  assert.equal(plans.length, 1)
  const plan = plans[0]!
  assert.equal(plan.address, PUBLIC_V4, "the socket is pinned to the address that was vetted")
  assert.equal(plan.url.protocol, "https:", "http is asked for over https")
  assert.equal(plan.serverName, "images.example.org")
  assert.equal(plan.method, "GET")
  for (const name of ["cookie", "authorization", "referer", "origin", "proxy-authorization"]) {
    assert.equal(plan.headers.has(name), false, name)
  }
  assert.match(plan.headers.get("accept") ?? "", /image\/png/u)
  assert.doesNotMatch(plan.headers.get("accept") ?? "", /svg/u)
  assert.equal(plan.headers.get("accept-encoding"), "identity")
})

test("every non-public address is refused before a request leaves, for v4, v6 and v4-mapped v6", async () => {
  const forbidden: Array<CodevalancheOutboundResolvedAddress> = [
    { address: "127.0.0.1", family: 4 },
    { address: "10.1.2.3", family: 4 },
    { address: "172.16.5.4", family: 4 },
    { address: "192.168.1.10", family: 4 },
    { address: "169.254.169.254", family: 4 },
    { address: "100.64.0.1", family: 4 },
    { address: "0.0.0.0", family: 4 },
    { address: "224.0.0.251", family: 4 },
    { address: "240.0.0.1", family: 4 },
    { address: "255.255.255.255", family: 4 },
    { address: "::1", family: 6 },
    { address: "::", family: 6 },
    { address: "fe80::1", family: 6 },
    { address: "fc00::1", family: 6 },
    { address: "fd12:3456::1", family: 6 },
    { address: "ff02::1", family: 6 },
    { address: "::ffff:127.0.0.1", family: 6 },
    { address: "::ffff:10.0.0.1", family: 6 },
    { address: "::ffff:169.254.169.254", family: 6 },
    { address: "64:ff9b::a00:1", family: 6 },
    { address: "2001:db8::1", family: 6 },
  ]
  for (const address of forbidden) {
    const { proxy, plans } = harness({ hosts: { "rebind.example.org": [address] } })
    const result = await proxy.fetchImage("https://rebind.example.org/pixel.png")
    assert.deepEqual(result, { ok: false, status: 403, code: "address_forbidden", doorCode: "address_forbidden" }, address.address)
    assert.equal(plans.length, 0, `${address.address} reached dispatch`)
  }

  // One private answer among public ones is enough to refuse the host.
  const mixed = harness({ hosts: { "mixed.example.org": [{ address: PUBLIC_V4, family: 4 }, { address: "10.0.0.7", family: 4 }] } })
  assert.equal((await mixed.proxy.fetchImage("https://mixed.example.org/a.png")).ok, false)
  assert.equal(mixed.plans.length, 0)

  // A public v6 answer is fine.
  const v6 = harness({ hosts: { "v6.example.org": [{ address: PUBLIC_V6, family: 6 }] } })
  assert.equal((await v6.proxy.fetchImage("https://v6.example.org/a.png")).ok, true)
  assert.equal(v6.plans[0]?.address, PUBLIC_V6)
})

test("an IP literal is vetted without a lookup, and a private one is refused", async () => {
  for (const url of [
    "https://127.0.0.1/a.png",
    "http://127.0.0.1:3000/api/codevalanche-desktop/models",
    "https://10.0.0.1/a.png",
    "https://169.254.169.254/latest/meta-data",
    "https://[::1]/a.png",
    "https://[::ffff:127.0.0.1]/a.png",
    "https://[fe80::1]/a.png",
    "https://0x7f000001/a.png",
    "https://2130706433/a.png",
  ]) {
    const { proxy, plans, resolved } = harness()
    const result = await proxy.fetchImage(url)
    assert.equal(result.ok, false, url)
    assert.equal(!result.ok && result.code, "address_forbidden", url)
    assert.deepEqual(resolved, [], `${url} was resolved`)
    assert.equal(plans.length, 0, `${url} reached dispatch`)
  }
})

test("redirects are followed up to three hops, each one re-resolved and re-vetted", async () => {
  const hops = harness({
    hosts: {
      "a.example.org": [{ address: "93.184.216.10", family: 4 }],
      "b.example.org": [{ address: "93.184.216.11", family: 4 }],
      "c.example.org": [{ address: "93.184.216.12", family: 4 }],
      "d.example.org": [{ address: "93.184.216.13", family: 4 }],
    },
    upstream: (plan) => {
      const next = { "a.example.org": "b", "b.example.org": "c", "c.example.org": "d" }[plan.hostname]
      return next ? redirect(`https://${next}.example.org/img.png`) : imageResponse(PNG, "image/png")
    },
  })
  const followed = await hops.proxy.fetchImage("https://a.example.org/img.png")
  assert.equal(followed.ok, true)
  assert.deepEqual(hops.resolved, ["a.example.org", "b.example.org", "c.example.org", "d.example.org"])
  assert.deepEqual(hops.plans.map((plan) => plan.address), ["93.184.216.10", "93.184.216.11", "93.184.216.12", "93.184.216.13"])

  const tooMany = harness({ upstream: (plan) => redirect(`https://${plan.hostname.length}x.example.org/next.png`) })
  const refused = await tooMany.proxy.fetchImage("https://start.example.org/a.png")
  assert.deepEqual(refused, { ok: false, status: 502, code: "upstream_failed", doorCode: "redirect_limit_exceeded" })
  assert.equal(tooMany.plans.length, 4, "the original request plus three followed hops")

  const toPrivate = harness({
    hosts: { "internal.example.org": [{ address: "192.168.0.5", family: 4 }] },
    upstream: (plan) => plan.hostname === "public.example.org" ? redirect("https://internal.example.org/admin.png") : imageResponse(PNG, "image/png"),
  })
  const rebound = await toPrivate.proxy.fetchImage("https://public.example.org/a.png")
  assert.equal(!rebound.ok && rebound.code, "address_forbidden")
  assert.deepEqual(toPrivate.plans.map((plan) => plan.hostname), ["public.example.org"], "the private hop never dispatched")

  const toLiteral = harness({ upstream: () => redirect("https://127.0.0.1:3000/api/codevalanche-desktop/models") })
  assert.equal((await toLiteral.proxy.fetchImage("https://public.example.org/a.png")).ok, false)
  assert.equal(toLiteral.plans.length, 1)

  const toPlainHttp = harness({ upstream: (plan) => plan.url.protocol === "https:" && plan.hostname === "public.example.org" ? redirect("http://cdn.example.org/a.png") : imageResponse(PNG, "image/png") })
  const downgraded = await toPlainHttp.proxy.fetchImage("https://public.example.org/a.png")
  assert.deepEqual(downgraded, { ok: false, status: 502, code: "upstream_failed", doorCode: "scheme_forbidden" })
  assert.equal(toPlainHttp.plans.length, 1)
})

test("the 8 MiB cap holds whether or not the size is declared", async () => {
  const declared = harness({ upstream: () => imageResponse(PNG, "image/png", { "content-length": String(CODEVALANCHE_EXTERNAL_IMAGE_PROXY_MAX_BYTES + 1) }) })
  assert.deepEqual(await declared.proxy.fetchImage("https://big.example.org/a.png"), { ok: false, status: 413, code: "too_large", doorCode: "response_body_too_large" })

  let enqueued = 0
  const streamed = harness({
    upstream: () => new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        if (enqueued >= 12) {
          controller.close()
          return
        }
        const chunk = new Uint8Array(1024 * 1024)
        if (enqueued === 0) chunk.set(PNG)
        enqueued += 1
        controller.enqueue(chunk)
      },
    }), { status: 200, headers: { "content-type": "image/png" } }),
  })
  const result = await streamed.proxy.fetchImage("https://big.example.org/stream.png")
  assert.equal(result.ok, false)
  assert.equal(!result.ok && result.status, 413)
  assert.ok(enqueued <= 10, `the body was read to ${enqueued} MiB before the cap stopped it`)
})

test("SVG, markup and mislabelled bytes are refused; a generic binary label is sniffed", async () => {
  for (const [bytes, label] of [
    [SVG, "image/svg+xml"],
    [PNG, "image/svg+xml"],
    [SVG, "image/png"],
    [HTML, "text/html"],
    [PNG, "text/html"],
    [HTML, "image/jpeg"],
    [SVG, null],
    [new TextEncoder().encode("{\"a\":1}"), "application/json"],
  ] as const) {
    const { proxy } = harness({ upstream: () => imageResponse(bytes, label) })
    const result = await proxy.fetchImage("https://images.example.org/a")
    assert.deepEqual(result, { ok: false, status: 415, code: "type_forbidden" }, `${label} / ${new TextDecoder().decode(bytes.slice(0, 8))}`)
  }
  const octet = harness({ upstream: () => imageResponse(JPEG, "application/octet-stream") })
  const sniffed = await octet.proxy.fetchImage("https://images.example.org/a")
  assert.equal(sniffed.ok && sniffed.contentType, "image/jpeg", "the response type is the sniffed one, never the label")
  const mislabelled = harness({ upstream: () => imageResponse(GIF, "image/png") })
  const gif = await mislabelled.proxy.fetchImage("https://images.example.org/a")
  assert.equal(gif.ok && gif.contentType, "image/gif")
})

test("an upstream error, a compressed body or a silent upstream is a clean refusal", async () => {
  const missing = harness({ upstream: () => new Response("not found", { status: 404, headers: { "content-type": "text/plain" } }) })
  assert.deepEqual(await missing.proxy.fetchImage("https://images.example.org/a.png"), { ok: false, status: 502, code: "upstream_status" })

  const gzip = harness({ upstream: () => imageResponse(PNG, "image/png", { "content-encoding": "gzip" }) })
  assert.deepEqual(await gzip.proxy.fetchImage("https://images.example.org/a.png"), { ok: false, status: 502, code: "upstream_failed", doorCode: "response_encoding_forbidden" })

  const silent = harness({
    policy: { responseHeadersTimeoutMs: 50, responseTotalTimeoutMs: 200 },
    upstream: (plan) => new Promise<Response>((_resolve, reject) => {
      plan.signal.addEventListener("abort", () => reject(plan.signal.reason), { once: true })
    }),
  })
  const timedOut = await silent.proxy.fetchImage("https://slow.example.org/a.png")
  assert.equal(!timedOut.ok && timedOut.status, 504)
  assert.equal(!timedOut.ok && timedOut.code, "timeout")
})

test("the cache is bounded by entries, bytes and age, and shares one fetch per address", async () => {
  let clock = 1_000
  const cached = harness({ cache: { maxEntries: 2, maxBytes: 1024 * 1024, ttlMs: 60_000 }, now: () => clock })
  assert.equal((await cached.proxy.fetchImage("https://a.example.org/1.png")).ok, true)
  const again = await cached.proxy.fetchImage("https://a.example.org/1.png")
  assert.equal(again.ok && again.cached, true)
  assert.equal(cached.plans.length, 1, "a hit costs no request")

  await cached.proxy.fetchImage("https://a.example.org/2.png")
  await cached.proxy.fetchImage("https://a.example.org/3.png")
  assert.deepEqual(cached.proxy.readCacheStats(), { entries: 2, bytes: PNG.byteLength * 2 })
  await cached.proxy.fetchImage("https://a.example.org/1.png")
  assert.equal(cached.plans.length, 4, "the least recently used entry was evicted")

  clock += 60_001
  const stale = await cached.proxy.fetchImage("https://a.example.org/1.png")
  assert.equal(stale.ok && stale.cached, false, "an expired entry is fetched again")

  const byBytes = harness({ cache: { maxEntries: 64, maxBytes: PNG.byteLength * 2 } })
  for (const name of ["1", "2", "3", "4"]) await byBytes.proxy.fetchImage(`https://b.example.org/${name}.png`)
  assert.ok(byBytes.proxy.readCacheStats().bytes <= PNG.byteLength * 2)

  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const shared = harness({ upstream: async () => { await gate; return imageResponse(PNG, "image/png") } })
  const first = shared.proxy.fetchImage("https://c.example.org/same.png")
  const second = shared.proxy.fetchImage("https://c.example.org/same.png")
  release()
  assert.deepEqual([(await first).ok, (await second).ok], [true, true])
  assert.equal(shared.plans.length, 1, "two asks for one address in flight share one request")

  const failures = harness({ upstream: () => new Response("x", { status: 500 }) })
  await failures.proxy.fetchImage("https://d.example.org/a.png")
  assert.deepEqual(failures.proxy.readCacheStats(), { entries: 0, bytes: 0 }, "a refusal is not cached")
})

test("the response is inert as a document: sniffed type, nosniff, sandboxed policy, inline", () => {
  const headers = buildCodevalancheExternalImageResponseHeaders({ contentType: "image/webp", byteLength: 42 })
  assert.equal(headers["Content-Type"], "image/webp")
  assert.equal(headers["Content-Length"], "42")
  assert.equal(headers["X-Content-Type-Options"], "nosniff")
  assert.equal(headers["Content-Disposition"], "inline")
  assert.equal(headers["Referrer-Policy"], "no-referrer")
  assert.equal(headers["Cross-Origin-Resource-Policy"], "same-origin")
  assert.match(headers["Content-Security-Policy"]!, /default-src 'none'/u)
  assert.match(headers["Content-Security-Policy"]!, /(?:^|; )sandbox(?:;|$)/u)
  assert.doesNotMatch(headers["Content-Security-Policy"]!, /script-src/u)
})

test("a real local server is never reached: not by IP literal, not through a hostname that resolves to it", async (t) => {
  let hits = 0
  const server = http.createServer((_request, response) => {
    hits += 1
    response.writeHead(200, { "content-type": "image/png" })
    response.end(Buffer.from(PNG))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const port = (server.address() as AddressInfo).port

  // The SERVED proxy -- default door client, default transport -- with IP
  // literals only, so nothing is ever looked up.
  for (const url of [
    `http://127.0.0.1:${port}/a.png`,
    `https://127.0.0.1:${port}/a.png`,
    `http://[::ffff:127.0.0.1]:${port}/a.png`,
  ]) {
    const result = await fetchCodevalancheExternalImage(url)
    assert.equal(!result.ok && result.code, "address_forbidden", url)
  }

  // The default transport with a resolver that points a public-looking name
  // at the loopback server: DNS rebinding, refused at the address check.
  const rebinding = createCodevalancheExternalImageProxy({
    client: createCodevalancheOutboundHttpClient({
      policies: { artifact_download: CODEVALANCHE_EXTERNAL_IMAGE_PROXY_OUTBOUND_POLICY },
      resolve: async () => [{ address: "127.0.0.1", family: 4 }],
    }),
  })
  const rebound = await rebinding.fetchImage(`https://images.example.org:${port}/a.png`)
  assert.equal(!rebound.ok && rebound.code, "address_forbidden")
  assert.equal(hits, 0, "the loopback server was reached")
})
