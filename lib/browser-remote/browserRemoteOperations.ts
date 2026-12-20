import catalog from "../../desktop/bridge/browser/operations.json" with { type: "json" }
import type { BrowserRemoteApplicationRequest, BrowserRemoteDispatch } from "./browserRemoteFetch.ts"
import { codevalancheRoutePath, codevalancheStudioModelsRequests } from "../generated/contracts/workspace-routes/index.ts"

/** Browser and PC consume the same committed, closed operation catalog. */
export function resolveBrowserRemoteOperation(request: BrowserRemoteApplicationRequest): BrowserRemoteDispatch | null {
  // The canonical shell's browser discovery uses this legacy-shaped URI. Its
  // response DTO is the same catalog shape; the authority stays the real PC.
  const models = codevalancheStudioModelsRequests.GET()
  if (request.path === models.path) {
    if (request.method !== models.method || request.query.size !== 0) return null
    request = { ...request, path: codevalancheRoutePath("/api/codevalanche-desktop/models") }
  }
  for (const operation of catalog.operations) {
    if (operation.kind !== "http" || operation.method !== request.method || !operation.path || operation.operationId.startsWith("uiState.")) continue
    const template = operation.path.split("/")
    const supplied = request.path.split("/")
    if (template.length !== supplied.length) continue
    const params: Record<string, unknown> = {}
    let matches = true
    for (let index = 0; index < template.length; index++) {
      const parameter = /^\{([A-Za-z]+)\}$/u.exec(template[index]!)
      if (!parameter) {
        if (template[index] !== supplied[index]) { matches = false; break }
        continue
      }
      try {
        const value = decodeURIComponent(supplied[index]!)
        // Closed path variables are ids, never caller-provided subpaths.
        if (!/^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,159}$/u.test(value) || value.includes("..")) { matches = false; break }
        params[parameter[1]!] = value
      } catch { matches = false; break }
    }
    if (!matches) continue
    for (const key of request.query.keys()) {
      if (!(operation.query as readonly string[]).includes(key) || request.query.getAll(key).length !== 1) return null
      params[key] = request.query.get(key)
    }
    return { operationId: operation.operationId, params, ...(request.method === "GET" ? {} : { payload: request.body ?? {} }) }
  }
  return null
}
