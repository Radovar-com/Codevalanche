"use client"

import { createContext, useContext, type ReactNode } from "react"

// Presentation only. PC catalogs and the canonical submit/authority fences
// still decide which model or permission can execute.
const BrowserRemoteSurfaceContext = createContext(false)

export function BrowserRemoteSurfaceProvider({ children }: { children: ReactNode }) {
  return <BrowserRemoteSurfaceContext.Provider value={true}>{children}</BrowserRemoteSurfaceContext.Provider>
}

export function useBrowserRemoteSurface() {
  return useContext(BrowserRemoteSurfaceContext)
}
