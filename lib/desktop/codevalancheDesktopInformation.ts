import { z } from "zod"
import { requestCodevalancheRoute } from "../client-runtime/codevalancheRouteRequest.ts"
import {
  historyRequest, noticesRequest,
} from "../generated/contracts/workspace-routes/desktop-information-routes.ts"
import {
  history200, notices200, notices404,
} from "../generated/contracts/workspace-routes/desktop-information.ts"

// These views do not consume installer records. A bad old row must not hide
// either the installed version or another usable release.
const version = history200.pick({ ok: true, currentVersion: true, displayVersion: true })
const entry = history200.shape.entries.element

export function readReleaseInformation(value: unknown) {
  const view = version.safeParse(value)
  if (!view.success || !view.data.ok) return null
  const received = typeof value === "object" && value && "entries" in value ? value.entries : null
  const entries: z.infer<typeof entry>[] = []
  let invalidEntries = 0
  if (Array.isArray(received)) {
    for (const row of received) {
      const parsed = entry.safeParse(row)
      if (parsed.success) entries.push(parsed.data)
      else invalidEntries++
    }
  }
  return { ...view.data, entries, invalidEntries: Array.isArray(received) ? invalidEntries : null }
}

export async function fetchReleaseInformation(signal: AbortSignal) {
  const response = await requestCodevalancheRoute(historyRequest.path, {
    method: historyRequest.method, cache: "no-store", signal,
  })
  return response.ok ? readReleaseInformation(await response.json().catch(() => null)) : null
}

export function fetchThirdPartyNotices() {
  return requestCodevalancheRoute(noticesRequest.path, { method: noticesRequest.method, cache: "no-store" })
}

export async function readNoticesText(response: Response) {
  return notices200.parse(await response.text())
}

export async function noticesUnavailable(response: Response) {
  // Older failures may carry just the error, without an ok flag.
  return response.status === 404 &&
    notices404.pick({ error: true }).safeParse(await response.json().catch(() => null)).success
}
