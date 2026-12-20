export type AuditEventName =
  | "auth.fail"
  | "auth.denied"
  | "permission.denied"
  | "rate_limit.hit"
  | "agent.run_start"
  | "agent.run_end"
  | "agent.mode_resolved"
  | "intent.signal_divergence"
  | "agent.intent_classified"
  | "agent.pattern_selection_resolved"
  | "agent.change_scope_resolved"
  | "agent.context_built"
  | "agent.write_preflight_completed"
  | "agent.preview_requirement_resolved"
  | "agent.tool_invoked"
  | "agent.finalized"
  | "agent.run"
  | "tool.invoke"
  | "workspace.export"
  | "workspace.file_write"
  | "workspace.file_delete"
  | "workspace.preview_start"
  | "workspace.preview_stop"
  | "run.permission.changed"

export interface AuditEvent {
  name: AuditEventName
  actor: AuditEventActor
  target?: { type: string; id: string }
  timestamp: string
  requestId: string | null
  outcome: "success" | "warning" | "failure" | "blocked"
  metadata?: Record<string, unknown>
}

export type AuditEventActor =
  | { type?: "user"; tenantId: string; userId: string; roles: string[] }
  | {
      type: "system"
      sourceLabel: string
      justification: string
      tenantId: null
      userId: null
      roles: []
    }

export type AuditLogFields = {
  auditEventName: AuditEventName
  actorType?: "user" | "system"
  actorTenantId: string | null
  actorUserId: string | null
  actorRoles: string[]
  eventTimestamp: string
  outcome: AuditEvent["outcome"]
  requestId: string | null
  targetType?: string
  targetId?: string
  metadata?: Record<string, unknown>
}

/**
 * Audit sink contract: a side-effect destination that receives `AuditEvent`s
 * for high-blast-radius actions. Implementations are intentionally minimal;
 * higher-level orchestration lives in `emitAuditEvent`.
 *
 * SECURITY NOTE: implementations MUST NOT log secrets, raw tokens, or
 * signatures. `emitAuditEvent` strips known-sensitive metadata keys before
 * dispatch, but sinks should still treat the payload as transport over
 * potentially untrusted network paths.
 */
export interface AuditSink {
  readonly name: string
  emit(event: AuditEvent): Promise<void>
}
