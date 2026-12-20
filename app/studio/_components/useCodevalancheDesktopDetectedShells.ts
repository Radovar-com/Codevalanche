"use client"

import { useSyncExternalStore } from "react"
import { createCodevalancheDesktopSettingsReadOrder } from "../../../lib/desktop/settings/codevalancheDesktopSettingsReadOrder.ts"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, requestCodevalancheRoute } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"
import {
  CODEVALANCHE_DESKTOP_SHELL_LABELS,
  type CodevalancheDesktopDetectedShell,
} from "../../../lib/desktop/codevalancheDesktopTerminalShellCatalog.ts"

type Probe = {
  shells: readonly CodevalancheDesktopDetectedShell[]
  failure: "timeout" | "unreachable" | null
}

async function probe(): Promise<Probe> {
  const failed = { shells: [], failure: "unreachable" } as const
  try {
    const response = await requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche-desktop/terminal-shells"), {
      cache: "no-store", timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS,
    })
    if (!response.ok) return failed
    const payload = await response.json() as { ok?: boolean; shells?: CodevalancheDesktopDetectedShell[] }
    if (payload?.ok !== true || !Array.isArray(payload.shells)) return failed
    const shells = new Map<string, CodevalancheDesktopDetectedShell>()
    for (const row of payload.shells) {
      if (!row || typeof row.shell !== "string" || !Object.hasOwn(CODEVALANCHE_DESKTOP_SHELL_LABELS, row.shell)
        || typeof row.label !== "string" || typeof row.executablePath !== "string" || !row.executablePath.trim()) return failed
      shells.set(row.shell, { ...row, label: CODEVALANCHE_DESKTOP_SHELL_LABELS[row.shell] })
    }
    return { shells: [...shells.values()], failure: null }
  } catch (error) {
    return (error as { code?: unknown } | null)?.code === "native_request_timeout"
      ? { shells: [], failure: "timeout" } : failed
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
