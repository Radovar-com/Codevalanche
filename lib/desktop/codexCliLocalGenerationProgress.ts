import { buildCodevalancheHarnessGenerationSpeedEnvelope } from "../agent/codevalancheAgentHarnessTelemetry.ts"
import { createCodevalancheOutboundFetch } from "../runtime/codevalancheOutboundHttpClient.ts"
import { opaqueLocalCorrelationId } from "./local-models/codexCliManagedLocalInstance.ts"

export type ManagedLocalProgressFetch = (
  url: string,
  init: { readonly headers: Readonly<Record<string, string>>; readonly signal: AbortSignal },
) => Promise<Response>

/** The engine's own loopback surface, through the outbound door like every other runtime read. */
const managedLocalProgressFetch: ManagedLocalProgressFetch = createCodevalancheOutboundFetch("loopback_runtime")

/** One poll may never outlive this; a stuck socket is a failed poll, not a stuck poller. */
export const MANAGED_LOCAL_PROGRESS_FETCH_TIMEOUT_MS = 2_000
export const MANAGED_LOCAL_PROGRESS_MAX_BACKOFF_MS = 15_000
/** Progress never owns the run verdict: an engine that keeps not answering ends the POLLER, not the run. */
export const MANAGED_LOCAL_PROGRESS_MAX_CONSECUTIVE_FAILURES = 6

/** Owned by a managed-local run; callers stop it at the same boundary as its lease. */
export function startManagedLocalGenerationProgress(input: {
  readonly baseUrl: string; readonly token: string; readonly runId: string
  readonly signal: AbortSignal; readonly emit: (line: string) => void
  readonly fetchImpl?: ManagedLocalProgressFetch; readonly intervalMs?: number
  readonly fetchTimeoutMs?: number
}): () => void {
  const origin = new URL(input.baseUrl)
  if (origin.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname)) return () => {}
  // The same opaque id the facade journals (`X-Codevalanche-Run-Id`).
  const url = new URL(`/generation-progress?runId=${opaqueLocalCorrelationId(input.runId)}`, origin)
  const fetchImpl = input.fetchImpl ?? managedLocalProgressFetch
  const interval = input.intervalMs ?? 1000
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined, last = "", failures = 0
  const stop = () => { controller.abort(); clearTimeout(timer); input.signal.removeEventListener("abort", stop) }
  const poll = async () => {
    let answered = false
    try {
      const attempt = AbortSignal.any([controller.signal, AbortSignal.timeout(input.fetchTimeoutMs ?? MANAGED_LOCAL_PROGRESS_FETCH_TIMEOUT_MS)])
      const response = await fetchImpl(url.href, { headers: { Authorization: `Bearer ${input.token}` }, signal: attempt })
      if (response.ok) {
        const value: unknown = await response.json()
        answered = true
        const line = buildCodevalancheHarnessGenerationSpeedEnvelope({ source: "codex_cli", usage: value })
        if (line && line !== last && !controller.signal.aborted) { last = line; input.emit(`${line}\n`) }
      } else {
        void response.body?.cancel().catch(() => undefined)
      }
    } catch { /* Progress never owns the run verdict. */ }
    if (controller.signal.aborted) return
    failures = answered ? 0 : failures + 1
    if (failures >= MANAGED_LOCAL_PROGRESS_MAX_CONSECUTIVE_FAILURES) { stop(); return }
    const delay = failures === 0 ? interval : Math.min(MANAGED_LOCAL_PROGRESS_MAX_BACKOFF_MS, interval * 2 ** failures)
    timer = setTimeout(() => { void poll() }, delay)
  }
  if (input.signal.aborted) stop()
  else { input.signal.addEventListener("abort", stop, { once: true }); void poll() }
  return stop
}
