// Renderer-side client for the write-only desktop secrets bridge exposed by
// preload (`window.codevalancheDesktop.secrets`). Key values flow renderer -> main
// only; there is intentionally no read API and no renderer-reachable HTTP
// route. Keep it that way: a fetch-based secrets route the renderer could call
// would put plaintext on the loopback.
//
// THE ONE EXCEPTION, and why it is not this. `POST
// /api/codevalanche-desktop/secrets/reload` carries a plaintext value, but it
// runs in the other direction — shell -> sidecar, on the private sidecar origin
// the webview cannot address, behind BOTH per-launch secrets, of which the
// renderer can hold neither. It exists because keys otherwise reached the
// sidecar only in its spawn environment, which is why every save used to answer
// "restart Codevalanche before using this provider". See
// codevalancheDesktopSecretRuntimeReload.ts.

import type {
  CodevalancheConnectionActivateRequest,
  CodevalancheConnectionCreateRequest,
  CodevalancheConnectionDiscardRequest,
  CodevalancheConnectionDeleteRequest,
  CodevalancheConnectionDeleteResult,
  CodevalancheConnectionListResult,
  CodevalancheConnectionPrepareRequest,
  CodevalancheConnectionPrepareResult,
  CodevalancheConnectionWriteResult,
} from "../ai/codevalancheConnectionsContracts.ts"
import {
  parseCodevalancheDesktopConnectionActivateRequest,
  parseCodevalancheDesktopConnectionActivateResult,
  parseCodevalancheDesktopConnectionCreateRequest,
  parseCodevalancheDesktopConnectionDiscardRequest,
  parseCodevalancheDesktopConnectionDeleteRequest,
  parseCodevalancheDesktopConnectionDeleteResult,
  parseCodevalancheDesktopConnectionListResult,
  parseCodevalancheDesktopConnectionPrepareRequest,
  parseCodevalancheDesktopConnectionPrepareResult,
  parseCodevalancheDesktopConnectionWriteResult,
} from "./host-contract/codevalancheDesktopHostConnectionsSchemas.ts"

export type CodevalancheDesktopSecretProviderId = "anthropic" | "openai" | "gemini" | "openrouter" | "deepseek" | "grok" | "zai" | "moonshot" | "meta" | "groq"

export type CodevalancheDesktopSecretProviderInfo = {
  providerId: CodevalancheDesktopSecretProviderId
  label: string
  envVar: string
  keyHintPrefix: string | null
}

// Mirrors PROVIDER_ENV_VARS in desktop/native/rust/codevalanche-native-secret-store/src/secrets_store.rs
// (until the Tauri cutover, the Electron secrets-ipc.cjs, deleted with the shell).
export const CODEVALANCHE_DESKTOP_SECRET_PROVIDERS: readonly CodevalancheDesktopSecretProviderInfo[] = [
  { providerId: "anthropic", label: "Anthropic", envVar: "ANTHROPIC_API_KEY", keyHintPrefix: "sk-ant-" },
  { providerId: "openai", label: "OpenAI", envVar: "OPENAI_API_KEY", keyHintPrefix: "sk-" },
  { providerId: "gemini", label: "Google Gemini", envVar: "GEMINI_API_KEY", keyHintPrefix: "AIza" },
  { providerId: "openrouter", label: "OpenRouter", envVar: "OPENROUTER_API_KEY", keyHintPrefix: "sk-or-" },
  { providerId: "deepseek", label: "DeepSeek", envVar: "DEEPSEEK_API_KEY", keyHintPrefix: "sk-" },
  { providerId: "grok", label: "Grok / xAI", envVar: "XAI_API_KEY", keyHintPrefix: "xai-" },
  { providerId: "zai", label: "Z.ai", envVar: "ZAI_API_KEY", keyHintPrefix: null },
  // Moonshot publishes no fixed key prefix, so the hint stays null rather than
  // guessing one and rejecting a valid key.
  { providerId: "moonshot", label: "Moonshot", envVar: "MOONSHOT_API_KEY", keyHintPrefix: null },
  // Meta publishes no fixed key prefix either, and its own docs name two
  // env spellings (MODEL_API_KEY for the Model API, META_API_KEY for the
  // Muse Code CLI). Codevalanche stores it under META_API_KEY; see
  // metaChatCompletionsRuntime.ts for why.
  { providerId: "meta", label: "Meta", envVar: "META_API_KEY", keyHintPrefix: null },
  // Speech only. Groq is not a chat provider here; the key feeds dictation and
  // the voice loop (whisper-large-v3-turbo, free tier) — see
  // codevalancheVoiceTranscriptionTarget.ts. Deliberately uncatalogued, and
  // pinned as such by the conformance suite.
  { providerId: "groq", label: "Groq (speech)", envVar: "GROQ_API_KEY", keyHintPrefix: "gsk_" },
]

export type CodevalancheDesktopSecretRef = {
  providerId: string
  envVar: string | null
  backend: string | null
  createdAt: string | null
}

export type CodevalancheDesktopSecretListResult = {
  ok: boolean
  secrets: CodevalancheDesktopSecretRef[]
  error?: string
}

export type CodevalancheDesktopSecretWriteResult = {
  ok: boolean
  error?: string
  runtimeState?: "ready" | "restart_required"
  warning?: "secret_runtime_reload_failed"
}

type CodevalancheDesktopSecretsBridge = {
  set: (providerId: string, value: string) => Promise<unknown>
  delete: (providerId: string) => Promise<unknown>
  list: () => Promise<unknown>
  connectionsList: () => Promise<unknown>
  connectionCreate: (request: CodevalancheConnectionCreateRequest) => Promise<unknown>
  connectionPrepare: (request: CodevalancheConnectionPrepareRequest) => Promise<unknown>
  connectionActivate: (request: CodevalancheConnectionActivateRequest) => Promise<unknown>
  connectionDiscard: (request: CodevalancheConnectionDiscardRequest) => Promise<unknown>
  connectionDelete: (request: CodevalancheConnectionDeleteRequest) => Promise<unknown>
}

/** Per-instance operations never fall back to the legacy provider-keyed bridge. */
function readConnectionMethod<K extends keyof CodevalancheDesktopSecretsBridge>(
  globalLike: CodevalancheDesktopSecretsGlobalLike, name: K,
): CodevalancheDesktopSecretsBridge[K] | null {
  try {
    const marker = globalLike.codevalancheDesktop
    const method = marker?.capabilities?.secureSecrets === true ? marker.secrets?.[name] : null
    return typeof method === "function" ? method as CodevalancheDesktopSecretsBridge[K] : null
  } catch { return null }
}

export function isCodevalancheDesktopConnectionsAvailableFromGlobal(
  globalLike: CodevalancheDesktopSecretsGlobalLike = globalThis as CodevalancheDesktopSecretsGlobalLike,
): boolean {
  return ["connectionsList", "connectionCreate", "connectionPrepare", "connectionActivate", "connectionDiscard"]
    .every((name) => readConnectionMethod(globalLike, name as keyof CodevalancheDesktopSecretsBridge) !== null)
}

export async function listCodevalancheDesktopConnectionsFromGlobal(
  globalLike: CodevalancheDesktopSecretsGlobalLike = globalThis as CodevalancheDesktopSecretsGlobalLike,
): Promise<CodevalancheConnectionListResult> {
  const method = readConnectionMethod(globalLike, "connectionsList")
  if (!method) return { ok: false, error: "secure_secrets_unavailable" }
  try { return parseCodevalancheDesktopConnectionListResult(await method()) ?? { ok: false, error: "connection_bridge_invalid" } }
  catch { return { ok: false, error: "connection_bridge_failed" } }
}

export async function createCodevalancheDesktopConnectionFromGlobal(
  request: CodevalancheConnectionCreateRequest,
  globalLike: CodevalancheDesktopSecretsGlobalLike = globalThis as CodevalancheDesktopSecretsGlobalLike,
): Promise<CodevalancheConnectionWriteResult> {
  const parsed = parseCodevalancheDesktopConnectionCreateRequest(request)
  if (!parsed) return { ok: false, error: "connection_request_invalid" }
  const method = readConnectionMethod(globalLike, "connectionCreate")
  if (!method) return { ok: false, error: "secure_secrets_unavailable" }
  try {
    const result = parseCodevalancheDesktopConnectionWriteResult(await method(parsed))
    return result && (!result.ok || result.connection.providerId === parsed.providerId)
      ? result : { ok: false, error: "connection_bridge_invalid" }
  } catch { return { ok: false, error: "connection_bridge_failed" } }
}

export async function prepareCodevalancheDesktopConnectionFromGlobal(
  request: CodevalancheConnectionPrepareRequest,
  globalLike: CodevalancheDesktopSecretsGlobalLike = globalThis as CodevalancheDesktopSecretsGlobalLike,
): Promise<CodevalancheConnectionPrepareResult> {
  const parsed = parseCodevalancheDesktopConnectionPrepareRequest(request)
  if (!parsed) return { ok: false, error: "connection_request_invalid" }
  const method = readConnectionMethod(globalLike, "connectionPrepare")
  if (!method) return { ok: false, error: "secure_secrets_unavailable" }
  try {
    const result = parseCodevalancheDesktopConnectionPrepareResult(await method(parsed))
    return result && (!result.ok || result.connectionId === parsed.connectionId && result.baseRevision === parsed.expectedRevision)
      ? result : { ok: false, error: "connection_bridge_invalid" }
  } catch { return { ok: false, error: "connection_bridge_failed" } }
}

export async function activateCodevalancheDesktopConnectionFromGlobal(
  request: CodevalancheConnectionActivateRequest,
  globalLike: CodevalancheDesktopSecretsGlobalLike = globalThis as CodevalancheDesktopSecretsGlobalLike,
): Promise<CodevalancheConnectionWriteResult> {
  const parsed = parseCodevalancheDesktopConnectionActivateRequest(request)
  if (!parsed) return { ok: false, error: "connection_request_invalid" }
  const method = readConnectionMethod(globalLike, "connectionActivate")
  if (!method) return { ok: false, error: "secure_secrets_unavailable" }
  try {
    const result = parseCodevalancheDesktopConnectionActivateResult(await method(parsed))
    return result && (!result.ok || result.connection.connectionId === parsed.connectionId
      && result.connection.configRevision === parsed.expectedRevision + 1)
      ? result : { ok: false, error: "connection_bridge_invalid" }
  } catch { return { ok: false, error: "connection_bridge_failed" } }
}

export async function discardCodevalancheDesktopConnectionFromGlobal(
  request: CodevalancheConnectionDiscardRequest,
  globalLike: CodevalancheDesktopSecretsGlobalLike = globalThis as CodevalancheDesktopSecretsGlobalLike,
): Promise<CodevalancheConnectionWriteResult> {
  const parsed = parseCodevalancheDesktopConnectionDiscardRequest(request)
  if (!parsed) return { ok: false, error: "connection_request_invalid" }
  const method = readConnectionMethod(globalLike, "connectionDiscard")
  if (!method) return { ok: false, error: "secure_secrets_unavailable" }
  try {
    const result = parseCodevalancheDesktopConnectionWriteResult(await method(parsed))
    return result && (!result.ok || result.connection.connectionId === parsed.connectionId)
      ? result : { ok: false, error: "connection_bridge_invalid" }
  } catch { return { ok: false, error: "connection_bridge_failed" } }
}

export function isCodevalancheDesktopConnectionDeleteAvailableFromGlobal(globalLike: CodevalancheDesktopSecretsGlobalLike = globalThis as CodevalancheDesktopSecretsGlobalLike): boolean {
  return readConnectionMethod(globalLike, "connectionDelete") !== null
}
export async function deleteCodevalancheDesktopConnectionFromGlobal(request: CodevalancheConnectionDeleteRequest,
  globalLike: CodevalancheDesktopSecretsGlobalLike = globalThis as CodevalancheDesktopSecretsGlobalLike): Promise<CodevalancheConnectionDeleteResult> {
  const parsed = parseCodevalancheDesktopConnectionDeleteRequest(request)
  if (!parsed) return { ok: false, error: "connection_request_invalid" }
  const method = readConnectionMethod(globalLike, "connectionDelete")
  if (!method) return { ok: false, error: "secure_secrets_unavailable" }
  try {
    const answer = parseCodevalancheDesktopConnectionDeleteResult(await method(parsed))
    return answer && (!answer.ok || answer.connectionId === parsed.connectionId) ? answer : { ok: false, error: "connection_bridge_invalid" }
  } catch { return { ok: false, error: "connection_bridge_failed" } }
}

type CodevalancheDesktopSecretsGlobalLike = {
  codevalancheDesktop?: {
    capabilities?: { secureSecrets?: unknown }
    secrets?: Partial<CodevalancheDesktopSecretsBridge>
  }
}

export function isCodevalancheDesktopSecureSecretsAvailable(
  globalLike: CodevalancheDesktopSecretsGlobalLike = globalThis as CodevalancheDesktopSecretsGlobalLike,
): boolean {
  return readCodevalancheDesktopSecretsBridge(globalLike) !== null
}

export async function listCodevalancheDesktopSecretRefsFromGlobal(
  globalLike: CodevalancheDesktopSecretsGlobalLike = globalThis as CodevalancheDesktopSecretsGlobalLike,
): Promise<CodevalancheDesktopSecretListResult> {
  const bridge = readCodevalancheDesktopSecretsBridge(globalLike)
  if (!bridge) return { ok: false, secrets: [], error: "secure_secrets_unavailable" }
  try {
    const result = (await bridge.list()) as {
      ok?: unknown
      secrets?: unknown
      error?: unknown
    } | null
    if (result?.ok !== true) {
      return { ok: false, secrets: [], error: normalizeSecretsBridgeError(result?.error) }
    }
    const secrets = Array.isArray(result.secrets)
      ? result.secrets.map(normalizeSecretRef).filter((ref): ref is CodevalancheDesktopSecretRef => ref !== null)
      : []
    return { ok: true, secrets }
  } catch (error) {
    return { ok: false, secrets: [], error: error instanceof Error ? error.message : "secret_list_failed" }
  }
}

export async function setCodevalancheDesktopSecretFromGlobal(
  providerId: string,
  value: string,
  globalLike: CodevalancheDesktopSecretsGlobalLike = globalThis as CodevalancheDesktopSecretsGlobalLike,
): Promise<CodevalancheDesktopSecretWriteResult> {
  const bridge = readCodevalancheDesktopSecretsBridge(globalLike)
  if (!bridge) return { ok: false, error: "secure_secrets_unavailable" }
  try {
    const result = (await bridge.set(providerId, value)) as {
      ok?: unknown
      error?: unknown
      runtimeState?: unknown
      warning?: unknown
    } | null
    return result?.ok === true
      ? normalizeSuccessfulSecretMutation(result)
      : { ok: false, error: normalizeSecretsBridgeError(result?.error) }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "secret_set_failed" }
  }
}

export async function deleteCodevalancheDesktopSecretFromGlobal(
  providerId: string,
  globalLike: CodevalancheDesktopSecretsGlobalLike = globalThis as CodevalancheDesktopSecretsGlobalLike,
): Promise<CodevalancheDesktopSecretWriteResult> {
  const bridge = readCodevalancheDesktopSecretsBridge(globalLike)
  if (!bridge) return { ok: false, error: "secure_secrets_unavailable" }
  try {
    const result = (await bridge.delete(providerId)) as {
      ok?: unknown
      error?: unknown
      runtimeState?: unknown
      warning?: unknown
    } | null
    return result?.ok === true
      ? normalizeSuccessfulSecretMutation(result)
      : { ok: false, error: normalizeSecretsBridgeError(result?.error) }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "secret_delete_failed" }
  }
}

function readCodevalancheDesktopSecretsBridge(
  globalLike: CodevalancheDesktopSecretsGlobalLike,
): CodevalancheDesktopSecretsBridge | null {
  const marker = globalLike.codevalancheDesktop
  if (marker?.capabilities?.secureSecrets !== true) return null
  const secrets = marker.secrets
  if (
    typeof secrets?.set !== "function" ||
    typeof secrets?.delete !== "function" ||
    typeof secrets?.list !== "function"
  ) {
    return null
  }
  return secrets as CodevalancheDesktopSecretsBridge
}

function normalizeSecretRef(value: unknown): CodevalancheDesktopSecretRef | null {
  const ref = value as {
    providerId?: unknown
    envVar?: unknown
    ref?: { backend?: unknown }
    createdAt?: unknown
  } | null
  if (!ref || typeof ref.providerId !== "string" || !ref.providerId.trim()) return null
  return {
    providerId: ref.providerId,
    envVar: typeof ref.envVar === "string" ? ref.envVar : null,
    backend: typeof ref.ref?.backend === "string" ? ref.ref.backend : null,
    createdAt: typeof ref.createdAt === "string" ? ref.createdAt : null,
  }
}

function normalizeSecretsBridgeError(error: unknown): string {
  return typeof error === "string" && error.trim() ? error : "secret_bridge_failed"
}

function normalizeSuccessfulSecretMutation(result: {
  runtimeState?: unknown
  warning?: unknown
}): CodevalancheDesktopSecretWriteResult {
  const runtimeState = result.runtimeState === "ready" || result.runtimeState === "restart_required"
    ? result.runtimeState
    : undefined
  const warning = result.warning === "secret_runtime_reload_failed"
    ? result.warning
    : undefined
  return {
    ok: true,
    ...(runtimeState ? { runtimeState } : {}),
    ...(warning ? { warning } : {}),
  }
}
