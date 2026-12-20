import { getEnvironment } from '../config/environment.ts'
import { CodevalancheObservabilityError } from "./observabilityErrors.ts"
import { REQUEST_ID_HEADER, normalizeRequestId } from "./requestId.ts"
import { createLogger } from "./logger.ts"
import { redactAuditMetadata } from "./auditRedaction.ts"
import {
  getActiveCodevalancheWorkspaceTenantContext,
  type CodevalancheWorkspaceTenantContext,
} from "../codevalanche/workspace/workspaceTenantContext.ts"
import {
  normalizeCodevalancheAuthRoles,
  normalizeCodevalancheAuthSegment,
} from "../codevalanche/workspace/workspaceEnterpriseAuth.ts"

import type { AuditEvent, AuditLogFields, AuditSink } from "./auditContract.ts"
export type { AuditEventName, AuditEvent, AuditEventActor, AuditLogFields } from "./auditContract.ts"

import {
  LocalChainAuditSink,
  WebhookAuditSink,
} from "./auditSinks.ts"

const auditLogger = createLogger("audit")
let registeredSinks: AuditSink[] | null = null

assertDurableAuditSinkForProduction()

function assertDurableAuditSinkForProduction(
  env: NodeJS.ProcessEnv = getEnvironment(),
): void {
  if (env.NODE_ENV !== "production") {
    return
  }
  if (isProductionBuildPhase(env)) {
    return
  }
  if (hasDurableAuditSinkConfigured(env)) {
    return
  }
  throw new CodevalancheObservabilityError("audit_durable_sink_required", "Codevalanche audit requires a durable sink in production")
}

export function emitAuditEvent(event: AuditEvent): void {
  const safeEvent: AuditEvent = {
    ...event,
    metadata: redactAuditMetadata(event.metadata),
  }
  auditLogger.info(buildAuditLogFields(safeEvent), "Audit event emitted.")

  const sinks = resolveAuditSinks()
  if (sinks.length === 0) return
  // Fire-and-forget dispatch: do not let a sink failure block the originating
  // action. Each sink handles its own timeout / retry behavior.
  for (const sink of sinks) {
    Promise.resolve()
      .then(() => sink.emit(safeEvent))
      .catch((error) => {
        auditLogger.warn(
          {
            sink: sink.name,
            auditEventName: safeEvent.name,
            err: error instanceof Error ? error.message : String(error),
          },
          "Audit sink emit failed.",
        )
      })
  }
}

/**
 * Allow tests / startup code to override the active sink list. Passing `null`
 * resets to environment-resolved defaults on the next `emitAuditEvent` call.
 */
export function setAuditSinksForTesting(sinks: AuditSink[] | null): void {
  registeredSinks = sinks
}

function resolveAuditSinks(): AuditSink[] {
  if (registeredSinks !== null) return registeredSinks
  const sinks: AuditSink[] = []
  const siemUrl = getEnvironment().CODEVALANCHE_AUDIT_SIEM_URL?.trim()
  if (siemUrl) {
    sinks.push(
      new WebhookAuditSink({
        url: siemUrl,
        token: getEnvironment().CODEVALANCHE_AUDIT_SIEM_TOKEN ?? null,
      }),
    )
  }
  if (getEnvironment().CODEVALANCHE_AUDIT_LOCAL_CHAIN === "1") {
    const rootDir = getEnvironment().CODEVALANCHE_AUDIT_LOCAL_CHAIN_ROOT?.trim()
      || getEnvironment().CODEVALANCHE_WORKSPACE_ROOT?.trim()
    if (rootDir) {
      sinks.push(new LocalChainAuditSink({ rootDir }))
    }
  }
  registeredSinks = sinks
  return sinks
}

export function buildAuditLogFields(event: AuditEvent): AuditLogFields {
  return {
    auditEventName: event.name,
    actorType: event.actor.type || "user",
    actorTenantId: event.actor.tenantId,
    actorUserId: event.actor.userId,
    actorRoles: event.actor.roles,
    eventTimestamp: event.timestamp,
    outcome: event.outcome,
    requestId: event.requestId,
    targetType: event.target?.type,
    targetId: event.target?.id,
    metadata: event.metadata,
  }
}

export function resolveCurrentAuditActor(): AuditEvent["actor"] {
  const tenantContext = getActiveCodevalancheWorkspaceTenantContext()
  return resolveAuditActorFromTenantContext(tenantContext)
}

export function resolveCurrentAuditRequestId() {
  return getActiveCodevalancheWorkspaceTenantContext()?.requestId || "unknown"
}

export function resolveAuditActorFromTenantContext(
  tenantContext: CodevalancheWorkspaceTenantContext | null | undefined,
): AuditEvent["actor"] {
  return {
    tenantId: tenantContext?.tenantId || "unknown",
    userId: tenantContext?.userId || "unknown",
    roles: tenantContext?.roles || [],
  }
}

export function resolveAuditActorFromRequest(request: Request): AuditEvent["actor"] {
  return {
    tenantId: normalizeCodevalancheAuthSegment(request.headers.get("x-codevalanche-tenant-id")) || "unknown",
    userId: normalizeCodevalancheAuthSegment(request.headers.get("x-codevalanche-user-id")) || "unknown",
    roles: normalizeCodevalancheAuthRoles(request.headers.get("x-codevalanche-roles")),
  }
}

export function resolveAuditRequestIdFromRequest(request: Request) {
  return normalizeRequestId(request.headers.get(REQUEST_ID_HEADER)) || "unknown"
}

function hasDurableAuditSinkConfigured(
  env: NodeJS.ProcessEnv = getEnvironment(),
): boolean {
  if ((env.CODEVALANCHE_AUDIT_SIEM_URL || "").trim()) {
    return true
  }
  if (env.CODEVALANCHE_AUDIT_LOCAL_CHAIN === "1") {
    return Boolean((env.CODEVALANCHE_AUDIT_LOCAL_CHAIN_ROOT || env.CODEVALANCHE_WORKSPACE_ROOT || "").trim())
  }
  return false
}

function isProductionBuildPhase(env: NodeJS.ProcessEnv): boolean {
  return env.NEXT_PHASE === "phase-production-build"
}
