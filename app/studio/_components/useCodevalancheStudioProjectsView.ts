"use client"
import { useCallback, useEffect, useRef, useState } from "react"
import { CodevalancheProjectsClientError } from "../../../lib/projects/codevalancheProjectsErrors.ts"
import { CodevalancheProjectsSettingsAuthorizationError, fetchCodevalancheStudioProjectsView } from "./codevalancheStudioProjectsSettingsModel.ts"

/**
 * On-demand human view; no polling or model execution. Previous identities cannot restore their data.
 * `notStarted`: the project's coordinator was never started, so there is nothing to read yet (not a failure).
 */
export function useCodevalancheStudioProjectsView<T>(input: { workspaceId: string; view: string; enabled: boolean; query?: Record<string, string>; onAuthorizationFailure(): void }) {
  const [data, setData] = useState<T | null>(null), [loading, setLoading] = useState(false), [failed, setFailed] = useState(false), [notStarted, setNotStarted] = useState(false)
  const ticket = useRef(0), controller = useRef<AbortController | null>(null)
  const key = JSON.stringify([input.workspaceId, input.view, input.query])
  const reload = useCallback(async () => {
    if (!input.enabled) return
    controller.current?.abort(); const active = new AbortController(); controller.current = active
    const request = ++ticket.current; setLoading(true); setFailed(false); setNotStarted(false)
    try { const next = await fetchCodevalancheStudioProjectsView<T>(input.workspaceId, input.view, input.query, active.signal)
      if (!active.signal.aborted && request === ticket.current) setData(next)
    } catch (error) { if (!active.signal.aborted && request === ticket.current) {
      setData(null)
      if (error instanceof CodevalancheProjectsClientError && error.code === "projects_mode_unavailable") setNotStarted(true)
      else { setFailed(true); if (error instanceof CodevalancheProjectsSettingsAuthorizationError) input.onAuthorizationFailure() }
    } } finally { if (!active.signal.aborted && request === ticket.current) setLoading(false) }
  }, [key, input.enabled, input.onAuthorizationFailure])
  useEffect(() => { setData(null); if (input.enabled) void reload()
    return () => { ticket.current++; controller.current?.abort() }
  }, [reload, input.enabled])
  return { data, loading, failed, notStarted, reload }
}
