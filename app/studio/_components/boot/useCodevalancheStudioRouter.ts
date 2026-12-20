import { useMemo } from "react"

/** Only the static entry replaces document refresh with its API read. */
export function useCodevalancheStudioRouter<Router extends { refresh: () => void }>(
  router: Router,
  onRefresh?: () => void,
): Router {
  return useMemo(() => onRefresh ? { ...router, refresh: onRefresh } : router, [onRefresh, router])
}
