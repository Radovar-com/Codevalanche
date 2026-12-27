import { isRecord } from "../../../../lib/isRecord.ts"
import type { CodevalancheAccountSubject } from "../../../../lib/codevalanche/session/sessionTypes.ts"

const name = (value: unknown) => typeof value === "string" && value.trim() ? value : undefined

/** Who the window starts for; an answer without both names is no identity. */
export function readBootstrapSubject(value: Record<string, unknown>): CodevalancheAccountSubject | null {
  if (!isRecord(value.session)) return null
  const tenantId = name(value.session.tenantId), userId = name(value.session.userId)
  return tenantId && userId ? { tenantId, userId } : null
}

/** The project and conversation saved when the app closed. A damaged part is not a selection. */
export function readBootstrapSavedSelection(value: Record<string, unknown>) {
  const session = value.configured === true && isRecord(value.plan) && isRecord(value.plan.session) ? value.plan.session : {}
  return {
    workspaceId: isRecord(session.project) ? name(session.project.workspaceId) : undefined,
    conversationId: name(session.conversationId),
  }
}
