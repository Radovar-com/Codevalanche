"use client"

import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRouteFetchWithin } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { useEffect, useMemo, useState } from "react"
import { parseCodevalancheLocalBrowserReachabilityTarget } from "@/lib/codevalanche/browser/codevalancheLocalBrowserReachability.ts"
import { startVisibleCompletionScheduledBrowserPoll } from "@/lib/ui/browserTimer"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

// 28 Nov 2026 (Ș3): through the door, so a request the engine never answers ends at 35 s.
const requestRouteWithin = codevalancheRouteFetchWithin(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)

/** Observe only the selected local page's listener, without requesting its HTTP resources. */
export function useCodevalancheStudioNativeServerReachability(input: { url: string | null; active?: boolean; documentKey?: string | null }) {
  const url = input.active === false ? null : input.url
  // Reactivating a tab or replacing its document requires fresh evidence, even
  // when it returns to exactly the same address and the first new read fails.
  const activation = useMemo(() => ({ url }), [url, input.documentKey])
  const [observed, setObserved] = useState<{ activation: typeof activation; reachable: boolean } | null>(null)

  useEffect(() => {
    const url = activation.url
    if (!url) return
    const target = parseCodevalancheLocalBrowserReachabilityTarget(url)
    if (!target) return
    let cancelled = false
    const controller = new AbortController()
    const cancelPoll = startVisibleCompletionScheduledBrowserPoll(async () => {
      try {
        const response = await requestRouteWithin(`${codevalancheRoutePath("/api/codevalanche-desktop/browser-reachability")}?url=${encodeURIComponent(target.origin)}`, {
          cache: "no-store",
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(2_500)]),
        })
        if (!response.ok) return
        const payload = await response.json() as { ok?: boolean; origin?: string; reachable?: boolean }
        if (!cancelled && payload.ok === true && payload.origin === target.origin && typeof payload.reachable === "boolean") {
          setObserved({ activation, reachable: payload.reachable })
        }
      } catch {
        // A failed Studio read cannot establish that the project's listener stopped.
        return
      }
    }, 5_000)
    return () => {
      cancelled = true
      controller.abort()
      cancelPoll()
    }
  }, [activation])

  return observed?.activation === activation ? observed.reachable : null
}
