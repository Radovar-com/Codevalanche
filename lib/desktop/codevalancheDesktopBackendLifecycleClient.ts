import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto"
import { isIP } from "node:net"
import { z } from "zod"
import { isVerifiedCodevalancheNativeSettlementRequest, isVerifiedCodevalancheNativeUnpublishedRequest } from "./codevalancheDesktopNativeSettlementRequest.ts"
import { createCodevalancheOutboundFetch, createCodevalancheOutboundHttpClient, type CodevalancheOutboundFetchInit } from "../runtime/codevalancheOutboundHttpClient.ts"
import { createLogger } from "../observability/logger.ts"
import {
  startCodevalancheDesktopLiveStatePublisher,
  stopCodevalancheDesktopLiveStatePublisher,
  type CodevalancheDesktopLiveStateTransport,
} from "./codevalancheDesktopLiveStatePublisher.ts"

/**
 * The largest control message the sidecar sends the shell. A `spawnProcess`
 * carries the harness child's whole environment (the user's PATH and every
 * variable the shell and the harness add) plus its argv; on a developer machine
 * that is well past the 16 KiB the first cut allowed, and the refusal surfaced
 * to the owner as "backend_lifecycle_request_invalid (claude_cli_spawn_failed)"
 * on 0.2.7717 with nothing in any log. Mirrors MAX_BODY_BYTES in
 * desktop/src-tauri/src/commands/authorities/backend_lifecycle_control.rs.
 */
export const CODEVALANCHE_DESKTOP_BACKEND_LIFECYCLE_MAX_REQUEST_BYTES = 262_144
const browserWireRequestLimit = CODEVALANCHE_DESKTOP_BACKEND_LIFECYCLE_MAX_REQUEST_BYTES * 2 + 4096
const logger = createLogger("codevalanche.backend-lifecycle.client")

// Use the existing loopback egress door, with a private bounded lane so model
// inference requests cannot occupy the slots needed for Stop and process I/O.
const nativeControlFetch = createCodevalancheOutboundFetch("loopback_runtime", createCodevalancheOutboundHttpClient({ policies: {
  loopback_runtime: { maxConcurrent: 8, maxQueue: 32, queueTimeoutMs: 3_000,
    responseHeadersTimeoutMs: 3_000, responseBodyIdleTimeoutMs: 3_000, responseTotalTimeoutMs: 3_000,
    maxRequestBytes: CODEVALANCHE_DESKTOP_BACKEND_LIFECYCLE_MAX_REQUEST_BYTES, maxResponseBytes: 16_384, maxRedirects: 0 },
} }))
const CODEVALANCHE_DESKTOP_BROWSER_HANDOFF_MAX_RESPONSE_BYTES = 32 * 1024 * 1024
// Native HTTP emits validated raw JSON before signing, so page strings need
// no extra escaping or wider shared outbound policy on the wire.
const browserWireResponseLimit = CODEVALANCHE_DESKTOP_BROWSER_HANDOFF_MAX_RESPONSE_BYTES
const browserControlFetch = createCodevalancheOutboundFetch("loopback_runtime", createCodevalancheOutboundHttpClient({ policies: {
  loopback_runtime: { maxConcurrent: 4, maxQueue: 16, queueTimeoutMs: 3_000,
    responseHeadersTimeoutMs: 60_000, responseBodyIdleTimeoutMs: 60_000, responseTotalTimeoutMs: 60_000,
    maxRequestBytes: browserWireRequestLimit,
    maxResponseBytes: browserWireResponseLimit, maxRedirects: 0 },
} }))
const browserPublicationFetch = createCodevalancheOutboundFetch("loopback_runtime", createCodevalancheOutboundHttpClient({ policies: {
  loopback_runtime: { maxConcurrent: 2, maxQueue: 16, queueTimeoutMs: 3_000,
    responseHeadersTimeoutMs: 3_000, responseBodyIdleTimeoutMs: 3_000, responseTotalTimeoutMs: 3_000,
    maxRequestBytes: browserWireRequestLimit, maxResponseBytes: browserWireResponseLimit, maxRedirects: 0 },
} }))

/**
 * FN-7: the lane Node asks the shell's online-account custody on
 * (desktop/src-tauri/src/fn7_host/auth/custody_relay.rs). An answer may wait on
 * the account service (8 s, twice for a refused admission) and carry an
 * account overview (up to 512 KiB, base64), so it has its own bounds. The
 * shell serves at most three that reach the account service at once and
 * answers the rest from memory; six in flight leave the callback's other
 * workers to the run lifecycle and the live-state leases.
 */
const CODEVALANCHE_DESKTOP_ACCOUNT_CUSTODY_TIMEOUT_MS = 20_000
const CODEVALANCHE_DESKTOP_ACCOUNT_CUSTODY_MAX_RESPONSE_BYTES = 1024 * 1024
const accountCustodyFetch = createCodevalancheOutboundFetch("loopback_runtime", createCodevalancheOutboundHttpClient({ policies: {
  loopback_runtime: { maxConcurrent: 6, maxQueue: 32, queueTimeoutMs: 10_000,
    responseHeadersTimeoutMs: CODEVALANCHE_DESKTOP_ACCOUNT_CUSTODY_TIMEOUT_MS, responseBodyIdleTimeoutMs: CODEVALANCHE_DESKTOP_ACCOUNT_CUSTODY_TIMEOUT_MS,
    responseTotalTimeoutMs: CODEVALANCHE_DESKTOP_ACCOUNT_CUSTODY_TIMEOUT_MS,
    maxRequestBytes: CODEVALANCHE_DESKTOP_BACKEND_LIFECYCLE_MAX_REQUEST_BYTES, maxResponseBytes: CODEVALANCHE_DESKTOP_ACCOUNT_CUSTODY_MAX_RESPONSE_BYTES, maxRedirects: 0 },
} }))
type Lane = { fetch: FetchLike; timeoutMs: number; responseBytes: number }

/** Counts only — never a value, never a key list — so a refusal can be diagnosed from the log. */
function describeMessageSize(message: BackendLifecycleMessage, bodyBytes: number): Record<string, unknown> {
  const request = "request" in message ? (message.request as Record<string, unknown>) : null
  const env = request && typeof request.env === "object" && request.env ? Object.keys(request.env as object).length : undefined
  const args = request && Array.isArray(request.args) ? Buffer.byteLength(JSON.stringify(request.args)) : undefined
  return { action: message.action, bodyBytes, limitBytes: CODEVALANCHE_DESKTOP_BACKEND_LIFECYCLE_MAX_REQUEST_BYTES,
    ...(env === undefined ? {} : { envKeys: env }), ...(args === undefined ? {} : { argsBytes: args }) }
}

const CALLBACK_PATH = "/__codevalanche_native/run-lifecycle/v1"
const DOMAIN = "codevalanche-backend-lifecycle-v1\0"
const id = z.string().min(1).max(256)
const BootstrapSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("challenge") }).strict(),
  z.object({ action: z.literal("install"), protocolVersion: z.literal(1), instanceId: z.string().uuid(),
    callbackOrigin: z.string().max(128), sidecarGeneration: z.string().uuid(),
    generationOrdinal: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), capability: z.string().regex(/^[a-f0-9]{64}$/),
    // Astra 131: present only when the shell's proxy answers native routes from the live-state register.
    liveState: z.literal(true).optional(),
  }).strict(),
])

type Binding = Extract<z.infer<typeof BootstrapSchema>, { action: "install" }>
type FetchLike = (url: string, init?: CodevalancheOutboundFetchInit & Pick<RequestInit, "credentials">) => Promise<Response>
type Failure = { ok: false; error: string }
/**
 * #92 (owner, 11 Oct 2026): one run-lifecycle notification for the paired
 * phones. Ids route the tap; the title and body are the app's own words in
 * its current language. The shell decides whether it is pushed.
 */
type CodevalancheDesktopRunNotification = {
  readonly event: "approval" | "question" | "finished" | "failure"
  readonly eventId: string
  readonly runId: string
  readonly workspaceId?: string
  readonly conversationId?: string
  readonly approvalId?: string
  /** Derived from committed Projects run membership by the server observer. */
  readonly projectsRun?: true
  readonly title: string
  readonly body: string
}
export type BackendLifecycleMessage =
  | { action: "browserHandoff"; request: { generation: string; kind: "launch" | "previewCommand"; operationId: string; payload: Record<string, unknown> } }
  | { action: "listUnpublished"; protocolVersion: 1; generation: string; requestId: string; after: [string, string] | null }
  | { action: "proveTurnCustody"; generation:string; requestId:string; workspaceRoot:string; turnId:string; binding: { generation:string;operationId:string;runId:string;requestSha256:string }; sealCurrent?:boolean; permitNonce?:string }
  | { action: "wakePromptQueue"; protocolVersion: 1; generation: string; wakeId: string }
  | ({ action: "publishRunNotification"; protocolVersion: 1; generation: string } & CodevalancheDesktopRunNotification)
  | { action: "operation"; request: { protocolVersion: 1; generation: string; operationId: string; sequence: number; command: Record<string, unknown> } }
  | { action: "settleContained" | "settleCurrent" | "settleUnpublished" | "spawnProcess" | "processIo" | "cancelProcess" | "prepareTurnCustody" | "attachTurnCustody"; request: { generation: string; operationId: string; [key: string]: unknown } }
  | { action: "validateExecution"; protocolVersion: 1; generation: string; operationId: string; permitNonce: string; runId: string; requestSha256: string }
  | { action: "sealPrefixCacheCutover"; request: {
      protocolVersion: 1; generation: string; cacheRootIdentitySha256: string
      packageIdentitySha256: string; supportedImageSha256: ReadonlyArray<string>
      protocolSha256: string; anchorIdentitySha256: string
      liveWriterPids: ReadonlyArray<number>; rawWritersInFlight: number
      cacheRoot: string; leaseDirectory: string
    } }
  | { action: "admitPrefixCacheWriter"; request: {
      protocolVersion: 1; generation: string; cacheRootIdentitySha256: string
      packageIdentitySha256: string; protocolSha256: string; anchorIdentitySha256: string
      operationId: string
    } }
  | { action: "settlePrefixCacheLease"; request: {
      generation: string; operationId: string; requestLeaseId: string
      requestLeaseDigest: string; transactionReceiptSha256: string
    } }

/**
 * Astra 131: the live-state register messages (tests/fixtures/astra131/live-state-messages.json).
 * They name a `kind`, not an `action`: the shell answers them from its
 * live-state register before any lifecycle action is parsed.
 */
export type CodevalancheDesktopLiveStateMessage =
  | { kind: "liveStateFence"; protocolVersion: 1; generation: string; pid: number; key: string; seq: number }
  | { kind: "liveStateSettle"; protocolVersion: 1; generation: string; pid: number; key: string; seq: number; value: unknown; sentAtMs: number }
  | { kind: "liveStateLease"; protocolVersion: 1; generation: string; pid: number; seqs: Readonly<Record<string, number>>; sentAtMs: number }

/**
 * FN-7: a request to the shell's online-account custody
 * (custody_relay.rs; tests/contracts/fn7-account-custody-relay.test.mts). Like the live-state
 * messages it names a `kind`; the shell answers it before any action is parsed.
 */
export type CodevalancheDesktopAccountCustodyMessage = { kind: "accountCustody"; protocolVersion: 1; generation: string } & (
  | { op: "verify" | "entry"; reference: string; subject: string }
  | { op: "admitIdentity"; idTokenKey: string; subject: string }
  | { op: "admitRefresh"; reference: string; subject: string }
  | { op: "forget"; reference: string; subject?: string }
  | { op: "endRevoked"; reference: string; subject: string; sessionId: string }
  | { op: "fetch"; reference: string; subject: string; entryGeneration: number; method: "GET" | "POST"; url: string; apikey: string; contentType: "application/json" | null; body: string | null }
)
function sameSecret(left: string, right: string): boolean {
  const a = Buffer.from(left, "hex"), b = Buffer.from(right, "hex")
  return a.length === b.length && timingSafeEqual(a, b)
}
function canonicalOrigin(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === "http:" && isIP(url.hostname) === 4 && url.hostname.startsWith("127.")
      && Boolean(url.port) && !url.username && !url.password && !url.search && !url.hash && url.pathname === "/"
      && value === url.origin
  } catch { return false }
}

/** FN-5: the browser producer's own bounds on the shared signed lane. */
type BrowserSend = { messageId: string; capturedAt: number; publication: boolean; signal?: AbortSignal; timeoutMs: number }

/** Transport/credential holder, not an admission authority or execution runner. */
export function createCodevalancheDesktopBackendLifecycleClient() {
  const instanceId = randomUUID()
  let binding: Binding | null = null
  /** Signs `body` for the captured generation and accepts only the shell's signed answer to it. */
  const signedSend = (captured: Binding, body: string, validation: boolean, describe: (bytes: number) => Record<string, unknown>, browser?: BrowserSend, lane?: Lane) =>
    async (fetchImpl: FetchLike = browser ? (browser.publication ? browserPublicationFetch : browserControlFetch) : lane?.fetch ?? nativeControlFetch): Promise<Record<string, unknown>> => {
      if (binding !== captured) return { ok: false, error: "backend_generation_stale" }
      // Native receipts are retained for two minutes. An old retry handle
      // must expire first so eviction cannot turn a retry into a second click.
      if (browser && performance.now() - browser.capturedAt > 90_000) return { ok: false, error: "browser_handoff_retry_expired" }
      // A mutation retries its committed receipt. Validation is a fresh read:
      // even another send() on this same handle must use a new challenge.
      const validationChallenge = validation ? randomUUID() : null
      const transmittedBody = validation ? JSON.stringify({ ...JSON.parse(body), validationChallenge }) : body
      const transmittedBytes = Buffer.byteLength(transmittedBody)
      if (transmittedBytes > (browser ? browserWireRequestLimit : CODEVALANCHE_DESKTOP_BACKEND_LIFECYCLE_MAX_REQUEST_BYTES)) {
        logger.warn({ msg: "backend lifecycle request refused: too large", ...describe(transmittedBytes) })
        return { ok: false, error: "backend_lifecycle_request_too_large" }
      }
      const signature = createHmac("sha256", Buffer.from(captured.capability, "hex")).update(DOMAIN).update(transmittedBody).digest("hex")
      try {
        const response = await fetchImpl(captured.callbackOrigin + CALLBACK_PATH, {
          method: "POST", headers: { "content-type": "application/json", "x-codevalanche-backend-signature": signature },
          body: transmittedBody, signal: browser?.signal ? AbortSignal.any([browser.signal, AbortSignal.timeout(browser.timeoutMs)]) : AbortSignal.timeout(browser?.timeoutMs ?? lane?.timeoutMs ?? 3_000), redirect: "error", credentials: "omit",
        })
        const reader = response.body?.getReader()
        if (!reader) return { ok: false, error: "backend_lifecycle_response_unknown" }
        let size = 0
        const chunks: Uint8Array[] = []
        try {
          while (true) {
            const next = await reader.read()
            if (next.done) break
            size += next.value.byteLength
            if (size > (browser ? browserWireResponseLimit : lane?.responseBytes ?? 16_384)) { await reader.cancel(); return { ok: false, error: "backend_lifecycle_response_unknown" } }
            chunks.push(next.value)
          }
        } finally { reader.releaseLock() }
        const responseBytes = Buffer.concat(chunks)
        const text = responseBytes.toString("utf8")
        if (binding !== captured) return { ok: false, error: "backend_lifecycle_generation_changed" }
        const status = Buffer.alloc(2)
        status.writeUInt16BE(response.status)
        const expected = createHmac("sha256", Buffer.from(captured.capability, "hex"))
          .update("codevalanche-backend-lifecycle-response-v1\0").update(status).update(createHash("sha256").update(transmittedBody).digest()).update(responseBytes).digest("hex")
        const presented = response.headers.get("x-codevalanche-backend-response-signature") ?? ""
        if (!/^[a-f0-9]{64}$/.test(presented) || !sameSecret(presented, expected)) {
          // Lot F — F1 (Q104): still unknown for every caller; the hint says the
          // shell answered that it stopped serving this generation.
          return isShellStoppedServingAnswer(response.status, presented, text)
            ? { ok: false, error: "backend_lifecycle_response_unknown", lifecycleStopped: true }
            : { ok: false, error: "backend_lifecycle_response_unknown" }
        }
        const result: unknown = JSON.parse(text)
        if (!result || typeof result !== "object" || Array.isArray(result)) return { ok: false, error: "backend_lifecycle_response_unknown" }
        if (validation && (result as Record<string, unknown>).ok === true
          && (result as Record<string, unknown>).validationChallenge !== validationChallenge) {
          return { ok: false, error: "backend_lifecycle_response_unknown" }
        }
        if (browser && (result as Record<string, unknown>).operationId !== browser.messageId) return { ok: false, error: "backend_lifecycle_response_unknown" }
        if (browser && Object.hasOwn(result, "browserRawJson")) {
          const raw = (result as Record<string, unknown>).browserRawJson
          if (typeof raw !== "string" || Buffer.byteLength(raw) > CODEVALANCHE_DESKTOP_BROWSER_HANDOFF_MAX_RESPONSE_BYTES) return { ok: false, error: "backend_lifecycle_response_unknown" }
          const decoded: unknown = JSON.parse(raw)
          if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)
            || (Object.hasOwn(decoded, "operationId") && (decoded as Record<string, unknown>).operationId !== browser.messageId)) return { ok: false, error: "backend_lifecycle_response_unknown" }
          return { ...decoded as Record<string, unknown>, operationId: browser.messageId }
        }
        if (browser && size > CODEVALANCHE_DESKTOP_BROWSER_HANDOFF_MAX_RESPONSE_BYTES) return { ok: false, error: "backend_lifecycle_response_unknown" }
        return result as Record<string, unknown>
      } catch {
        // The native mutation may already have committed. This does not release
        // a permit or authorize a fresh logical request with another sequence.
        return { ok: false, error: "backend_lifecycle_response_unknown" }
      }
    }
  return {
    bootstrap(input: unknown): { status: number; body: Record<string, unknown> } {
      const parsed = BootstrapSchema.safeParse(input)
      if (!parsed.success) return { status: 400, body: { ok: false, error: "backend_bootstrap_invalid" } }
      const next = parsed.data
      if (next.action === "challenge") return { status: 200, body: { ok: true, instanceId } }
      if (next.instanceId !== instanceId || !canonicalOrigin(next.callbackOrigin)) {
        return { status: 409, body: { ok: false, error: "backend_bootstrap_instance_mismatch" } }
      }
      if (binding && next.generationOrdinal <= binding.generationOrdinal) {
        if (next.generationOrdinal !== binding.generationOrdinal || next.sidecarGeneration !== binding.sidecarGeneration
          || next.callbackOrigin !== binding.callbackOrigin || !sameSecret(next.capability, binding.capability)) {
          return { status: 409, body: { ok: false, error: "backend_bootstrap_stale" } }
        }
        return { status: 200, body: { ok: true, sidecarGeneration: binding.sidecarGeneration } }
      }
      binding = next
      // Astra 131: the live-state publisher (re)publishes for every generation whose shell asks for it. The
      // kill switch and ICU profile sources register on load; reading the kill switch loads its persisted state.
      // The kill switch's store is wrapped again in case it was replaced since that module loaded.
      if (next.liveState === true) {
        startCodevalancheDesktopLiveStatePublisher(liveStateLane)
        void Promise.all([import("./codevalancheDesktopRemoteKillSwitchLiveState.ts"), import("./codevalancheDesktopIcuProfile.ts")])
          .then(([killSwitch]) => { killSwitch.installCodevalancheDesktopRemoteKillSwitchLiveState() })
          .catch(() => undefined)
      } else stopCodevalancheDesktopLiveStatePublisher()
      return { status: 200, body: { ok: true, sidecarGeneration: binding.sidecarGeneration } }
    },
    status(): { ready: boolean; generation: string | null } {
      return { ready: binding !== null, generation: binding?.sidecarGeneration ?? null }
    },
    captureRequest(message: BackendLifecycleMessage, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Failure | { ok: true; send(fetchImpl?: FetchLike): Promise<Record<string, unknown>> } {
      if (message.action === "settleUnpublished" && !isVerifiedCodevalancheNativeUnpublishedRequest(message.request)) {
        return { ok: false, error: "backend_recovery_evidence_unverified" }
      }
      if ((message.action === "settleContained" || message.action === "settleCurrent") && !isVerifiedCodevalancheNativeSettlementRequest(message.request)) {
        return { ok: false, error: "backend_recovery_evidence_unverified" }
      }
      const captured = binding
      if (!captured) return { ok: false, error: "backend_lifecycle_not_ready" }
      const generation = "request" in message ? message.request.generation : message.generation
      if (generation !== captured.sidecarGeneration) return { ok: false, error: "backend_generation_stale" }
      // Serialize before any await. Repeated send() retries identical signed bytes
      // under the same captured generation; it never retargets today's cell.
      let needsRawPayload = false
      const logicalBody = message.action === "browserHandoff" && message.request.kind === "previewCommand"
        ? JSON.stringify(message, (key, value: unknown) => {
          if (!key.isWellFormed() || (typeof value === "string" && !value.isWellFormed())) needsRawPayload = true
          return value
        }) : JSON.stringify(message)
      let body = logicalBody
      if (needsRawPayload && message.action === "browserHandoff" && message.request.kind === "previewCommand") {
        const captured = JSON.parse(logicalBody) as Extract<BackendLifecycleMessage, { action: "browserHandoff" }>
        const payload = captured.request.payload
        body = JSON.stringify({ ...captured, request: { ...captured.request,
          payload: { action: payload.action, workspaceId: payload.workspaceId, expectedSubject: payload.expectedSubject },
          payloadJson: JSON.stringify(payload),
        } })
      }
      const validation = message.action === "validateExecution"
      const browserMessage = message.action === "browserHandoff"
      const browserPublication = browserMessage && (message.request.kind === "launch" || ["cancel", "dispose", "human_control"].includes(String(message.request.payload.action)))
      const capturedAt = performance.now()
      const messageId = "request" in message
        ? ("operationId" in message.request ? message.request.operationId : message.request.generation)
        : message.action === "wakePromptQueue" ? message.wakeId
          : message.action === "publishRunNotification" ? message.eventId
          : message.action === "listUnpublished" || message.action === "proveTurnCustody" ? message.requestId : message.operationId
      const bodyBytes = Buffer.byteLength(logicalBody)
      if (bodyBytes > CODEVALANCHE_DESKTOP_BACKEND_LIFECYCLE_MAX_REQUEST_BYTES) {
        logger.warn({ msg: "backend lifecycle request refused: too large", ...describeMessageSize(message, bodyBytes) })
        return { ok: false, error: "backend_lifecycle_request_too_large" }
      }
      if (!id.safeParse(messageId).success) {
        logger.warn({ msg: "backend lifecycle request refused: message id invalid", action: message.action, bodyBytes })
        return { ok: false, error: "backend_lifecycle_request_invalid" }
      }
      const browser: BrowserSend | undefined = browserMessage ? { messageId, capturedAt, publication: browserPublication, signal: options.signal,
        timeoutMs: browserPublication ? 3_000 : Math.max(1, Math.min(60_000, options.timeoutMs ?? 60_000)) } : undefined
      return { ok: true, send: signedSend(captured, body, validation, (bytes) => describeMessageSize(message, bytes), browser) }
    },
    /** Astra 131: one live-state register message on this generation's signed lane. */
    captureLiveState(message: CodevalancheDesktopLiveStateMessage): Failure | { ok: true; send(fetchImpl?: FetchLike): Promise<Record<string, unknown>> } {
      const captured = binding
      if (!captured) return { ok: false, error: "backend_lifecycle_not_ready" }
      if (message.generation !== captured.sidecarGeneration) return { ok: false, error: "backend_generation_stale" }
      const body = JSON.stringify(message)
      const describe = (bytes: number) => ({ kind: message.kind, bodyBytes: bytes, limitBytes: CODEVALANCHE_DESKTOP_BACKEND_LIFECYCLE_MAX_REQUEST_BYTES })
      if (Buffer.byteLength(body) > CODEVALANCHE_DESKTOP_BACKEND_LIFECYCLE_MAX_REQUEST_BYTES) {
        logger.warn({ msg: "backend lifecycle request refused: too large", ...describe(Buffer.byteLength(body)) })
        return { ok: false, error: "backend_lifecycle_request_too_large" }
      }
      return { ok: true, send: signedSend(captured, body, false, describe) }
    },
    /** FN-7: one request to the shell's online-account custody on this generation's signed lane. */
    captureAccountCustody(message: CodevalancheDesktopAccountCustodyMessage): Failure | { ok: true; send(fetchImpl?: FetchLike): Promise<Record<string, unknown>> } {
      const captured = binding
      if (!captured) return { ok: false, error: "backend_lifecycle_not_ready" }
      if (message.generation !== captured.sidecarGeneration) return { ok: false, error: "backend_generation_stale" }
      const body = JSON.stringify(message)
      const describe = (bytes: number) => ({ kind: message.kind, op: message.op, bodyBytes: bytes, limitBytes: CODEVALANCHE_DESKTOP_BACKEND_LIFECYCLE_MAX_REQUEST_BYTES })
      if (Buffer.byteLength(body) > CODEVALANCHE_DESKTOP_BACKEND_LIFECYCLE_MAX_REQUEST_BYTES) {
        logger.warn({ msg: "backend lifecycle request refused: too large", ...describe(Buffer.byteLength(body)) })
        return { ok: false, error: "backend_lifecycle_request_too_large" }
      }
      return { ok: true, send: signedSend(captured, body, false, describe, undefined, {
        fetch: accountCustodyFetch, timeoutMs: CODEVALANCHE_DESKTOP_ACCOUNT_CUSTODY_TIMEOUT_MS, responseBytes: CODEVALANCHE_DESKTOP_ACCOUNT_CUSTODY_MAX_RESPONSE_BYTES,
      }) }
    },
  }
}

/**
 * Lot F — F1 (Q104): THE SHELL SAID IT STOPPED SERVING THIS SIDECAR'S PROCESSES.
 *
 * When the shell stops its backend lifecycle authority -- closing the Studio,
 * logging off, or retiring the generation for an update or a replacement -- it
 * drops the generation's key and ends that generation's native children
 * (`backend_lifecycle_control.rs` `stop()` / `retire_generation()`). From then
 * on it answers every request 503 `backend_lifecycle_not_ready`, and it cannot
 * sign that answer any more, so the signature header comes back empty
 * (`proxy/mod.rs`: `sign_response(..).unwrap_or_default()`).
 *
 * That exact answer is told apart from a lost one (a timeout, a reset) so a
 * turn whose harness the shell ended is not read as the harness's own failure.
 * It stays an UNKNOWN answer for every caller -- nothing is trusted from it,
 * nothing is released or retried differently -- and it carries only a hint.
 */
function isShellStoppedServingAnswer(status: number, presentedSignature: string, text: string): boolean {
  if (status !== 503 || presentedSignature !== "") return false
  try {
    const body = JSON.parse(text) as { ok?: unknown; error?: unknown } | null
    return Boolean(body) && body!.ok === false && body!.error === "backend_lifecycle_not_ready"
  } catch {
    return false
  }
}

type Client = ReturnType<typeof createCodevalancheDesktopBackendLifecycleClient>
const CELL = Symbol.for("codevalanche.desktop.backendLifecycle.private.v1")
const cells = globalThis as typeof globalThis & { [CELL]?: Client }
/** Shared by compiled server module copies; exposes methods, never capability data. */
export function getCodevalancheDesktopBackendLifecycleClient(): Client {
  return cells[CELL] ??= createCodevalancheDesktopBackendLifecycleClient()
}

/** Astra 131: the process-wide client's signed lane, as the live-state publisher uses it. */
const liveStateLane: CodevalancheDesktopLiveStateTransport = {
  generation: () => getCodevalancheDesktopBackendLifecycleClient().status().generation,
  send: (message) => requestCodevalancheDesktopLiveStateMessage(message),
}

/** Astra 131: one fence, settle or lease to the shell's live-state register on the current generation. */
async function requestCodevalancheDesktopLiveStateMessage(message: CodevalancheDesktopLiveStateMessage): Promise<Record<string, unknown>> {
  const pending = getCodevalancheDesktopBackendLifecycleClient().captureLiveState(message)
  if (!pending.ok) return pending
  return pending.send()
}
