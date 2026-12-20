import { CODEVALANCHE_ROUTE_NETWORK_READ_TIMEOUT_MS, requestCodevalancheRoute } from "../../client-runtime/codevalancheRouteRequest.ts"
import { codevalancheDesktopLocalAiBrowseRequests, codevalancheDesktopLocalAiRequests } from "../../generated/contracts/workspace-routes/index.ts"

/**
 * The one place a Studio screen asks the Local AI routes for something.
 *
 * Until 27 Nov 2026 the two Local AI settings screens wrote the route's address
 * fourteen times and called `fetch` themselves. This is that address, written
 * once. It forwards the request options to the transport.
 *
 * `pathAndQuery` is what follows `/api/codevalanche-desktop/local-ai`: empty
 * for the route itself. Browse reads use their own generated route.
 */
const CODEVALANCHE_DESKTOP_LOCAL_AI_ROUTE = codevalancheDesktopLocalAiRequests.GET().path

function sendLocalAiRequest(path: string, init?: RequestInit): Promise<Response> {
  return fetch(path, init)
}

export function requestCodevalancheDesktopLocalAi(pathAndQuery: string, init?: RequestInit): Promise<Response> {
  return sendLocalAiRequest(`${CODEVALANCHE_DESKTOP_LOCAL_AI_ROUTE}${pathAndQuery}`, init)
}

export function requestCodevalancheDesktopLocalAiBrowse(params: URLSearchParams, init?: Omit<RequestInit, "method">): Promise<Response> {
  const { path, method } = codevalancheDesktopLocalAiBrowseRequests.GET()
  const route = `${path}?${params}`
  return requestCodevalancheRoute(route, { ...init, method, timeoutMs: CODEVALANCHE_ROUTE_NETWORK_READ_TIMEOUT_MS })
}

/**
 * A command for the Local AI route: `POST`, a JSON body. The screen gives the
 * body (and anything else `fetch` takes, a signal for example); the method and
 * the content type are said here, once.
 */
export function postCodevalancheDesktopLocalAi(init: Omit<RequestInit, "method" | "headers">): Promise<Response> {
  const { path, method } = codevalancheDesktopLocalAiRequests.POST()
  return sendLocalAiRequest(path, { ...init, method, headers: { "content-type": "application/json" } })
}

/**
 * Cancel one model download (COR-L, owner 5 Dec 2026): the Hugging Face
 * option row and the progress line above the list both send this. The engine
 * stops the transfer, removes the partial file and the resume record, so the
 * download does not come back after a restart.
 */
export function cancelCodevalancheDesktopLocalAiDownload(modelId: string): Promise<Response> {
  return postCodevalancheDesktopLocalAi({ body: JSON.stringify({ action: "cancel", modelId }) })
}
