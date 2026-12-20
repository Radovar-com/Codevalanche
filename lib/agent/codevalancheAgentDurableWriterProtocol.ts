import type { CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"
import type { CodevalancheAgentRunWorkerLeaseSnapshot } from "./codevalancheAgentRunWorkerLease.ts"

export const CODEVALANCHE_DURABLE_WRITER_MAX_EVENTS = 256
export const CODEVALANCHE_DURABLE_WRITER_MAX_BYTES = 1024 * 1024
export const CODEVALANCHE_DURABLE_WRITER_MAX_REPLY_BYTES = 8192

export type CommittedEventReceipt = { kind: "committed"; runId: string; seq: number; sha256: string }
export type LeaseMutationReceipt = { kind: "lease"; status: "refreshed" | "released" | "superseded" | "missing" }
export type WriterAdmission<T> = { status: "admitted"; committed: Promise<T> }
  | { status: "backpressure"; ready: Promise<void> }
  | { status: "refused"; reason: "closed" | "event_too_large" | "invalid_input" }
export type WriterOpen = { rootDir: string; createdAt: string; leaseOwnerId: string; auditKeyPath?: string; executionPid: number }
export type WriterCommand = { op: "append"; event: CodevalancheAgentEvent }
  | { op: "lease-claim"; runId: string; runtimeIdentity: { ownerId: string; runtimeInstanceId: string } }
  | { op: "lease-refresh" | "lease-release"; expected: CodevalancheAgentRunWorkerLeaseSnapshot }
export type WriterReply = { v: 1; id: number; ok: true; result: unknown }
  | { v: 1; id: number; ok: false; outcome: "unknown" | "not_submitted"; code: string }

export class CodevalancheDurableWriterError extends Error {
  readonly code: string
  readonly outcome: "unknown" | "not_submitted"
  constructor(code: string, outcome: "unknown" | "not_submitted") {
    super(code)
    this.code = code
    this.outcome = outcome
    this.name = "CodevalancheDurableWriterError"
  }
}

export function isWriterRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
export function isWriterRunId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,160}$/u.test(value)
}
export function isWriterEvent(value: unknown): value is CodevalancheAgentEvent {
  return isWriterRecord(value) && value.v === 1 && isWriterRunId(value.runId)
    && Number.isSafeInteger(value.seq) && Number(value.seq) > 0
    && typeof value.ts === "string" && typeof value.kind === "string"
    && Number.isSafeInteger(value.payloadV) && Number(value.payloadV) >= 0
    && "payload" in value
}
export function isWriterRuntimeIdentity(value: unknown): value is { ownerId: string; runtimeInstanceId: string } {
  return isWriterRecord(value) && typeof value.ownerId === "string" && value.ownerId.trim().length > 0 && value.ownerId.length <= 200
    && typeof value.runtimeInstanceId === "string" && value.runtimeInstanceId.trim().length > 0 && value.runtimeInstanceId.length <= 200
}
