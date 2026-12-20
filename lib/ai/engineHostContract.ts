/**
 * EngineHost contract — the language-neutral surface every inference engine
 * Codevalanche can drive must satisfy: the managed node-llama-cpp runtime behind
 * `creator-local` today, llama-server next, a native host later.
 *
 * This module is a CONTRACT, not a runtime. It declares the identity a host
 * publishes, the lifecycle rule callers must obey, and the wire shapes that
 * cross the boundary — plus the fail-closed readers that decide whether a
 * candidate host conforms. Nothing here starts, stops, loads, or talks to an
 * engine: the existing implementations keep their behavior byte-identical and
 * are certified against this contract by the contract test suite.
 *
 * Language neutrality is a requirement, not a preference. Every wire value is
 * plain JSON (string, number, boolean, object, array) and every enumeration is
 * a runtime array of strings, so a Rust or C++ host can implement this
 * contract without a TypeScript type ever existing on its side. Nothing in the
 * wire or behavioral surface may depend on a TypeScript-only construct.
 *
 * Fail-closed: an unknown dialect, an unknown startup policy, a malformed
 * request, or a malformed engine document is refused BEFORE any transport call
 * or process start — never coerced into a default that would let an
 * unrecognized host run.
 *
 * Out of scope by design: model placement plans and hardware fingerprinting.
 * A host says what it is and how it is spoken to; deciding which weights it
 * should hold is a separate contract.
 */

import {
  ENGINE_HOST_MESSAGE_ROLES,
  ENGINE_HOST_PROTOCOL_VERSION,
  ENGINE_HOST_WIRE_DIALECTS,
} from "../generated/contracts/wire-constants/wire-constants.ts"
import { codevalancheRoutePath } from "../generated/contracts/workspace-routes/index.ts"

/**
 * Wire dialects a host may speak. A host speaks exactly one: Codevalanche's managed
 * engine answers its own `/api/chat`, every external endpoint (LM Studio,
 * llama-server, vLLM) answers the OpenAI-compatible route. The list is the host's own
 * (`ENGINE_HOST_WIRE_DIALECTS` in codevalanche-engine-host), generated in its order by
 * scripts/contracts/generate-wire-constants.mjs.
 */
export { ENGINE_HOST_WIRE_DIALECTS }

export type EngineHostWireDialect = (typeof ENGINE_HOST_WIRE_DIALECTS)[number]

/**
 * Who owns the engine process. A `self-managed` host is Codevalanche's own — it may
 * be started on demand. An `external` host is the user's process: Codevalanche only
 * ever connects to it and must never start it, because auto-starting somebody
 * else's server would run weights from a store Codevalanche does not own.
 */
export const ENGINE_HOST_STARTUP_POLICIES = ["self-managed", "external"] as const

export type EngineHostStartupPolicy = (typeof ENGINE_HOST_STARTUP_POLICIES)[number]

/**
 * Chat roles that cross the wire. Anything else is refused, not remapped. The list is
 * the host's own (`ENGINE_HOST_MESSAGE_ROLES` in codevalanche-engine-host), generated
 * in its order by scripts/contracts/generate-wire-constants.mjs.
 */
export { ENGINE_HOST_MESSAGE_ROLES }

export type EngineHostMessageRole = (typeof ENGINE_HOST_MESSAGE_ROLES)[number]

/** The chat path each dialect appends to a host base URL. */
export const ENGINE_HOST_CHAT_PATHS: { readonly [K in EngineHostWireDialect]: string } = {
  "codevalanche-native": codevalancheRoutePath("/api/chat"),
  "openai-compatible": "/v1/chat/completions",
}

/** What a host publishes about itself. All fields are required. */
export type EngineHostIdentity = {
  readonly engineName: string
  readonly engineVersion: string
  readonly dialect: EngineHostWireDialect
  readonly startup: EngineHostStartupPolicy
  readonly port: number
  readonly baseUrl: string
}

export type EngineHostChatMessage = {
  readonly role: EngineHostMessageRole
  readonly content: string
}

export type EngineHostChatRequest = {
  readonly model: string
  readonly messages: readonly EngineHostChatMessage[]
  readonly stream: boolean
}

/**
 * What a caller gets back. `ok` false always carries a reason and never
 * carries invented text: a failed generation reports nothing rather than
 * something plausible.
 */
export type EngineHostChatOutcome = {
  readonly ok: boolean
  readonly text: string
  readonly error: string | null
}

/** The terminal frame a host emits when a generation fails. */
export type EngineHostCircuitBreaker = {
  readonly slot: number
  readonly state: "closed" | "open"
  readonly consecutiveFailures: number
  readonly failureThreshold: number
  readonly backoffBaseMs: number
  readonly backoffCapMs: number
}

export type EngineHostFailureEnvelope = {
  readonly error: string
  readonly done: true
  readonly retryable: boolean
  readonly retryAfterMs: number | null
  readonly detail?: string
  readonly field?: string
  readonly circuitBreaker?: EngineHostCircuitBreaker
}

/** The document a host answers when asked whether it is alive. */
export type EngineHostHealthDocument = {
  readonly ok: true
  readonly pid: number
  readonly port: number
  readonly engineName: string
}

export type EngineHostResidencySlotDocument = {
  readonly slot: number
  readonly state: "resident" | "evicted"
  readonly pid: number | null
  readonly port: number | null
  readonly idleForMs: number
}

export type EngineHostResidencyDocument = {
  readonly ok: true
  readonly protocolVersion: typeof ENGINE_HOST_PROTOCOL_VERSION
  readonly engineInstanceId: string
  readonly engineGeneration: number
  readonly state: "resident" | "partial" | "evicted"
  readonly configuredSlots: number
  readonly residentSlots: number
  readonly idleEvictMs: number | null
  readonly slots: readonly EngineHostResidencySlotDocument[]
}

export type EngineHostPrewarmDocument = EngineHostResidencyDocument & {
  readonly outcome: "prewarmed" | "already_resident"
  readonly prewarmedSlots: number
  readonly measuredLoadMs: number
}

export type EngineHostEvictDocument = EngineHostResidencyDocument & {
  readonly outcome: "evicted" | "already_evicted"
  readonly evictedSlots: number
  readonly measuredEvictMs: number
}

export function isEngineHostWireDialect(value: string): value is EngineHostWireDialect {
  return (ENGINE_HOST_WIRE_DIALECTS as readonly string[]).includes(value)
}

export function isEngineHostStartupPolicy(value: string): value is EngineHostStartupPolicy {
  return (ENGINE_HOST_STARTUP_POLICIES as readonly string[]).includes(value)
}

export function isEngineHostMessageRole(value: string): value is EngineHostMessageRole {
  return (ENGINE_HOST_MESSAGE_ROLES as readonly string[]).includes(value)
}

/**
 * The one rule for composing a chat URL. A configured base URL may already end
 * in `/v1` (endpoint docs show it both ways), so the OpenAI-compatible dialect
 * strips it before appending its own path — the composition is idempotent, and
 * no caller may rebuild this URL from a literal.
 */
export function resolveEngineHostChatEndpointUrl(dialect: string, baseUrl: string): string {
  if (!isEngineHostWireDialect(dialect)) {
    throw new Error(`Engine host dialect "${dialect}" is not a known EngineHost wire dialect.`)
  }
  const normalizedBase = baseUrl.trim().replace(/\/+$/, "")
  if (!normalizedBase) {
    throw new Error("Engine host chat endpoint requires a base URL; an empty base addresses nothing.")
  }
  if (dialect === "openai-compatible") {
    return `${normalizedBase.replace(/\/v1$/i, "")}${ENGINE_HOST_CHAT_PATHS["openai-compatible"]}`
  }
  return `${normalizedBase}${ENGINE_HOST_CHAT_PATHS["codevalanche-native"]}`
}

/**
 * Auto-start is a privilege of self-managed hosts only. An external endpoint —
 * and any host whose policy this build does not recognize — is refused before
 * a process is spawned, never after.
 */
export function assertEngineHostMayAutoStart(startup: string): void {
  if (!isEngineHostStartupPolicy(startup)) {
    throw new Error(`Engine host startup policy "${startup}" is unknown, so this host may not be started automatically.`)
  }
  if (startup !== "self-managed") {
    throw new Error("An external engine host is owned by the user and is never started automatically by Codevalanche.")
  }
}

/**
 * Validates a chat request before it reaches a transport. A host that cannot
 * name a concrete model, or is handed a role it does not know, must refuse
 * rather than guess.
 */
export function assertEngineHostChatRequest(value: unknown): EngineHostChatRequest {
  const record = readEngineHostRecord(value)
  if (!record) {
    throw new Error("Engine host chat request must be an object.")
  }
  const model = typeof record.model === "string" ? record.model.trim() : ""
  if (!model) {
    throw new Error("Engine host chat request requires a concrete model id.")
  }
  if (typeof record.stream !== "boolean") {
    throw new Error("Engine host chat request must state whether it streams.")
  }
  if (!Array.isArray(record.messages) || record.messages.length === 0) {
    throw new Error("Engine host chat request requires at least one message.")
  }
  const messages: EngineHostChatMessage[] = []
  for (const entry of record.messages) {
    const message = readEngineHostRecord(entry)
    const role = message && typeof message.role === "string" ? message.role : ""
    if (!isEngineHostMessageRole(role)) {
      throw new Error(`Engine host chat message role "${role}" is not part of the EngineHost contract.`)
    }
    if (typeof message?.content !== "string") {
      throw new Error("Engine host chat message content must be a string.")
    }
    messages.push({ role, content: message.content })
  }
  return { model, messages, stream: record.stream }
}

/** Null means "does not conform" — the caller denies, it never patches gaps. */
export function readEngineHostIdentity(value: unknown): EngineHostIdentity | null {
  const record = readEngineHostRecord(value)
  if (!record) return null
  const engineName = typeof record.engineName === "string" ? record.engineName.trim() : ""
  const engineVersion = typeof record.engineVersion === "string" ? record.engineVersion.trim() : ""
  const dialect = typeof record.dialect === "string" ? record.dialect : ""
  const startup = typeof record.startup === "string" ? record.startup : ""
  const baseUrl = typeof record.baseUrl === "string" ? record.baseUrl.trim() : ""
  if (!engineName || !engineVersion || !baseUrl) return null
  if (!isEngineHostWireDialect(dialect) || !isEngineHostStartupPolicy(startup)) return null
  const port = readEngineHostPort(record.port)
  if (port === null) return null
  // A host that publishes a base URL addressing a different port than the one
  // it reports is not one host but two; that mismatch is exactly how settings,
  // status and invocation end up talking to separate instances.
  if (readEngineHostBaseUrlPort(baseUrl) !== port) return null
  return { engineName, engineVersion, dialect, startup, port, baseUrl }
}

export function readEngineHostHealthDocument(value: unknown): EngineHostHealthDocument | null {
  const record = readEngineHostRecord(value)
  if (!record) return null
  if (record.ok !== true) return null
  const engineName = typeof record.engineName === "string" ? record.engineName.trim() : ""
  if (!engineName) return null
  const port = readEngineHostPort(record.port)
  if (port === null) return null
  if (typeof record.pid !== "number" || !Number.isInteger(record.pid) || record.pid < 1) return null
  return { ok: true, pid: record.pid, port, engineName }
}

export function readEngineHostResidencyDocument(value: unknown): EngineHostResidencyDocument | null {
  const record = readEngineHostRecord(value)
  if (!record || record.ok !== true || record.protocolVersion !== ENGINE_HOST_PROTOCOL_VERSION) return null
  const engineInstanceId = typeof record.engineInstanceId === "string" ? record.engineInstanceId : ""
  if (!/^[0-9a-f]{64}$/u.test(engineInstanceId)) return null
  const engineGeneration = readEngineHostNonNegativeInteger(record.engineGeneration)
  const configuredSlots = readEngineHostPositiveInteger(record.configuredSlots)
  const residentSlots = readEngineHostNonNegativeInteger(record.residentSlots)
  if (engineGeneration === null || configuredSlots === null || residentSlots === null) return null
  if (residentSlots > configuredSlots || !Array.isArray(record.slots) || record.slots.length !== configuredSlots) return null
  const idleEvictMs = record.idleEvictMs === null
    ? null
    : readEngineHostPositiveInteger(record.idleEvictMs)
  if (idleEvictMs === null && record.idleEvictMs !== null) return null
  if (record.state !== "resident" && record.state !== "partial" && record.state !== "evicted") return null

  const slots: EngineHostResidencySlotDocument[] = []
  let countedResidentSlots = 0
  for (let index = 0; index < record.slots.length; index += 1) {
    const slotRecord = readEngineHostRecord(record.slots[index])
    if (!slotRecord || slotRecord.slot !== index) return null
    const idleForMs = readEngineHostNonNegativeInteger(slotRecord.idleForMs)
    if (idleForMs === null) return null
    if (slotRecord.state === "resident") {
      const pid = readEngineHostPositiveInteger(slotRecord.pid)
      const port = readEngineHostPort(slotRecord.port)
      if (pid === null || port === null) return null
      countedResidentSlots += 1
      slots.push({ slot: index, state: "resident", pid, port, idleForMs })
      continue
    }
    if (slotRecord.state !== "evicted" || slotRecord.pid !== null || slotRecord.port !== null) return null
    slots.push({ slot: index, state: "evicted", pid: null, port: null, idleForMs })
  }
  if (countedResidentSlots !== residentSlots) return null
  const projectedState = residentSlots === configuredSlots
    ? "resident"
    : residentSlots === 0
      ? "evicted"
      : "partial"
  if (record.state !== projectedState) return null
  return {
    ok: true,
    protocolVersion: ENGINE_HOST_PROTOCOL_VERSION,
    engineInstanceId,
    engineGeneration,
    state: projectedState,
    configuredSlots,
    residentSlots,
    idleEvictMs,
    slots,
  }
}

export function readEngineHostPrewarmDocument(value: unknown): EngineHostPrewarmDocument | null {
  const record = readEngineHostRecord(value)
  const residency = readEngineHostResidencyDocument(value)
  if (!record || !residency || residency.state !== "resident") return null
  if (record.outcome !== "prewarmed" && record.outcome !== "already_resident") return null
  const prewarmedSlots = readEngineHostNonNegativeInteger(record.prewarmedSlots)
  const measuredLoadMs = readEngineHostNonNegativeInteger(record.measuredLoadMs)
  if (prewarmedSlots === null || measuredLoadMs === null || prewarmedSlots > residency.configuredSlots) return null
  if (record.outcome === "already_resident" && (prewarmedSlots !== 0 || measuredLoadMs !== 0)) return null
  if (record.outcome === "prewarmed" && prewarmedSlots === 0) return null
  return { ...residency, outcome: record.outcome, prewarmedSlots, measuredLoadMs }
}

export function readEngineHostEvictDocument(value: unknown): EngineHostEvictDocument | null {
  const record = readEngineHostRecord(value)
  const residency = readEngineHostResidencyDocument(value)
  if (!record || !residency || residency.state !== "evicted") return null
  if (record.outcome !== "evicted" && record.outcome !== "already_evicted") return null
  const evictedSlots = readEngineHostNonNegativeInteger(record.evictedSlots)
  const measuredEvictMs = readEngineHostNonNegativeInteger(record.measuredEvictMs)
  if (evictedSlots === null || measuredEvictMs === null || evictedSlots > residency.configuredSlots) return null
  if (record.outcome === "already_evicted" && evictedSlots !== 0) return null
  if (record.outcome === "evicted" && evictedSlots === 0) return null
  return { ...residency, outcome: record.outcome, evictedSlots, measuredEvictMs }
}

/**
 * A retryable failure that names no delay would spin the caller, so it does
 * not conform: retryable and a positive delay travel together or not at all.
 */
export function readEngineHostFailureEnvelope(value: unknown): EngineHostFailureEnvelope | null {
  const record = readEngineHostRecord(value)
  if (!record) return null
  if (record.done !== true) return null
  const error = typeof record.error === "string" ? record.error.trim() : ""
  if (!error) return null
  if (typeof record.retryable !== "boolean") return null
  const detail = "detail" in record
    ? typeof record.detail === "string" && record.detail.length > 0 && record.detail.length <= 8192
      ? record.detail
      : null
    : undefined
  const field = "field" in record
    ? typeof record.field === "string" && record.field.length > 0 ? record.field : null
    : undefined
  if (detail === null || field === null) return null
  const retryAfterMs = record.retryAfterMs
  if (record.retryable) {
    if (typeof retryAfterMs !== "number" || !Number.isInteger(retryAfterMs) || retryAfterMs <= 0) return null
    const circuitBreaker = readEngineHostCircuitBreaker(record.circuitBreaker, error, true)
    if (circuitBreaker === null) return null
    return {
      error,
      done: true,
      retryable: true,
      retryAfterMs,
      ...(detail !== undefined ? { detail } : {}),
      ...(field !== undefined ? { field } : {}),
      ...(circuitBreaker !== undefined ? { circuitBreaker } : {}),
    }
  }
  if (retryAfterMs !== undefined && retryAfterMs !== null) return null
  const circuitBreaker = readEngineHostCircuitBreaker(record.circuitBreaker, error, false)
  if (circuitBreaker === null) return null
  return {
    error,
    done: true,
    retryable: false,
    retryAfterMs: null,
    ...(detail !== undefined ? { detail } : {}),
    ...(field !== undefined ? { field } : {}),
    ...(circuitBreaker !== undefined ? { circuitBreaker } : {}),
  }
}

function readEngineHostCircuitBreaker(
  value: unknown,
  error: string,
  retryable: boolean,
): EngineHostCircuitBreaker | null | undefined {
  if (value === undefined) return undefined
  const record = readEngineHostRecord(value)
  if (!record) return null
  const slot = readEngineHostNonNegativeInteger(record.slot)
  const consecutiveFailures = readEngineHostPositiveInteger(record.consecutiveFailures)
  const failureThreshold = readEngineHostPositiveInteger(record.failureThreshold)
  const backoffBaseMs = readEngineHostPositiveInteger(record.backoffBaseMs)
  const backoffCapMs = readEngineHostPositiveInteger(record.backoffCapMs)
  if (
    slot === null
    || consecutiveFailures === null
    || failureThreshold === null
    || backoffBaseMs === null
    || backoffCapMs === null
    || consecutiveFailures > failureThreshold
    || backoffCapMs < backoffBaseMs
  ) return null
  if (record.state === "closed") {
    if (!retryable || error !== "backing_engine_start_failed" || consecutiveFailures >= failureThreshold) return null
  } else if (record.state === "open") {
    if (retryable || error !== "backing_engine_circuit_open" || consecutiveFailures !== failureThreshold) return null
  } else {
    return null
  }
  return {
    slot,
    state: record.state,
    consecutiveFailures,
    failureThreshold,
    backoffBaseMs,
    backoffCapMs,
  }
}

function readEngineHostPort(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) return null
  return value
}

function readEngineHostNonNegativeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null
}

function readEngineHostPositiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null
}

function readEngineHostBaseUrlPort(baseUrl: string): number | null {
  let url: URL
  try {
    url = new URL(baseUrl)
  } catch {
    return null
  }
  if (url.port) return readEngineHostPort(Number(url.port))
  if (url.protocol === "https:") return 443
  if (url.protocol === "http:") return 80
  return null
}

function readEngineHostRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
}
