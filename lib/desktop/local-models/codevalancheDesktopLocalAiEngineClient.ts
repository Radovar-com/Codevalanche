import { formatCodevalancheBytes as formatSharedBytes } from "../../localization/codevalancheDisplayFormat.ts"
import {
  createCodevalancheOutboundFetch,
  type CodevalancheOutboundFetchInit,
} from "../../runtime/codevalancheOutboundHttpClient.ts"
import {
  buildCodevalancheBrowseInstallPullArtifact,
  findCodevalancheDesktopLocalAiBrowseInstall,
} from "./codevalancheDesktopLocalAiBrowseInstalls.ts"
import type { CodevalancheDesktopLocalAiInstalledModel } from "./codevalancheDesktopLocalAiRuntime.ts"
import { resolveCodevalancheManagedLocalEngineBaseUrl } from "./codevalancheDesktopManagedLocalEngineConfig.ts"
import { listCodevalancheManagedLocalEngineModels } from "./codevalancheDesktopManagedLocalEngineModelStore.ts"
import { resolveCodevalancheManagedLocalEngineAuthHeaders } from "./codevalancheDesktopManagedLocalEngineTrust.ts"
import {
  CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STOPPED,
  normalizeCodevalancheDesktopLocalAiRuntimeState,
  type CodevalancheDesktopLocalAiRuntimeState,
} from "./codevalancheDesktopLocalAiRuntimeLifecycleClient.ts"

/**
 * Resolved per call rather than captured at import time: the engine's port is
 * configuration, and this client must address the same instance Settings and
 * invocation do, not the one that happened to be configured when this module
 * was first loaded.
 */
export function resolveCodevalancheLocalEngineBaseUrl(): string {
  return resolveCodevalancheManagedLocalEngineBaseUrl()
}

/**
 * Every call below addresses `http://127.0.0.1:<port>` — the ABSOLUTE loopback
 * origin from `resolveCodevalancheLocalEngineBaseUrl()`, never a relative path — so
 * this is server-side egress and it leaves through the governed outbound door.
 * Two door classes carry it: quick control-plane calls (`/api/tags`,
 * `/api/delete`, `/api/pull/control`) ride `loopback_runtime`, whose vocabulary
 * was widened by name to accept the DELETE verb for `/api/delete`; both
 * `/api/pull` shapes ride `loopback_download`, the long-idle class sized to a
 * 45-minute non-streaming model pull. The trailing `fetchImpl` parameter is the
 * transport seam the tests drive; production callers never pass it.
 */
export type CodevalancheLocalEngineFetch = (
  url: string,
  init?: CodevalancheOutboundFetchInit,
) => Promise<Response>

const codevalancheLocalEngineLoopbackFetch: CodevalancheLocalEngineFetch =
  createCodevalancheOutboundFetch("loopback_runtime")

const codevalancheLocalEngineDownloadFetch: CodevalancheLocalEngineFetch =
  createCodevalancheOutboundFetch("loopback_download")

export async function sendCodevalancheLocalEngineDownloadControl(
  modelTag: string,
  op: "pause" | "cancel",
  fetchImpl: CodevalancheLocalEngineFetch = codevalancheLocalEngineLoopbackFetch,
): Promise<void> {
  const controller = new AbortController()
  const timeoutHandle = setTimeout(() => controller.abort(), 8000)
  try {
    const auth = await resolveCodevalancheManagedLocalEngineAuthHeaders()
    if (!auth) return
    await fetchImpl(`${resolveCodevalancheLocalEngineBaseUrl()}/api/pull/control`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ model: modelTag, op }),
      signal: controller.signal,
    })
  } catch {
    // Best-effort: the engine may have restarted; the job state still reflects the request.
  } finally {
    clearTimeout(timeoutHandle)
  }
}

export async function fetchCodevalancheLocalEnginePullStream(
  modelTag: string,
  signal: AbortSignal,
  fetchImpl: CodevalancheLocalEngineFetch = codevalancheLocalEngineDownloadFetch,
): Promise<Response> {
  const auth = await resolveCodevalancheManagedLocalEngineAuthHeaders()
  if (!auth) throw new Error("Codevalanche Local AI Engine is not running.")
  // A discovery install's tag is not in the engine's baked catalog, so its
  // pull carries the full validated artifact spec (LM Studio parity,
  // 20260829). The register is read per call — resume and retry after a
  // restart re-send the same spec the user originally approved.
  const browseInstall = findCodevalancheDesktopLocalAiBrowseInstall(modelTag)
  return fetchImpl(`${resolveCodevalancheLocalEngineBaseUrl()}/api/pull`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({
      model: modelTag,
      stream: true,
      ...(browseInstall && browseInstall.tag === modelTag
        ? { artifact: buildCodevalancheBrowseInstallPullArtifact(browseInstall) }
        : {}),
    }),
    signal,
  })
}

export type CodevalancheLocalEngineInstalledModelsResult = {
  readonly available: boolean
  readonly models: readonly CodevalancheDesktopLocalAiInstalledModel[]
  readonly error: string | null
  /**
   * The runtime lifecycle snapshot as reported by the engine process in the
   * same round trip. Stopped-and-unreachable when the engine did not answer,
   * so readiness is never inferred on this side.
   */
  readonly runtime: CodevalancheDesktopLocalAiRuntimeState
}

export async function readCodevalancheLocalEngineInstalledModels(
  fetchImpl?: CodevalancheLocalEngineFetch,
): Promise<CodevalancheLocalEngineInstalledModelsResult> {
  const engine = await readCodevalancheLocalEngineModelsFromHttp(fetchImpl)
  if (engine.available) return engine
  // The engine is the live view of what is loaded; the model store is the
  // durable record of what is installed. An engine that crashed or answered
  // with an error cannot un-install anything, so the installed list is read
  // from disk instead of collapsing to empty — while availability, the runtime
  // snapshot and the original error stay exactly as the engine left them.
  return { ...engine, models: await readCodevalancheLocalEngineDurableInstalledModels() }
}

async function readCodevalancheLocalEngineDurableInstalledModels(): Promise<
  readonly CodevalancheDesktopLocalAiInstalledModel[]
> {
  try {
    // Reads published model.json files only: no engine is started, and entries
    // the model store cannot validate stay out, so nothing is invented.
    const installed = await listCodevalancheManagedLocalEngineModels()
    return installed.map((metadata) => ({
      name: metadata.tag,
      sizeLabel: formatBytes(metadata.sizeBytes),
      modifiedLabel: metadata.downloadedAt,
    }))
  } catch {
    return []
  }
}

/**
 * The context the ENGINE will actually use, per model tag — LAI-05.
 *
 * `GET /v1/models` carries it in the `codevalanche` extension, computed by the
 * same per-model resolver a start would use (`main.rs:520-537`). It is therefore
 * available BEFORE the first run, which is what lets a row say "8K effective on
 * this PC" instead of repeating the catalog's 262K and being wrong.
 *
 * Keys are bare tags (`qwen3.8:27b`), exactly as the engine returns them — the
 * caller joins. Nothing is invented: a model without the extension, or with a
 * non-positive or non-numeric value, is simply absent from the map, and an
 * engine that cannot be reached yields an empty map rather than an error, so a
 * stopped engine degrades the row to the requested context instead of failing
 * the whole settings payload.
 */
export async function readCodevalancheLocalEngineEffectiveContexts(
  fetchImpl: CodevalancheLocalEngineFetch = codevalancheLocalEngineLoopbackFetch,
  // Injectable so a test exercises the real parse path. Without this the
  // token lookup returns null in a test process and every case would pass by
  // never issuing the request at all.
  resolveAuthHeaders: typeof resolveCodevalancheManagedLocalEngineAuthHeaders =
    resolveCodevalancheManagedLocalEngineAuthHeaders,
): Promise<ReadonlyMap<string, number>> {
  const contexts = new Map<string, number>()
  const controller = new AbortController()
  const timeoutHandle = setTimeout(() => controller.abort(), 3000)
  try {
    const auth = await resolveAuthHeaders()
    if (!auth) return contexts
    const response = await fetchImpl(`${resolveCodevalancheLocalEngineBaseUrl()}/v1/models`, {
      method: "GET",
      headers: auth,
      signal: controller.signal,
    })
    if (!response.ok) return contexts
    const payload = await response.json().catch(() => null) as { data?: unknown } | null
    const rows = Array.isArray(payload?.data) ? payload.data : []
    for (const row of rows) {
      if (!row || typeof row !== "object" || Array.isArray(row)) continue
      const entry = row as Record<string, unknown>
      const tag = typeof entry.id === "string" ? entry.id.trim() : ""
      if (tag.length === 0) continue
      const extension = entry.codevalanche
      if (!extension || typeof extension !== "object" || Array.isArray(extension)) continue
      const tokens = (extension as Record<string, unknown>).contextWindowTokens
      if (typeof tokens !== "number" || !Number.isSafeInteger(tokens) || tokens <= 0) continue
      contexts.set(tag, tokens)
    }
    return contexts
  } catch {
    return contexts
  } finally {
    clearTimeout(timeoutHandle)
  }
}

export async function readCodevalancheLocalEngineModelsFromHttp(
  fetchImpl: CodevalancheLocalEngineFetch = codevalancheLocalEngineLoopbackFetch,
): Promise<CodevalancheLocalEngineInstalledModelsResult> {
  const controller = new AbortController()
  const timeoutHandle = setTimeout(() => controller.abort(), 3000)
  try {
    const auth = await resolveCodevalancheManagedLocalEngineAuthHeaders()
    if (!auth) {
      return {
        available: false,
        models: [],
        error: "Codevalanche Local AI Engine is not running.",
        runtime: CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STOPPED,
      }
    }
    const response = await fetchImpl(`${resolveCodevalancheLocalEngineBaseUrl()}/api/tags`, {
      method: "GET",
      headers: auth,
      signal: controller.signal,
    })
    if (!response.ok) {
      return {
        available: false,
        models: [],
        error: `Local AI engine returned HTTP ${response.status}.`,
        runtime: CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STOPPED,
      }
    }
    const payload = await response.json().catch(() => null) as { models?: unknown; lifecycle?: unknown } | null
    const rawModels = Array.isArray(payload?.models) ? payload.models : []
    const models = rawModels
      .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object" && !Array.isArray(entry)))
      .map((entry) => ({
        name: typeof entry.name === "string" ? entry.name : "",
        sizeLabel: typeof entry.size === "number" ? formatBytes(entry.size) : "",
        modifiedLabel: typeof entry.modified_at === "string" ? entry.modified_at : "",
      }))
      .filter((entry) => entry.name.trim().length > 0)
    return {
      available: true,
      models,
      error: null,
      runtime: normalizeCodevalancheDesktopLocalAiRuntimeState(payload?.lifecycle, true),
    }
  } catch (error) {
    return {
      available: false,
      models: [],
      error: error instanceof Error ? error.message : "Local AI engine is not reachable.",
      runtime: CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STOPPED,
    }
  } finally {
    clearTimeout(timeoutHandle)
  }
}

export async function runCodevalancheLocalEngineRuntimeAction(
  args: string[],
  timeoutMs: number,
  fetchImpl?: CodevalancheLocalEngineFetch,
) {
  const command = args[0]
  const modelTag = args[1]

  if ((command === "pull" || command === "update") && modelTag) {
    return runCodevalancheLocalEnginePullFromHttp(modelTag, timeoutMs, fetchImpl)
  }

  if ((command === "rm" || command === "remove") && modelTag) {
    return runCodevalancheLocalEngineDeleteFromHttp(modelTag, timeoutMs, fetchImpl)
  }

  return {
    exitCode: 1,
    stdout: "",
    stderr: "Unsupported Codevalanche Local AI Engine action.",
  }
}

/** No lock means no token, and an unauthenticated call is never attempted. */
const CODEVALANCHE_LOCAL_ENGINE_UNREACHABLE_RESULT = {
  apiReachable: false,
  exitCode: 1,
  stdout: "",
  stderr: "Codevalanche Local AI Engine is not running.",
}

async function runCodevalancheLocalEnginePullFromHttp(
  modelTag: string,
  timeoutMs: number,
  fetchImpl: CodevalancheLocalEngineFetch = codevalancheLocalEngineDownloadFetch,
) {
  const controller = new AbortController()
  const timeoutHandle = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const auth = await resolveCodevalancheManagedLocalEngineAuthHeaders()
    if (!auth) return CODEVALANCHE_LOCAL_ENGINE_UNREACHABLE_RESULT
    const response = await fetchImpl(`${resolveCodevalancheLocalEngineBaseUrl()}/api/pull`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ model: modelTag, stream: false }),
      signal: controller.signal,
    })
    const text = await response.text().catch(() => "")
    if (!response.ok) {
      return {
        apiReachable: true,
        exitCode: response.status,
        stdout: text,
        stderr: `Local model download failed with HTTP ${response.status}: ${summarizeCodevalancheLocalEngineHttpPayload(text)}`,
      }
    }
    return {
      apiReachable: true,
      exitCode: 0,
      stdout: text || `${modelTag} downloaded through the local AI engine.`,
      stderr: "",
    }
  } catch (error) {
    return {
      apiReachable: false,
      exitCode: 1,
      stdout: "",
      stderr: error instanceof Error ? error.message : "Local model download failed.",
    }
  } finally {
    clearTimeout(timeoutHandle)
  }
}

export async function runCodevalancheLocalEngineDeleteFromHttp(
  modelTag: string,
  timeoutMs: number,
  fetchImpl: CodevalancheLocalEngineFetch = codevalancheLocalEngineLoopbackFetch,
) {
  const controller = new AbortController()
  const timeoutHandle = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const auth = await resolveCodevalancheManagedLocalEngineAuthHeaders()
    if (!auth) return CODEVALANCHE_LOCAL_ENGINE_UNREACHABLE_RESULT
    const response = await fetchImpl(`${resolveCodevalancheLocalEngineBaseUrl()}/api/delete`, {
      method: "DELETE",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ model: modelTag }),
      signal: controller.signal,
    })
    const text = await response.text().catch(() => "")
    if (!response.ok) {
      return {
        apiReachable: true,
        exitCode: response.status,
        stdout: text,
        stderr: `Local model remove failed with HTTP ${response.status}: ${summarizeCodevalancheLocalEngineHttpPayload(text)}`,
      }
    }
    return {
      apiReachable: true,
      exitCode: 0,
      stdout: text || `${modelTag} removed through the local AI engine.`,
      stderr: "",
    }
  } catch (error) {
    return {
      apiReachable: false,
      exitCode: 1,
      stdout: "",
      stderr: error instanceof Error ? error.message : "Local model remove failed.",
    }
  } finally {
    clearTimeout(timeoutHandle)
  }
}

export function summarizeCodevalancheLocalEngineHttpPayload(text: string): string {
  const trimmed = text.trim()
  if (!trimmed) return "No response body."
  try {
    const payload = JSON.parse(trimmed) as { error?: unknown; status?: unknown }
    if (typeof payload.error === "string" && payload.error.trim()) return payload.error.trim()
    if (typeof payload.status === "string" && payload.status.trim()) return payload.status.trim()
  } catch {
    // Keep the raw response below.
  }
  return trimmed.length > 500 ? `${trimmed.slice(0, 500)}...` : trimmed
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return ""
  return formatSharedBytes(bytes, { base: 1000, wholeFromTen: true })
}
