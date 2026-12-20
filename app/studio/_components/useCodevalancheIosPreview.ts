"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest.ts"
import { CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import type { IosPreviewAction, IosPreviewFrame } from "@/lib/codevalanche/workspace/workspaceIosDeviceProfiles.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

export function useCodevalancheIosPreview(workspaceId: string, running: boolean) {
  const [frame, setFrame] = useState<IosPreviewFrame | null>(null)
  const [failed, setFailed] = useState(false)
  const [loading, setLoading] = useState(false)
  // A tap/type/rotate that did not go through keeps the last frame and says so briefly; only a capture that
  // cannot be made means the preview is unavailable.
  const [actionFailed, setActionFailed] = useState(false)
  const notice = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const refresh = useRef(() => {})
  const generation = useRef(0)
  const requests = useRef(new Set<AbortController>())
  const queue = useRef(Promise.resolve())
  const send = useCallback((action: IosPreviewAction) => {
    const version = generation.current
    const next = queue.current.then(async () => {
      if (version !== generation.current || !running) return
      const controller = new AbortController()
      requests.current.add(controller)
      try {
        const response = await requestCodevalancheRoute(`${codevalancheRoutePath("/api/codevalanche/workspaces/:param/ios-preview", workspaceId)}?expectedWorkspaceId=${encodeURIComponent(workspaceId)}`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(action), signal: controller.signal, timeoutMs: 20_000,
        })
        const answer = await response.json().catch(() => ({}))
        if (version !== generation.current) return
        if (!response.ok || !answer.ok || answer.workspaceId !== workspaceId || !answer.frame?.image?.startsWith("data:image/png;base64,")) throw new CodevalancheStudioError(typeof answer.error === "string" ? answer.error : "ios_preview_unavailable")
        setFrame(answer.frame)
        setFailed(false)
        if (action.action !== "screenshot") setActionFailed(false)
      } catch (error) {
        if (controller.signal.aborted || version !== generation.current) return
        const code = error instanceof Error ? error.message : ""
        if (action.action !== "screenshot") {
          setActionFailed(true)
          clearTimeout(notice.current)
          notice.current = setTimeout(() => setActionFailed(false), 4000)
          refresh.current()
        } else if (code !== "ios_observation_stale") setFailed(true)
      } finally { requests.current.delete(controller); if (version === generation.current) setLoading(false) }
    })
    queue.current = next.catch(() => undefined)
    return next
  }, [workspaceId, running])
  useEffect(() => {
    generation.current++
    setFrame(null)
    setFailed(false)
    setActionFailed(false)
    setLoading(running)
    if (!running) return
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    async function poll() {
      if (disposed) return
      if (!document.hidden) await send({ action: "screenshot" })
      if (!disposed) timer = setTimeout(poll, 5000)
    }
    void poll()
    const pending = requests.current
    return () => { disposed = true; generation.current++; clearTimeout(timer); for (const c of pending) c.abort() }
  }, [workspaceId, running, send])
  useEffect(() => { refresh.current = () => void send({ action: "screenshot" }) }, [send])
  useEffect(() => () => clearTimeout(notice.current), [])
  return { frame, failed, loading, actionFailed, send }
}
