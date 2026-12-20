"use client"

import { createContext, useCallback, useContext, useMemo, useState, useEffect, useLayoutEffect, useRef, type ReactNode } from "react"
import { useRouter } from "next/navigation"
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime"
import { useCodevalancheStudioRouter } from "./useCodevalancheStudioRouter.ts"
import type { PrepareVisibleRead } from "./codevalancheStudioVisibleRead.ts"

const useNavigationLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect

const StaticStudioRefreshRevision = createContext(0)
const PrepareStudioVisibleRead = createContext<PrepareVisibleRead | null>(null)

export function usePrepareStudioVisibleRead() {
  return useContext(PrepareStudioVisibleRead)
}

export function useCodevalancheStudioStaticRefreshRevision(): number {
  return useContext(StaticStudioRefreshRevision)
}

function isCurrentStudioHref(href: string): boolean {
  if (typeof window === "undefined") return false
  try {
    const current = new URL(window.location.href)
    const target = new URL(href, current)
    current.searchParams.sort()
    target.searchParams.sort()
    return target.origin === current.origin && target.pathname === "/studio"
      && current.pathname === "/studio" && target.search === current.search && target.hash === current.hash
  } catch {
    return false
  }
}

/**
 * The exported Studio has no server page loader to refresh. Its outer scope
 * covers the chrome and overlays; the API bootstrap observes its revision.
 * A failed live conversation resource falls back with push(current URL), which
 * must revalidate the API selection rather than reopen the same stale cache.
 *
 * AppRouterContext is pinned by Next 16.4.3 and tested with the public hook.
 * Only this provider's router value changes; no shared router is mutated.
 */
export function CodevalancheStudioStaticNavigationProvider(input: {
  children: ReactNode
  onRefresh?: () => void
  beforePush?: (href: string) => void
  refreshScope?: boolean
  fenceUnmountedPush?: boolean
  prepareVisibleRead?: PrepareVisibleRead
}) {
  const mounted = useRef(true)
  useNavigationLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const inheritedRevision = useCodevalancheStudioStaticRefreshRevision()
  const [revision, setRevision] = useState(0)
  const refreshScope = useCallback(() => setRevision(current => current + 1), [])
  const router = useCodevalancheStudioRouter(useRouter(), input.onRefresh ?? (input.refreshScope ? refreshScope : undefined))
  const scopedRouter = useMemo(() => input.refreshScope || input.fenceUnmountedPush || input.beforePush ? {
    ...router,
    push: ((href, options) => {
      if (input.fenceUnmountedPush && !mounted.current) return
      if (input.refreshScope && isCurrentStudioHref(href)) { refreshScope(); return }
      input.beforePush?.(href)
      router.push(href, options)
    }) as typeof router.push,
  } : router, [input.beforePush, input.fenceUnmountedPush, input.refreshScope, refreshScope, router])
  return <StaticStudioRefreshRevision.Provider value={input.refreshScope ? revision : inheritedRevision}>
    <AppRouterContext.Provider value={scopedRouter}>
      {input.prepareVisibleRead ? <PrepareStudioVisibleRead.Provider value={input.prepareVisibleRead}>
        {input.children}
      </PrepareStudioVisibleRead.Provider> : input.children}
    </AppRouterContext.Provider>
  </StaticStudioRefreshRevision.Provider>
}
