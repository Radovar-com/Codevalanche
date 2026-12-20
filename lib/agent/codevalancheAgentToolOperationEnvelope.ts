import { incrementRuntimeWireInteger, parseCodevalancheRuntimeEnvelope, parseRuntimeWireInteger, type RuntimeWireInteger } from "../runtime/runtimeConvergenceWire.ts"
import type { CodevalancheAuthorityGrant } from "./codevalancheAuthorityGrant.ts"

import type { CodevalancheAgentToolOperationAuthority, CodevalancheAgentToolOperationBudget, CodevalancheAgentToolOperationOutcome, CodevalancheAgentToolOperationContext, CodevalancheAgentToolOperationEnvelope } from "./codevalancheAgentToolOperationTypes.ts"
export type { CodevalancheAgentToolOperationAuthority, CodevalancheAgentToolOperationBudget, CodevalancheAgentToolOperationOutcome, CodevalancheAgentToolOperationContext, CodevalancheAgentToolOperationEnvelope }

export type CodevalancheAgentToolOperationRuntimeIdentity = Readonly<{
  ownerId: string
  runtimeInstanceId: string
}>

const OPERATION_CONTEXT_KEYS = Object.freeze([
  "version",
  "operationId",
  "authority",
  "budget",
  "deadlineAt",
  "cancelEpoch",
  "outcome",
] as const)
const AUTHORITY_KEYS = Object.freeze(["state", "grantRef"] as const)
const BUDGET_KEYS = Object.freeze(["snapshotEventSeq", "exhausted"] as const)
const OPERATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u
const TERMINAL_OUTCOMES = new Set<CodevalancheAgentToolOperationOutcome>([
  "success",
  "rejected",
  "cancelled",
  "timed_out",
  "failed",
  "interrupted",
])
const CANCELLED_CODES = new Set([
  "cancelled",
  "operation_cancelled",
  "run_cancelled_before_tool_start",
  "terminal_cancelled",
])
const TIMED_OUT_CODES = new Set([
  "first_chunk_timeout",
  "inter_token_timeout",
  "mcp_call_timed_out",
  "operation_deadline_exceeded",
  "provider_timeout",
  "terminal_timeout",
  "timed_out",
])
const REJECTED_CODES = new Set([
  "approval_rejected",
  "authority.denied",
  "permission_not_granted",
  "run_budget_exhausted",
  "workspace_budget_exhausted",
  "terminal_command_blocked",
  "terminal_command_requires_approval",
])
const INTERRUPTED_CODES = new Set([
  "external_agent_interrupted_by_runtime_restart",
  "operation_interrupted",
  "stale_generation",
  "stale_operation",
  "stale_transport",
])

export function parseCodevalancheAgentToolOperationEnvelope(
  value: unknown,
): CodevalancheAgentToolOperationEnvelope {
  return parseCodevalancheRuntimeEnvelope(value, parseOperationContext)
}

export function createCodevalancheAgentToolOperationEnvelope(input: {
  operationId: string
  runtimeIdentity: CodevalancheAgentToolOperationRuntimeIdentity
  occurredAt: string
  authorityRequired: boolean
  budget: CodevalancheAgentToolOperationBudget
  deadlineAt: string | null
  cancelEpoch: RuntimeWireInteger
}): CodevalancheAgentToolOperationEnvelope {
  const envelope = {
    schemaVersion: 1 as const,
    ownerId: input.runtimeIdentity.ownerId,
    runtimeInstanceId: input.runtimeIdentity.runtimeInstanceId,
    generation: parseRuntimeWireInteger("0", "generation"),
    seq: parseRuntimeWireInteger("0", "seq"),
    occurredAt: input.occurredAt,
    payload: {
      version: 1 as const,
      operationId: input.operationId,
      authority: input.authorityRequired
        ? { state: "not_evaluated" as const, grantRef: null }
        : { state: "not_required" as const, grantRef: null },
      budget: input.budget,
      deadlineAt: input.deadlineAt,
      cancelEpoch: input.cancelEpoch,
      outcome: "pending" as const,
    },
  }
  return parseCodevalancheAgentToolOperationEnvelope(envelope)
}

export function advanceCodevalancheAgentToolOperationEnvelope(input: {
  previous: CodevalancheAgentToolOperationEnvelope
  runtimeIdentity: CodevalancheAgentToolOperationRuntimeIdentity
  occurredAt: string
  authority: CodevalancheAgentToolOperationAuthority
  budget: CodevalancheAgentToolOperationBudget
  cancelEpoch: RuntimeWireInteger
  outcome: CodevalancheAgentToolOperationOutcome
}): CodevalancheAgentToolOperationEnvelope {
  const previous = parseCodevalancheAgentToolOperationEnvelope(input.previous)
  if (input.runtimeIdentity.ownerId !== previous.ownerId) {
    throw new Error("codevalanche_agent_tool_operation_owner_mismatch")
  }
  assertAuthorityTransition(previous.payload.authority, input.authority)
  const sameInstance = input.runtimeIdentity.runtimeInstanceId === previous.runtimeInstanceId
  const generation = sameInstance
    ? previous.generation
    : incrementRuntimeWireInteger(previous.generation)
  return parseCodevalancheAgentToolOperationEnvelope({
    schemaVersion: 1,
    ownerId: previous.ownerId,
    runtimeInstanceId: input.runtimeIdentity.runtimeInstanceId,
    generation,
    seq: incrementRuntimeWireInteger(previous.seq),
    occurredAt: input.occurredAt,
    payload: {
      version: 1,
      operationId: previous.payload.operationId,
      authority: input.authority,
      budget: input.budget,
      deadlineAt: previous.payload.deadlineAt,
      cancelEpoch: input.cancelEpoch,
      outcome: input.outcome,
    },
  })
}

export function buildCodevalancheAgentToolOperationBudget(input: {
  snapshotEventSeq: number | null
  exhausted: boolean
}): CodevalancheAgentToolOperationBudget {
  return Object.freeze({
    snapshotEventSeq: input.snapshotEventSeq === null
      ? null
      : parseRuntimeWireInteger(String(input.snapshotEventSeq), "budget.snapshotEventSeq"),
    exhausted: input.exhausted,
  })
}

export function buildCodevalancheAgentToolOperationAuthority(input: {
  authorityRequired: boolean
  grant?: CodevalancheAuthorityGrant | null
  denied?: boolean
  previous?: CodevalancheAgentToolOperationAuthority | null
}): CodevalancheAgentToolOperationAuthority {
  if (!input.authorityRequired) return Object.freeze({ state: "not_required", grantRef: null })
  if (input.grant) {
    return Object.freeze({ state: "granted", grantRef: codevalancheAuthorityGrantRef(input.grant) })
  }
  if (input.denied) return Object.freeze({ state: "denied", grantRef: null })
  return input.previous?.state === "granted" || input.previous?.state === "denied"
    ? input.previous
    : Object.freeze({ state: "not_evaluated", grantRef: null })
}

export function classifyCodevalancheAgentToolOperationOutcome(input: {
  eventKind: string
  errorCode?: string | null
}): CodevalancheAgentToolOperationOutcome {
  if (input.eventKind === "tool.resolved") return "success"
  if (input.eventKind !== "tool.failed") return "pending"
  const code = input.errorCode || ""
  if (CANCELLED_CODES.has(code)) return "cancelled"
  if (TIMED_OUT_CODES.has(code)) return "timed_out"
  if (REJECTED_CODES.has(code)) return "rejected"
  if (INTERRUPTED_CODES.has(code)) return "interrupted"
  return "failed"
}

export function inferCodevalancheAgentToolOperationDeadlineAt(input: {
  explicitDeadlineAt?: string | null
  toolInput: unknown
  occurredAt: string
}): string | null {
  if (input.explicitDeadlineAt !== undefined) {
    if (input.explicitDeadlineAt === null) return null
    if (!isCanonicalIsoDateString(input.explicitDeadlineAt)) {
      throw new Error("codevalanche_agent_tool_operation_deadline_invalid")
    }
    return input.explicitDeadlineAt
  }
  const record = isPlainRecord(input.toolInput) ? input.toolInput : null
  const timeout = record?.timeoutMs ?? record?.requestTimeoutMs
  if (timeout === undefined) return null
  if (typeof timeout !== "number" || !Number.isSafeInteger(timeout) || timeout < 1 || timeout > 86_400_000) {
    throw new Error("codevalanche_agent_tool_operation_timeout_invalid")
  }
  const occurredAtMs = Date.parse(input.occurredAt)
  if (!Number.isFinite(occurredAtMs)) throw new Error("codevalanche_agent_tool_operation_deadline_invalid")
  return new Date(occurredAtMs + timeout).toISOString()
}

export function parseCodevalancheAgentToolOperationCancelEpoch(value: number): RuntimeWireInteger {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("codevalanche_agent_tool_operation_cancel_epoch_invalid")
  }
  return parseRuntimeWireInteger(String(value), "cancelEpoch")
}

export function isCodevalancheAgentToolOperationDeadlineExpired(
  operation: CodevalancheAgentToolOperationEnvelope,
  now: string,
): boolean {
  const parsed = parseCodevalancheAgentToolOperationEnvelope(operation)
  if (!parsed.payload.deadlineAt) return false
  if (!isCanonicalIsoDateString(now)) {
    throw new Error("codevalanche_agent_tool_operation_deadline_invalid")
  }
  return Date.parse(now) >= Date.parse(parsed.payload.deadlineAt)
}

function parseOperationContext(value: unknown): CodevalancheAgentToolOperationContext {
  const context = readClosedRecord(value, OPERATION_CONTEXT_KEYS)
  const authority = readClosedRecord(context.authority, AUTHORITY_KEYS)
  const budget = readClosedRecord(context.budget, BUDGET_KEYS)
  if (context.version !== 1 ||
    typeof context.operationId !== "string" ||
    !OPERATION_ID_PATTERN.test(context.operationId) ||
    !isAuthorityState(authority.state) ||
    (authority.grantRef !== null &&
      (typeof authority.grantRef !== "string" || !isValidGrantRef(authority.grantRef))) ||
    (authority.state === "granted") !== (authority.grantRef !== null) ||
    typeof budget.exhausted !== "boolean" ||
    (context.deadlineAt !== null && !isCanonicalIsoDateString(context.deadlineAt)) ||
    !isOutcome(context.outcome)) {
    throw invalidOperationEnvelope()
  }
  let snapshotEventSeq: RuntimeWireInteger | null
  let cancelEpoch: RuntimeWireInteger
  try {
    snapshotEventSeq = budget.snapshotEventSeq === null
      ? null
      : parseRuntimeWireInteger(budget.snapshotEventSeq, "budget.snapshotEventSeq")
    cancelEpoch = parseRuntimeWireInteger(context.cancelEpoch, "cancelEpoch")
  } catch {
    throw invalidOperationEnvelope()
  }
  return Object.freeze({
    version: 1,
    operationId: context.operationId,
    authority: Object.freeze({
      state: authority.state,
      grantRef: authority.grantRef,
    }) as CodevalancheAgentToolOperationAuthority,
    budget: Object.freeze({ snapshotEventSeq, exhausted: budget.exhausted }),
    deadlineAt: context.deadlineAt,
    cancelEpoch,
    outcome: context.outcome,
  })
}

function codevalancheAuthorityGrantRef(grant: CodevalancheAuthorityGrant): string {
  const eventSuffix = typeof grant.backing.eventSeq === "number" ? `:${grant.backing.eventSeq}` : ""
  const value = `${grant.backing.kind}:${grant.backing.ref}${eventSuffix}`
  if (!isValidGrantRef(value)) throw new Error("codevalanche_agent_tool_operation_grant_ref_invalid")
  return value
}

function assertAuthorityTransition(
  previous: CodevalancheAgentToolOperationAuthority,
  next: CodevalancheAgentToolOperationAuthority,
) {
  if (previous.state === "not_required" && next.state !== "not_required") {
    throw new Error("codevalanche_agent_tool_operation_authority_transition_invalid")
  }
  if (previous.state === "granted" &&
    (next.state !== "granted" || next.grantRef !== previous.grantRef)) {
    throw new Error("codevalanche_agent_tool_operation_authority_transition_invalid")
  }
  if (previous.state === "denied" && next.state !== "denied") {
    throw new Error("codevalanche_agent_tool_operation_authority_transition_invalid")
  }
}

function readClosedRecord<const Keys extends readonly string[]>(
  value: unknown,
  keys: Keys,
): Record<Keys[number], unknown> {
  if (!isPlainRecord(value)) throw invalidOperationEnvelope()
  const ownKeys = Reflect.ownKeys(value)
  if (ownKeys.some((key) => typeof key !== "string") ||
    ownKeys.length !== keys.length ||
    keys.some((key) => !ownKeys.includes(key))) {
    throw invalidOperationEnvelope()
  }
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor || !Object.hasOwn(descriptor, "value") || descriptor.enumerable !== true) {
      throw invalidOperationEnvelope()
    }
  }
  return value as Record<Keys[number], unknown>
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function isValidGrantRef(value: string): boolean {
  if (value.length < 1 || value.length > 512) return false
  return !Array.from(value).some((character) => {
    const code = character.codePointAt(0) ?? 0
    return code <= 0x1f || code === 0x7f
  })
}

function isAuthorityState(value: unknown): value is CodevalancheAgentToolOperationAuthority["state"] {
  return value === "not_required" || value === "not_evaluated" || value === "granted" || value === "denied"
}

function isOutcome(value: unknown): value is CodevalancheAgentToolOperationOutcome {
  return value === "pending" || TERMINAL_OUTCOMES.has(value as CodevalancheAgentToolOperationOutcome)
}

function isCanonicalIsoDateString(value: unknown): value is string {
  if (typeof value !== "string") return false
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value
}

function invalidOperationEnvelope() {
  return new Error("codevalanche_agent_tool_operation_envelope_invalid")
}
