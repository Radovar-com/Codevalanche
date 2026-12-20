"use client"

import { useEffect, useState, useSyncExternalStore } from "react"

const COMPACT_WORKSPACE = "(width < 1200px)"

function subscribe(onChange: () => void) {
  const query = window.matchMedia(COMPACT_WORKSPACE)
  query.addEventListener("change", onChange)
  return () => query.removeEventListener("change", onChange)
}

function readCompactWorkspace() {
  return window.matchMedia(COMPACT_WORKSPACE).matches
}

/** Tool panes can borrow the sidebar's space without changing its saved preference. */
export function useCodevalancheStudioResponsiveSidebar(panesVisible: boolean, manuallyCollapsed: boolean, togglePreference: () => void) {
  const compact = useSyncExternalStore(subscribe, readCompactWorkspace, () => false)
  const needsRoom = compact && panesVisible
  const [expandedForPane, setExpandedForPane] = useState(false)
  useEffect(() => {
    if (!needsRoom) setExpandedForPane(false)
  }, [needsRoom])
  const autoCollapsed = needsRoom && !expandedForPane
  return {
    collapsed: manuallyCollapsed || autoCollapsed,
    toggle() {
      if (autoCollapsed) {
        setExpandedForPane(true)
        if (!manuallyCollapsed) return
      }
      togglePreference()
    },
  }
}
