import type { CodevalancheDesktopFetchLike } from "./codevalancheDesktopLocalModelDiscoveryClient.ts"
import type {
  CodevalancheDesktopLocalAiInvocationOptions,
  CodevalancheDesktopLocalAiInvocationRequest,
  CodevalancheDesktopLocalAiInvocationResult,
} from "./codevalancheDesktopLocalAiInvocation.ts"
import { resolveCodevalancheManagedLocalEngineAuthHeadersForBaseUrl } from "./codevalancheDesktopManagedLocalEngineTrust.ts"
import { readCodevalancheDesktopLocalEngineWireDialect } from "./codevalancheDesktopLocalEngineWireDialect.ts"
import type { EngineHostWireDialect } from "../../ai/engineHostContract.ts"

type JsonRecord = Record<string, unknown>

const DEFAULT_LOCAL_AI_DIAGNOSTICS_TIMEOUT_MS = 1500

/**
 * Whether an engine's WIRE carries the diagnostics this module reads. This is a
 * dialect fact, not a provider-id fact and not a process-ownership fact: the
 * snapshot is read off the codevalanche-native `/api/tags` document and off the
 * codevalanche-native terminal frame's measured counters. The OpenAI-compatible wire
 * publishes neither, so asking it would be asking for a field it can never
 * carry — which is exactly why llama-server, self-managed like the managed
 * engine but OpenAI-compatible on the wire, must answer "no" here.
 *
 * Declared exhaustively over the contract's dialect vocabulary: a third dialect
 * cannot compile until somebody says whether its wire carries diagnostics at
 * all. Guessing "yes" would fabricate a snapshot; guessing "no" silently would
 * be a capability quietly lost.
 */
const ENGINE_DIAGNOSTICS_BY_WIRE_DIALECT = {
  "codevalanche-native": true,
  "openai-compatible": false,
} as const satisfies Record<EngineHostWireDialect, boolean>

/**
 * True only when the provider's declared dialect is one whose wire publishes
 * engine diagnostics. Fail-closed: an id with no declared dialect answers
 * "no", so an unrecognized host is never probed on a route it may not serve.
 */
export function codevalancheDesktopLocalProviderPublishesEngineDiagnostics(providerId: string): boolean {
  const dialect = readCodevalancheDesktopLocalEngineWireDialect(providerId)
  return dialect === null ? false : ENGINE_DIAGNOSTICS_BY_WIRE_DIALECT[dialect]
}

export async function fetchCodevalancheDesktopLocalAiEngineDiagnosticsSnapshot(
  request: Pick<CodevalancheDesktopLocalAiInvocationRequest, "provider" | "baseUrl" | "modelId">,
  fetchImpl: CodevalancheDesktopFetchLike,
  timeoutMs = DEFAULT_LOCAL_AI_DIAGNOSTICS_TIMEOUT_MS,
): Promise<Record<string, unknown> | null> {
  if (!codevalancheDesktopLocalProviderPublishesEngineDiagnostics(request.provider)) return null
  const controller = new AbortController()
  const timeout = timeoutMs > 0
    ? setTimeout(() => controller.abort(), timeoutMs)
    : null
  try {
    const baseUrl = request.baseUrl.replace(/\/+$/, "")
    const auth = await resolveCodevalancheManagedLocalEngineAuthHeadersForBaseUrl(baseUrl)
    if (!auth) return null
    const response = await fetchImpl(`${baseUrl}/api/tags`, {
      method: "GET",
      headers: auth,
      signal: controller.signal,
    })
    if (!response.ok) return null
    const body = await response.json().catch(() => null)
    return buildCodevalancheDesktopLocalAiEngineDiagnosticsSnapshot(request.modelId, body)
  } catch {
    return null
  } finally {
    if (timeout) clearTimeout(timeout)
  }
}

export async function attachCodevalancheDesktopLocalAiDiagnostics(
  request: CodevalancheDesktopLocalAiInvocationRequest,
  fetchImpl: CodevalancheDesktopFetchLike,
  options: CodevalancheDesktopLocalAiInvocationOptions,
  result: CodevalancheDesktopLocalAiInvocationResult,
): Promise<CodevalancheDesktopLocalAiInvocationResult> {
  if (
    !options.captureDiagnostics
    || !codevalancheDesktopLocalProviderPublishesEngineDiagnostics(request.provider)
    || options.signal?.aborted
  ) {
    return result
  }
  if (result.diagnostics) return result
  const diagnostics = await fetchCodevalancheDesktopLocalAiEngineDiagnosticsSnapshot(
    request,
    fetchImpl,
    options.diagnosticsTimeoutMs,
  )
  if (!diagnostics) return result
  return {
    ...result,
    diagnostics,
  }
}

export function buildCodevalancheDesktopLocalAiEngineDiagnosticsSnapshot(
  requestedModelId: string,
  body: unknown,
  capture: "response" | "post_invocation" = "post_invocation",
): Record<string, unknown> | null {
  const record = isRecord(body) ? body : null
  if (!record) return null
  const models = Array.isArray(record.models)
    ? record.models.filter(isRecord)
    : []
  const loadedModel = models.find((model) => isRecord(model.runtime)) ?? null
  const runtime = sanitizeCodevalancheDesktopLocalAiEngineRuntime(
    record.runtime ?? loadedModel?.runtime ?? null,
  )
  const metrics = sanitizeCodevalancheDesktopLocalAiEngineMetrics(record.metrics ?? null)
  return {
    provider: "creator-local",
    capture,
    requestedModelId,
    capturedAt: new Date().toISOString(),
    pid: typeof record.pid === "number" ? record.pid : null,
    port: typeof record.port === "number" ? record.port : null,
    modelCount: models.length,
    loadedModel: loadedModel
      ? {
        id: typeof loadedModel.model === "string"
          ? loadedModel.model
          : typeof loadedModel.name === "string"
            ? loadedModel.name
            : null,
        sizeBytes: typeof loadedModel.size === "number" ? loadedModel.size : null,
        hasRuntime: true,
      }
      : null,
    runtime,
    metrics,
  }
}

export function attachCodevalancheDesktopLocalAiResponseDiagnostics(
  requestedModelId: string,
  result: CodevalancheDesktopLocalAiInvocationResult,
  body: unknown,
): CodevalancheDesktopLocalAiInvocationResult {
  const diagnostics = buildCodevalancheDesktopLocalAiEngineDiagnosticsSnapshot(requestedModelId, body, "response")
  if (!diagnostics?.runtime && !diagnostics?.metrics) return result
  return {
    ...result,
    diagnostics,
  }
}

function sanitizeCodevalancheDesktopLocalAiEngineRuntime(runtime: unknown): Record<string, unknown> | null {
  if (!isRecord(runtime)) return null
  const sanitized: Record<string, unknown> = {}
  for (const key of [
    "modelTag",
    "contextSize",
    "requestedGpu",
    "actualGpu",
    "supportsGpuOffloading",
    "buildType",
    "requestedGpuLayers",
    "gpuLayers",
    "totalLayers",
    "devices",
    "vramBeforeLoad",
    "vramAfterLoad",
    "llamaMemoryUsage",
  ]) {
    if (key in runtime) {
      sanitized[key] = runtime[key]
    }
  }
  if (typeof runtime.modelPath === "string") {
    sanitized.modelFile = runtime.modelPath.split(/[\\/]/).pop() || null
  }
  return sanitized
}

function sanitizeCodevalancheDesktopLocalAiEngineMetrics(metrics: unknown): Record<string, unknown> | null {
  if (!isRecord(metrics)) return null
  const sanitized: Record<string, unknown> = {}
  for (const key of [
    "queuedMs",
    "loadMs",
    "contextMs",
    "promptEvalMs",
    "generationMs",
    "totalMs",
    "inputTokens",
    "outputTokens",
    "visibleOutputTokens",
    "totalTokens",
    "outputTokPerSec",
    "visibleOutputTokPerSec",
    "endToEndOutputTokPerSec",
    "promptChars",
    "systemPromptChars",
    "outputChars",
    "loadedDuringInvocation",
  ]) {
    if (key in metrics) {
      sanitized[key] = metrics[key]
    }
  }
  return Object.keys(sanitized).length > 0 ? sanitized : null
}

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}
