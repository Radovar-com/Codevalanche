"use client"

import { useEffect, useLayoutEffect, useRef } from "react"

type SidebarStorage = Pick<Storage, "getItem" | "setItem">
type Input = {
  collapsed: boolean
  onCollapsedChange: (collapsed: boolean) => void
  onExpanded: () => void
  storage: () => SidebarStorage
  storageKey: string
  persist: (collapsed: boolean) => void | Promise<void>
}

/** Layout intent owns UI commits; cache and durable IO are separate best efforts. */
export function useCodevalancheStudioSidebarCollapseIntent(input: Input) {
  const current = useRef(input.collapsed)
  const intentVersion = useRef(0)
  const hydrationGeneration = useRef(0)
  const active = useRef(true)

  useLayoutEffect(() => { current.current = input.collapsed }, [input.collapsed])
  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
      hydrationGeneration.current += 1
    }
  }, [])

  const writeCache = (collapsed: boolean) => {
    try { input.storage().setItem(input.storageKey, collapsed ? "1" : "0") } catch {
      // A cache refusal cannot undo a committed layout intent.
    }
  }
  const cached = () => {
    try { return input.storage().getItem(input.storageKey) } catch { return null }
  }

  return {
    toggle() {
      if (!active.current) return
      const next = !current.current
      intentVersion.current += 1
      current.current = next
      if (!next) input.onExpanded()
      // A scalar commit keeps IO out of React's repeatable updater.
      input.onCollapsedChange(next)
      writeCache(next)
      try {
        void Promise.resolve(input.persist(next)).catch(() => undefined)
      } catch {
        // The in-session layout still works if the best-effort writer refuses.
      }
    },
    acceptExternalIntent(collapsed: boolean) {
      if (!active.current) return
      intentVersion.current += 1
      current.current = collapsed
      input.onCollapsedChange(collapsed)
    },
    seedCached(stored: string | null) {
      if (!active.current || intentVersion.current !== 0) return
      const collapsed = stored === "1"
      current.current = collapsed
      input.onCollapsedChange(collapsed)
    },
    captureHydration() {
      const generation = ++hydrationGeneration.current
      return (collapsed: boolean | null | undefined) => {
        if (!active.current || generation !== hydrationGeneration.current ||
            intentVersion.current !== 0 || typeof collapsed !== "boolean" ||
            cached() !== null) return false
        current.current = collapsed
        input.onCollapsedChange(collapsed)
        writeCache(collapsed)
        return true
      }
    },
  }
}
