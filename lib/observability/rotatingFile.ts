import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { Writable } from "node:stream"
import { CodevalancheObservabilityError } from "./observabilityErrors.ts"

export const DEFAULT_ROTATING_LOG_MAX_BYTES = 20 * 1024 * 1024
export const DEFAULT_ROTATING_LOG_GENERATIONS = 5

/** One family reconciliation per log path per process; see `boundRetainedGenerations`. */
const reconciledFamilies = new Set<string>()
/** How far past the configured chain leftovers from a longer chain are swept. */
const ORPHAN_GENERATION_SCAN_LIMIT = 16
/** Where a bounded tail is staged before it replaces the file it came from. */
const BOUNDING_STAGING_SUFFIX = ".bounding"

export type AppendRotatingLogLineInput = {
  logPath: string
  line: string
  maxBytes?: number
  generations?: number
  fileSystem?: RotatingFileOperations
  /** Best-effort traces can share the active queue's directory lifetime. */
  directoryLifetime?: "append" | "queue"
}

/** Narrow async filesystem boundary for callers that need a different storage authority. */
type RotatingFileOperations =
  Pick<typeof fs, "appendFile" | "mkdir" | "open" | "rename" | "rm" | "stat" | "writeFile">

export function normalizeRotatingLogPath(logPath: string): string {
  const resolved = path.normalize(path.resolve(/*turbopackIgnore: true*/ logPath))
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

/**
 * Serializes every append for one log path. A full active file is renamed into
 * the next generation before its next line is appended; rotation failure falls
 * back to appending the line to the active generation.
 */
export async function appendRotatingLogLine(input: AppendRotatingLogLineInput): Promise<void> {
  const logPath = normalizeRotatingLogPath(input.logPath)
  const normalizedInput = { ...input, logPath }
  const fileSystem = input.fileSystem ?? fs
  await appendInRotatingLogQueue({
    key: logPath,
    directoryAuthority: fileSystem,
    reuseDirectory: input.directoryLifetime === "queue",
    prepareDirectory: () => fileSystem.mkdir(/*turbopackIgnore: true*/ path.dirname(logPath), { recursive: true }),
    append: (prepareDirectory) => appendLine(normalizedInput, prepareDirectory),
  })
}

type AppendQueue = { tail: Promise<void>; prepared: Set<object> }

const appendQueues = new Map<string, AppendQueue>()

/** Serializes records, with optional directory reuse for best-effort traces.
 * Ordinary logs keep directory recovery before every append. */
async function appendInRotatingLogQueue(input: {
  key: string
  directoryAuthority: object
  reuseDirectory: boolean
  prepareDirectory: () => Promise<unknown>
  append: (prepareDirectory: () => Promise<void>) => Promise<void>
}): Promise<void> {
  const queue = appendQueues.get(input.key) ?? { tail: Promise.resolve(), prepared: new Set<object>() }
  const prepareDirectory = async () => {
    if (!input.reuseDirectory || !queue.prepared.has(input.directoryAuthority)) {
      await input.prepareDirectory()
      queue.prepared.add(input.directoryAuthority)
    }
  }
  const current = queue.tail.catch(() => undefined).then(() => input.append(prepareDirectory))
  queue.tail = current
  appendQueues.set(input.key, queue)
  try {
    await current
  } finally {
    if (queue.tail === current) appendQueues.delete(input.key)
  }
}

async function appendLine(input: AppendRotatingLogLineInput, prepareDirectory: () => Promise<void>): Promise<void> {
  const maxBytes = input.maxBytes ?? DEFAULT_ROTATING_LOG_MAX_BYTES
  const generations = input.generations ?? DEFAULT_ROTATING_LOG_GENERATIONS
  const fileSystem = input.fileSystem ?? fs
  if (!Number.isInteger(maxBytes) || maxBytes < 1) throw new CodevalancheObservabilityError("rotating_log_max_bytes_invalid", "maxBytes must be a positive integer")
  if (!Number.isInteger(generations) || generations < 2) throw new CodevalancheObservabilityError("rotating_log_generations_invalid", "generations must be at least 2")

  await prepareDirectory()
  // Rotation only ever bounded the ACTIVE file, so a generation written by a
  // build with a different cap stayed as large as it was written, for ever.
  // Measured on the reference profile 2026-09-04: `logs/main.log` was 486 KB and
  // `logs/main.log.1` was 981,498,116 bytes, six days old, because the active
  // file never reached the cap that would have rotated (and bounded) it.
  // Reconcile the whole family once per process instead.
  if (!reconciledFamilies.has(input.logPath)) {
    reconciledFamilies.add(input.logPath)
    try {
      await boundRetainedGenerations(fileSystem, input.logPath, generations, maxBytes)
    } catch {
      // A log that cannot be trimmed is still a log: never lose the line.
    }
  }
  const activeSize = await fileSystem.stat(/*turbopackIgnore: true*/ input.logPath)
    .then((stat) => stat.size)
    .catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? 0 : Promise.reject(error))

  if (activeSize > 0 && activeSize + Buffer.byteLength(input.line) > maxBytes) {
    try {
      await rotateLogFiles(fileSystem, input.logPath, generations, maxBytes)
    } catch {
      // Keep the current line: callers prefer a too-large active file to loss.
    }
  }
  // A record larger than a generation cannot be retained safely. Leave a
  // bounded notice; slicing a JSON record would produce corrupt log entries.
  const line = Buffer.byteLength(input.line) > maxBytes
    ? `${"[log_record_too_large]".slice(0, Math.max(0, maxBytes - 1))}\n`
    : input.line
  // Rotation may have partially succeeded. Recheck the remaining active file;
  // if rename is obstructed, reset it rather than silently exceeding the cap.
  const remaining = await fileSize(fileSystem, input.logPath) ?? 0
  if (remaining + Buffer.byteLength(line) > maxBytes) {
    await fileSystem.writeFile(/*turbopackIgnore: true*/ input.logPath, line, "utf8")
  } else {
    await fileSystem.appendFile(/*turbopackIgnore: true*/ input.logPath, line, "utf8")
  }
}

async function rotateLogFiles(
  fileSystem: RotatingFileOperations,
  logPath: string,
  generations: number,
  maxBytes: number,
): Promise<void> {
  await fileSystem.rm(/*turbopackIgnore: true*/ `${logPath}.${generations - 1}`, { force: true })
  for (let generation = generations - 1; generation >= 1; generation -= 1) {
    const source = generation === 1 ? logPath : `${logPath}.${generation - 1}`
    const destination = `${logPath}.${generation}`
    await fileSystem.rename(/*turbopackIgnore: true*/ source, destination).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
    })
  }
  await boundRetainedGenerations(fileSystem, logPath, generations, maxBytes)
}

/**
 * The family budget: every retained generation is at most `maxBytes`, and no
 * numbered file survives past the configured chain. Parity with the shell's
 * `rotate_files` / `bound_file_tail`, which the sidecar side never had.
 */
async function boundRetainedGenerations(
  fileSystem: RotatingFileOperations,
  logPath: string,
  generations: number,
  maxBytes: number,
): Promise<void> {
  for (let generation = 1; generation < generations; generation += 1) {
    await boundFileTail(fileSystem, `${logPath}.${generation}`, maxBytes)
  }
  // A shorter chain than a previous configuration wrote leaves orphans behind
  // that nothing would ever rename, bound or delete. Sweep the window whole:
  // a gap in the numbering is not the end of the leftovers.
  //
  // The `.bounding` staging file goes with them. It is renamed over its
  // target on the happy path, so the only way one survives is a process that
  // died between the write and the rename -- and nothing else would ever look
  // at it again. A hygiene fix that leaks its own scratch file is not one.
  for (let generation = 0; generation < generations + ORPHAN_GENERATION_SCAN_LIMIT; generation += 1) {
    const numbered = generation === 0 ? logPath : `${logPath}.${generation}`
    if (generation >= generations) {
      await fileSystem.rm(/*turbopackIgnore: true*/ numbered, { force: true })
    }
    await fileSystem.rm(/*turbopackIgnore: true*/ `${numbered}${BOUNDING_STAGING_SUFFIX}`, { force: true })
  }
}

/** Keep at most the last `maxBytes`, starting after the first line break so the retained text begins on a line boundary. */
async function boundFileTail(fileSystem: RotatingFileOperations, filePath: string, maxBytes: number): Promise<void> {
  const size = await fileSize(fileSystem, filePath)
  if (size === null || size <= maxBytes) return
  const handle = await fileSystem.open(/*turbopackIgnore: true*/ filePath, "r")
  let tail: Buffer
  try {
    const buffer = Buffer.alloc(maxBytes)
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, size - maxBytes)
    tail = buffer.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
  const lineBreak = tail.indexOf(0x0a)
  const retained = lineBreak === -1 ? Buffer.alloc(0) : tail.subarray(lineBreak + 1)
  const staging = `${filePath}${BOUNDING_STAGING_SUFFIX}`
  await fileSystem.writeFile(/*turbopackIgnore: true*/ staging, retained)
  await fileSystem.rename(/*turbopackIgnore: true*/ staging, filePath)
}

/** Size in bytes, or `null` when the path is absent or is not a regular file. */
async function fileSize(fileSystem: RotatingFileOperations, filePath: string): Promise<number | null> {
  return fileSystem.stat(/*turbopackIgnore: true*/ filePath)
    .then((stat) => stat.isFile() ? stat.size : null)
    .catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? null : Promise.reject(error))
}

/** A Pino-compatible destination with a completion barrier for lifecycle callers. */
export class RotatingLogDestination extends Writable {
  readonly #input: Omit<AppendRotatingLogLineInput, "line">

  constructor(input: Omit<AppendRotatingLogLineInput, "line">) {
    super()
    this.#input = input
  }

  override _write(chunk: Buffer | string, encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
      if (chunk.length === 0) {
        callback()
        return
      }
      const line = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk)
      void appendRotatingLogLine({ ...this.#input, line }).then(
        () => callback(),
        () => callback(), // Logging must not surface an unhandled stream error.
      )
  }

  /** Resolves after every write queued before this call has completed. */
  flush(): Promise<void> {
    return new Promise((resolve) => {
      this.write(Buffer.alloc(0), () => resolve())
    })
  }
}

export function createRotatingLogDestination(input: Omit<AppendRotatingLogLineInput, "line">): RotatingLogDestination {
  return new RotatingLogDestination(input)
}

type RepeatedErrorAggregate = { suppressed: number; signatures: number }
export type RepeatedErrorDecision = {
  emitOriginal: boolean
  aggregate?: RepeatedErrorAggregate
}

type RepeatedErrorState = { lastSeenAt: number }

export type RepeatedErrorAggregatorOptions = {
  capacity?: number
  idleMs?: number
  noticeIntervalMs?: number
}

/**
 * Keeps the first event of each signature, then reports accumulated repeats.
 *
 * THE NOTICE ITSELF IS RATE-LIMITED, GLOBALLY. It used to be one notice per
 * minute per SIGNATURE, so a handful of independently-repeating events each
 * bought their own line. Measured in the owner's `logs/sidecar.log`
 * (2026-09-03T05:33Z to 2026-09-04T20:25Z, 38.9 h): 13,373 lines, of which
 * 12,038 -- 90.0% -- were "Repeated warning/error events suppressed", reporting
 * 96,666 suppressed events from 21 distinct broken registry entries. The
 * suppression notice was the single largest thing in the log it was meant to
 * shrink. One notice per interval for the whole logger bounds it at 60/hour
 * regardless of how many signatures are shouting, and the notice now says how
 * many distinct signatures it covers.
 */
export class RepeatedErrorAggregator {
  readonly #capacity: number
  readonly #idleMs: number
  readonly #noticeIntervalMs: number
  readonly #states = new Map<string, RepeatedErrorState>()
  readonly #pendingSignatures = new Set<string>()
  #pendingSuppressed = 0
  #lastNoticeAt: number | null = null

  constructor(options: RepeatedErrorAggregatorOptions = {}) {
    this.#capacity = options.capacity ?? 1_024
    this.#idleMs = options.idleMs ?? 5 * 60_000
    this.#noticeIntervalMs = options.noticeIntervalMs ?? 60_000
    if (!Number.isInteger(this.#capacity) || this.#capacity < 1) throw new CodevalancheObservabilityError("repeated_error_capacity_invalid", "capacity must be a positive integer")
    if (!Number.isFinite(this.#idleMs) || this.#idleMs < 0) throw new CodevalancheObservabilityError("repeated_error_idle_ms_invalid", "idleMs must be a non-negative number")
    if (!Number.isFinite(this.#noticeIntervalMs) || this.#noticeIntervalMs < 0) {
      throw new CodevalancheObservabilityError("repeated_error_notice_interval_invalid", "noticeIntervalMs must be a non-negative number")
    }
  }

  record(signature: string, now = Date.now()): RepeatedErrorDecision {
    this.#evictIdle(now)
    // One clock for the whole aggregator means one clock that can move
    // backwards -- a wall-clock correction, or a caller feeding its own time.
    // A backwards jump must not silence the notice until the clock catches up.
    if (this.#lastNoticeAt === null || now < this.#lastNoticeAt) this.#lastNoticeAt = now
    const existing = this.#states.get(signature)
    if (!existing) {
      if (this.#states.size >= this.#capacity) {
        const oldest = this.#states.keys().next().value as string | undefined
        if (oldest !== undefined) this.#states.delete(oldest)
      }
      this.#states.set(signature, { lastSeenAt: now })
      return { emitOriginal: true }
    }

    this.#states.delete(signature)
    existing.lastSeenAt = now
    this.#states.set(signature, existing)
    this.#pendingSuppressed += 1
    // Bounded like `#states`: the count is a size hint on the notice, never a
    // reason to hold every signature seen between two notices.
    if (this.#pendingSignatures.size < this.#capacity) this.#pendingSignatures.add(signature)
    if (now - this.#lastNoticeAt < this.#noticeIntervalMs) return { emitOriginal: false }

    const aggregate = { suppressed: this.#pendingSuppressed, signatures: this.#pendingSignatures.size }
    this.#pendingSuppressed = 0
    this.#pendingSignatures.clear()
    this.#lastNoticeAt = now
    return { emitOriginal: false, aggregate }
  }

  #evictIdle(now: number): void {
    for (const [signature, state] of this.#states) {
      if (now - state.lastSeenAt >= this.#idleMs) this.#states.delete(signature)
    }
  }
}

/** Stable, non-emitted key material for grouping equivalent error records. */
export function createRepeatedErrorSignature(input: Record<string, unknown>): string {
  const state: SignatureState = { hash: createHash("sha256"), seen: new Map(), nextReference: 0 }
  writeSignatureValue(state, input)
  return state.hash.digest("hex")
}

type SignatureState = {
  hash: ReturnType<typeof createHash>
  seen: Map<object, number>
  nextReference: number
}

function writeSignatureValue(state: SignatureState, value: unknown): void {
  if (value === null) return writeSignatureToken(state, "null")
  switch (typeof value) {
    case "undefined": return writeSignatureToken(state, "undefined")
    case "boolean": return writeSignatureToken(state, value ? "boolean:1" : "boolean:0")
    case "number": return writeSignatureToken(state, `number:${canonicalNumber(value)}`)
    case "bigint": return writeSignatureToken(state, `bigint:${value}`)
    case "string": return writeSignatureString(state, "string", value)
    case "symbol": return writeSignatureString(state, "symbol", canonicalSymbol(value))
    case "function": return writeSignatureObject(state, value, "function", functionSource(value))
    case "object": return writeSignatureObject(state, value, objectKind(value))
  }
}

function writeSignatureObject(state: SignatureState, value: object, kind: string, detail?: string): void {
  const knownReference = state.seen.get(value)
  if (knownReference !== undefined) {
    writeSignatureToken(state, `reference:${knownReference}`)
    return
  }

  const reference = state.nextReference
  state.nextReference += 1
  state.seen.set(value, reference)
  writeSignatureToken(state, `object:${kind}:${reference}`)
  if (detail !== undefined) writeSignatureString(state, "detail", detail)
  if (value instanceof Error) {
    writeSignatureString(state, "error-name", safeStringProperty(value, "name"))
    writeSignatureString(state, "error-message", safeStringProperty(value, "message"))
    writeSignatureString(state, "error-stack", safeStringProperty(value, "stack"))
    writeSignatureValue(state, safeProperty(value, "cause"))
  }
  if (Buffer.isBuffer(value)) writeSignatureString(state, "buffer", value.toString("base64"))
  if (value instanceof Date) writeSignatureToken(state, `date:${canonicalNumber(value.getTime())}`)
  if (value instanceof RegExp) writeSignatureString(state, "regexp", value.toString())
  writeOwnProperties(state, value)
}

function writeOwnProperties(state: SignatureState, value: object): void {
  let keys: PropertyKey[]
  try {
    keys = Reflect.ownKeys(value).sort((left, right) => {
      const leftKey = canonicalPropertyKey(left)
      const rightKey = canonicalPropertyKey(right)
      return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0
    })
  } catch {
    writeSignatureToken(state, "properties:unavailable")
    return
  }

  for (const key of keys) {
    writeSignatureString(state, "property", canonicalPropertyKey(key))
    let descriptor: PropertyDescriptor | undefined
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, key)
    } catch {
      writeSignatureToken(state, "descriptor:unavailable")
      continue
    }
    if (!descriptor) {
      writeSignatureToken(state, "descriptor:missing")
    } else if ("value" in descriptor) {
      writeSignatureToken(state, "descriptor:value")
      writeSignatureValue(state, descriptor.value)
    } else {
      writeSignatureToken(state, "descriptor:accessor")
      writeSignatureValue(state, descriptor.get)
      writeSignatureValue(state, descriptor.set)
    }
  }
}

function writeSignatureToken(state: SignatureState, token: string): void {
  state.hash.update(String(token.length))
  state.hash.update(":")
  state.hash.update(token)
  state.hash.update(";")
}

function writeSignatureString(state: SignatureState, label: string, value: string): void {
  writeSignatureToken(state, label)
  writeSignatureToken(state, String(value.length))
  state.hash.update(value)
  state.hash.update(";")
}

function canonicalNumber(value: number): string {
  if (Number.isNaN(value)) return "NaN"
  if (value === Infinity) return "Infinity"
  if (value === -Infinity) return "-Infinity"
  if (Object.is(value, -0)) return "-0"
  return String(value)
}

function canonicalSymbol(value: symbol): string {
  const globalKey = Symbol.keyFor(value)
  return globalKey === undefined ? `local:${String(value)}` : `global:${globalKey}`
}

function canonicalPropertyKey(value: PropertyKey): string {
  if (typeof value === "string") return `string:${value.length}:${value}`
  if (typeof value === "number") return `number:${canonicalNumber(value)}`
  return `symbol:${canonicalSymbol(value)}`
}

function functionSource(value: object): string {
  try {
    return Function.prototype.toString.call(value)
  } catch {
    return "[unavailable]"
  }
}

function objectKind(value: object): string {
  try {
    return Object.prototype.toString.call(value)
  } catch {
    return "[unavailable]"
  }
}

function safeProperty(value: object, key: string): unknown {
  try {
    return (value as Record<string, unknown>)[key]
  } catch {
    return "[unavailable]"
  }
}

function safeStringProperty(value: object, key: string): string {
  const property = safeProperty(value, key)
  return typeof property === "string" ? property : String(property)
}
