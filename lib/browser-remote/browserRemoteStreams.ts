import { isCodevalancheAgentApiResponse } from "../agent/codevalancheAgentProtocolParsers.ts"
import { BrowserRemoteError } from "./browserRemoteErrors.mjs"
import {
  CODEVALANCHE_AGENT_RUN_EVENTS_PAGE_MAX_EVENTS,
  CODEVALANCHE_AGENT_RUN_EVENT_DETAIL_MAX_BYTES,
  readCodevalancheAgentRunEventsPage,
  readCodevalancheAgentRunEventDetailChunk,
  decodeCodevalancheAgentRunEventDetail,
  type CodevalancheAgentRunEventsPageGap,
} from "../agent/codevalancheAgentRunEventsPage.ts"
import { hasCodevalancheAgentRunStatusCapability } from "../agent/codevalancheAgentRunStatusTable.ts"
import type { CodevalancheAgentApiResponse } from "../agent/codevalancheAgentApiRuntime.ts"
import { agentMessageRoutes } from "../generated/contracts/agent-message/index.ts"
import { codevalancheRoutePath } from "../generated/contracts/workspace-routes/index.ts"

type BrowserRemoteStreamVisibility = {
  readonly hidden: boolean
  addEventListener(type: "visibilitychange", listener: () => void): void
  removeEventListener(type: "visibilitychange", listener: () => void): void
}

/** Existing buffered companion reads become the client's existing SSE shape. */
export function createBrowserRemoteStreams(jsonFetch: typeof fetch, options: {
  pollMs?: number
  origin?: string
  visibility?: BrowserRemoteStreamVisibility | null
  /** Controlled clock seam; production keeps the abortable timer below. */
  waitForPoll?: (ms: number, signal: AbortSignal) => Promise<void>
} = {}): typeof fetch {
  const pollMs = Math.max(0, Math.min(options.pollMs ?? 1000, 10_000))
  const visibility = options.visibility === undefined ? globalThis.document : options.visibility
  const waitForPoll = options.waitForPoll ?? wait
  const origin = options.origin ?? globalThis.location?.origin ?? "https://browser.local"
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), origin)
    const match = /^\/api\/codevalanche-desktop\/agent\/runs\/([^/]+)\/(run|events)\/stream$/u.exec(url.pathname)
    if (!match || url.origin !== origin) return jsonFetch(input, init)
    const execute = match[2] === "run"
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase()
    if ((execute && method !== "POST") || (!execute && method !== "GET") || [...url.searchParams.keys()].some(key => key !== "afterSeq") || url.searchParams.getAll("afterSeq").length > 1) {
      return Response.json({ ok: false, error: "browser_remote_stream_request_invalid" }, { status: 400 })
    }
    const rawCursor = url.searchParams.get("afterSeq") ?? "0"
    if (!/^(0|[1-9][0-9]*)$/u.test(rawCursor) || !Number.isSafeInteger(Number(rawCursor))) return Response.json({ ok: false, error: "browser_remote_stream_cursor_invalid" }, { status: 400 })
    const runId = decodeURIComponent(match[1]!)
    const controller = new AbortController()
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
    signal?.throwIfAborted()
    const body = init?.body ?? (input instanceof Request && execute ? await input.clone().text() : undefined)
    signal?.throwIfAborted()
    let execution: CodevalancheAgentApiResponse | null = null
    let executionUnknown = false
    let executionReceiptInvalid = false
    let executionStatus: number | null = null
    let executionReceipt: Promise<void> | null = null
    if (execute) {
      // Capture/dispatch ONCE. Channel reconnects only permit fresh event reads.
      executionReceipt = jsonFetch(agentMessageRoutes["runs.execute"].path(runId), { ...init, method: agentMessageRoutes["runs.execute"].method, body, signal: controller.signal }).then(async response => {
        executionStatus = response.status
        const value: unknown = await response.json()
        if (response.status === 202) {
          // This is an accepted write receipt, not an API final result. Keep
          // the captured run and its real durable cursor; never dispatch again.
          executionReceiptInvalid = !isMatchingDetachedReceipt(value, runId)
          return
        }
        if (!isCodevalancheAgentApiResponse(value) || value.runId !== runId) executionUnknown = true
        else execution = value
      }).catch(() => { executionUnknown = true })
    }
    let cursor = Number(rawCursor)
    let nextPollMs = pollMs
    let stopped = false
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null
    const encoder = new TextEncoder()
    const frame = (event: string, data: unknown) => encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    const release = () => { stopped = true; controller.abort(); signal?.removeEventListener("abort", abort) }
    const abort = () => { if (!stopped) { release(); streamController?.error(new DOMException("Browser observation aborted", "AbortError")) } }
    signal?.addEventListener("abort", abort, { once: true })
    const stream = new ReadableStream<Uint8Array>({
      start(output) { streamController = output },
      async pull(output) {
        if (stopped) return
        try {
          // A complete empty head only means caught up for that read. Keep
          // this demand pending: returning without a chunk would strand the
          // reader once WebStreams' queued pullAgain has been spent.
          while (!stopped) {
          await waitUntilVisible(visibility, controller.signal)
          if (stopped) return
          // Once 202 headers exist, its captured identity must be verified
          // before any more reads. Legacy buffered execution can still stream
          // pages while its response has not arrived, always for capturedrunId.
          if (execute && executionStatus === 202) await executionReceipt
          if (executionReceiptInvalid) throw new BrowserRemoteError("browser_remote_execution_receipt_invalid")
          const response = await jsonFetch(`${agentMessageRoutes["runs.events"].path(runId)}?afterSeq=${cursor}&pageVersion=1&pageSize=${CODEVALANCHE_AGENT_RUN_EVENTS_PAGE_MAX_EVENTS}`, { signal: controller.signal, cache: "no-store" })
          const value: unknown = await response.json()
          if (execute && executionStatus === 202) await executionReceipt
          if (executionReceiptInvalid) throw new BrowserRemoteError("browser_remote_execution_receipt_invalid")
          if (!response.ok || !isCodevalancheAgentApiResponse(value) || !value.ok || value.runId !== runId) throw new BrowserRemoteError("browser_remote_stream_read_unavailable")
          const read = readCodevalancheAgentRunEventsPage(value.page, { runId, afterSeq: cursor, pageSize: CODEVALANCHE_AGENT_RUN_EVENTS_PAGE_MAX_EVENTS })
          if (!read.ok) throw new BrowserRemoteError(read.error)
          if (stopped) return
          for (const event of read.page.events) { output.enqueue(frame("agent_event", event)); cursor = event.seq }
          if (read.page.gap) {
            const event = await readDetail(read.page.gap, jsonFetch, controller.signal, visibility)
            if (stopped) return
            output.enqueue(frame("agent_event", event)); cursor = event.seq
          }
          if (cursor !== read.page.nextAfterSeq) throw new BrowserRemoteError("browser_remote_stream_cursor_mismatch")
          const receivedEvents = read.page.events.length > 0 || Boolean(read.page.gap)
          if (receivedEvents) nextPollMs = pollMs
          if (!read.page.complete) return
          if (!value.state) throw new BrowserRemoteError("browser_remote_stream_state_unknown")
          const terminal = hasCodevalancheAgentRunStatusCapability(value.state.status, "terminal")
          if (!execute && terminal) { output.enqueue(frame("observe_end", { reason: "settled" })); release(); output.close(); return }
          if (execute && (terminal || execution)) {
            // The final response is PC evidence, never an invented terminal DTO.
            output.enqueue(frame("final_response", terminal ? value : execution)); release(); output.close(); return
          }
          if (executionUnknown) throw new BrowserRemoteError("browser_remote_execution_delivery_unknown")
          await waitBeforeNextRead(nextPollMs, controller.signal, visibility, waitForPoll)
          // A page that produced data yields to the stream's demand/backpressure.
          // Empty heads instead take another fresh read at the same real cursor.
          if (receivedEvents) return
          nextPollMs = Math.min(nextPollMs * 2, 10_000)
          }
        } catch {
          if (stopped) return
          output.enqueue(frame("error", { message: executionReceiptInvalid ? "browser_remote_execution_receipt_invalid" : executionUnknown ? "browser_remote_execution_delivery_unknown" : "browser_remote_stream_read_unavailable" }))
          release(); output.close()
        }
      },
      cancel() { release() },
    })
    return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } })
  }
}
function isMatchingDetachedReceipt(value: unknown, capturedRunId: string): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const receipt = value as Record<string, unknown>
  return Object.keys(receipt).every(key => ["ok", "accepted", "detached", "runId"].includes(key))
    && receipt.ok === true && receipt.accepted === true && receipt.detached === true && receipt.runId === capturedRunId
}

async function readDetail(gap: CodevalancheAgentRunEventsPageGap, jsonFetch: typeof fetch, signal: AbortSignal,
  visibility: BrowserRemoteStreamVisibility | null | undefined) {
  if (gap.bytes > CODEVALANCHE_AGENT_RUN_EVENT_DETAIL_MAX_BYTES) throw new BrowserRemoteError("browser_remote_detail_too_large")
  const bytes = new Uint8Array(gap.bytes)
  let offset = 0
  let digest: string | undefined
  while (offset < bytes.length) {
    await waitUntilVisible(visibility, signal)
    const journal = gap.ref.journalLogId ? `&journalLogId=${encodeURIComponent(gap.ref.journalLogId)}` : ""
    const response = await jsonFetch(`${codevalancheRoutePath("/api/codevalanche-desktop/agent/runs/:param/events/detail", gap.ref.runId)}?pageVersion=1&seq=${gap.ref.seq}&offset=${offset}${journal}`, { signal, cache: "no-store" })
    const body = await response.json() as { ok?: boolean; detail?: unknown }
    if (!response.ok || body.ok !== true) throw new BrowserRemoteError("browser_remote_detail_unavailable")
    const chunk = readCodevalancheAgentRunEventDetailChunk(body.detail, { gap, offset, ...(digest ? { sha256: digest } : {}) })
    if (!chunk.ok) throw new BrowserRemoteError(chunk.error)
    bytes.set(chunk.bytes, offset); offset = chunk.nextOffset; digest = chunk.sha256
  }
  signal.throwIfAborted()
  const result = await decodeCodevalancheAgentRunEventDetail(bytes, { gap, sha256: digest! })
  if (!result.ok) throw new BrowserRemoteError(result.error)
  return result.event
}
function wait(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const done = () => { signal.removeEventListener("abort", abort); resolve() }
    const timer = setTimeout(done, ms)
    const abort = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); reject(new DOMException("Observation aborted", "AbortError")) }
    signal.addEventListener("abort", abort, { once: true })
  })
}

function waitUntilVisible(visibility: BrowserRemoteStreamVisibility | null | undefined, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  if (!visibility?.hidden) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const cleanup = () => { visibility.removeEventListener("visibilitychange", changed); signal.removeEventListener("abort", aborted) }
    const changed = () => { if (!visibility.hidden) { cleanup(); resolve() } }
    const aborted = () => { cleanup(); reject(new DOMException("Observation aborted", "AbortError")) }
    visibility.addEventListener("visibilitychange", changed)
    signal.addEventListener("abort", aborted, { once: true })
    if (signal.aborted) aborted()
    else changed()
  })
}

async function waitBeforeNextRead(ms: number, signal: AbortSignal,
  visibility: BrowserRemoteStreamVisibility | null | undefined,
  waitForPoll: (ms: number, signal: AbortSignal) => Promise<void>) {
  signal.throwIfAborted()
  if (!visibility) return waitForPoll(ms, signal)
  const poll = new AbortController()
  let hidden = false
  const aborted = () => poll.abort()
  const changed = () => { if (visibility.hidden) { hidden = true; poll.abort() } }
  signal.addEventListener("abort", aborted, { once: true })
  visibility.addEventListener("visibilitychange", changed)
  if (signal.aborted) aborted()
  else changed()
  try {
    await waitForPoll(ms, poll.signal)
  } catch (error) {
    if (!hidden || signal.aborted) throw error
  } finally {
    signal.removeEventListener("abort", aborted)
    visibility.removeEventListener("visibilitychange", changed)
  }
  await waitUntilVisible(visibility, signal)
}
