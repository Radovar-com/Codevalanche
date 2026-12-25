"use client"
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react"
import { requestCodevalancheRoute } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { subscribeToCodevalancheSession } from "../../../lib/codevalanche/session/codevalancheSessionStore.ts"
import { notificationSessionScope } from "../../../lib/desktop/notifications/notificationStateRead.ts"
import { codevalancheProjectsRoute, ProjectsAttentionDiscoverySchema, type ProjectsAttentionDiscovery } from "../../../lib/projects/codevalancheProjectsAttentionView.ts"
import { CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import { getCodevalancheStudioProjectsAttentionStore } from "./codevalancheStudioProjectsAttentionStore.ts"

/** `retrying`: the last read failed and another one is on its way, so there is no answer yet. */
type DiscoverySnapshot = Readonly<{ descriptor: ProjectsAttentionDiscovery | null; unavailable: boolean; retrying?: boolean }>
const pending: DiscoverySnapshot = Object.freeze({ descriptor: null, unavailable: false })
const unavailable: DiscoverySnapshot = Object.freeze({ descriptor: null, unavailable: true })
const failedRead: DiscoverySnapshot = Object.freeze({ descriptor: null, unavailable: true, retrying: true })
const readPending = () => pending
/** A project whose Coordinator could not be looked up is asked about again while someone shows it. */
const DISCOVERY_RETRY_MS = 5_000
const noSession = () => null
const noSubscription = () => () => {}

type Probe = { controller: AbortController; listeners: Set<() => void>; snapshot: DiscoverySnapshot; retry?: ReturnType<typeof setTimeout> }
const probes = new Map<string, Probe>()

async function readDiscovery(workspaceId: string, conversationId: string, signal: AbortSignal): Promise<DiscoverySnapshot> {
  const query = new URLSearchParams({ attentionDiscovery: "1", conversationId })
  const route = codevalancheProjectsRoute(workspaceId)
  const response = await requestCodevalancheRoute(`${route}?${query}`,
    { cache: "no-store", signal })
  if (response.status === 401 || response.status === 403 || response.status === 404) return unavailable
  if (!response.ok) throw new CodevalancheStudioError("projects_attention_unavailable")
  const body: unknown = await response.json()
  if (!body || typeof body !== "object" || !("ok" in body) || body.ok !== true || !("discovery" in body)) return unavailable
  const parsed = ProjectsAttentionDiscoverySchema.safeParse(body.discovery)
  if (!parsed.success || parsed.data.workspaceId !== workspaceId || parsed.data.conversationId !== conversationId) return unavailable
  return { descriptor: parsed.data, unavailable: false }
}

/** All mounted fallback readers see the same discovery answer. The last reader owns cancellation. */
function subscribeDiscovery(key: string, scope: string, workspaceId: string, conversationId: string, notify: () => void) {
  let probe = probes.get(key)
  if (!probe) {
    probe = { controller: new AbortController(), listeners: new Set(), snapshot: pending }
    probes.set(key, probe)
  }
  const current = probe
  const listener = () => notify()
  const shouldRead = !current.listeners.size || current.snapshot.unavailable
  current.listeners.add(listener)
  if (shouldRead) {
    current.snapshot = pending
    clearTimeout(current.retry)
    const signal = current.controller.signal
    const read = (): void => void Promise.allSettled([readDiscovery(workspaceId, conversationId, signal)]).then(([answer]) => {
      const snapshot = answer.status === "fulfilled" ? answer.value : null
      if (signal.aborted || notificationSessionScope() !== scope) return
      current.snapshot = snapshot ?? failedRead
      // A read that failed is not an answer: without another one the project's requests stay unseen until it is reopened.
      if (!snapshot) {
        clearTimeout(current.retry)
        current.retry = setTimeout(read, DISCOVERY_RETRY_MS)
      }
      for (const changed of current.listeners) changed()
    })
    read()
  }
  return () => {
    current.listeners.delete(listener)
    if (!current.listeners.size && probes.get(key) === current) {
      probes.delete(key)
      clearTimeout(current.retry)
      current.controller.abort()
    }
  }
}

export function useCodevalancheStudioProjectsAttentionDiscovery(input: {
  workspaceId: string; conversationId: string | null; provided?: ProjectsAttentionDiscovery | null; probeEnabled?: boolean
}) {
  const { workspaceId, conversationId, provided } = input
  const validScope = !!(workspaceId && conversationId)
  const sessionScope = useSyncExternalStore(validScope ? subscribeToCodevalancheSession : noSubscription, notificationSessionScope, noSession)
  const supplied = sessionScope && provided?.workspaceId === workspaceId && provided.conversationId === conversationId ? provided : null
  const key = sessionScope && validScope && input.probeEnabled !== false && !supplied
    ? JSON.stringify([sessionScope, workspaceId, conversationId]) : null
  const subscribe = useCallback((listener: () => void) =>
    key && sessionScope && conversationId && notificationSessionScope() === sessionScope
      ? subscribeDiscovery(key, sessionScope, workspaceId, conversationId, listener) : noSubscription(),
  [key, sessionScope, workspaceId, conversationId])
  const result = useSyncExternalStore(subscribe, () => key ? probes.get(key)?.snapshot ?? pending : pending, readPending)
  return { discovery: supplied ?? result.descriptor, unavailable: result.unavailable, retrying: result.retrying === true, sessionScope }
}

export function useCodevalancheStudioProjectsAttentionStore(discovery: ProjectsAttentionDiscovery | null) {
  const sessionScope = useSyncExternalStore(discovery ? subscribeToCodevalancheSession : noSubscription, notificationSessionScope, noSession)
  return useMemo(() => sessionScope && discovery ? getCodevalancheStudioProjectsAttentionStore(discovery) : null,
    [sessionScope, discovery?.scopeKey, discovery?.workspaceId, discovery?.conversationId])
}

export function useCodevalancheStudioProjectsAttention(input: {
  workspaceId: string; conversationId: string | null; provided?: ProjectsAttentionDiscovery; probeEnabled?: boolean; onMaterialized(): void
}) {
  const callback = useRef(input.onMaterialized)
  callback.current = input.onMaterialized
  const { discovery } = useCodevalancheStudioProjectsAttentionDiscovery(input)
  const store = useCodevalancheStudioProjectsAttentionStore(discovery)
  useEffect(() => {
    if (!store) return
    const releaseMaterialized = store.subscribeMaterialization(() => callback.current())
    const release = store.subscribe(() => {}) // Also discovers the first materialized block when none is mounted.
    return () => { releaseMaterialized(); release() }
  }, [store])
  return discovery
}
