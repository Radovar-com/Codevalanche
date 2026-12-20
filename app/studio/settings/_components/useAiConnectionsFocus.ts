"use client"

import { useEffect, useRef, useState } from "react"
import type { CodevalancheConfiguredConnection } from "@/lib/ai/codevalancheConfiguredConnections"
import { subscribeCodevalancheProviderSettingsFocus, takeCodevalancheProviderSettingsFocus } from "../../_components/codevalancheProviderSettingsFocus"
import { useCodevalancheDesktopSettingsSectionActive } from "./codevalancheDesktopSettingsSectionActivity"
import { AI_CONNECTIONS_FOCUS_VIEW_EVENT, resolveAiConnectionsFocus } from "./aiConnectionsFocus"
import { CODEVALANCHE_PROVIDER_SETTINGS_REVEAL_TIMEOUT_MS, revealCodevalancheSettingsFocusTarget } from "./codevalancheProviderSettingsReveal"

/** Exact saved connection navigation with the existing bounded wait, takeover and highlight owner. */
export function useAiConnectionsFocus(entries: readonly CodevalancheConfiguredConnection[]) {
  const active = useCodevalancheDesktopSettingsSectionActive()
  const latest = useRef(entries)
  latest.current = entries
  const [connectionId, setConnectionId] = useState<CodevalancheConfiguredConnection["connectionId"] | null>(null)
  useEffect(() => {
    if (!active) return
    let disposed = false, cancelReveal: (() => void) | null = null
    const consume = () => {
      if (disposed) return
      const anchor = document.querySelector<HTMLElement>('[data-testid="ai-connections-section"],[data-testid="ai-connection-details"],[data-testid="ai-connection-wizard"]')
      const root = anchor?.parentElement
      if (!root) return
      const target = takeCodevalancheProviderSettingsFocus()
      if (!target) return
      cancelReveal?.()
      const found = resolveAiConnectionsFocus(latest.current, target)
      setConnectionId(found)
      document.dispatchEvent(new CustomEvent(AI_CONNECTIONS_FOCUS_VIEW_EVENT, { detail: { connectionId: found } }))
      const deadline = Date.now() + CODEVALANCHE_PROVIDER_SETTINGS_REVEAL_TIMEOUT_MS
      cancelReveal = revealCodevalancheSettingsFocusTarget({ root,
        findTarget: () => {
          const id = resolveAiConnectionsFocus(latest.current, target)
          if (!id) return null
          if (Date.now() < deadline) setConnectionId(id)
          for (const detail of root.querySelectorAll<HTMLElement>('[data-testid="ai-connection-details"][data-connection-id]')) {
            if (detail.getAttribute("data-connection-id") !== id) continue
            const heading = detail.querySelector<HTMLElement>("h2[tabindex]")
            if (heading) return { focus: heading, scroll: heading, block: "center" }
          }
          return null
        }, findFallback: () => {
          const heading = root.querySelector<HTMLElement>("[data-ai-connections-list-heading]")
          return heading ? { focus: heading, scroll: heading, block: "start" } : null
        } })
    }
    // Only the surviving StrictMode effect consumes the one-shot request.
    const schedule = () => queueMicrotask(consume)
    schedule()
    const unsubscribe = subscribeCodevalancheProviderSettingsFocus(schedule)
    return () => { disposed = true; unsubscribe(); cancelReveal?.() }
  }, [active])
  return connectionId
}
