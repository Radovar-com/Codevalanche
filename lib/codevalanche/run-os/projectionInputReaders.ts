import type {
  CodevalancheRunActor,
  CodevalancheRunEventPayload,
} from "./contracts.ts"

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function readString(record: Record<string, unknown>, field: string): string | null {
  const value = record[field]
  return typeof value === "string" && value.trim() ? value.trim() : null
}

export function readStringish(record: Record<string, unknown>, field: string): string | null {
  const value = record[field]
  if (typeof value === "string" && value.trim()) return value.trim()
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  return null
}

export function readStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0) : []
}

export function readFiniteNumber(value: unknown, fallback: number): number
export function readFiniteNumber(value: unknown, fallback: null): number | null
export function readFiniteNumber(value: unknown, fallback: number | null): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

export function readBudgetMetric(
  value: unknown,
): Extract<CodevalancheRunEventPayload, { kind: "budget.updated" }>["metric"] {
  if (
    value === "tokens" ||
    value === "cost_usd" ||
    value === "duration_ms" ||
    value === "tool_calls" ||
    value === "output_chars"
  ) return value
  return "tokens"
}

export function readBudgetSeverity(
  value: unknown,
): Extract<CodevalancheRunEventPayload, { kind: "budget.updated" }>["severity"] {
  if (value === "warning" || value === "blocked") return value
  return "info"
}

export function readPermissionSnapshot(value: unknown): Array<{ scope: string; grant: string; boundary: string }> {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    const record = asRecord(item)
    const scope = readString(record, "scope")
    const grant = readString(record, "grant")
    const boundary = readString(record, "boundary")
    return scope && grant && boundary ? [{ scope, grant, boundary }] : []
  })
}

export function readCancelPolicy(value: unknown): Extract<CodevalancheRunEventPayload, { kind: "tool.requested" }>["cancelPolicy"] {
  if (value === "reversible" || value === "non_cancelable_after_start") return value
  return "boundary_only"
}

export function readGrant(value: unknown, kind: string): Extract<CodevalancheRunEventPayload, { kind: `approval.${string}` }>["grant"] {
  if (value === "ask" || value === "auto" || value === "batch" || value === "deny") return value
  if (kind === "approval.rejected") return "deny"
  if (kind === "approval.batched") return "batch"
  return kind === "approval.requested" ? "ask" : "auto"
}

export function readBoundary(value: unknown): Extract<CodevalancheRunEventPayload, { kind: `approval.${string}` }>["boundary"] {
  if (value === "workspace" || value === "provider" || value === "global") return value
  return "run"
}

export function mapAgentEvidenceKindToCodevalancheRunEvidenceType(
  value: string | null,
): Extract<CodevalancheRunEventPayload, { kind: "evidence.added" }>["evidenceType"] {
  if (value === "diff") return "source"
  if (value === "stream_json") return "log"
  if (value === "summary") return "summary"
  if (value === "artifact") return "other"
  return "other"
}

export function readExternalDiffDecision(
  value: unknown,
): Extract<CodevalancheRunEventPayload, { kind: "diff_review.decided" }>["decision"] {
  if (value === "approve") return "approved"
  if (value === "reject") return "rejected"
  if (value === "cancel") return "discarded"
  if (value === "approved" || value === "rejected" || value === "applied" || value === "discarded") return value
  return "discarded"
}

export function readExternalDiffResult(
  value: unknown,
): Extract<CodevalancheRunEventPayload, { kind: "diff_review.decided" }>["result"] {
  if (value === "applied" || value === "rejected" || value === "failed" || value === "no_change") return value
  if (value === "cancelled" || value === "blocked") return "failed"
  return "failed"
}

export function readActorKind(value: unknown, fallback: CodevalancheRunActor["kind"]): CodevalancheRunActor["kind"] {
  if (
    value === "local_user" ||
    value === "assistant" ||
    value === "system" ||
    value === "service_account" ||
    value === "external_agent" ||
    value === "automation" ||
    value === "subagent"
  ) {
    return value
  }
  return fallback
}
