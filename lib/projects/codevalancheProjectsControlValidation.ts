import { createHash } from "node:crypto"
import type { CodevalancheAgentEvent } from "../agent/codevalancheAgentPlatformKernel.ts"
import type { CodevalancheRunLeaseGrant } from "../agent/codevalancheAgentRunLeaseGrantValidation.ts"
import { validateCodevalancheRunLeaseGrantPayload } from "../agent/codevalancheAgentRunLeaseGrantValidation.ts"
import { redactSecretLikeStructure } from "../agent/codevalancheSecretLikeRedaction.ts"
import type { ProjectScope } from "./codevalancheProjectsContracts.ts"
import { CodevalancheProjectsError } from "./codevalancheProjectsErrors.ts"

/** Stable portable identity, independent of the mutable project reducer. */
export function projectsId(domain: string, ...parts: unknown[]): string {
  return `${domain}:${createHash("sha256").update(canonicalCodevalancheProjectsControlJson(parts)).digest("hex")}`
}

/** Internal journal records. Business reducers validate data before performing effects. */
export type ProjectControlRecord = Readonly<{
  scope: ProjectScope
  revision: number
  expectedRevision: number
  controllerTerm: number
  expectedControllerTerm: number
  operationId: string
  requestHash: string
  data: Record<string, unknown>
  leaseGrant?: CodevalancheRunLeaseGrant
}>
export type ProjectControlCursor = Readonly<{ revision: number; controllerTerm: number }>
export const PROJECT_CONTROL_STREAM_PREFIX = "project-control:"

export function isCodevalancheProjectsControlEvent(event: { kind: string }): boolean {
  return event.kind === "project.created" || event.kind === "project.transition"
}

export function codevalancheProjectsControlStreamId(scope: ProjectScope): string {
  if (!scope || ![scope.tenantId, scope.principalId, scope.projectId].every(nonempty)) {
    throw new CodevalancheProjectsError("project_control_invalid_scope")
  }
  return PROJECT_CONTROL_STREAM_PREFIX + hash(JSON.stringify([scope.tenantId, scope.principalId, scope.projectId]))
}

/** JSON only: refuse values JSON.stringify would silently omit or coerce. */
export function canonicalCodevalancheProjectsControlJson(value: unknown): string {
  const ancestors = new Set<object>()
  function encode(item: unknown): string {
    if (item === null || typeof item === "string" || typeof item === "boolean") return JSON.stringify(item)
    if (typeof item === "number" && Number.isFinite(item)) return JSON.stringify(item)
    if (typeof item !== "object" || !item || ancestors.has(item)) throw new CodevalancheProjectsError("project_control_data_not_json")
    ancestors.add(item)
    try {
      if (Array.isArray(item)) {
        if (Object.keys(item).length !== item.length) throw new CodevalancheProjectsError("project_control_data_not_json")
        return `[${Array.from(item, encode).join(",")}]`
      }
      if (Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) {
        throw new CodevalancheProjectsError("project_control_data_not_json")
      }
      if (Object.getOwnPropertySymbols(item).length) throw new CodevalancheProjectsError("project_control_data_not_json")
      return `{${Object.keys(item).sort().map((key) => `${JSON.stringify(key)}:${encode((item as Record<string, unknown>)[key])}`).join(",")}}`
    } finally { ancestors.delete(item) }
  }
  return encode(value)
}

export function codevalancheProjectsControlRequestHash(value: unknown): string {
  return hash(canonicalCodevalancheProjectsControlJson(value))
}

export function readCodevalancheProjectsControlLeaseGrant(event: CodevalancheAgentEvent): CodevalancheRunLeaseGrant | undefined {
  return event.kind === "project.transition" ? (event.payload as ProjectControlRecord | null)?.leaseGrant : undefined
}

/** Use the journal's keyed masker, preserving structural headers and request identity. */
export function maskCodevalancheProjectsControlEvent(
  event: CodevalancheAgentEvent, maskText: (text: string) => string,
): CodevalancheAgentEvent {
  if (!isCodevalancheProjectsControlEvent(event)) return event
  const payload = event.payload as ProjectControlRecord
  if (!payload || typeof payload !== "object") return event
  const encoded = canonicalCodevalancheProjectsControlJson(payload.data)
  const masked = maskText(canonicalCodevalancheProjectsControlJson(redactSecretLikeStructure(payload.data, { policy: "provider" })))
  return encoded === masked ? event : { ...event, payload: { ...payload, data: JSON.parse(masked) } }
}

/** Called under the existing append lock and by full replay; never mutates the cursor. */
export function validateCodevalancheProjectsControlEvent(input: {
  event: CodevalancheAgentEvent
  previous: ProjectControlCursor | null
  operationSeen: (operationId: string) => boolean
}): { errors: string[]; record?: ProjectControlRecord } {
  const { event, previous } = input
  const errors: string[] = []
  if (!isCodevalancheProjectsControlEvent(event)) return { errors: ["mixed_native_project_domain"] }
  if (event.payloadV !== 1) errors.push(`unsupported_payload_version:${event.kind}:${event.payloadV}`)
  if (!event.ts) errors.push(`missing_ts:${event.seq}`)
  if (!previous && event.kind !== "project.created") errors.push("first_event_must_be_project_created")
  if (previous && event.kind === "project.created") errors.push("duplicate_project_created")
  const record = event.payload as ProjectControlRecord | null
  if (!record || typeof record !== "object") return { errors: [...errors, "project_control_invalid_payload"] }
  try {
    if (codevalancheProjectsControlStreamId(record.scope) !== event.runId) errors.push("project_control_scope_mismatch")
  } catch { errors.push("project_control_invalid_scope") }
  for (const field of ["revision", "expectedRevision", "controllerTerm", "expectedControllerTerm"] as const) {
    if (!Number.isSafeInteger(record[field]) || record[field] < 0) errors.push(`project_control_invalid_${field}`)
  }
  if (record.expectedRevision !== (previous?.revision ?? 0)) errors.push("project_control_stale_revision")
  if (record.revision !== record.expectedRevision + 1) errors.push("project_control_invalid_revision")
  if (record.expectedControllerTerm !== (previous?.controllerTerm ?? 0)) errors.push("project_control_stale_term")
  if (previous
    ? record.controllerTerm !== previous.controllerTerm && record.controllerTerm !== previous.controllerTerm + 1
    : record.controllerTerm !== 1) errors.push("project_control_invalid_term")
  if (!nonempty(record.operationId)) errors.push("project_control_invalid_operation")
  else if (input.operationSeen(record.operationId)) errors.push("project_control_duplicate_operation")
  if (typeof record.requestHash !== "string" || !/^[a-f0-9]{64}$/.test(record.requestHash)) errors.push("project_control_invalid_request_hash")
  try {
    if (!record.data || typeof record.data !== "object" || Array.isArray(record.data)) throw new CodevalancheProjectsError("project_control_data_not_json", "")
    canonicalCodevalancheProjectsControlJson(record.data)
  } catch { errors.push("project_control_data_not_json") }
  if (record.leaseGrant !== undefined) {
    errors.push(...validateCodevalancheRunLeaseGrantPayload(record.leaseGrant, event.seq))
    // The journal writer lease belongs to a process, not the logical project
    // controller. A restarted writer may preserve the current controller term;
    // an explicit controller change still follows the term/CAS rules above.
    if (record.leaseGrant?.reason !== "takeover" || !previous) {
      errors.push("project_control_invalid_lease_takeover")
    }
  }
  return { errors, ...(errors.length ? {} : { record }) }
}

function hash(value: string): string { return createHash("sha256").update(value).digest("hex") }
function nonempty(value: unknown): value is string { return typeof value === "string" && value.trim().length > 0 }
