import { requestCodevalancheRoute } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { codevalancheRunStreamSeats } from "../../../lib/client-runtime/codevalancheRunStreamSeats.ts"
import { attentionReply, panelReads, streamReply } from "../../../lib/generated/contracts/workspace-routes/panel-reads.ts"
import { ProjectsAttentionDiscoverySchema, readProjectsAttentionView,
  type ProjectsAttentionDiscovery, type ProjectsAttentionView, type ProjectsAttentionRevisionHint } from "../../../lib/projects/codevalancheProjectsAttentionView.ts"
import { CODEVALANCHE_AGENT_PROTOCOL_SSE_PROJECTION_BUFFER_CHAR_LIMIT } from "../../../lib/agent/codevalancheAgentProtocolStreamClient.ts"
import { CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import { notificationSessionScope } from "../../../lib/desktop/notifications/notificationStateRead.ts"
import { createStudioEngineProjectDisplay, EMPTY_STUDIO_PROJECTS_ATTENTION, ensureStudioEngineProject,
  type StudioProjectsAttentionState as ProjectsAttentionClientSnapshot, type StudioEngineProjectDisplay } from "./codevalancheStudioEngineState.ts"
import { createStudioProjectsViewRead } from "./codevalancheStudioProjectsViewRead.ts"

export class ProjectsAttentionAuthorizationError extends Error {
  readonly status: 401 | 403
  constructor(status: 401 | 403) { super("projects_attention_authorization_changed"); this.status = status }
}
export type { ProjectsAttentionClientSnapshot }
export type ProjectsAttentionTransport = {
  read(signal: AbortSignal): Promise<unknown>
  observe(input: { signal: AbortSignal; onHint(value: ProjectsAttentionRevisionHint): void; onUnavailable(error: unknown): void; onReady?(): void }): () => void
}
/** Ș3: a read that hangs ends after a minute and shows the stale state with Try again. */
const PROJECTS_ATTENTION_READ_TIMEOUT_MS = panelReads.attention.deadlines.readMs
/** Ș3: a dropped stream reconnects by itself after 1 s, 2 s, 4 s … at most 30 s; a stream that comes back resets it. */
const PROJECTS_ATTENTION_RECONNECT_LADDER_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000] as const
type ProjectsAttentionClock = { schedule(fire: () => void, ms: number): unknown; cancel(handle: unknown): void }
const SYSTEM_CLOCK: ProjectsAttentionClock = {
  schedule: (fire, ms) => setTimeout(fire, ms),
  cancel: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
}
const UNAVAILABLE: ProjectsAttentionClientSnapshot = Object.freeze({ phase: "stale", view: null })
export const readPendingStudioProjectsAttention = () => EMPTY_STUDIO_PROJECTS_ATTENTION
export const readUnavailableStudioProjectsAttention = () => UNAVAILABLE
// A stream hint carries only the view revisions. Ignore additional frame fields.
const revisionHint = streamReply.strip()
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value)
function authorization(response: Response) {
  if (response.status === 401 || response.status === panelReads.forbidden.status) throw new ProjectsAttentionAuthorizationError(response.status)
  if (!response.ok) throw new CodevalancheStudioError("projects_attention_unavailable")
}
function defaultTransport(descriptor: ProjectsAttentionDiscovery, clock: ProjectsAttentionClock): ProjectsAttentionTransport {
  const headers = { "X-Codevalanche-Projects-View": descriptor.scopeKey }
  return {
    async read(signal) {
      const response = await requestCodevalancheRoute(descriptor.readUrl, { cache: "no-store", signal, timeoutMs: PROJECTS_ATTENTION_READ_TIMEOUT_MS, headers }); authorization(response)
      const value: unknown = await response.json()
      if (response.status !== panelReads.attention.status || !record(value) || !attentionReply.shape.ok.safeParse(value.ok).success) throw new CodevalancheStudioError("projects_attention_unavailable")
      const { ok: _ok, ...view } = value; return view
    },
    observe(input) {
      const controller = new AbortController(), abort = () => controller.abort(input.signal.reason)
      input.signal.addEventListener("abort", abort, { once: true })
      const releaseSeat = codevalancheRunStreamSeats.holdFixed()
      // The setup deadline ends at headers. The open event stream keeps its lifetime signal.
      const handshake = clock.schedule(() => {
        if (controller.signal.aborted) return
        const failure = new CodevalancheStudioError("projects_attention_stream_unavailable")
        controller.abort(failure)
        input.onUnavailable(failure)
      }, panelReads.stream.deadlines.handshakeMs)
      void (async () => {
        const response = await requestCodevalancheRoute(descriptor.streamUrl, {
          cache: "no-store", signal: controller.signal, headers, timeoutMs: panelReads.stream.deadlines.streamMs,
        }).finally(() => clock.cancel(handshake))
        if (controller.signal.aborted) { void response.body?.cancel().catch(() => {}); return }
        if (!response.ok) void response.body?.cancel().catch(() => {})
        authorization(response)
        const media = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase()
        // Some earlier transports did not expose a content type.
        if (response.status !== panelReads.stream.status || (media !== undefined && media !== panelReads.stream.media)) {
          void response.body?.cancel().catch(() => {})
          throw new CodevalancheStudioError("projects_attention_stream_unavailable")
        }
        const reader = response.body?.getReader(); if (!reader) throw new CodevalancheStudioError("projects_attention_stream_unavailable")
        const cancel = () => { void reader.cancel().catch(() => {}) }
        controller.signal.addEventListener("abort", cancel, { once: true })
        const decoder = new TextDecoder(); let buffer = ""
        try {
          // The server has installed its observer before exposing headers. Catch up again to close initial-read/subscribe ordering.
          input.onReady?.()
          while (!controller.signal.aborted) {
            const part = await reader.read(); if (part.done || controller.signal.aborted) break
            buffer += decoder.decode(part.value, { stream: true })
            if (buffer.length > CODEVALANCHE_AGENT_PROTOCOL_SSE_PROJECTION_BUFFER_CHAR_LIMIT) throw new CodevalancheStudioError("projects_attention_stream_overflow")
            let separator: RegExpExecArray | null
            while (!controller.signal.aborted && (separator = /\r?\n\r?\n/u.exec(buffer))) {
              const frame = buffer.slice(0, separator.index); buffer = buffer.slice(separator.index + separator[0].length)
              const data = frame.split(/\r?\n/u).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n")
              if (!data) continue
              const hint = revisionHint.safeParse(JSON.parse(data))
              if (hint.success) input.onHint(hint.data)
            }
          }
          if (!controller.signal.aborted) throw new CodevalancheStudioError("projects_attention_stream_ended")
        } finally {
          controller.signal.removeEventListener("abort", cancel)
          await reader.cancel().catch(() => {})
          reader.releaseLock()
        }
      })().catch(error => { if (!controller.signal.aborted) input.onUnavailable(error) })
      return () => {
        clock.cancel(handshake)
        input.signal.removeEventListener("abort", abort)
        controller.abort()
        releaseSeat()
      }
    },
  }
}
function stableView(previous: ProjectsAttentionView | null, next: ProjectsAttentionView): ProjectsAttentionView {
  return { ...next, blocks: next.blocks.map(block => {
    const old = previous?.blocks.find(value => value.blockRef === block.blockRef && value.messageId === block.messageId)
    const items = block.items.map(item => { const kept = old?.items.find(value => value.itemId === item.itemId
      && value.requestRevision === item.requestRevision && value.requestReceiptRef === item.requestReceiptRef)
      return kept && JSON.stringify(kept) === JSON.stringify(item) ? kept : item })
    return old && JSON.stringify(old) === JSON.stringify({ ...block, items }) ? old : { ...block, items }
  }) }
}
/** Selected read state only: hints and DTOs never approve a request or dispatch work. */
export function createCodevalancheStudioProjectsAttentionStore(raw: ProjectsAttentionDiscovery, supplied?: ProjectsAttentionTransport,
  clock: ProjectsAttentionClock = SYSTEM_CLOCK,
  ownership?: { display: StudioEngineProjectDisplay; overviewObserved(): void; overviewChanged(): void }) {
  const descriptor = ProjectsAttentionDiscoverySchema.parse(raw), transport = supplied ?? defaultTransport(descriptor, clock)
  const sessionScope = notificationSessionScope()
  const isCurrentSession = () => sessionScope === notificationSessionScope()
  const display = ownership?.display ?? createStudioEngineProjectDisplay()
  const overview = createStudioProjectsViewRead(descriptor, display, "overview", isCurrentSession, ownership?.overviewChanged)
  const library = createStudioProjectsViewRead(descriptor, display, "library", isCurrentSession)
  const listeners = new Set<() => void>(), materialized = new Set<() => void>()
  let controller: AbortController | null = null, releaseStream: (() => void) | undefined
  let streamFailed = false
  let generation = 0, inFlight: Promise<void> | null = null, again = false, denied = false
  let materializationSeen = descriptor.materializationRevision ?? 0
  let reconnectTimer: unknown = null, reconnectAttempt = 0
  const stopReconnect = () => { if (reconnectTimer !== null) clock.cancel(reconnectTimer); reconnectTimer = null }
  // Before Ș3 a dropped stream left the block stale until the person pressed Try again.
  const reconnectLater = () => {
    if (reconnectTimer !== null || denied || !listeners.size) return
    const waitMs = PROJECTS_ATTENTION_RECONNECT_LADDER_MS[Math.min(reconnectAttempt++, PROJECTS_ATTENTION_RECONNECT_LADDER_MS.length - 1)]
    reconnectTimer = clock.schedule(() => { reconnectTimer = null; restart() }, waitMs)
  }
  const publish = (next: ProjectsAttentionClientSnapshot) => {
    display.attention = next
    overview.follow(next)
    library.follow(next)
    for (const listener of [...listeners]) listener()
  }
  const unavailable = (error: unknown) => {
    if (!isCurrentSession()) return
    if (error instanceof ProjectsAttentionAuthorizationError) {
      denied = true; generation++; controller?.abort(); releaseStream?.(); releaseStream = undefined
      stopReconnect()
      publish({ phase: "denied", view: null })
    } else if (listeners.size) { publish({ phase: "stale", view: display.attention.view }); reconnectLater() }
  }
  function refresh(): Promise<void> {
    if (!controller || denied || !listeners.size || !isCurrentSession()) return Promise.resolve()
    if (inFlight) { again = true; return inFlight }
    const ticket = generation, current = controller
    const task = (async () => {
      do {
        again = false
        try {
          const next = readProjectsAttentionView(await transport.read(current.signal))
          if (current.signal.aborted || ticket !== generation || denied || !listeners.size || !isCurrentSession()) return
          if (next.blocks.some(block => block.conversationId !== descriptor.conversationId)
            || new Set(next.blocks.map(block => block.blockRef)).size !== next.blocks.length) throw new CodevalancheStudioError("projects_attention_view_scope_mismatch")
          const previous = display.attention.view
          if (previous && (next.registryRevision < previous.registryRevision || next.materializationRevision < previous.materializationRevision)) continue
          const view = stableView(previous, next)
          publish({ phase: streamFailed ? "stale" : "ready", view })
          if (view.materializationRevision > materializationSeen) {
            materializationSeen = view.materializationRevision
            for (const changed of [...materialized]) changed()
          }
        } catch (error) { if (!current.signal.aborted && ticket === generation) unavailable(error) }
      } while (again && !current.signal.aborted && ticket === generation && !denied)
    })()
    inFlight = task
    void task.finally(() => { if (inFlight === task) inFlight = null })
    return task
  }
  const start = () => {
    if (controller || denied || !isCurrentSession()) return
    controller = new AbortController(); generation++
    streamFailed = false
    const ticket = generation
    releaseStream = transport.observe({ signal: controller.signal,
      onHint: hint => { if (ticket !== generation || streamFailed) return
        if (hint.registryRevision > (display.attention.view?.registryRevision ?? -1)
        || hint.materializationRevision > (display.attention.view?.materializationRevision ?? -1)) void refresh() },
      onReady: () => {
        if (ticket !== generation) return
        streamFailed = false
        reconnectAttempt = 0
        void refresh()
      },
      onUnavailable: error => {
        if (ticket !== generation) return
        streamFailed = true
        unavailable(error)
      } })
    void refresh()
  }
  function restart() {
    if (denied || !listeners.size || !isCurrentSession()) return
    generation++; controller?.abort(); controller = null; releaseStream?.(); releaseStream = undefined; inFlight = null
    start()
  }
  function stop() {
    generation++; controller?.abort(); controller = null; releaseStream?.(); releaseStream = undefined
    stopReconnect(); reconnectAttempt = 0
    streamFailed = false
    again = false; inFlight = null; display.attention = EMPTY_STUDIO_PROJECTS_ATTENTION; denied = false
    materializationSeen = descriptor.materializationRevision ?? 0
    overview.stop()
    library.stop()
  }
  function subscribe(listener: () => void) {
    const subscribed = () => listener()
    listeners.add(subscribed); start()
    return () => {
      if (!listeners.delete(subscribed)) return
      if (!listeners.size) stop()
    }
  }
  function selectView(view: typeof overview, observed?: () => void) {
    return {
      getSnapshot: view.getSnapshot,
      refresh: view.refresh,
      subscribe(listener: () => void) {
        observed?.()
        const releaseView = view.subscribe(listener)
        const releaseAttention = subscribe(() => {})
        return () => { releaseView(); releaseAttention() }
      },
    }
  }
  return {
    getSnapshot: () => isCurrentSession() ? display.attention : EMPTY_STUDIO_PROJECTS_ATTENTION,
    subscribe,
    subscribeMaterialization(listener: () => void) { materialized.add(listener); return () => { materialized.delete(listener) } },
    overview: selectView(overview, ownership?.overviewObserved),
    library: selectView(library),
    stop,
    refresh,
    retry() { stopReconnect(); restart() },
  }
}
/** Every block/pane of the same authorized coordinator view shares one stream and catch-up read. */
export function getCodevalancheStudioProjectsAttentionStore(descriptor: ProjectsAttentionDiscovery) {
  return ensureStudioEngineProject(descriptor, (display, overviewObserved, overviewChanged) =>
    createCodevalancheStudioProjectsAttentionStore(descriptor, undefined, undefined, { display, overviewObserved, overviewChanged }))
}
