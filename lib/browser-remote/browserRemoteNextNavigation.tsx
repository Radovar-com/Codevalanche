"use client"
import { createContext, useContext, useSyncExternalStore, type ReactNode } from "react"
import { BrowserRemoteError } from "./browserRemoteErrors.mjs"
import type { BrowserRemoteNavigation } from "./browserRemoteNavigation.ts"

const NavigationContext = createContext<BrowserRemoteNavigation | null>(null)
export function BrowserRemoteNavigationProvider(input: { navigation: BrowserRemoteNavigation; children: ReactNode }) {
  return <NavigationContext.Provider value={input.navigation}>{input.children}</NavigationContext.Provider>
}
function useNavigation(): BrowserRemoteNavigation {
  const navigation = useContext(NavigationContext)
  if (!navigation) throw new BrowserRemoteError("browser_remote_navigation_context_missing")
  return navigation
}
export function useRouter() { return useNavigation().router }
export function useSearchParams(): URLSearchParams {
  const navigation = useNavigation()
  const snapshot = useSyncExternalStore(navigation.subscribe, () => navigation.snapshot, () => navigation.snapshot)
  return snapshot.searchParams
}
export function usePathname(): string {
  const navigation = useNavigation()
  const snapshot = useSyncExternalStore(navigation.subscribe, () => navigation.snapshot, () => navigation.snapshot)
  return new URL(snapshot.href, "https://browser.local").pathname
}
export function useParams(): Record<string, never> { return {} }
export function useBrowserRemoteNavigation(): BrowserRemoteNavigation { return useNavigation() }
