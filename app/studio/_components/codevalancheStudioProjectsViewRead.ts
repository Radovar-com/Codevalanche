import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRouteFetchWithin } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { codevalancheProjectsRoute, type ProjectsAttentionDiscovery } from "../../../lib/projects/codevalancheProjectsAttentionView.ts"
import { readProjectsLibrary } from "../../../lib/generated/contracts/workspace-routes/project-reads.ts"
import { readProjectsOverview } from "../../../lib/generated/contracts/workspace-routes/project-views.ts"
import { recoverStudioRead } from "./boot/codevalancheStudioReadRecovery.ts"
import { CodevalancheStudioError, isCodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import type { StudioProjectsAttentionState, StudioEngineProjectDisplay, StudioProjectsPanelSnapshot } from "./codevalancheStudioEngineState.ts"

const requestRouteWithin = codevalancheRouteFetchWithin(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)
type Panel = "overview" | "library"
const loading: StudioProjectsPanelSnapshot = Object.freeze({ phase: "loading", overview: null, library: null })
const denied: StudioProjectsPanelSnapshot = Object.freeze({ ...loading, phase: "denied" })
const failed: StudioProjectsPanelSnapshot = Object.freeze({ ...loading, phase: "error" })

/** One read slot belongs to a scoped engine view, independent of how many panels select it. */
export function createStudioProjectsViewRead(
  descriptor: ProjectsAttentionDiscovery,
  display: StudioEngineProjectDisplay,
  panel: Panel,
  isCurrentSession: () => boolean,
  changed?: () => void,
) {
  const { scopeKey, workspaceId, conversationId } = descriptor
  const listeners = new Set<() => void>()
  let targetRevision: number | null = null
  let settledRevision: number | null = null
  let inFlight: { revision: number; controller: AbortController } | null = null
  let refreshRequested = false
  let authorityDenied = false

  function publish(next: StudioProjectsPanelSnapshot) {
    if (display[panel] === next) return
    display[panel] = next
    changed?.()
    for (const listener of [...listeners]) listener()
  }

  async function read(signal: AbortSignal): Promise<StudioProjectsPanelSnapshot> {
    const query = new URLSearchParams({ view: panel, conversationId })
    const response = await requestRouteWithin(`${codevalancheProjectsRoute(workspaceId)}?${query}`,
      { cache: "no-store", signal, headers: { "X-Codevalanche-Projects-View": scopeKey } })
    if (response.status === 401 || response.status === 403) throw new CodevalancheStudioError("denied")
    const data: unknown = await response.json()
    if (!response.ok || !data || typeof data !== "object" || !("ok" in data) || data.ok !== true
      || !("view" in data) || !data.view || typeof data.view !== "object") throw new CodevalancheStudioError("unavailable")
    if (panel === "overview") {
      const result = readProjectsOverview(data, workspaceId, conversationId)
      if (result) return { ...loading, phase: "ready", overview: result.overview, readAtMs: Date.now(),
        ...(result.incomplete ? { refreshFailed: true } : {}) }
    } else {
      const result = readProjectsLibrary(data)
      if (result) return { ...loading, phase: "ready", library: result.library, readAtMs: Date.now(),
        ...(result.incomplete ? { refreshFailed: true } : {}) }
    }
    throw new CodevalancheStudioError("unavailable")
  }

  function startRead() {
    if (inFlight || targetRevision === null || !listeners.size || !isCurrentSession()
      || (targetRevision === settledRevision && !refreshRequested)) return
    const revision = targetRevision
    const controller = new AbortController()
    inFlight = { revision, controller }
    refreshRequested = false
    if (display[panel]?.phase !== "ready") publish(loading)
    void recoverStudioRead(read, { signal: controller.signal })
      .catch(error => isCodevalancheStudioError(error, "denied") ? denied : failed)
      .then(next => {
        if (controller.signal.aborted || targetRevision === null || !isCurrentSession()) return
        // A newer revision arrived meanwhile: a good answer still shows, then the next read follows it (N30).
        // Waiting for a quiet moment kept old numbers on the screen for as long as the team was busy.
        if (revision !== targetRevision && next.phase !== "ready") return
        settledRevision = revision
        // F01: a read that fails after a good one keeps what was last known, marked with when it was read;
        // an empty list would say "nothing to solve".
        const known = display[panel]
        publish(next.phase === "error" && known?.phase === "ready" ? { ...known, refreshFailed: true } : next)
      })
      .finally(() => { inFlight = null; startRead() })
  }

  return {
    getSnapshot: () => isCurrentSession() ? display[panel] : null,
    subscribe(listener: () => void) {
      const subscribed = () => listener()
      listeners.add(subscribed)
      // The authorized view can answer even when its independent Attention read is unavailable.
      if (!authorityDenied) targetRevision ??= settledRevision ?? -1
      startRead()
      return () => {
        listeners.delete(subscribed)
        if (!listeners.size) {
          inFlight?.controller.abort()
          refreshRequested = false
          if (display[panel]?.phase !== "ready") settledRevision = null
        }
      }
    },
    follow(control: StudioProjectsAttentionState) {
      authorityDenied = control.phase === "denied"
      if (authorityDenied) {
        targetRevision = settledRevision = null
        refreshRequested = false
        inFlight?.controller.abort()
        publish(denied)
        return
      }
      if (control.phase === "loading" && !control.view) return
      targetRevision = control.view?.registryRevision ?? -1
      // The first confirmation replaces a provisional read before it can consume its own deadline.
      if (inFlight?.revision === -1 && targetRevision !== -1) inFlight.controller.abort()
      startRead()
    },
    refresh() { if (listeners.size) { refreshRequested = true; startRead() } },
    stop() { targetRevision = null; refreshRequested = false; authorityDenied = false; inFlight?.controller.abort() },
  }
}
