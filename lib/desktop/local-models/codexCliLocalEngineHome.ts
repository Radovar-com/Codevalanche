/**
 * The isolated, per-run `CODEX_HOME` a Codex turn against Codevalanche's own
 * loopback engine executes in.
 *
 * WHY A SEPARATE HOME AT ALL. The cloud Codex route runs against the user's
 * real `~/.codex` (or a managed account profile) and is bound to an exact
 * subscription account. A local run has no account: the credential is the
 * per-run engine grant, and the model is served by `codevalanche-engine-control`
 * over its OpenAI `/v1/responses` facade. Writing that provider into the user's
 * own Codex configuration would make Codevalanche the owner of the harness's
 * configuration — the exact thing the retired Grok adapter did and the reason
 * that route is `integration_blocked`. So the run gets its own directory, it is
 * built from scratch for that run, and it is removed when the run ends.
 *
 * The home has a `config.toml` naming one model provider and, for our managed
 * text models, a catalog that preserves the pinned CLI metadata and describes
 * the applied input modality and context window:
 * the loopback base URL, `wire_api = "responses"`, and the NAME of the
 * environment variable that carries the engine token. The token itself is never
 * written to disk — it travels in the child's environment only. There is no
 * `auth.json`, because this route requires no subscription identity.
 *
 * The home is NOT a Codevalanche-owned execution policy: it carries no approval
 * mode or sandbox setting. The managed local route selects a compact agent
 * instruction template and native feature controls; cloud and external homes
 * retain the harness's existing configuration.
 */

import { mkdtemp, rm } from "node:fs/promises"
import { createHash } from "node:crypto"
import os from "node:os"
import path from "node:path"
import { writeFileAtomic } from "../../codevalanche/workspace/workspaceAtomicWrite.ts"
import nativeFallbackMetadata from "../codexCliLocalEngineFallbackMetadata.generated.json" with { type: "json" }
import { CODEVALANCHE_CODEX_LOCAL_AGENT_INSTRUCTIONS, localAgentConfigLines, localAgentOutputTokenLimit } from "../codexCliLocalAgentPolicy.ts"
import { publishManagedLocalConfig } from "./codexCliManagedLocalConfig.ts"
import { MANAGED_LOCAL_INSTANCE_ENV, MANAGED_LOCAL_INSTANCE_HEADER, MANAGED_LOCAL_RUN_ENV, MANAGED_LOCAL_RUN_HEADER, type ManagedLocalInstanceBinding } from "./codexCliManagedLocalInstance.ts"
import { buildManagedRoundNativeThreadConfig, captureManagedRoundRequestAuthority, MANAGED_ROUND_CONTRACT_HEADER, type ManagedRoundNativeThreadConfig } from "./managedLocalRoundCodexConfig.ts"
import type { ManagedLocalRoundRequestAuthority } from "./managedLocalRoundLease.ts"
import { CODEX_LOCAL_TERMINAL_CODEX_SHA256_HEADER, CODEX_LOCAL_TERMINAL_CODEX_VERSION_HEADER, CODEX_LOCAL_TERMINAL_CONTRACT_HEADER, CODEX_LOCAL_TERMINAL_CONTRACT_VERSION } from "../codexCliLocalTerminalContract.ts"

type ManagedLocalHomeContract = {
  readonly instanceBinding?: ManagedLocalInstanceBinding
  readonly managedRunId?: string
  /** The held Round's per-operation authority. Never written to env, argv or the shared TOML. */
  readonly roundRequestAuthority?: ManagedLocalRoundRequestAuthority
  readonly managedTerminalContract?: { readonly codexVersion: string; readonly codexSha256: string }
}

export type CodevalancheCodexLocalHomeContinuity = {
  readonly rootDir: string
  readonly workspaceId: string
  readonly conversationId: string
  /**
   * The endpoint-owning driver, when the route has one: an external local
   * server (`lmstudio`, `openai-compatible-local`) or a BYOK vendor gateway
   * (`grok`, `meta`, …). Free-form because the set belongs to the driver
   * registry, not to this module; it only ever enters the session key, so a new
   * value separates homes rather than colliding with an existing one.
   */
  readonly driverId?: string
  /** Native managed API instance and immutable activation, when present. */
  readonly connectionId?: string
  readonly credentialScope?: string
  /**
   * Backend-ratified identity for persistent prefix-cache separation. The
   * header derived from this tuple is only a cache selector; it grants no
   * endpoint access. Absence or any blank field disables persistence.
   */
  readonly authority?: CodevalancheCodexLocalCacheAuthority
}

export type CodevalancheCodexLocalCacheAuthority = {
  readonly tenantId: string
  readonly userId: string
  readonly identitySource: string
  readonly identityProvider: string
  readonly sessionId: string
  readonly accountId: string
  readonly connectionId: string
}

export const CODEVALANCHE_CODEX_LOCAL_CACHE_AFFINITY_ENV =
  "CODEVALANCHE_LOCAL_ENGINE_CACHE_AFFINITY"
const CODEVALANCHE_CODEX_LOCAL_CACHE_AFFINITY_HEADER =
  "X-Codevalanche-Cache-Affinity"

export function deriveCodevalancheCodexLocalCacheAffinity(input: {
  readonly baseUrl: string
  readonly modelTag: string
  readonly continuity: CodevalancheCodexLocalHomeContinuity
}): string | null {
  const baseUrl = buildCodevalancheCodexLocalEngineBaseUrl(input.baseUrl)
  const modelTag = input.modelTag.trim()
  const workspaceId = input.continuity.workspaceId.trim()
  const conversationId = input.continuity.conversationId.trim()
  const driverId = input.continuity.driverId?.trim() || "creator-local"
  const authority = input.continuity.authority
  const identity = authority && [
    authority.tenantId,
    authority.userId,
    authority.identitySource,
    authority.identityProvider,
    authority.sessionId,
    authority.accountId,
    authority.connectionId,
  ].map((value) => value.trim())
  if (
    !baseUrl
    || !modelTag
    || !workspaceId
    || !conversationId
    || !driverId
    || !identity
    || identity.some((value) => !value)
  ) return null
  return createHash("sha256").update(JSON.stringify([
    "codevalanche-local-prefix-cache-affinity/v1",
    ...identity,
    workspaceId,
    conversationId,
    baseUrl,
    driverId,
    modelTag,
  ])).digest("hex")
}

export function resolveCodevalancheCodexLocalHomeBinding(input: {
  readonly baseUrl: string
  readonly modelTag: string
  readonly continuity: CodevalancheCodexLocalHomeContinuity
}) {
  const root = input.continuity.rootDir.trim()
  const baseUrl = buildCodevalancheCodexLocalEngineBaseUrl(input.baseUrl)
  if (!path.isAbsolute(root) || !input.continuity.workspaceId.trim() || !input.continuity.conversationId.trim() || !input.modelTag.trim() || !baseUrl) {
    throw new Error("codex_local_session_scope_invalid")
  }
  const cacheAffinity = deriveCodevalancheCodexLocalCacheAffinity(input)
  const credentialScope = createHash("sha256").update(JSON.stringify(cacheAffinity
    ? ["codevalanche-codex-local-session/v3", cacheAffinity]
    : [
        "codevalanche-codex-local-session/v2",
        input.continuity.workspaceId,
        input.continuity.conversationId,
        baseUrl,
        ...(input.continuity.driverId ? [input.continuity.driverId] : []),
        ...(input.continuity.connectionId ? [input.continuity.connectionId, input.continuity.credentialScope ?? ""] : []),
      ])).digest("hex")
  return { home: path.join(root, "codex-local-homes", credentialScope), credentialScope }
}

/** The env var name the generated config points Codex at for the engine grant. */
export const CODEVALANCHE_CODEX_LOCAL_ENGINE_API_KEY_ENV = "CODEVALANCHE_LOCAL_ENGINE_API_KEY"

/** The provider id written into the generated config; never a user-visible name. */
export const CODEVALANCHE_CODEX_LOCAL_MODEL_PROVIDER_ID = "codevalanche_local_engine"

/**
 * The facade's progress heartbeat, by the name `codevalanche-engine-control`'s
 * `runtime.rs` reads. Named here so the budget below is derived from the SAME
 * number the facade actually beats at, and pinned against the Rust source by
 * the test.
 */
export const CODEVALANCHE_LOCAL_ENGINE_STREAM_HEARTBEAT_ENV =
  "CODEVALANCHE_ENGINE_CONTROL_STREAM_KEEPALIVE_MS"

/** The operator's override for the number this module derives. */
export const CODEVALANCHE_CODEX_LOCAL_STREAM_IDLE_TIMEOUT_ENV =
  "CODEVALANCHE_CODEX_LOCAL_STREAM_IDLE_TIMEOUT_MS"

/** Same default the Rust heartbeat uses when nobody overrides it. */
const STREAM_HEARTBEAT_DEFAULT_MS = 15_000
/** How many consecutive missed heartbeats mean the facade is GONE, not slow. */
const MISSED_HEARTBEATS_BEFORE_DEAD = 4
/**
 * The floor. Below a minute the budget starts competing with ordinary
 * scheduling noise (a model switch, a GPU stall, a busy disk) rather than with
 * a dead transport.
 */
const STREAM_IDLE_TIMEOUT_FLOOR_MS = 60_000
/** A day is already absurd; anything past it is a typo, not a policy. */
const STREAM_IDLE_TIMEOUT_CEILING_MS = 86_400_000

/**
 * `stream_idle_timeout_ms` for the loopback provider entry.
 *
 * THE NUMBER IS DERIVED, NOT RAISED. Codex's own default is 300 s, and on
 * 2026-09-13 that default cut a local turn twice — not because the transport
 * was broken but because the model was still reading the prompt and the facade
 * had nothing to say while it read. The facade now re-states progress on a
 * heartbeat, so the idle timeout's job changed: it no longer has to outlast a
 * prefill, it has to outlast a few missed heartbeats. Four of them, floored at
 * a minute.
 *
 * That makes the value SHORTER than the vendor default. A genuinely dead
 * stream is noticed in a minute instead of five, and a merely slow one is
 * never cut at all — which is the opposite of the usual "raise the timeout"
 * non-fix, and is only honest because the heartbeat exists to carry the
 * silence.
 */
export function resolveCodevalancheCodexLocalStreamIdleTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const explicit = Number.parseInt((env[CODEVALANCHE_CODEX_LOCAL_STREAM_IDLE_TIMEOUT_ENV] ?? "").trim(), 10)
  if (
    Number.isSafeInteger(explicit)
    && explicit >= STREAM_IDLE_TIMEOUT_FLOOR_MS
    && explicit <= STREAM_IDLE_TIMEOUT_CEILING_MS
  ) {
    return explicit
  }
  const heartbeat = Number.parseInt((env[CODEVALANCHE_LOCAL_ENGINE_STREAM_HEARTBEAT_ENV] ?? "").trim(), 10)
  const beat = Number.isSafeInteger(heartbeat) && heartbeat > 0 ? heartbeat : STREAM_HEARTBEAT_DEFAULT_MS
  return Math.max(beat * MISSED_HEARTBEATS_BEFORE_DEAD, STREAM_IDLE_TIMEOUT_FLOOR_MS)
}

type CodevalancheCodexLocalEngineHome = {
  /** Absolute path handed to the child as CODEX_HOME. */
  readonly home: string
  /** Extra child environment: the engine grant under the configured key. */
  readonly env: Readonly<Record<string, string>>
  /** Round only: the native thread config overrides of THIS operation (start/resume/fork). */
  readonly nativeThreadConfig?: ManagedRoundNativeThreadConfig
  /** Removes the whole directory; safe to call more than once. */
  dispose(): Promise<void>
}

/**
 * A BYOK vendor gateway instead of the loopback engine: the endpoint's wire
 * dialect, the vendor's name for the generated provider entry, and the env key
 * its API key travels under. Absent means the loopback engine, unchanged.
 */
export type CodevalancheCodexGatewayHomeBinding = {
  readonly wireApi: "responses" | "chat"
  readonly providerLabel: string
  readonly apiKeyEnvKey: string
}

export type CodevalancheCodexLocalEngineHomeFactory = (input: ManagedLocalHomeContract & {
  readonly baseUrl: string
  readonly token: string
  readonly modelTag: string
  readonly modelContextWindow?: number
  readonly gateway?: CodevalancheCodexGatewayHomeBinding
  readonly continuity?: CodevalancheCodexLocalHomeContinuity
}) => Promise<CodevalancheCodexLocalEngineHome>

/**
 * `<baseUrl>/v1`, with any trailing slash and any already-present `/v1`
 * collapsed. Codex appends `/responses` to the configured `base_url`, so the
 * value has to name the API root exactly once.
 */
export function buildCodevalancheCodexLocalEngineBaseUrl(
  baseUrl: string,
  /**
   * A BYOK vendor gateway's root is taken VERBATIM. The `/v1` below exists
   * because the loopback engine is served at a bare origin; a vendor root
   * carries its own version and it is not always `/v1`
   * (`.../v1beta/openai` for Google's compatibility layer), so appending one
   * would build `/v1beta/openai/v1/chat/completions` — a path that exists
   * nowhere. The table states the exact value instead of leaving it to a guess.
   */
  options?: { readonly verbatim?: boolean },
): string | null {
  const trimmed = (baseUrl || "").trim().replace(/\/+$/u, "")
  if (!trimmed) return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
  if (options?.verbatim) return trimmed
  return /\/v1$/u.test(trimmed) ? trimmed : `${trimmed}/v1`
}

/**
 * The exact `config.toml` bytes. Kept as one pure function so a test can assert
 * the wire dialect (`wire_api = "responses"`) and the absence of any
 * Codevalanche-owned execution policy without touching the filesystem.
 */
export function buildCodevalancheCodexLocalEngineConfigToml(input: ManagedLocalHomeContract & {
  readonly apiBaseUrl: string
  readonly modelTag: string
  /**
   * The endpoint this home points Codex at.
   *
   * Defaulted to the loopback engine so every existing caller is byte-identical.
   * A BYOK vendor gateway overrides all three: its endpoint speaks
   * `chat/completions` rather than `/responses`, it is named for the vendor so
   * a user who opens the generated file sees who the run talked to, and its
   * credential travels under its own env key. The key's VALUE is still never
   * written here — only the NAME of the variable that carries it.
   */
  readonly wireApi?: "responses" | "chat"
  readonly providerLabel?: string
  readonly apiKeyEnvKey?: string
  /**
   * The loopback engine's TRANSPORT budget (`stream_idle_timeout_ms`), from
   * `resolveCodevalancheCodexLocalStreamIdleTimeoutMs`. Omitted for a BYOK
   * vendor gateway: the heartbeat that justifies the number is written by
   * Codevalanche's own facade, and a vendor endpoint has none, so imposing a
   * shorter idle timeout there would cut healthy remote streams for nothing.
   *
   * It is still not an execution policy: it configures the PROVIDER's
   * transport, beside `base_url` and `wire_api`, and says nothing about
   * approvals, sandboxing, tools or prompts.
   */
  readonly streamIdleTimeoutMs?: number
  /** Physical capacity observed on the ready managed model. */
  readonly modelContextWindow?: number
  readonly cacheAffinityEnvKey?: string
  /** Round only: the affinity value as a static private header, not an env reference. */
  readonly cacheAffinityValue?: string
  readonly modelCatalogJsonPath?: string
  readonly localAgentPolicy?: boolean
}): string {
  assertLocalModelContextWindow(input.modelContextWindow)
  return [
    "# Generated by Codevalanche for ONE run. Not user configuration.",
    `model = ${tomlString(input.modelTag)}`,
    `model_provider = ${tomlString(CODEVALANCHE_CODEX_LOCAL_MODEL_PROVIDER_ID)}`,
    ...(input.modelContextWindow !== undefined ? [
      `model_context_window = ${input.modelContextWindow}`,
      `model_auto_compact_token_limit = ${resolveCodevalancheCodexLocalAutoCompactTokenLimit(input.modelContextWindow)}`,
    ] : []),
    ...(input.modelCatalogJsonPath ? [`model_catalog_json = ${tomlString(input.modelCatalogJsonPath)}`] : []),
    ...(input.localAgentPolicy ? localAgentConfigLines(input.modelContextWindow) : []),
    "",
    `[model_providers.${CODEVALANCHE_CODEX_LOCAL_MODEL_PROVIDER_ID}]`,
    `name = ${tomlString(input.providerLabel ?? "Codevalanche Local AI Engine")}`,
    `base_url = ${tomlString(input.apiBaseUrl)}`,
    `wire_api = ${tomlString(input.wireApi ?? "responses")}`,
    `env_key = ${tomlString(input.apiKeyEnvKey ?? CODEVALANCHE_CODEX_LOCAL_ENGINE_API_KEY_ENV)}`,
    // Round: every managed header is a static private provider header, and the
    // TOML carries only the Round contract SENTINEL. The acquisition nonce and
    // lease token arrive per operation as native thread config; a request that
    // lacks them is refused by the engine instead of running legacy.
    ...(input.roundRequestAuthority ? [`http_headers = { ${Object.entries(managedRoundStaticHeaders(input)).map(([key, value]) => `${tomlString(key)} = ${tomlString(value)}`).join(", ")} }`]
    : input.instanceBinding ? [`env_http_headers = { ${[
      ...(input.cacheAffinityEnvKey ? [`${tomlString(CODEVALANCHE_CODEX_LOCAL_CACHE_AFFINITY_HEADER)} = ${tomlString(input.cacheAffinityEnvKey)}`] : []),
      `${tomlString(MANAGED_LOCAL_INSTANCE_HEADER)} = ${tomlString(MANAGED_LOCAL_INSTANCE_ENV)}`,
      ...(input.managedRunId ? [`${tomlString(MANAGED_LOCAL_RUN_HEADER)} = ${tomlString(MANAGED_LOCAL_RUN_ENV)}`] : []),
    ].join(", ")} }`] : input.cacheAffinityEnvKey
      ? [`env_http_headers = { ${tomlString(CODEVALANCHE_CODEX_LOCAL_CACHE_AFFINITY_HEADER)} = ${tomlString(input.cacheAffinityEnvKey)} }`]
      : []),
    // Only the STREAM is never retried: a cut answer must end honestly, not be
    // re-generated. Request retries keep the base behaviour (a queued slot,
    // a transient 5xx during a backing respawn) and keep feeding the death watch.
    ...(input.managedTerminalContract ? [
      "stream_max_retries = 0",
      ...(input.roundRequestAuthority ? [] : [`http_headers = { ${tomlString(CODEX_LOCAL_TERMINAL_CONTRACT_HEADER)} = ${tomlString(CODEX_LOCAL_TERMINAL_CONTRACT_VERSION)}, ${tomlString(CODEX_LOCAL_TERMINAL_CODEX_VERSION_HEADER)} = ${tomlString(input.managedTerminalContract.codexVersion)}, ${tomlString(CODEX_LOCAL_TERMINAL_CODEX_SHA256_HEADER)} = ${tomlString(input.managedTerminalContract.codexSha256)} }`]),
    ] : []),
    ...(typeof input.streamIdleTimeoutMs === "number" && Number.isSafeInteger(input.streamIdleTimeoutMs)
      ? [`stream_idle_timeout_ms = ${input.streamIdleTimeoutMs}`]
      : []),
    "",
  ].join("\n")
}

/** The Round run's managed provider headers, all private and static for one operation. */
function managedRoundStaticHeaders(input: ManagedLocalHomeContract & { readonly cacheAffinityValue?: string | null }): Record<string, string> {
  return {
    ...(input.instanceBinding ? { [MANAGED_LOCAL_INSTANCE_HEADER]: JSON.stringify(input.instanceBinding) } : {}),
    ...(input.instanceBinding && input.managedRunId ? { [MANAGED_LOCAL_RUN_HEADER]: input.managedRunId } : {}),
    ...(input.cacheAffinityValue ? { [CODEVALANCHE_CODEX_LOCAL_CACHE_AFFINITY_HEADER]: input.cacheAffinityValue } : {}),
    ...(input.roundRequestAuthority ? { [MANAGED_ROUND_CONTRACT_HEADER]: "v1" } : {}),
    ...(input.managedTerminalContract ? {
      [CODEX_LOCAL_TERMINAL_CONTRACT_HEADER]: CODEX_LOCAL_TERMINAL_CONTRACT_VERSION,
      [CODEX_LOCAL_TERMINAL_CODEX_VERSION_HEADER]: input.managedTerminalContract.codexVersion,
      [CODEX_LOCAL_TERMINAL_CODEX_SHA256_HEADER]: input.managedTerminalContract.codexSha256,
    } : {}),
  }
}

/**
 * 15 Oct 2026, live on Gemma 4 at 32,768: Codex's own default compacted at
 * ~29,500 tokens, and a local model that writes a whole file in one answer
 * (4-5k tokens) then ran out of room mid-answer — `context_window_exceeded`
 * after 16 minutes of work, with no compaction. Compact while a long answer
 * still fits: keep a quarter of the window (at least 8,192 tokens) free.
 */
export function resolveCodevalancheCodexLocalAutoCompactTokenLimit(window: number): number {
  return Math.max(Math.floor(window / 2), window - Math.max(8192, Math.floor(window / 4)))
}

function assertLocalModelContextWindow(value: number | undefined): void {
  if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
    throw new CodevalancheCodexLocalEngineHomeError("invalid_context_window", "The loaded model context window must be a positive safe integer.")
  }
}

/** Preserve the pinned catalog (also used in tool descriptions) and its fallback. */
export function buildCodevalancheCodexLocalModelCatalog(input: {
  readonly modelTag: string
  readonly modelContextWindow?: number
  readonly localAgentPolicy?: boolean
}) {
  assertLocalModelContextWindow(input.modelContextWindow)
  const knownModel = nativeFallbackMetadata.nativeCatalog.find((model) => model.slug === input.modelTag)
  return { models: [{
    ...structuredClone(knownModel ?? nativeFallbackMetadata.model),
    slug: input.modelTag, display_name: knownModel?.display_name ?? input.modelTag,
    input_modalities: ["text"],
    // Codex's own automatic reviewer ("Approve for me") asks the active provider for
    // `codex-auto-review`, which the local engine never serves: every command was denied
    // ("model not found: codex-auto-review", 0.2.8756 regression). Codex's native per-model
    // override runs that same reviewer on the loaded local model instead.
    auto_review_model_override: input.modelTag,
    // The pinned fallback says `null` (shell-only `apply_patch`). The local
    // facade translates Codex's freeform tool to a one-string chat function
    // and back, so local models get the native file-editing tool; 0.156.1
    // accepts only "freeform" here ("function" is an unknown variant).
    apply_patch_tool_type: "freeform",
    ...(input.localAgentPolicy ? {
      model_messages: { instructions_template: CODEVALANCHE_CODEX_LOCAL_AGENT_INSTRUCTIONS, instructions_variables: null },
      ...(input.modelContextWindow === undefined ? {} : {
        truncation_policy: { mode: "tokens", limit: localAgentOutputTokenLimit(input.modelContextWindow)! },
      }),
      // Codex 0.156.1 builds requests with parallel_tool_calls=true; this
      // catalog field cannot disable it. Preserve the qualified native behaviour.
    } : {}),
    ...(input.modelContextWindow !== undefined ? {
      context_window: input.modelContextWindow, max_context_window: input.modelContextWindow,
    } : {}),
  }, ...structuredClone(nativeFallbackMetadata.nativeCatalog)
    .filter((model) => model.slug !== input.modelTag)] }
}

function tomlString(value: string): string {
  return JSON.stringify(value)
}

class CodevalancheCodexLocalEngineHomeError extends Error {
  readonly code: "invalid_base_url" | "invalid_token" | "invalid_model_tag" | "invalid_context_window" | "write_failed"

  constructor(code: CodevalancheCodexLocalEngineHomeError["code"], message: string) {
    super(message)
    this.name = "CodevalancheCodexLocalEngineHomeError"
    this.code = code
  }
}

/**
 * Create the per-run home on disk.
 *
 * `rootDir` defaults to the OS temp directory. The caller passes Codevalanche's
 * own user-data directory when it has one; nothing is written into the user's
 * real `~/.codex` on either path.
 */
export async function createCodevalancheCodexLocalEngineHome(input: ManagedLocalHomeContract & {
  readonly baseUrl: string
  readonly token: string
  readonly modelTag: string
  readonly rootDir?: string
  readonly modelContextWindow?: number
  readonly gateway?: CodevalancheCodexGatewayHomeBinding
  readonly continuity?: CodevalancheCodexLocalHomeContinuity
}): Promise<CodevalancheCodexLocalEngineHome> {
  if (input.roundRequestAuthority) {
    // Captured ONCE, before any IO: a later caller mutation cannot swap the
    // operation's lease, and only the managed loopback engine takes a Round.
    if (input.gateway || (input.continuity?.driverId && input.continuity.driverId !== "creator-local")) throw new Error("local_round_request_authority_mismatch")
    const authority = captureManagedRoundRequestAuthority(input.roundRequestAuthority, { binding: input.instanceBinding, roundId: input.managedRunId, modelTag: (input.modelTag || "").trim() })
    let endpoint: URL
    try { endpoint = new URL(input.baseUrl) } catch { throw new Error("local_round_endpoint_required") }
    if (!["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname)) throw new Error("local_round_endpoint_required")
    input = { ...input, instanceBinding: authority.binding, roundRequestAuthority: authority,
      ...(input.managedTerminalContract ? { managedTerminalContract: Object.freeze({ ...input.managedTerminalContract }) } : {}) }
  }
  assertLocalModelContextWindow(input.modelContextWindow)
  if (input.instanceBinding && !input.gateway && (!input.continuity?.driverId || input.continuity.driverId === "creator-local")
    && input.modelContextWindow !== input.instanceBinding.contextWindowTokens) {
    throw new CodevalancheCodexLocalEngineHomeError("invalid_context_window", "local_engine_instance_context_mismatch")
  }
  const apiBaseUrl = buildCodevalancheCodexLocalEngineBaseUrl(
    input.baseUrl,
    input.gateway ? { verbatim: true } : undefined,
  )
  if (!apiBaseUrl) {
    throw new CodevalancheCodexLocalEngineHomeError(
      "invalid_base_url",
      input.gateway
        ? `The ${input.gateway.providerLabel} OpenAI-compatible base URL is not an absolute http(s) URL.`
        : "The Codevalanche Local AI Engine base URL is not an absolute http(s) URL.",
    )
  }
  const token = (input.token || "").trim()
  if (!token) {
    throw new CodevalancheCodexLocalEngineHomeError(
      "invalid_token",
      "The per-run Codevalanche Local AI Engine grant is missing.",
    )
  }
  const modelTag = (input.modelTag || "").trim()
  if (!modelTag) {
    throw new CodevalancheCodexLocalEngineHomeError(
      "invalid_model_tag",
      "The Codevalanche-served local model tag is missing.",
    )
  }
  const root = input.rootDir?.trim() && path.isAbsolute(input.rootDir.trim())
    ? input.rootDir.trim()
    : os.tmpdir()
  let home: string
  let cacheAffinity: string | null = null
  let nativeThreadConfig: ManagedRoundNativeThreadConfig | undefined
  try {
    home = input.continuity
      ? resolveCodevalancheCodexLocalHomeBinding({ baseUrl: input.baseUrl, modelTag, continuity: input.continuity }).home
      : await mkdtemp(path.join(root, "codevalanche-codex-local-"))
    cacheAffinity = input.gateway || !input.continuity
      ? null
      : deriveCodevalancheCodexLocalCacheAffinity({
          baseUrl: input.baseUrl,
          modelTag,
          continuity: input.continuity,
        })
    const managedModel = !input.gateway
      && (!input.continuity?.driverId || input.continuity.driverId === "creator-local")
    const contract: ManagedLocalHomeContract = managedModel ? { instanceBinding: input.instanceBinding, managedRunId: input.managedRunId,
      managedTerminalContract: input.instanceBinding ? input.managedTerminalContract : undefined, roundRequestAuthority: input.roundRequestAuthority } : {}
    const round = contract.roundRequestAuthority
    if (round) nativeThreadConfig = buildManagedRoundNativeThreadConfig(CODEVALANCHE_CODEX_LOCAL_MODEL_PROVIDER_ID, managedRoundStaticHeaders({ ...contract, cacheAffinityValue: cacheAffinity }), round)
    const modelCatalogJsonPath = managedModel ? path.join(home, "local-model-catalog.json") : undefined
    if (modelCatalogJsonPath && !contract.instanceBinding) {
      await writeFileAtomic(modelCatalogJsonPath, JSON.stringify(buildCodevalancheCodexLocalModelCatalog({
        modelTag, modelContextWindow: input.modelContextWindow, localAgentPolicy: true,
      })))
    }
    const config = (catalogPath = modelCatalogJsonPath) => buildCodevalancheCodexLocalEngineConfigToml({
        apiBaseUrl,
        modelTag,
        modelContextWindow: input.modelContextWindow,
        modelCatalogJsonPath: catalogPath,
        ...(managedModel ? { localAgentPolicy: true } : {}),
        ...contract,
        ...(cacheAffinity ? round ? { cacheAffinityValue: cacheAffinity } : { cacheAffinityEnvKey: CODEVALANCHE_CODEX_LOCAL_CACHE_AFFINITY_ENV } : {}),
        ...(input.gateway
          ? {
            wireApi: input.gateway.wireApi,
            providerLabel: input.gateway.providerLabel,
            apiKeyEnvKey: input.gateway.apiKeyEnvKey,
          }
          : { streamIdleTimeoutMs: resolveCodevalancheCodexLocalStreamIdleTimeoutMs() }),
      })
    if (contract.instanceBinding) await publishManagedLocalConfig({ home,
      catalog: JSON.stringify(buildCodevalancheCodexLocalModelCatalog({ modelTag, modelContextWindow: input.modelContextWindow, localAgentPolicy: true })), config })
    else await writeFileAtomic(path.join(home, "config.toml"), config())
  } catch (error) {
    throw new CodevalancheCodexLocalEngineHomeError(
      "write_failed",
      `Codevalanche could not create the isolated Codex home for this local run: ${
        error instanceof Error ? error.message : String(error)
      }`,
    )
  }
  let disposed = false
  const round = Boolean(nativeThreadConfig)
  return {
    home,
    ...(nativeThreadConfig ? { nativeThreadConfig } : {}),
    // The credential travels in the child's environment under the exact key
    // the generated `env_key` names, never on disk — the same contract for the
    // loopback grant and for a vendor's API key.
    env: Object.freeze({
      [input.gateway?.apiKeyEnvKey ?? CODEVALANCHE_CODEX_LOCAL_ENGINE_API_KEY_ENV]: token,
      // A Round run's managed headers are static private provider headers.
      ...(cacheAffinity && !round ? { [CODEVALANCHE_CODEX_LOCAL_CACHE_AFFINITY_ENV]: cacheAffinity } : {}),
      ...(!round && !input.gateway && (!input.continuity?.driverId || input.continuity.driverId === "creator-local") && input.instanceBinding ? {
        [MANAGED_LOCAL_INSTANCE_ENV]: JSON.stringify(input.instanceBinding),
        ...(input.managedRunId ? { [MANAGED_LOCAL_RUN_ENV]: input.managedRunId } : {}),
      } : {}),
    }),
    async dispose() {
      if (input.continuity) return
      if (disposed) return
      disposed = true
      await rm(home, { recursive: true, force: true }).catch(() => undefined)
    },
  }
}
