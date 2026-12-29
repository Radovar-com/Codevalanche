"use client"
import type { ProjectViewMap } from "../../../lib/generated/contracts/workspace-routes/project-views.ts"
import { useCallback, useEffect, useRef, useState } from "react"
import { CodevalancheProjectsClientError } from "../../../lib/projects/codevalancheProjectsErrors.ts"
import { CodevalancheProjectsSettingsAuthorizationError, fetchCodevalancheStudioProjectsView } from "./codevalancheStudioProjectsSettingsModel.ts"

/**
 * On-demand human view; no polling or model execution. Previous identities cannot restore their data.
 * A refresh that fails keeps what was read before and says `failed`; a refused one keeps nothing.
 * `notStarted`: the project's coordinator was never started, so there is nothing to read yet (not a failure).
 */
export function useCodevalancheStudioProjectsView<K extends keyof ProjectViewMap>(input: { workspaceId: string; view: K; enabled: boolean; query?: Record<string, string>; onAuthorizationFailure(): void }) {
  const [data, setData] = useState<ProjectViewMap[K] | null>(null), [loading, setLoading] = useState(false), [failed, setFailed] = useState(false), [notStarted, setNotStarted] = useState(false)
  const ticket = useRef(0), controller = useRef<AbortController | null>(null)
  // The caller's latest answer to a refusal. RETIRED HERE: a new function read as a new request, so a caller
  // drawn again (an agent at work) lost what was read and the box being written in.
  const refused = useRef(input.onAuthorizationFailure)
  refused.current = input.onAuthorizationFailure
  const key = JSON.stringify([input.workspaceId, input.view, input.query])
  const reload = useCallback(async () => {
    if (!input.enabled) return
    controller.current?.abort(); const active = new AbortController(); controller.current = active
    const request = ++ticket.current; setLoading(true); setFailed(false); setNotStarted(false)
    try { const next = await fetchCodevalancheStudioProjectsView(input.workspaceId, input.view, input.query, active.signal)
      if (!active.signal.aborted && request === ticket.current) setData(next)
    } catch (error) { if (!active.signal.aborted && request === ticket.current) {
      if (error instanceof CodevalancheProjectsClientError && error.code === "projects_mode_unavailable") { setData(null); setNotStarted(true) }
      else { setFailed(true); if (error instanceof CodevalancheProjectsSettingsAuthorizationError) { setData(null); refused.current() } }
    } } finally { if (!active.signal.aborted && request === ticket.current) setLoading(false) }
  }, [key, input.enabled])
  useEffect(() => { setData(null); if (input.enabled) void reload()
    return () => { ticket.current++; controller.current?.abort() }
  }, [reload, input.enabled])
  return { data, loading, failed, notStarted, reload }
}
