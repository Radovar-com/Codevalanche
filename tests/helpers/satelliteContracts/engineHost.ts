/** Frozen readers: the product reads this output in Rust. Change them only with the wire itself. */
/** `ENGINE_HOST_WIRE_DIALECTS` in codevalanche-engine-host/src/main/policy.rs. */
const ENGINE_HOST_WIRE_DIALECTS = ["codevalanche-native", "openai-compatible"] as const
const ENGINE_HOST_STARTUP_POLICIES = ["self-managed", "external"] as const

type EngineHostWireDialect = (typeof ENGINE_HOST_WIRE_DIALECTS)[number]
type EngineHostStartupPolicy = (typeof ENGINE_HOST_STARTUP_POLICIES)[number]

type EngineHostIdentity = {
  readonly engineName: string
  readonly engineVersion: string
  readonly dialect: EngineHostWireDialect
  readonly startup: EngineHostStartupPolicy
  readonly port: number
  readonly baseUrl: string
}

type EngineHostCircuitBreaker = {
  readonly slot: number
  readonly state: "closed" | "open"
  readonly consecutiveFailures: number
  readonly failureThreshold: number
  readonly backoffBaseMs: number
  readonly backoffCapMs: number
}

type EngineHostFailureEnvelope = {
  readonly error: string
  readonly done: true
  readonly retryable: boolean
  readonly retryAfterMs: number | null
  readonly detail?: string
  readonly field?: string
  readonly circuitBreaker?: EngineHostCircuitBreaker
}

type EngineHostHealthDocument = {
  readonly ok: true
  readonly pid: number
  readonly port: number
  readonly engineName: string
}

function isEngineHostWireDialect(value: string): value is EngineHostWireDialect {
  return (ENGINE_HOST_WIRE_DIALECTS as readonly string[]).includes(value)
}

function isEngineHostStartupPolicy(value: string): value is EngineHostStartupPolicy {
  return (ENGINE_HOST_STARTUP_POLICIES as readonly string[]).includes(value)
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
