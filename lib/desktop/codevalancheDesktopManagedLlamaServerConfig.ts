import { getEnvironment } from '../config/environment.ts'
/**
 * codevalancheDesktopManagedLlamaServerConfig.ts
 *
 * The endpoint identity of the llama-server engine THIS Codevalanche owns — the
 * exact counterpart of `codevalancheDesktopManagedLocalEngineConfig.ts` for the
 * contract's Rust-supervised llama-server backend.
 *
 * Why a second file rather than a widened comparison: "is this base URL my own
 * engine?" is a per-ENGINE question, and the managed node-llama-cpp answer
 * (port 11540) is not llama-server's answer. Widening
 * `isCodevalancheManagedLocalEngineBaseUrl` to also accept llama-server's port would
 * make one predicate answer for two processes, and the first thing that breaks
 * is auth: `resolveCodevalancheManagedLocalEngineAuthHeadersForBaseUrl` attaches the
 * managed engine's bearer token to every URL that predicate accepts, so a
 * widened predicate would post Codevalanche's engine token to a llama.cpp server.
 * Each self-managed host owns its own identity, and the startup-policy
 * declaration is what pairs a provider id with the right one.
 *
 * Fail closed: an absent or unparsable port override falls back to the
 * compiled-in default rather than to "any port", exactly as the managed engine
 * config does.
 */

/**
 * Codevalanche's default port for the llama-server it manages. 11541 sits beside the
 * managed node-llama-cpp engine's 11540 so the two self-managed engines can run
 * at the same time; nothing else in Codevalanche claims it.
 */
const CODEVALANCHE_MANAGED_LLAMA_SERVER_DEFAULT_PORT = 11541

const CODEVALANCHE_MANAGED_LLAMA_SERVER_PORT_ENV = "CODEVALANCHE_MANAGED_LLAMA_SERVER_PORT"

export function resolveCodevalancheManagedLlamaServerPort(env: NodeJS.ProcessEnv = getEnvironment()): number {
  const raw = env[CODEVALANCHE_MANAGED_LLAMA_SERVER_PORT_ENV]?.trim()
  if (!raw) return CODEVALANCHE_MANAGED_LLAMA_SERVER_DEFAULT_PORT
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) return CODEVALANCHE_MANAGED_LLAMA_SERVER_DEFAULT_PORT
  return parsed
}

/**
 * The one place the managed llama-server's endpoint is composed. Loopback only,
 * for the same reason the engine host's bind door is loopback only: an
 * OpenAI-compatible inference server answers unauthenticated requests.
 */
function resolveCodevalancheManagedLlamaServerBaseUrl(env: NodeJS.ProcessEnv = getEnvironment()): string {
  return `http://127.0.0.1:${resolveCodevalancheManagedLlamaServerPort(env)}`
}

/** True when a configured base URL addresses THIS Codevalanche's managed llama-server. */
export function isCodevalancheManagedLlamaServerBaseUrl(
  baseUrl: string | null | undefined,
  env: NodeJS.ProcessEnv = getEnvironment(),
): boolean {
  if (!baseUrl) return false
  return normalizeCodevalancheManagedLlamaServerBaseUrl(baseUrl) ===
    normalizeCodevalancheManagedLlamaServerBaseUrl(resolveCodevalancheManagedLlamaServerBaseUrl(env))
}

function normalizeCodevalancheManagedLlamaServerBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "").toLowerCase()
}
