import { isRecord } from "../isRecord.ts"
import { isApprovalId, isApprovalScope } from "../generated/contracts/agent-actions/index.ts"
import { readVercelConfirmation } from "../desktop/codevalancheDesktopVercelView.ts"
import type {
  CodevalancheAgentApprovalPayload,
  CodevalancheAgentEvent,
  CodevalancheAgentRunState,
  CodevalancheAgentToolCallProjection,
} from "./codevalancheAgentPlatformKernel.ts"
import { redactCodevalancheAgentStudioProjectionText } from "./codevalancheAgentStudioProjectionRedaction.ts"
import { readCodevalancheAgentStudioAllowAlways } from "./codevalancheAgentStudioAllowAlways.ts"
import { requestOccurrence } from "./codevalancheAgentHumanRequestOccurrence.ts"
import { isCodevalancheAgentPreviewStartApproval } from "./codevalancheAgentPreviewStartApproval.ts"
import type { CodevalancheAgentStudioPendingApproval, CodevalancheAgentStudioProjection } from "./codevalancheAgentStudioProjectionTypes.ts"
import {
  readCommandFromToolInput,
  readStringField,
  readFiniteProjectionNumber,
} from "./codevalancheAgentStudioTimelineEvents.ts"

type ApprovalPresentationState = Pick<CodevalancheAgentRunState, "pendingApprovalIds"> & {
  toolCalls: ReadonlyArray<Pick<CodevalancheAgentToolCallProjection, "toolCallId" | "providerId" | "capabilityId" | "status" | "input">>
}

/**
 * A native request the app restart closed (Sol, 1.1.17: the Allow once card was
 * gone after reopening, so the answer could not be given). The restart rejects
 * it for the dead agent, but the person never answered: while the interrupted
 * run is not yet carried on, its card stays, and an answer starts the new turn
 * that carries it (codevalancheDesktopUnwaitedApprovalResume.ts).
 */
export const CODEVALANCHE_AGENT_RESTART_CLOSED_APPROVAL_REASONS: ReadonlySet<string> = new Set([
  "external_agent_interrupted_by_runtime_restart",
  "Native request expired because its runtime restarted.",
])

export function findCodevalancheAgentStudioRestartClosedApproval(
  state: CodevalancheAgentRunState,
  events: readonly CodevalancheAgentEvent[],
): CodevalancheAgentStudioPendingApproval | null {
  if (state.status !== "interrupted" || state.recovery?.handoffRunId) return null
  const closed: string[] = []
  for (const event of events) {
    const payload = isRecord(event.payload) ? event.payload : null
    const approvalId = typeof payload?.approvalId === "string" ? payload.approvalId : ""
    if (!approvalId) continue
    if (event.kind === "approval.rejected" && payload?.nativeRequest && typeof payload.reason === "string"
      && CODEVALANCHE_AGENT_RESTART_CLOSED_APPROVAL_REASONS.has(payload.reason)) closed.push(approvalId)
    else if (event.kind === "approval.granted" || event.kind === "approval.batched" || event.kind === "approval.rejected") {
      const index = closed.indexOf(approvalId)
      if (index >= 0) closed.splice(index, 1)
    }
  }
  const card = closed.length ? findCodevalancheAgentStudioPendingApproval({ ...state, pendingApprovalIds: closed }, events) : null
  return card && { ...card, asksAgain: true }
}

// Enriched approval view for the trust surface: pairs the pending approval
// with the terminal command it would unblock so the user approves a concrete
// command, not an opaque scope. Derived purely from existing events.
export function findCodevalancheAgentStudioPendingApproval(
  state: ApprovalPresentationState,
  events: readonly CodevalancheAgentEvent[],
): CodevalancheAgentStudioPendingApproval | null {
  const pending = new Set(state.pendingApprovalIds)
  if (pending.size === 0) return null
  for (const event of [...events].reverse()) {
    const approval = presentPendingApproval(event, pending, state, events)
    if (approval) return approval
  }
  // An id on its own cannot identify the permission being requested.
  const id = state.pendingApprovalIds.find(id => typeof id === "string" && id.length > 0)
  return id ? unsupportedApproval(id) : null
}

function unsupportedApproval(id: string, event?: CodevalancheAgentEvent): CodevalancheAgentStudioPendingApproval {
  return {
    ...(event ? requestOccurrence(event) : {}),
    approvalId: redactCodevalancheAgentStudioProjectionText(id),
    scope: "unsupported", commandPreview: null, cwd: null, timeoutMs: null,
  }
}

/**
 * The approvals of the same turn that still wait beside the latest one (`findCodevalancheAgentStudioPendingApproval`),
 * oldest first: an agent may ask for several at once. Each is paired with what was asked up to its own request.
 */
export function findCodevalancheAgentStudioOlderPendingApprovals(
  state: ApprovalPresentationState,
  events: readonly CodevalancheAgentEvent[],
): CodevalancheAgentStudioPendingApproval[] {
  const pending = new Set(state.pendingApprovalIds)
  const waiting: CodevalancheAgentStudioPendingApproval[] = []
  if (pending.size < 2) return waiting
  for (let index = events.length - 1; index >= 0 && pending.size > 0; index -= 1) {
    const event = events[index]!
    if (event.kind !== "approval.requested") continue
    const approval = presentPendingApproval(event, pending, state, events.slice(0, index + 1))
    if (!approval) continue
    if (isRecord(event.payload) && typeof event.payload.approvalId === "string") pending.delete(event.payload.approvalId)
    waiting.unshift(approval)
  }
  const missing = [...pending].filter(id => typeof id === "string" && id.length > 0)
  // When there are no events the first missing id is already the primary card.
  return [...(waiting.length ? missing : missing.slice(1)).map(id => unsupportedApproval(id)), ...waiting.slice(0, -1)]
}

/** Every approval a projection waits on, oldest first. */
export function listCodevalancheAgentStudioPendingApprovals(
  projection: Partial<Pick<CodevalancheAgentStudioProjection, "pendingApproval" | "olderPendingApprovals">> | null | undefined,
): CodevalancheAgentStudioPendingApproval[] {
  return projection?.pendingApproval ? [...projection.olderPendingApprovals ?? [], projection.pendingApproval] : []
}

/** The card of one `approval.requested` event that is still pending, or null for any other event. */
function presentPendingApproval(
  event: CodevalancheAgentEvent,
  pending: ReadonlySet<string>,
  state: ApprovalPresentationState,
  events: readonly CodevalancheAgentEvent[],
): CodevalancheAgentStudioPendingApproval | null {
  if (event.kind !== "approval.requested") return null
  const payload = event.payload as Partial<CodevalancheAgentApprovalPayload> | null
  if (typeof payload?.approvalId !== "string" || !payload.approvalId || !pending.has(payload.approvalId)) return null
  const approvalId = payload.approvalId
  const unsupported = () => unsupportedApproval(approvalId, event)
  if (!isApprovalScope(payload.scope)) return unsupported()
  if (!isApprovalId(approvalId)) return unsupported()
  const native = payload.nativeRequest
  if (native != null && (typeof native !== "object" || Array.isArray(native)
    || (native.commandPreview != null && typeof native.commandPreview !== "string")
    || (native.cwd != null && typeof native.cwd !== "string"))) return unsupported()
  if (payload.scope === "plugin.execute") {
    if (
      payload.capabilityId !== "mcp.call" ||
      typeof payload.toolCallId !== "string" ||
      typeof payload.riskKey !== "string" ||
      !payload.riskKey.startsWith("mcp.call:v1:")
    ) return unsupported()
    const mcpCall = state.toolCalls.find((toolCall) => (
      toolCall.toolCallId === payload.toolCallId &&
      toolCall.capabilityId === "mcp.call" &&
      toolCall.providerId === payload.providerId &&
      toolCall.status === "requested"
    ))
    const mcpInput = mcpCall?.input
    if (!isRecord(mcpInput) || typeof mcpInput.serverId !== "string" || typeof mcpInput.toolName !== "string") return unsupported()
    return {
      ...requestOccurrence(event),
      approvalId: redactCodevalancheAgentStudioProjectionText(approvalId),
      scope: "plugin.execute",
      commandPreview: null,
      cwd: null,
      timeoutMs: null,
      capabilityId: "mcp.call",
      riskKey: redactCodevalancheAgentStudioProjectionText(payload.riskKey),
      mcpServerId: redactCodevalancheAgentStudioProjectionText(mcpInput.serverId),
      mcpToolName: redactCodevalancheAgentStudioProjectionText(mcpInput.toolName),
    }
  }
  const terminalInput = payload.scope === "terminal.exec"
    ? findLatestPendingTerminalToolInput(state, events)
    : null
  const nativeRequest = payload.nativeRequest
  const computerUse = readCodevalancheAgentStudioComputerUseApproval(nativeRequest)
  const allowAlways = readCodevalancheAgentStudioAllowAlways(nativeRequest)
  return {
    ...requestOccurrence(event),
    approvalId: redactCodevalancheAgentStudioProjectionText(approvalId),
    scope: payload.scope,
    commandPreview: nativeRequest?.commandPreview || terminalInput?.command
      ? redactCodevalancheAgentStudioProjectionText(nativeRequest?.commandPreview || terminalInput?.command || "")
      : null,
    cwd: nativeRequest?.cwd || terminalInput?.cwd
      ? redactCodevalancheAgentStudioProjectionText(nativeRequest?.cwd || terminalInput?.cwd || "")
      : null,
    timeoutMs: terminalInput?.timeoutMs ?? null,
    ...(nativeRequest?.method === "vercel.publish" && readVercelConfirmation(nativeRequest.vercel) ? {vercel:readVercelConfirmation(nativeRequest.vercel)!} : {}),
    ...(computerUse ? { computerUse } : {}),
    ...(allowAlways ? { allowAlways } : {}),
    ...(nativeRequest?.denyReason === true ? { denyReason: true as const } : {}),
    ...(nativeRequest?.masked === true ? { maskedText: true as const } : {}),
    ...(isCodevalancheAgentPreviewStartApproval(nativeRequest) ? { previewStart: true as const } : {}),
  }
}

/**
 * The Computer Use app question carried by a native approval, validated
 * rather than trusted: only the known method, a bounded app name and one of
 * the three askable tiers make it through.
 */
function readCodevalancheAgentStudioComputerUseApproval(
  nativeRequest: CodevalancheAgentApprovalPayload["nativeRequest"] | undefined,
): NonNullable<CodevalancheAgentStudioPendingApproval["computerUse"]> | null {
  const computerUse = nativeRequest?.method === "computer_use.app_access" ? nativeRequest.computerUse : undefined
  if (!computerUse || typeof computerUse.application !== "string") return null
  const controlTier = computerUse.controlTier
  if (controlTier !== "full" && controlTier !== "view_only" && controlTier !== "click_only") return null
  const application = redactCodevalancheAgentStudioProjectionText(computerUse.application.trim().slice(0, 120))
  if (!application) return null
  return { application, controlTier }
}

function findLatestPendingTerminalToolInput(
  state: ApprovalPresentationState,
  events: readonly CodevalancheAgentEvent[],
): { command: string; cwd: string | null; timeoutMs: number | null } | null {
  const startedToolCallIds = new Set(
    state.toolCalls
      .filter((toolCall) => toolCall.status !== "requested")
      .map((toolCall) => toolCall.toolCallId),
  )
  for (const event of [...events].reverse()) {
    if (event.kind !== "tool.requested") continue
    const payload = event.payload as Record<string, unknown> | null
    if (readStringField(payload, "capabilityId") !== "terminal.exec") continue
    const toolCallId = readStringField(payload, "toolCallId")
    if (toolCallId && startedToolCallIds.has(toolCallId)) continue
    const input = payload?.input as Record<string, unknown> | null | undefined
    const command = readCommandFromToolInput(input)
    if (!command) continue
    return {
      command,
      cwd: typeof input?.cwd === "string" && input.cwd.trim() ? input.cwd.trim() : null,
      timeoutMs: readFiniteProjectionNumber(input?.timeoutMs),
    }
  }
  return null
}
