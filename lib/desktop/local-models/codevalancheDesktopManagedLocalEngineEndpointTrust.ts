import { createCodevalancheOutboundFetch } from "../../runtime/codevalancheOutboundHttpClient.ts"
import {
  resolveCodevalancheManagedLocalEnginePaths,
  resolveCodevalancheManagedLocalEnginePort,
} from "./codevalancheDesktopManagedLocalEngineConfig.ts"
import {
  buildCodevalancheManagedLocalEngineAuthHeaders,
  isCodevalancheManagedLocalEngineHealthIdentityMatch,
  readCodevalancheManagedLocalEngineLock,
} from "./codevalancheDesktopManagedLocalEngineTrust.ts"
import type { CodevalancheManagedEnginePaths } from "../codevalancheDesktopManagedLocalEngineTypes.ts"

const codevalancheManagedLocalEngineLoopbackFetch = createCodevalancheOutboundFetch("loopback_runtime")
const CODEVALANCHE_MANAGED_ENGINE_PROBE_TIMEOUT_MS = 1500
const CODEVALANCHE_MANAGED_ENGINE_UNAUTHORIZED_CODE = "engine_unauthorized"

/**
 * Adopts only the loopback process described by engine.lock. The credential is
 * sent only after the occupant proves it implements the managed engine's
 * unauthenticated refusal, then the authenticated identity must match the lock.
 */
export async function isCodevalancheManagedLocalEngineEndpointTrusted(
  baseUrl = `http://127.0.0.1:${resolveCodevalancheManagedLocalEnginePort()}`,
  paths: CodevalancheManagedEnginePaths = resolveCodevalancheManagedLocalEnginePaths(),
): Promise<boolean> {
  const lock = await readCodevalancheManagedLocalEngineLock(paths)
  if (!lock) return false
  const normalizedBaseUrl = baseUrl.replace(/\/+$/, "")
  if (!isCodevalancheManagedLocalEngineLockPortMatch(lock.port, normalizedBaseUrl)) return false
  if (!await refusesCodevalancheManagedLocalEngineUnauthenticatedProbe(normalizedBaseUrl)) return false
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), CODEVALANCHE_MANAGED_ENGINE_PROBE_TIMEOUT_MS)
  try {
    const response = await codevalancheManagedLocalEngineLoopbackFetch(`${normalizedBaseUrl}/api/health`, {
      method: "GET",
      headers: buildCodevalancheManagedLocalEngineAuthHeaders(lock.token),
      signal: controller.signal,
    })
    if (!response.ok) return false
    const body = await response.json().catch(() => null) as unknown
    return isCodevalancheManagedLocalEngineHealthIdentityMatch(lock, body)
  } catch {
    return false
  } finally {
    clearTimeout(timeout)
  }
}

async function refusesCodevalancheManagedLocalEngineUnauthenticatedProbe(
  normalizedBaseUrl: string,
): Promise<boolean> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), CODEVALANCHE_MANAGED_ENGINE_PROBE_TIMEOUT_MS)
  try {
    const response = await codevalancheManagedLocalEngineLoopbackFetch(`${normalizedBaseUrl}/api/health`, {
      method: "GET",
      signal: controller.signal,
    })
    if (response.status !== 401) return false
    const body = await response.json().catch(() => null) as unknown
    return Boolean(body && typeof body === "object" && !Array.isArray(body)
      && (body as Record<string, unknown>).error === CODEVALANCHE_MANAGED_ENGINE_UNAUTHORIZED_CODE)
  } catch {
    return false
  } finally {
    clearTimeout(timeout)
  }
}

function isCodevalancheManagedLocalEngineLockPortMatch(lockPort: number, baseUrl: string): boolean {
  try {
    const parsed = new URL(baseUrl)
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80
    return port === lockPort
  } catch {
    return false
  }
}
