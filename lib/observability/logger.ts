import pino, { type Logger as PinoLogger } from "pino"
import path from "node:path"
import { maskProviderTokenShapes } from "../codevalanche/redaction/secretShapes.ts"
import { CODEVALANCHE_PROVIDER_SECRET_PATTERN_SOURCE, redactCodevalancheDiagnosticTextStrict } from "../desktop/diagnostics/index.ts"

// THE LEAF, NOT THE AUTHORITY. This is the one thing the logger needs from the
// tenant layer — the ambient value, read once per record — and importing the
// authority module for it put session crypto, cookie parsing, durable session
// revocation and enterprise-auth header policy into the eager graph of every
// module that logs, which is nearly all of them. Measured on the sidecar's
// readiness path: 50 modules / 273 KiB before, 42 / 202 KiB after (Lot 6 step 2).
import {
  getActiveCodevalancheWorkspaceTenantContext,
} from "../codevalanche/workspace/workspaceTenantContextStore.ts"
import {
  RepeatedErrorAggregator,
  createRepeatedErrorSignature,
  createRotatingLogDestination,
} from "./rotatingFile.ts"

export type Logger = PinoLogger

// CV-023: secret keys at any depth, secret-shaped values anywhere (in this
// file: the readiness budget counts modules).
export const SECRET_REDACTION_CENSOR = "[redacted]"
const R = SECRET_REDACTION_CENSOR
const LOG_PROVIDER_TOKENS = [new RegExp("\\b(?:" + CODEVALANCHE_PROVIDER_SECRET_PATTERN_SOURCE + ")", "giu")]
const BEARER_CREDENTIAL = /\b(Bearer)\s+[\w.~+/=-]{8,}/giu
const QUERY_CREDENTIAL = /([?&](?:key|api[_-]?key|access_token|token)=)[^&#\s"'\\]+/giu
const SECRET_KEYS = new Set("apikey xapikey xgoogapikey authorization proxyauthorization privatekey secret clientsecret signature token accesstoken refreshtoken idtoken password".split(" "))

export const isSecretFieldName = (key: string) => SECRET_KEYS.has(key.toLowerCase().replace(/[-_]/gu, "")) ||
  /(?:password|passwd|credential|secret|token|cookie|authorization|api.?key|private.?key)/iu.test(key) && !/^(?:tokens|tokenCount)$/iu.test(key)

const USER_CONTENT_FIELDS = /(?:prompt|content|conversation|transcript|clipboard|requestBody|responseBody|fileBytes|fileText|diff|patch)|^(?:body|messages|input|output|completion|text)$/iu

export const redactSecretValuesInText = (text: string) => redactCodevalancheDiagnosticTextStrict(
  maskProviderTokenShapes(text, LOG_PROVIDER_TOKENS, R)
    .replace(BEARER_CREDENTIAL, `$1 ${R}`)
    .replace(QUERY_CREDENTIAL, `$1${R}`),
).replace(/\[redacted:[a-z_]+\]/gu, R)

/** A redacted copy of a plain record (8 deep); class instances (Errors) are left to their serializer. */
export function redactSecretsDeep<T>(value: T, depth = 0, serializeErrors = false): T {
  if (typeof value === "string") return redactSecretValuesInText(value) as T
  if (typeof value === "function" || typeof value === "symbol") return R as T
  if (!value || typeof value !== "object") return value
  if (depth > 7) return R as T
  if (Array.isArray(value)) return value.map((entry) => redactSecretsDeep(entry, depth + 1, serializeErrors)) as T
  const proto = Object.getPrototypeOf(value)
  if (value instanceof Error) return serializeErrors
    ? serializeCodevalancheLoggedError(value, depth + 1) as T
    : value
  if (proto !== Object.prototype && proto !== null) return R as T
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    const safeKey = redactSecretValuesInText(key)
    out[safeKey] = (isSecretFieldName(key) || USER_CONTENT_FIELDS.test(key) && !/^content[-_]?(?:type|length|encoding|disposition)$/iu.test(key)) && entry != null ? R : redactSecretsDeep(entry, depth + 1, serializeErrors)
  }
  return out as T
}

const CODEVALANCHE_SIDECAR_LOG_RELATIVE_PATH = path.join("logs", "sidecar.log")

const REDACTED_LOG_PATHS = [
  "apiKey",
  "authorization",
  "headers.authorization",
  "privateKey",
  "secret",
  "signature",
  "token",
  "*.apiKey",
  "*.authorization",
  "*.privateKey",
  "*.secret",
  "*.signature",
  "*.token",
]

const SUPPORTED_LOG_LEVELS = new Set([
  "trace",
  "debug",
  "info",
  "warn",
  "error",
  "fatal",
  "silent",
])

const repeatedLogEvents = new RepeatedErrorAggregator()

/**
 * THE LOG-NOISE BUDGET'S METER.
 *
 * Counting lines in the log file is not enough to see the failure this
 * aggregator exists to contain. Measured on the reference profile 2026-09-04:
 * three broken registry entries offered a warning on EVERY workspace listing,
 * but the file showed only three lines, because the aggregator writes its
 * suppression notice at most once a minute. Over 38.9 h the same shape wrote
 * 12,038 notices covering 96,666 suppressed events -- 90.0% of the log.
 *
 * A budget test that reads the file therefore passes on the broken code. What
 * distinguishes them is how many records the process OFFERS, which is what this
 * meter counts. It is three integers, always on: a diagnosis surface that is
 * only wired up in tests is a diagnosis surface that is not there when the log
 * is actually drowning.
 */
const observabilityLogNoiseMeter = { offered: 0, emitted: 0, suppressed: 0 }

export type ObservabilityLogNoiseMeter = { offered: number; emitted: number; suppressed: number }

/** Cumulative warn-and-above records offered, emitted and suppressed by this process. */
export function readObservabilityLogNoiseMeter(): ObservabilityLogNoiseMeter {
  return { ...observabilityLogNoiseMeter }
}
const sidecarLogPath = resolveCodevalancheSidecarLogPath()
const sidecarDestination = sidecarLogPath ? createRotatingLogDestination({ logPath: sidecarLogPath }) : null

const rootLogger = pino({
  onChild: protectLoggerBindings,
  base: undefined,
  level: resolveLogLevel(),
  messageKey: "msg",
  timestamp: pino.stdTimeFunctions.isoTime,
  mixin: buildObservabilityContextFields,
  formatters: {
    bindings(bindings) {
      return redactSecretsDeep(bindings, 0, true)
    },
    level(label) {
      return { level: label }
    },
    // CV-023: the path list below is one level deep.
    log(object) {
      return redactSecretsDeep(object, 0, true)
    },
  },
  redact: {
    paths: REDACTED_LOG_PATHS,
    censor: "[redacted]",
  },
  // pino only knows the `err` key. Most call sites in this codebase log
  // `{ error }`, and an Error's message and stack are non-enumerable, so those
  // lines reached main.log as `"error":{}` — a warning with the reason removed.
  serializers: {
    err: serializeCodevalancheLoggedError,
    error: serializeCodevalancheLoggedError,
  },
  hooks: {
    logMethod: aggregateRepeatedLogMethod,
    streamWrite(serialized) {
      // Last boundary, after Pino serializers and binding serialization.
      try { return `${JSON.stringify(redactSecretsDeep(JSON.parse(serialized), 0, true))}\n` }
      catch { return '{"level":"error","code":"log_serialization_refused","msg":"Log record refused by privacy policy"}\n' }
    },
  },
}, sidecarDestination ?? process.stdout)

protectLoggerBindings(rootLogger)

function protectLoggerBindings(logger: PinoLogger): void {
  const child = logger.child
  logger.child = function (this: PinoLogger, bindings, options) {
    // Child scopes may tune verbosity, but serialization stays under the
    // central privacy policy. A callback can otherwise create new raw data
    // after the record and binding filters have already run.
    return child.call(this, redactSecretsDeep(bindings, 0, true), options ? { level: options.level } : undefined)
  } as PinoLogger["child"]
  const setBindings = logger.setBindings
  logger.setBindings = function (bindings) {
    setBindings.call(this, redactSecretsDeep(bindings, 0, true))
  }
}

export function createLogger(scope: string): Logger {
  return rootLogger.child({ scope })
}

/** #153 (d): pino's reading, plus the error's own name and code; a plain object invents no type or stack. */
function serializeCodevalancheLoggedError(value: unknown, depth = 0): unknown {
  if (depth > 7) return R
  const serialized: unknown = pino.stdSerializers.err(value as Error)
  if (serialized === value || !serialized || typeof serialized !== "object") return redactSecretsDeep(serialized)
  const record = serialized as Record<string, unknown>
  const source = value as { name?: unknown; code?: unknown; cause?: unknown }
  const name = typeof source.name === "string" && source.name ? source.name : null
  if (name && record.name === undefined) record.name = name
  if (record.code === undefined && (typeof source.code === "string" || typeof source.code === "number")) record.code = source.code
  if (!(value instanceof Error)) {
    if (name) record.type = name
    if (record.stack === "") delete record.stack
  }
  // Pino flattens Error causes into the message and omits non-Error causes.
  // Keep the original diagnostic shape under the same bounded privacy filter.
  if (source.cause !== undefined) record.cause = redactSecretsDeep(source.cause, depth + 1, true)
  return redactSecretsDeep({ ...record }, depth, true) // CV-023
}

/** Resolves once all logging writes queued before this call have reached their destination. */
export async function flushObservabilityLogs(): Promise<void> {
  if (sidecarDestination) {
    await sidecarDestination.flush()
    return
  }
  await flushStdout(process.stdout)
}

function flushStdout(destination: NodeJS.WriteStream): Promise<void> {
  return new Promise((resolve) => destination.write("", () => resolve()))
}

export function buildObservabilityContextFields() {
  const tenantContext = getActiveCodevalancheWorkspaceTenantContext()
  if (!tenantContext) {
    return {}
  }

  return {
    authProvider: tenantContext.authProvider,
    requestId: tenantContext.requestId,
    tenantId: tenantContext.tenantId,
    userId: tenantContext.userId,
  }
}

function resolveCodevalancheSidecarLogPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const userDataDir = env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
  if (!env.CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH?.trim() || !userDataDir || !path.isAbsolute(userDataDir)) {
    return null
  }
  return path.join(userDataDir, CODEVALANCHE_SIDECAR_LOG_RELATIVE_PATH)
}

function aggregateRepeatedLogMethod(
  this: PinoLogger,
  args: Parameters<PinoLogger["error"]>,
  method: PinoLogger["error"],
  level: number,
): void {
  // CV-023: the message and its format arguments are text too.
  args = args.map((argument) => typeof argument === "string" ? redactSecretValuesInText(argument)
    : argument instanceof Error ? serializeCodevalancheLoggedError(argument) : redactSecretsDeep(argument, 0, true)) as typeof args
  if (level >= 40) {
    const first = args[0]
    const record = first && typeof first === "object" ? first as Record<string, unknown> : null
    const identity = pinoEventIdentity(record)
    const supplied = record?.code ?? identity.code
    const code = typeof supplied === "string" && /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/u.test(supplied)
      ? supplied
      : `CV_LOG_${String(this.bindings().scope ?? "app").replace(/[^A-Za-z0-9]/gu, "_").slice(0, 64)}_${String(identity.name ?? "error").replace(/[^A-Za-z0-9]/gu, "_").slice(0, 40)}`
    args = (record ? [{ ...record, code }, ...args.slice(1)] : [{ code }, ...args]) as typeof args
  }
  if (level < 40) {
    method.apply(this, args)
    return
  }

  observabilityLogNoiseMeter.offered += 1
  const decision = repeatedLogEvents.record(repeatedLogEventSignature(this, args, level))
  if (decision.emitOriginal) {
    observabilityLogNoiseMeter.emitted += 1
    method.apply(this, args)
    return
  }
  observabilityLogNoiseMeter.suppressed += 1
  if (decision.aggregate) {
    observabilityLogNoiseMeter.emitted += 1
    // `signatures` is what a reader of the old notice could not get: whether
    // one event is shouting or twenty different ones are.
    method.apply(this, [
      { code: "log_events_suppressed", signatures: decision.aggregate.signatures, suppressed: decision.aggregate.suppressed },
      "Repeated warning/error events suppressed",
    ])
  }
}

function repeatedLogEventSignature(
  logger: PinoLogger,
  args: Parameters<PinoLogger["error"]>,
  level: number,
): string {
  const first = args[0]
  const message = typeof args[1] === "string"
    ? args[1]
    : typeof first === "string" ? first : pinoEventIdentity(first).message ?? ""
  return createRepeatedErrorSignature({
    arguments: args,
    event: pinoEventIdentity(first),
    level,
    message,
    scope: logger.bindings().scope ?? null,
    structured: first,
  })
}

function pinoEventIdentity(input: unknown): Record<string, string | number | null> {
  if (typeof input === "string") return { type: "string", message: input, name: null, code: null, digest: null }
  if (!input || typeof input !== "object") return { type: typeof input, message: null, name: null, code: null, digest: null }

  const envelope = input as Record<string, unknown>
  const event = envelope.err ?? envelope.error ?? input
  if (typeof event === "string") return { type: "string-error", message: event, name: null, code: scalar(envelope.code), digest: scalar(envelope.digest) }
  if (!event || typeof event !== "object") return { type: typeof event, message: null, name: null, code: scalar(envelope.code), digest: scalar(envelope.digest) }

  const error = event as Record<string, unknown>
  return {
    type: event instanceof Error ? "error" : "object",
    name: scalar(error.name) ?? scalar(envelope.name),
    message: scalar(error.message) ?? scalar(envelope.message),
    stack: scalar(error.stack) ?? scalar(envelope.stack),
    code: scalar(error.code) ?? scalar(envelope.code),
    digest: scalar(error.digest) ?? scalar(envelope.digest),
  }
}

function scalar(value: unknown): string | number | null {
  if (typeof value === "string" || typeof value === "number") return value
  return null
}

function resolveLogLevel() {
  const configured = (process.env.CODEVALANCHE_LOG_LEVEL || process.env.LOG_LEVEL || "")
    .trim()
    .toLowerCase()
  if (SUPPORTED_LOG_LEVELS.has(configured)) {
    return configured
  }

  if (isNodeTestRunner()) {
    return "silent"
  }

  return process.env.NODE_ENV === "production" ? "info" : "debug"
}

function isNodeTestRunner() {
  return Boolean(process.env.NODE_TEST_CONTEXT) ||
    process.argv.some((argument) => argument === "--test") ||
    process.execArgv.some((argument) => argument.startsWith("--test-"))
}
