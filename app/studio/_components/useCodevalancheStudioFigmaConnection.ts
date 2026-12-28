"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import { isRecord } from "@/lib/isRecord.ts"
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
import { listPlugins, pluginsRoute as PLUGINS_ROUTE } from "../../../lib/generated/contracts/workspace-routes/plugin-operations.ts"
import { readPluginRegistry, readPluginReceipt } from "../../../lib/desktop/plugins/index.ts"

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
      if (!body) {
        const response = await requestCodevalancheRoute(...listPlugins(workspaceId, signal))
        const page = await readPluginRegistry(response, workspaceId || null)
        signal.throwIfAborted()
        if (!page || page.incomplete) throw new CodevalancheStudioError("figma_connect_failed")
        return page.snapshot
      }
      const response = await post(body)
      const data = await readPluginReceipt(response, workspaceId || null, body)
      signal.throwIfAborted()
      if (!data.ok) throw new CodevalancheStudioError("figma_connect_failed")
      return data
    }
    try {
      if (action === "login") {
        const response = await post({ action: "sign_in_figma_codex" })
        const receipt: unknown = await response.json()
        if (!isCurrent()) return null
        if (!response.ok || !isRecord(receipt) || receipt.ok !== true || receipt.figmaCodexSignedIn !== true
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
