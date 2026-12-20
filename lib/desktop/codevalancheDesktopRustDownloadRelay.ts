import crypto from "node:crypto"
import { Effect } from "effect"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"

import { createCodevalancheOutboundFetch } from "../runtime/codevalancheOutboundHttpClient.ts"

/**
 * The TLS-terminating admission relay between the outbound HTTP broker and the
 * Rust downloader satellite.
 *
 * WHY THIS EXISTS — measured, not assumed. The Rust downloader is the sole
 * shipped transfer authority, and its HTTP client deliberately ships no TLS:
 * an `https://`
 * URL is the typed fatal `scheme_unsupported` before any socket opens. Every
 * catalog artifact lives at `https://huggingface.co/...`. Run against the real
 * catalog URL on 2026-08-14 the shipped arm answered:
 *
 *     {"kind":"fatal","code":"scheme_unsupported","detail":"url scheme
 *      \"https\" is not supported by this build (no TLS is linked in); ..."}
 *
 * — so the initial install path could not download any real model. Its
 * qualification had run against a local HTTP origin, which is how this stayed
 * invisible.
 *
 * WHY A RELAY rather than linking TLS into the satellite: the outbound broker
 * (codevalancheOutboundHttpClient) is already the ONE place Codevalanche enforces
 * network policy — https-only for public classes, private-IP/metadata
 * blocklists, per-hop redirect validation, DNS pinning. Linking rustls into
 * the satellite would create a SECOND network-policy surface that drifts from
 * the first (the exact disease WO-LOCAL-RUNTIME-BUS §2 names). The division
 * this relay enforces is the admission-broker architecture itself:
 *
 *     broker  — owns the network: TLS, SSRF policy, redirects, DNS
 *     satellite — owns the bytes: staging, resume, digest custody, atomic
 *                 publish (its guarantee is transport-independent BY DESIGN;
 *                 its own lib.rs says the digest protects the bytes)
 *
 * WHAT THE RELAY IS NOT. It is not a proxy: it serves exactly ONE preconfigured
 * remote URL per instance, chosen by the CALLER — no request can steer it to a
 * different origin, so it adds no SSRF surface. It binds 127.0.0.1 on an
 * ephemeral port, admits only GET on a single random-token path, and dies with
 * the transfer.
 */

/** One relayed upstream response the satellite can account byte-exactly. */
const RELAY_PASSTHROUGH_STATUS = new Set([200, 206])

export type CodevalancheRustDownloadRelayDependencies = {
  /**
   * The outbound fetch. Defaults to the broker's `artifact_download` class —
   * the same class, with the same SSRF/redirect/DNS enforcement, that the
   * TypeScript transfer arm already rides.
   */
  readonly fetchImpl?: (url: string, init: {
    readonly headers: Record<string, string>
    readonly redirect: "follow"
    readonly signal?: AbortSignal
  }) => Promise<Response>
  readonly onUpstreamResponse?: (metadata: {
    readonly status: number
    readonly etag: string | null
    readonly lastModified: string | null
  }) => void
}

let relayBrokerFetch: ReturnType<typeof createCodevalancheOutboundFetch> | null = null

/** Exported so a caller can observe the default broker fetch by wrapping it, without building a second broker. */
export function resolveRelayFetch(
  dependencies?: CodevalancheRustDownloadRelayDependencies,
): NonNullable<CodevalancheRustDownloadRelayDependencies["fetchImpl"]> {
  if (dependencies?.fetchImpl) return dependencies.fetchImpl
  // Lazily created and cached: the broker builds DNS pinning state per client,
  // and one artifact_download client per process is the intended shape.
  relayBrokerFetch ??= createCodevalancheOutboundFetch("artifact_download")
  return relayBrokerFetch as NonNullable<CodevalancheRustDownloadRelayDependencies["fetchImpl"]>
}

function ignoreRelayServerError(): void {}

/**
 * Runs `run` with a loopback `http://` URL that relays the given remote URL
 * through the outbound broker. The server exists only for the duration of
 * `run` and refuses everything except GET on its single token path.
 *
 * Range semantics are passed through faithfully in both directions — the
 * satellite's resume (`Range: bytes=N-`) reaches the remote, and the remote's
 * `206` + `Content-Range` reach the satellite — because the satellite's
 * truncation accounting depends on them being the remote's own words, not the
 * relay's paraphrase.
 */
export async function withCodevalancheRustDownloadRelay<T>(
  remoteUrl: string,
  run: (relayUrl: string) => Promise<T>,
  dependencies?: CodevalancheRustDownloadRelayDependencies,
): Promise<T> {
  const fetchImpl = resolveRelayFetch(dependencies)
  const token = crypto.randomBytes(16).toString("hex")
  const relayPath = `/artifact/${token}`
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const scope = yield* Effect.scope
    let accepting = true
    const server = yield* Effect.acquireRelease(
      Effect.sync(() => createServer((request: IncomingMessage, response: ServerResponse) => {
        if (!accepting || request.method !== "GET" || request.url !== relayPath) {
          response.writeHead(404).end()
          return
        }
        const transfer = Effect.scoped(Effect.gen(function* () {
          const headers: Record<string, string> = {}
          const range = request.headers.range
          if (typeof range === "string" && range.length > 0) headers.Range = range
          const ifRange = request.headers["if-range"]
          if (typeof ifRange === "string" && ifRange.length > 0) headers["If-Range"] = ifRange
          const upstream = yield* Effect.acquireRelease(
            Effect.tryPromise({ try: signal => fetchImpl(remoteUrl, { headers, redirect: "follow", signal }), catch: error => error }),
            upstream => Effect.ignore(Effect.tryPromise({
              try: async () => { if (upstream.body && !upstream.body.locked) await upstream.body.cancel() },
              catch: error => error,
            })),
            { interruptible: true },
          )
          dependencies?.onUpstreamResponse?.({ status: upstream.status, etag: upstream.headers.get("etag"), lastModified: upstream.headers.get("last-modified") })
          if (!RELAY_PASSTHROUGH_STATUS.has(upstream.status) || !upstream.body) {
            const foreignHeaders: Record<string, string> = { "content-length": "0" }
            const contentRange = upstream.headers.get("content-range")
            if (contentRange) foreignHeaders["content-range"] = contentRange
            response.writeHead(upstream.status, foreignHeaders).end()
            return
          }
          const contentLength = upstream.headers.get("content-length")
          // A bare writeHead(502).end() goes out chunked, and the satellite refuses
          // chunked as unsupported_encoding before it ever reads the 502.
          if (!contentLength) { response.writeHead(502, { "content-length": "0" }).end(); return }
          const passthrough: Record<string, string> = { "content-length": contentLength }
          const contentRange = upstream.headers.get("content-range")
          if (contentRange) passthrough["content-range"] = contentRange
          response.writeHead(upstream.status, passthrough)
          yield* Effect.callback<void, unknown>((resume, signal) => {
            const pumping = pipeline(Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream), response, { signal })
            pumping.then(() => resume(Effect.void), error => resume(Effect.fail(error)))
            // Interruption aborts the pump; cleanup joins its reader release.
            return Effect.ignore(Effect.tryPromise({ try: () => pumping, catch: error => error }))
          })
        }))
        const disconnected = Effect.callback<void>(resume => {
          const onClose = () => { if (!response.writableFinished) resume(Effect.void) }
          response.once("close", onClose)
          return Effect.sync(() => response.off("close", onClose))
        })
        // Each accepted request has one scoped resource fiber. Closing the
        // relay scope interrupts and joins these fibers BEFORE server release.
        Effect.runSync(Effect.forkIn(
          Effect.raceFirst(transfer, disconnected).pipe(
            Effect.catchCause(() => Effect.sync(() => {
              if (response.destroyed) return
              if (!response.headersSent) response.writeHead(502, { "content-length": "0" }).end()
              else response.destroy()
            })),
            Effect.ensuring(Effect.sync(() => { if (!response.writableEnded) response.destroy() })),
          ), scope, { startImmediately: true },
        ))
      })),
      server => Effect.callback<void>(resume => {
        // The catch-all stays until the server has really closed, so no accept error lands in the gap.
        server.close(() => { server.off("error", ignoreRelayServerError); resume(Effect.void) })
        // Idle or unadmitted sockets are also resources of this exact server.
        server.closeAllConnections()
      }),
    )
    // As before the scoped rewrite, a server 'error' after listening (EMFILE while accepting) must not become an
    // uncaught exception in the sidecar: each admitted request already answers or destroys its own socket.
    yield* Effect.sync(() => { server.on("error", ignoreRelayServerError) })
    yield* Effect.callback<void, unknown>(resume => {
      const removeListeners = () => { server.off("error", onError); server.off("listening", onListening) }
      const onError = (error: Error) => { removeListeners(); resume(Effect.fail(error)) }
      const onListening = () => { removeListeners(); resume(Effect.void) }
      server.once("error", onError)
      server.once("listening", onListening)
      try { server.listen(0, "127.0.0.1") } catch (error) { removeListeners(); resume(Effect.fail(error)) }
      return Effect.sync(removeListeners)
    })
    const address = server.address()
    if (!address || typeof address !== "object") return yield* Effect.fail(new Error("Rust download relay failed to bind a loopback port."))
    const relayUrl = `http://127.0.0.1:${address.port}${relayPath}`
    // The callback still owns its Rust worker; this scope does not invent a
    // cancellation signal for that independent native owner.
    return yield* Effect.tryPromise({ try: () => run(relayUrl), catch: error => error }).pipe(
      // Stop admission before scope closure can wait on connection finalizers.
      Effect.ensuring(Effect.sync(() => { accepting = false })),
    )
  })))
}
