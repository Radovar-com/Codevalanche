'use client'

import { useEffect, useLayoutEffect, useMemo, type ReactNode } from 'react'
import { useCodevalancheSession } from '@/lib/codevalanche/session/useCodevalancheSession.ts'
import { createCodevalancheStudioBootstrapFlight } from '@/app/studio/_components/boot/codevalancheStudioBootstrapFlight.ts'
import { CodevalancheStudioBootstrapFlightContext } from '@/app/studio/_components/boot/CodevalancheStudioBootstrapFlightContext.tsx'

const useBootLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

export function StaticStudioBootstrapProvider({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  return enabled ? <PreparedStudio>{children}</PreparedStudio> : children
}

function PreparedStudio({ children }: { children: ReactNode }) {
  const { authorized, session, sessionGeneration } = useCodevalancheSession()
  const identity = JSON.stringify([sessionGeneration, session?.tenantId, session?.userId])
  const flight = useMemo(() => createCodevalancheStudioBootstrapFlight(), [])
  useBootLayoutEffect(() => {
    if (!authorized) flight.cancel()
    return () => flight.cancel()
  }, [authorized, identity, flight])
  return <CodevalancheStudioBootstrapFlightContext.Provider value={flight}>{children}</CodevalancheStudioBootstrapFlightContext.Provider>
}
