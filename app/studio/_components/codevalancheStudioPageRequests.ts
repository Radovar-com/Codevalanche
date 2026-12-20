import {
  CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS,
  requestCodevalancheRoute,
} from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

function endpoint(workspaceId: string) {
  return codevalancheRoutePath("/api/codevalanche/workspaces/:param/artifacts", workspaceId)
}

export function readStudioPage(workspaceId: string, query: URLSearchParams, signal?: AbortSignal) {
  return requestCodevalancheRoute(`${endpoint(workspaceId)}?${query}`, {
    cache: "no-store",
    signal,
    timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS,
  })
}

type PageCommand = { action: string; expectedWorkspaceId: string; [key: string]: unknown }

export function postStudioPage(command: PageCommand, options?: Pick<RequestInit, "cache" | "signal"> & { timeoutMs?: number }) {
  // A lost response can mean the command already succeeded. Send it only once.
  return requestCodevalancheRoute(endpoint(command.expectedWorkspaceId), {
    ...options,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(command),
  })
}
