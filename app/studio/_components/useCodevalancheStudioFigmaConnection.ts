"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { subscribeToCodevalancheWake } from "@/lib/ui/codevalancheWakeSignal.ts"
import { buildCodevalancheDesktopPluginToggleRequest, type CodevalancheDesktopPluginsSnapshot } from "../settings/_components/codevalancheDesktopPluginsSectionModel"
import type { CodevalancheStudioFigmaConnectProgress } from "./CodevalancheStudioBrowserFigmaStart"
import {
  CODEVALANCHE_STUDIO_FIGMA_CATALOG_ID,
  findCodevalancheStudioFigmaPlugin,
  resolveCodevalancheStudioFigmaConnection,
  type CodevalancheStudioFigmaConnection,
} from "./codevalancheStudioFigmaModel"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

const PLUGINS_ROUTE = codevalancheRoutePath("/api/codevalanche-desktop/plugins")

// The registry belongs to Settings. Registration never proves that an agent
// has signed in to Figma or can read a particular file.
export function useCodevalancheStudioFigmaConnection(input: { workspaceId: string; active: boolean }) {
  const { workspaceId, active } = input
  const [result, setResult] = useState<{ workspaceId: string; snapshot: CodevalancheDesktopPluginsSnapshot } | null>(null)
  const [progress, setProgress] = useState<CodevalancheStudioFigmaConnectProgress>({ state: "idle" })
  const pending = useRef<{ controller: AbortController; writing: boolean } | null>(null)
  const snapshot = result?.workspaceId === workspaceId ? result.snapshot : null

  const run = useCallback(async (action: "read" | "install" | "login", current: CodevalancheDesktopPluginsSnapshot | null, caller?: AbortSignal) => {
    if (!active || caller?.aborted || pending.current?.writing) return null
    const writing = action !== "read"
    if (action === "login" && !current?.figmaCodexLoginAvailable) return null
    pending.current?.controller.abort()
    const controller = new AbortController()
    const signal = caller ? AbortSignal.any([controller.signal, caller]) : controller.signal
    pending.current = { controller, writing }
    const isCurrent = () => pending.current?.controller === controller && !signal.aborted
    setProgress({ state: action === "login" ? "authorizing" : writing ? "working" : "idle" })
    const post = (body: Record<string, unknown>) => requestCodevalancheRoute(PLUGINS_ROUTE, {
      method: "POST", signal, headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...body, ...(workspaceId ? { workspaceId } : {}) }),
    })
    const request = async (body?: Record<string, unknown>) => {
      signal.throwIfAborted()
      const query = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ""
      const response = body
        ? await post(body)
        : await requestCodevalancheRoute(`${PLUGINS_ROUTE}${query}`, { cache: "no-store", signal })
      const data = await response.json() as CodevalancheDesktopPluginsSnapshot | null
      signal.throwIfAborted()
      if (!response.ok || !data?.ok || !Array.isArray(data.catalog) || !Array.isArray(data.registry?.entries)
        || (data.workspaceId ?? "") !== workspaceId) throw new CodevalancheStudioError("figma_connect_failed")
      return data
    }
    try {
      if (action === "login") {
        const response = await post({ action: "sign_in_figma_codex" })
        const receipt = await response.json()
        if (!isCurrent()) return null
        if (!response.ok || receipt?.ok !== true || receipt.figmaCodexSignedIn !== true
          || (receipt.workspaceId ?? "") !== workspaceId) throw new CodevalancheStudioError("figma_connect_failed")
        setProgress({ state: "signed_in" })
        return current
      }
      let next = current ?? await request()
      if (action === "install") {
        let target = findCodevalancheStudioFigmaPlugin(next)
        if (!target.entry) {
          next = await request({ action: "install_catalog", catalogId: CODEVALANCHE_STUDIO_FIGMA_CATALOG_ID })
          target = findCodevalancheStudioFigmaPlugin(next)
        }
        if (target.entry && !target.entry.effectiveEnabled) {
          next = await request(buildCodevalancheDesktopPluginToggleRequest({
            entryId: target.entry.id, enabled: true, workspaceId: workspaceId || null,
            scope: workspaceId && typeof target.entry.workspaceOverride === "boolean" ? "workspace" : "global",
          }))
        }
        if (!findCodevalancheStudioFigmaPlugin(next).entry?.effectiveEnabled) throw new CodevalancheStudioError("figma_connect_failed")
      }
      if (!isCurrent()) return null
      setResult({ workspaceId, snapshot: next })
      setProgress({ state: "idle" })
      return next
    } catch {
      if (isCurrent()) {
        setResult(null)
        setProgress({ state: "failed", message: studioT("studio.figma.start.connectFailed") })
      }
      return null
    } finally {
      if (pending.current?.controller === controller) pending.current = null
    }
  }, [active, workspaceId])

  const refresh = useCallback(() => { void run("read", null) }, [run])
  useEffect(() => {
    setResult(null)
    setProgress({ state: "idle" })
    if (!active) return
    refresh()
    const unsubscribe = subscribeToCodevalancheWake(({ signal }) => run("read", null, signal))
    return () => {
      unsubscribe()
      pending.current?.controller.abort()
      pending.current = null
    }
  }, [active, refresh, run])

  const cancel = useCallback(() => {
    pending.current?.controller.abort()
    pending.current = null
    // A native write could already have committed. Read back, never replay.
    refresh()
  }, [refresh])
  const connect = useCallback(() => { void run("install", snapshot) }, [run, snapshot])
  const signIn = useCallback(() => { void run("login", snapshot) }, [run, snapshot])
  const connection: CodevalancheStudioFigmaConnection = progress.state === "signed_in" && snapshot
    ? { state: "codex_signed_in" }
    : progress.state === "failed"
    ? { state: "unavailable" } : resolveCodevalancheStudioFigmaConnection(snapshot)
  return { connection, progress, connect, cancel, refresh, signIn: snapshot?.figmaCodexLoginAvailable ? signIn : undefined }
}
