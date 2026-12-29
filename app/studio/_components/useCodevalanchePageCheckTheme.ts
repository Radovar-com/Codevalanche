/** Synchronize just the active project's computed palettes with the hidden, native page renderer. */
"use client"

import { isPageThemeReceipt } from "../../../lib/generated/contracts/workspace-routes/page-edit-replies.ts"
import { postStudioPage } from "./codevalancheStudioPageRequests.ts"
import { useEffect } from "react"
import { readCodevalanchePageThemes } from "@/lib/desktop/codevalanchePageTheme"
import { subscribeCodevalancheAppearance } from "@/lib/ui/codevalancheAppearanceRuntime"

export function useCodevalanchePageCheckTheme(workspaceId: string | null | undefined) {
  useEffect(() => {
    if (!workspaceId || (!("codevalancheDesktop" in window) && !("__TAURI_INTERNALS__" in window))) return
    const abort = new AbortController()
    let last = ""
    let running = false
    let dirty = false
    async function sync() {
      dirty = true
      if (running) return
      running = true
      try {
        while (dirty && !abort.signal.aborted) {
          dirty = false
          try {
            const themes = readCodevalanchePageThemes()
            if (Object.values(themes).some(values => Object.values(values).some(value => !value))) continue
            const serialized = JSON.stringify(themes)
            if (serialized === last) continue
            const response = await postStudioPage({
              action: "setPageCheckThemes", expectedWorkspaceId: workspaceId!, themes,
            }, { cache: "no-store", signal: abort.signal })
            if (response.ok) last = isPageThemeReceipt(await response.json(), response.status) ? serialized : ""
          } catch {
            // A lost reply leaves the renderer's palette unknown. Only a queued or
            // subsequent appearance change should trigger another publication.
            if (abort.signal.aborted) return
            last = ""
          }
        }
      } finally { running = false }
    }
    const changed = () => { void sync() }
    const stop = subscribeCodevalancheAppearance(changed)
    changed()
    return () => { abort.abort(); stop() }
  }, [workspaceId])
}
