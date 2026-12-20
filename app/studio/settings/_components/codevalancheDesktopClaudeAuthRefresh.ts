import { CODEVALANCHE_ROUTE_NO_LIMIT, codevalancheRouteFetch } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { codevalancheDesktopClaudeAuthRequests } from "../../../../lib/generated/contracts/workspace-routes/index.ts"
import type { CodevalancheDesktopClaudeAuthSnapshot } from "./codevalancheDesktopClaudeAccountSwitch.ts"
import { throwIfCodevalancheDesktopAuthOperationAborted } from "./codevalancheDesktopAuthOperation.ts"
import { CODEVALANCHE_SETTINGS_ERROR_CODE, CodevalancheSettingsError } from "./codevalancheSettingsErrors.ts"

type CodevalancheDesktopClaudeAuthFetch = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>

async function parseCodevalancheDesktopClaudeAuthResponse(
  response: Response,
  fallbackMessage: string,
): Promise<CodevalancheDesktopClaudeAuthSnapshot> {
  const snapshot = (await response.json().catch(() => null)) as CodevalancheDesktopClaudeAuthSnapshot | null
  if (!response.ok || !snapshot || snapshot.ok === false) {
    throw new CodevalancheSettingsError(CODEVALANCHE_SETTINGS_ERROR_CODE.claudeAuthRefreshFailed, snapshot?.message || fallbackMessage)
  }
  return snapshot
}

export async function requestCodevalancheDesktopClaudeAuthAction(
  action: "login" | "logout" | "refresh",
  signal?: AbortSignal,
  fetchImpl: CodevalancheDesktopClaudeAuthFetch = codevalancheRouteFetch,
): Promise<CodevalancheDesktopClaudeAuthSnapshot> {
  const { path, method } = codevalancheDesktopClaudeAuthRequests.POST()
  const response = await fetchImpl(path, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action }),
    signal,
    // Login waits for the person to finish in the browser; logout and refresh keep the door's limit.
    ...(action === "login" ? CODEVALANCHE_ROUTE_NO_LIMIT : {}),
  })
  return parseCodevalancheDesktopClaudeAuthResponse(response, `Claude ${action} failed.`)
}

async function readCodevalancheDesktopClaudeAuthStatus(
  signal?: AbortSignal,
  fetchImpl: CodevalancheDesktopClaudeAuthFetch = codevalancheRouteFetch,
): Promise<CodevalancheDesktopClaudeAuthSnapshot> {
  const { path, method } = codevalancheDesktopClaudeAuthRequests.GET()
  const response = await fetchImpl(path, {
    method,
    cache: "no-store",
    signal,
  })
  return parseCodevalancheDesktopClaudeAuthResponse(response, "Could not read Claude status.")
}

export async function refreshCodevalancheDesktopClaudeAuthStatus(input: {
  verify: boolean
  signal?: AbortSignal
  fetchImpl?: CodevalancheDesktopClaudeAuthFetch
}): Promise<CodevalancheDesktopClaudeAuthSnapshot> {
  throwIfCodevalancheDesktopAuthOperationAborted(input.signal)
  const fetchImpl = input.fetchImpl ?? codevalancheRouteFetch
  // POST awaits the official probe and marker write, then builds its current
  // protected status snapshot. Its completed response needs no readback loop.
  const snapshot = input.verify
    ? await requestCodevalancheDesktopClaudeAuthAction("refresh", input.signal, fetchImpl)
    : await readCodevalancheDesktopClaudeAuthStatus(input.signal, fetchImpl)
  throwIfCodevalancheDesktopAuthOperationAborted(input.signal)
  return snapshot
}
