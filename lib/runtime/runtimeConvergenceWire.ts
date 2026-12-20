import { CodevalancheRuntimeError } from "./runtimeErrors.ts"

export type RuntimeWireInteger = string & {
  readonly __brand: "RuntimeWireInteger"
}

export type CodevalancheRuntimeEnvelope<T> = Readonly<{
  schemaVersion: 1
  ownerId: string
  runtimeInstanceId: string
  generation: RuntimeWireInteger
  seq: RuntimeWireInteger
  occurredAt: string
  payload: T
}>

export type CodevalancheRuntimeEnvelopeClassification =
  | "current"
  | "stale"
  | "future"
  | "foreign"

const RUNTIME_WIRE_INTEGER_MAX_DIGITS = 128
const RUNTIME_WIRE_INTEGER_PATTERN = /^(0|[1-9][0-9]*)$/u
const RUNTIME_OWNER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u
const RUNTIME_INSTANCE_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const RUNTIME_ENVELOPE_KEYS = Object.freeze([
  "schemaVersion",
  "ownerId",
  "runtimeInstanceId",
  "generation",
  "seq",
  "occurredAt",
  "payload",
] as const)

export function parseRuntimeWireInteger(
  value: unknown,
  fieldName: string,
): RuntimeWireInteger {
  if (typeof value !== "string" ||
    value.length > RUNTIME_WIRE_INTEGER_MAX_DIGITS ||
    !RUNTIME_WIRE_INTEGER_PATTERN.test(value)) {
    throw new CodevalancheRuntimeError("codevalanche_runtime_wire_integer_invalid", `codevalanche_runtime_wire_integer_invalid:${stableFieldName(fieldName)}`)
  }
  return value as RuntimeWireInteger
}

export function incrementRuntimeWireInteger(
  value: RuntimeWireInteger,
): RuntimeWireInteger {
  const canonical = parseRuntimeWireInteger(value, "value")
  const digits = canonical.split("")
  let carry = 1
  for (let index = digits.length - 1; index >= 0 && carry === 1; index -= 1) {
    const next = digits[index]!.charCodeAt(0) - 48 + carry
    digits[index] = String(next % 10)
    carry = next >= 10 ? 1 : 0
  }
  if (carry === 1) digits.unshift("1")
  if (digits.length > RUNTIME_WIRE_INTEGER_MAX_DIGITS) {
    throw new CodevalancheRuntimeError("codevalanche_runtime_wire_integer_overflow")
  }
  return digits.join("") as RuntimeWireInteger
}

export function compareRuntimeWireIntegers(
  left: RuntimeWireInteger,
  right: RuntimeWireInteger,
): -1 | 0 | 1 {
  const canonicalLeft = parseRuntimeWireInteger(left, "left")
  const canonicalRight = parseRuntimeWireInteger(right, "right")
  if (canonicalLeft.length !== canonicalRight.length) {
    return canonicalLeft.length < canonicalRight.length ? -1 : 1
  }
  if (canonicalLeft === canonicalRight) return 0
  return canonicalLeft < canonicalRight ? -1 : 1
}

export function parseCodevalancheRuntimeEnvelope<T>(
  value: unknown,
  parsePayload: (payload: unknown) => T,
): CodevalancheRuntimeEnvelope<T> {
  const envelope = readClosedEnvelope(value)
  let generation: RuntimeWireInteger
  let seq: RuntimeWireInteger
  try {
    generation = parseRuntimeWireInteger(envelope.generation, "generation")
    seq = parseRuntimeWireInteger(envelope.seq, "seq")
  } catch {
    throw invalidEnvelope()
  }
  if (envelope.schemaVersion !== 1 ||
    typeof envelope.ownerId !== "string" ||
    !RUNTIME_OWNER_ID_PATTERN.test(envelope.ownerId) ||
    typeof envelope.runtimeInstanceId !== "string" ||
    !RUNTIME_INSTANCE_ID_PATTERN.test(envelope.runtimeInstanceId) ||
    !isCanonicalIsoDateString(envelope.occurredAt)) {
    throw invalidEnvelope()
  }
  const payload = parsePayload(envelope.payload)
  return Object.freeze({
    schemaVersion: 1,
    ownerId: envelope.ownerId,
    runtimeInstanceId: envelope.runtimeInstanceId,
    generation,
    seq,
    occurredAt: envelope.occurredAt,
    payload,
  })
}

export function classifyCodevalancheRuntimeEnvelope<T>(
  candidate: CodevalancheRuntimeEnvelope<T>,
  expected: Readonly<{
    ownerId: string
    runtimeInstanceId: string
    generation: RuntimeWireInteger
    seq: RuntimeWireInteger
  }>,
): CodevalancheRuntimeEnvelopeClassification {
  if (candidate.ownerId !== expected.ownerId ||
    candidate.runtimeInstanceId !== expected.runtimeInstanceId) {
    return "foreign"
  }
  const generationOrder = compareRuntimeWireIntegers(candidate.generation, expected.generation)
  if (generationOrder < 0) return "stale"
  if (generationOrder > 0) return "future"
  const sequenceOrder = compareRuntimeWireIntegers(candidate.seq, expected.seq)
  if (sequenceOrder < 0) return "stale"
  if (sequenceOrder > 0) return "future"
  return "current"
}

function readClosedEnvelope(value: unknown): Record<(typeof RUNTIME_ENVELOPE_KEYS)[number], unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalidEnvelope()
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) throw invalidEnvelope()
  const ownKeys = Reflect.ownKeys(value)
  if (ownKeys.some((key) => typeof key !== "string") ||
    ownKeys.length !== RUNTIME_ENVELOPE_KEYS.length ||
    RUNTIME_ENVELOPE_KEYS.some((key) => !ownKeys.includes(key))) {
    throw invalidEnvelope()
  }
  for (const key of RUNTIME_ENVELOPE_KEYS) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor || !Object.hasOwn(descriptor, "value") || descriptor.enumerable !== true) {
      throw invalidEnvelope()
    }
  }
  return value as Record<(typeof RUNTIME_ENVELOPE_KEYS)[number], unknown>
}

function isCanonicalIsoDateString(value: unknown): value is string {
  if (typeof value !== "string") return false
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value
}

function stableFieldName(fieldName: string) {
  return /^[A-Za-z0-9_.:-]{1,64}$/u.test(fieldName) ? fieldName : "field"
}

function invalidEnvelope() {
  return new CodevalancheRuntimeError("codevalanche_runtime_envelope_invalid")
}
