"use client"

import { useSyncExternalStore } from "react"
import { createCodevalancheDesktopSettingsReadOrder } from "../../../lib/desktop/settings/codevalancheDesktopSettingsReadOrder.ts"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, requestCodevalancheRoute } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { terminalShellsRequest } from "../../../lib/generated/contracts/workspace-routes/desktop-information-routes.ts"
import type { CodevalancheDesktopDetectedShell } from "../../../lib/desktop/codevalancheDesktopTerminalShellCatalog.ts"
import { readDetectedShells } from "../../../lib/desktop/readDetectedShells.ts"

type Probe = {
  shells: readonly CodevalancheDesktopDetectedShell[]
  failure: "timeout" | "unavailable" | "invalid" | "refused" | null
}

async function probe(): Promise<Probe> {
  const request = terminalShellsRequest
  try {
    const response = await requestCodevalancheRoute(request.path, {
      method: request.method, cache: "no-store", timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS,
    })
    // The detector only writes a 200 frame. The ingress may refuse the request
    // or relay to an unavailable host without a detector body.
    if (!response.ok) return { shells: [], failure: response.status >= 400 && response.status < 500 ? "refused" : "unavailable" }
    if (response.status !== request.statuses[0]) return { shells: [], failure: "invalid" }
    const shells = readDetectedShells(await response.json())
    return shells ? { shells, failure: null } : { shells: [], failure: "invalid" }
  } catch (error) {
    const timeout = error && typeof error === "object" && "code" in error && error.code === "native_request_timeout"
    return { shells: [], failure: timeout ? "timeout" : error instanceof SyntaxError ? "invalid" : "unavailable" }
  }
}

// Both surfaces use the same live list. A retry in Settings must change what
// the next terminal actually launches. No shell paths survive the last reader.
const order = createCodevalancheDesktopSettingsReadOrder()
const listeners = new Set<() => void>()
let snapshot: Probe | null = null

function refresh() {
  const request = order.begin()
  void probe().then(next => {
    if (!order.isCurrent(request)) return
    snapshot = next
    for (const listener of listeners) listener()
  })
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  refresh()
  return () => {
    listeners.delete(listener)
    if (!listeners.size) {
      order.adopt()
      snapshot = null
    }
  }
}

export function useCodevalancheDesktopDetectedShells() {
  const result = useSyncExternalStore(subscribe, () => snapshot, () => null)
  return {
    shells: result?.shells ?? [],
    probed: result?.failure === null,
    failure: result?.failure ?? null,
    refresh,
  }
}
