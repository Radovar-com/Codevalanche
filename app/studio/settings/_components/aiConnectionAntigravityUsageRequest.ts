import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"
import { readAntigravityUsage, type AntigravityUsageReading } from "./aiConnectionsSubscriptionUsageProjection.ts"

/**
 * The open Antigravity limits card's one read: the usage route, built from the
 * route catalog, with `antigravity=1` so the route asks the person's own
 * `agy -p /quota`. Never cached; the card's own signal stops it.
 */
export async function requestAntigravityUsageReading(fetchImpl: typeof fetch, signal: AbortSignal): Promise<AntigravityUsageReading> {
  const response = await fetchImpl(`${codevalancheRoutePath("/api/codevalanche-desktop/usage")}?antigravity=1`, { cache: "no-store", signal })
  return readAntigravityUsage(response.ok ? await response.json() : null)
}
