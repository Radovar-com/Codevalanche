import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRouteFetchWithin } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { useCallback, useEffect, useRef, useState, type RefObject } from "react"
import {
  fetchCodevalancheDesktopHarnessCommands,
  unavailableCodevalancheHarnessCommands,
  type CodevalancheDesktopHarnessCommands,
  type CodevalancheDesktopHarnessCommandsInput,
} from "@/lib/desktop/codevalancheDesktopHarnessCommandsClient"
import {
  decideSlashCatalogDemand,
  EMPTY_CODEVALANCHE_STUDIO_SLASH_CATALOG_ENTRY,
  type CodevalancheStudioSlashCatalogEntry,
} from "./codevalancheStudioSlashCatalogFreshness"

// 28 Nov 2026 (Ș3): through the door, so a request the engine never answers ends at 35 s.
const requestRouteWithin = codevalancheRouteFetchWithin(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)

/** The one request in flight. Only the object that is still `pendingRef.current` may publish or clear it. */
type PendingCatalogRequest = {
  binding: string
  promise: Promise<CodevalancheDesktopHarnessCommands>
  controller: AbortController
  /** An event (run went idle) happened while this was in flight: what it brings is already a generation behind. */
  expireOnLanding: boolean
}

/**
 * QSV-03a. The composer's single owner of the slash catalog: what the menu lists, what a typed
 * command is read against and what the compact control checks. Three things are kept apart that a
 * single string latch used to conflate:
 *
 * - authority  (`binding`): who the answer belongs to; a different binding never reuses it;
 * - age        (`receivedAtMs`): when THIS client received it, read against an injectable clock;
 * - generation (the pending object): which request may still publish. A late answer from an
 *   earlier request of the same binding, or of an earlier binding, publishes nothing.
 *
 * Requests start only from an explicit action (opening the menu, the compact control, a typed
 * command's preparation) and are shared: a fresh answer is reused, one in flight is joined.
 * Nothing here polls, and typing in an open menu never calls in.
 */
export function useCodevalancheStudioSlashCatalog(options: {
  binding: string
  currentBindingRef: RefObject<string>
  request: CodevalancheDesktopHarnessCommandsInput | null
  /** Receive-time clock; tests control it. Defaults to the browser clock. */
  now?: () => number
}) {
  const [entry, setEntry] = useState<CodevalancheStudioSlashCatalogEntry>(EMPTY_CODEVALANCHE_STUDIO_SLASH_CATALOG_ENTRY)
  // Decisions read the ref: two explicit actions in one event must see each other's request.
  const entryRef = useRef(entry)
  const pendingRef = useRef<PendingCatalogRequest | null>(null)
  const latest = useRef(options)
  latest.current = options
  const publish = useCallback((next: CodevalancheStudioSlashCatalogEntry) => { entryRef.current = next; setEntry(next) }, [])

  // The request belongs to its binding: leaving it (or the panel) ends it.
  useEffect(() => () => {
    const pending = pendingRef.current
    pendingRef.current = null
    pending?.controller.abort()
  }, [options.binding])

  const startRequest = useCallback((): PendingCatalogRequest | null => {
    const { binding, request, currentBindingRef, now } = latest.current
    if (!request || currentBindingRef.current !== binding) return null
    const controller = new AbortController()
    const promise = fetchCodevalancheDesktopHarnessCommands(request, { fetchImpl: requestRouteWithin, signal: controller.signal })
      .catch(() => unavailableCodevalancheHarnessCommands(request))
    const pending: PendingCatalogRequest = { binding, promise, controller, expireOnLanding: false }
    pendingRef.current = pending
    const previous = entryRef.current
    // The same binding keeps listing what it has while the answer is on its way.
    publish(previous.binding === binding ? { ...previous, status: "loading" } : { binding, status: "loading", commands: [] })
    void promise.then((catalog) => {
      if (pendingRef.current !== pending) return
      pendingRef.current = null
      if (controller.signal.aborted || currentBindingRef.current !== binding) return
      publish({
        binding, status: catalog.status, commands: catalog.status === "ready" || catalog.status === "partial" ? catalog.commands : [], catalog,
        receivedAtMs: pending.expireOnLanding || catalog.status === "unavailable" ? null : (now ?? Date.now)(),
      })
    })
    return pending
  }, [publish])

  /** The catalog this binding should act on now, or null when it was superseded or cannot be asked for. */
  const ensureCatalog = useCallback(async (): Promise<CodevalancheDesktopHarnessCommands | null> => {
    const { binding, request, currentBindingRef, now } = latest.current
    if (!request || currentBindingRef.current !== binding) return null
    const demand = decideSlashCatalogDemand({ entry: entryRef.current, binding, pendingBinding: pendingRef.current?.binding ?? null, nowMs: (now ?? Date.now)() })
    if (demand === "reuse") return entryRef.current.catalog ?? null
    const pending = demand === "share" ? pendingRef.current : startRequest()
    if (!pending) return null
    const catalog = await pending.promise
    return pending.controller.signal.aborted || currentBindingRef.current !== binding ? null : catalog
  }, [startRequest])

  /** An explicit opening: fresh reuses, in flight joins, otherwise the one new request. */
  const requestCatalog = useCallback(() => { void ensureCatalog() }, [ensureCatalog])

  /** An event made what is held a generation behind; the next explicit action asks again. */
  const expireCatalog = useCallback(() => {
    const held = entryRef.current
    if (held.catalog && held.receivedAtMs !== null) publish({ ...held, receivedAtMs: null })
    if (pendingRef.current) pendingRef.current.expireOnLanding = true
  }, [publish])

  /**
   * A listed prompt source changed or vanished: the server just dropped its copy of this scope, so
   * ask once more (read-only) and let the user invoke again on purpose. A request already in flight
   * started before the refusal and may carry the old listing, so the new one supersedes it.
   */
  const refreshAfterSourceChange = useCallback(() => {
    const stale = pendingRef.current
    if (stale) { pendingRef.current = null; stale.controller.abort() }
    const held = entryRef.current
    if (held.catalog) publish({ ...held, receivedAtMs: null })
    startRequest()
  }, [publish, startRequest])

  return { entry, ensureCatalog, requestCatalog, expireCatalog, refreshAfterSourceChange }
}
