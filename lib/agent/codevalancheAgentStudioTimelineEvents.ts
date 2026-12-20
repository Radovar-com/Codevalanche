import { readCodevalancheChatRecovery } from "./codevalancheChatRecovery.ts"
import { agentMessageRunEventLabels } from "../generated/contracts/agent-message/index.ts"
// Per-event timeline presentation. The chat owner calls it while it folds, so it
// must not import the owner; the full-journal builder lives in codevalancheAgentStudioTimeline.ts.
import { formatCodevalancheBytes as formatSharedBytes } from "../localization/codevalancheDisplayFormat.ts"
import type { CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"
import { describeCodevalancheAgentFailure } from "./codevalancheAgentErrorPresentation.ts"
import {
  parseCodevalancheRecoveryReport,
  summarizeCodevalancheRecoveryReport,
} from "../codevalanche/workspace/recoveryReport.ts"
import { redactCodevalancheAgentStudioProjectionText } from "./codevalancheAgentStudioProjectionRedaction.ts"
import { readClaimWaiverDetail } from "./codevalancheAgentStudioProofWaiver.ts"
import type {
  CodevalancheAgentStudioTimelineTone,
} from "./codevalancheAgentStudioProjectionTypes.ts"
import { readEngineDetail } from "./codevalancheAgentStudioEngineProjection.ts"
import {
  isCodevalancheAgentHarnessSemanticEventSchema,
  parseCodevalancheAgentStudioJsonRecord,
} from "./codevalancheAgentStudioProofCard.ts"

export function presentCodevalancheAgentStudioTimelineEvents(event: CodevalancheAgentEvent, toolInputs: Map<string, unknown>, decoded?: { value: unknown }): Array<{
  label: string
  detail: string | null
  tone: CodevalancheAgentStudioTimelineTone
}> {
  const payload = event.payload as Record<string, unknown> | null
  if (event.kind === "run.started") {
    const items = [{ label: "Run started", detail: readWorkspaceDetail(payload), tone: "info" as const }]
    const engineDetail = readEngineDetail(payload)
    if (engineDetail) {
      items.push({ label: "Engine selected", detail: engineDetail, tone: "info" })
    }
    return items
  }
  return [presentCodevalancheAgentStudioTimelineEvent(event, toolInputs, decoded)]
}

function presentCodevalancheAgentStudioTimelineEvent(event: CodevalancheAgentEvent, toolInputs: Map<string, unknown>, decoded?: { value: unknown }): {
  label: string
  detail: string | null
  tone: CodevalancheAgentStudioTimelineTone
} {
  const payload = event.payload as Record<string, unknown> | null
  if (event.kind === "run.started") return { label: "Run started", detail: readWorkspaceDetail(payload), tone: "info" }
  if (Object.hasOwn(agentMessageRunEventLabels, event.kind)) {
    const line = agentMessageRunEventLabels[event.kind as keyof typeof agentMessageRunEventLabels]
    const detail = line.detail === "error" ? readErrorDetail(payload)
      : line.detail === "reason" ? readReasonDetail(payload) : null
    return { label: line.title, detail, tone: line.tone }
  }
  if (event.kind === "approval.requested") return { label: "Approval requested", detail: readScopeDetail(payload), tone: "waiting" }
  if (event.kind === "approval.granted" || event.kind === "approval.batched") return { label: "Approval granted", detail: readScopeDetail(payload), tone: "info" }
  if (event.kind === "approval.rejected") return { label: "Approval rejected", detail: readScopeDetail(payload), tone: "warning" }
  if (event.kind === "claim.waived") return { label: "Claim waived", detail: readClaimWaiverDetail(payload), tone: "warning" }
  const verification = readVerificationTimelineDetail(payload, toolInputs)
  if (verification) {
    if (event.kind === "tool.requested") return { label: "Verification queued", detail: verification, tone: "waiting" }
    if (event.kind === "tool.started") return { label: "Verification started", detail: verification, tone: "running" }
    if (event.kind === "tool.exited") return { label: "Verification exited", detail: readExitDetail(payload) || verification, tone: readVerificationExitTone(payload) }
    if (event.kind === "tool.resolved") return { label: "Verification passed", detail: verification, tone: "success" }
    if (event.kind === "tool.failed") return { label: "Verification failed", detail: readErrorDetail(payload) || verification, tone: "error" }
  }
  if (event.kind === "tool.requested") return { label: "Action queued", detail: readToolDetail(payload), tone: "waiting" }
  if (event.kind === "tool.started") return { label: "Action started", detail: readToolDetail(payload), tone: "running" }
  if (event.kind === "tool.stdout") return { label: "Output received", detail: readChunkDetail(payload), tone: "running" }
  if (event.kind === "tool.stderr") return { label: "Warning received", detail: readChunkDetail(payload), tone: "warning" }
  if (event.kind === "tool.exited") return { label: "Action finished", detail: readExitDetail(payload), tone: "info" }
  if (event.kind === "tool.resolved") return { label: "Action completed", detail: readToolDetail(payload), tone: "info" }
  if (
    event.kind === "tool.failed"
    && (payload?.error as { code?: unknown } | undefined)?.code === "external_agent_interrupted_by_runtime_restart"
  ) return { label: "Action outcome needs verification", detail: readErrorDetail(payload), tone: "warning" }
  if (event.kind === "tool.failed") return { label: "Action failed", detail: readErrorDetail(payload), tone: "error" }
  const recovery = readCodevalancheChatRecovery(event)
  if (recovery) {
    const { decision } = recovery
    return { label: `Recovery: ${decision}`, detail: null, tone: decision === "verify" ? "warning" : "info" }
  }
  if (event.kind === "authority.denied") {
    return { label: "Blocked: missing authority", detail: readAuthorityDeniedDetail(payload), tone: "error" }
  }
  if (event.kind === "evidence.added") {
    const codex = presentCodevalancheAgentStudioCodexEvidenceTimelineEvent(payload, decoded)
    if (codex) return codex
    return { label: "Evidence captured", detail: readEvidenceDetail(payload), tone: "info" }
  }
  if (event.kind === "plan.proposed") return { label: "Plan proposed", detail: readStringField(payload, "summary"), tone: "info" }
  if (event.kind === "external_diff.decision_requested") return { label: "Change review requested", detail: readDiffDecisionDetail(payload), tone: "waiting" }
  if (event.kind === "external_diff.decided") return { label: "Change review recorded", detail: readDiffDecisionDetail(payload), tone: readDiffDecisionTone(payload) }
  if (event.kind === "run.checkpointed") return { label: "Run checkpointed", detail: null, tone: "info" }
  return { label: event.kind, detail: null, tone: "info" }
}

function readWorkspaceDetail(payload: Record<string, unknown> | null): string | null {
  const workspace = payload?.workspace as { id?: unknown } | undefined
  return typeof workspace?.id === "string" ? `workspace:${workspace.id}` : null
}

function readReasonDetail(payload: Record<string, unknown> | null): string | null {
  return readStringField(payload, "reason")
}

function readScopeDetail(payload: Record<string, unknown> | null): string | null {
  const scope = readStringField(payload, "scope")
  const approvalId = readStringField(payload, "approvalId")
  const reason = readStringField(payload, "reason")
  const detail = scope && approvalId ? `${scope} (${approvalId})` : scope || approvalId
  if (reason && detail) return `${detail} - ${reason}`
  return detail || reason
}


function readVerificationTimelineDetail(
  payload: Record<string, unknown> | null,
  toolInputs: Map<string, unknown>,
): string | null {
  if (readStringField(payload, "capabilityId") !== "terminal.exec") return null
  const input = readToolInput(payload, toolInputs)
  if (!isCodevalancheAgentStudioVerificationToolInput(input)) return null
  const command = readCommandFromToolInput(input)
  return command || readToolDetail(payload)
}

function readToolInput(payload: Record<string, unknown> | null, toolInputs: Map<string, unknown>): unknown {
  if (payload && Object.prototype.hasOwnProperty.call(payload, "input")) return payload.input
  const toolCallId = readStringField(payload, "toolCallId")
  return toolCallId ? toolInputs.get(toolCallId) : undefined
}

function isCodevalancheAgentStudioVerificationToolInput(input: unknown): boolean {
  const record = input as Record<string, unknown> | null
  if (!record || typeof record !== "object") return false
  if (record.externalDiffVerification && typeof record.externalDiffVerification === "object") return true
  const command = readCommandFromToolInput(record).toLowerCase()
  return /\b(test|build|check|verify|preview|typecheck|lint)\b/.test(command)
}

export function readCommandFromToolInput(input: unknown): string {
  const command = (input as { command?: unknown } | null)?.command
  return typeof command === "string" ? command.trim() : ""
}

function readVerificationExitTone(payload: Record<string, unknown> | null): CodevalancheAgentStudioTimelineTone {
  return typeof payload?.exitCode === "number" && payload.exitCode !== 0 ? "error" : "success"
}

function readToolDetail(payload: Record<string, unknown> | null): string | null {
  const capabilityId = readStringField(payload, "capabilityId")
  const providerId = readStringField(payload, "providerId")
  const toolCallId = readStringField(payload, "toolCallId")
  return [capabilityId, providerId, toolCallId].filter(Boolean).join(" | ") || null
}

function readChunkDetail(payload: Record<string, unknown> | null): string | null {
  return truncateTimelineDetail(readStringField(payload, "chunk"))
}

function readExitDetail(payload: Record<string, unknown> | null): string | null {
  return typeof payload?.exitCode === "number" ? `exit ${payload.exitCode}` : null
}

function readErrorDetail(payload: Record<string, unknown> | null): string | null {
  const error = payload?.error as { message?: unknown; code?: unknown } | undefined
  const message = typeof error?.message === "string" ? error.message : readStringField(payload, "error")
  const code = typeof error?.code === "string" ? error.code : null
  return describeCodevalancheAgentFailure(code, message)
}

function readEvidenceDetail(payload: Record<string, unknown> | null): string | null {
  const recoveryReport = parseCodevalancheRecoveryReport(payload?.recoveryReport)
  if (recoveryReport) {
    return truncateTimelineDetail(`recovery ${summarizeCodevalancheRecoveryReport(recoveryReport)}`)
  }
  const kind = readStringField(payload, "kind")
  const line = readStringField(payload, "line")
  const content = readStringField(payload, "content")
  return truncateTimelineDetail([kind, line || content].filter(Boolean).join(" | "))
}

function readAuthorityDeniedDetail(payload: Record<string, unknown> | null): string | null {
  const reason = readStringField(payload, "reason")
  const capabilityId = readStringField(payload, "capabilityId")
  const providerId = readStringField(payload, "providerId")
  const toolCallId = readStringField(payload, "toolCallId")
  return [reason, capabilityId, providerId, toolCallId].filter(Boolean).join(" | ") || null
}

function presentCodevalancheAgentStudioCodexEvidenceTimelineEvent(
  payload: Record<string, unknown> | null,
  decoded?: { value: unknown },
): {
  label: string
  detail: string | null
  tone: CodevalancheAgentStudioTimelineTone
} | null {
  const content = readStringField(payload, "content")
  const value = decoded?.value
  const parsed = decoded ? value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null : parseCodevalancheAgentStudioJsonRecord(content)
  if (!parsed) {
    const line = readStringField(payload, "line")
    if (line?.startsWith("Codex ")) {
      return {
        label: "Codex",
        detail: truncateTimelineDetail(line),
        tone: "info",
      }
    }
    return null
  }
  // Item 1b: a completed turn whose echo never named its files records them as
  // unconfirmed -- the same file summary, read as a warning, never a failure.
  // Like every label in this projection timeline it is English on purpose: the
  // timeline is diagnostic (the Studio's visible steps come from
  // codevalancheAgentRunSteps.ts, which reads only stream_json evidence). The
  // person reads the localized `studio.runStatus.attachmentsNotConfirmed` line.
  const unconfirmed = parsed.format === "codevalanche.native_attachments.unconfirmed.v1"
  if (
    unconfirmed
    || parsed.format === "codevalanche.native_attachments.delivered.v1"
    || parsed.format === "creator.native_attachments.delivered.v1"
  ) {
    const count = readFiniteProjectionNumber(parsed.count)
    const totalBytes = readFiniteProjectionNumber(parsed.totalBytes)
    const files = Array.isArray(parsed.files) ? parsed.files : []
    const fileLabels = files
      .map((file) => {
        const record = file && typeof file === "object" ? file as Record<string, unknown> : null
        const fileName = typeof record?.fileName === "string" ? record.fileName : ""
        const mimeType = typeof record?.mimeType === "string" ? record.mimeType : ""
        return fileName ? `${fileName}${mimeType ? ` (${mimeType})` : ""}` : null
      })
      .filter((label): label is string => Boolean(label))
    return {
      label: unconfirmed ? "Attachments not confirmed by the harness" : "Attachments delivered",
      detail: truncateTimelineDetail(redactCodevalancheAgentStudioProjectionText([
        count !== null ? `${count} attachment(s)` : null,
        totalBytes !== null ? formatProjectionByteSize(totalBytes) : null,
        fileLabels.length > 0 ? fileLabels.join(", ") : null,
      ].filter(Boolean).join(" | "))),
      tone: unconfirmed ? "warning" : "info",
    }
  }
  if (!isCodevalancheAgentHarnessSemanticEventSchema(parsed.schema)) return null
  const eventType = typeof parsed.eventType === "string" ? parsed.eventType : "unknown"
  const presentation = parsed.presentation && typeof parsed.presentation === "object"
    ? parsed.presentation as Record<string, unknown>
    : null
  const raw = parsed.raw && typeof parsed.raw === "object" && !Array.isArray(parsed.raw)
    ? parsed.raw as Record<string, unknown>
    : null
  const rawItem = raw?.item && typeof raw.item === "object" && !Array.isArray(raw.item)
    ? raw.item as Record<string, unknown>
    : null
  const itemType = typeof rawItem?.type === "string" ? rawItem.type : ""
  const status = typeof rawItem?.status === "string" ? rawItem.status : eventType
  const summary = typeof presentation?.label === "string"
    ? presentation.label
    : `Native harness event: ${eventType}`
  return {
    label: presentation?.kind === "generic"
      ? "Native harness event"
      : labelCodevalancheAgentStudioCodexTimelineEvent(itemType || eventType),
    detail: truncateTimelineDetail(summary),
    tone: toneCodevalancheAgentStudioCodexTimelineEvent(status, itemType || eventType),
  }
}

function labelCodevalancheAgentStudioCodexTimelineEvent(type: string): string {
  if (type === "todo_list") return "Codex plan"
  if (type === "reasoning") return "Codex reasoning"
  if (type === "command_execution") return "Codex command"
  if (type === "file_change") return "Codex file change"
  if (type === "mcp_tool_call") return "Codex MCP tool"
  if (type === "web_search") return "Codex web search"
  if (type === "agent_message") return "Codex message"
  if (type === "error" || type === "turn.failed") return "Codex error"
  if (type === "turn.completed") return "Codex usage"
  if (type === "thread.started") return "Codex thread"
  if (type === "turn.started") return "Codex turn"
  return type === "imageGeneration" ? "Codex image" : type === "imageView" ? "Codex image view" : "Codex event" // #200
}

function toneCodevalancheAgentStudioCodexTimelineEvent(
  status: string,
  type: string,
): CodevalancheAgentStudioTimelineTone {
  if (status === "failed" || status === "error" || type === "error" || type === "turn.failed") return "error"
  if (status === "completed" || type === "turn.completed") return "success"
  if (status === "started" || status === "updated") return "running"
  return "info"
}

function formatProjectionByteSize(bytes: number): string {
  // File sizes are decimal everywhere (owner decision, 3 Oct 2026), as on the attachment chips.
  return formatSharedBytes(bytes, { base: 1000 })
}

function readDiffDecisionDetail(payload: Record<string, unknown> | null): string | null {
  const decision = readStringField(payload, "decision")
  const result = readStringField(payload, "result")
  const changedPaths = Array.isArray(payload?.changedPaths) ? `${payload.changedPaths.length} path(s)` : null
  return [decision, result, changedPaths].filter(Boolean).join(" | ") || null
}

function readDiffDecisionTone(payload: Record<string, unknown> | null): CodevalancheAgentStudioTimelineTone {
  const result = readStringField(payload, "result")
  if (result === "applied") return "success"
  if (result === "failed" || result === "blocked") return "error"
  return "warning"
}

export function readStringField(payload: Record<string, unknown> | null, field: string): string | null {
  const value = payload?.[field]
  return typeof value === "string" && value.trim() ? value.trim() : null
}

function truncateTimelineDetail(value: string | null): string | null {
  if (!value) return null
  return value.length > 140 ? `${value.slice(0, 137)}...` : value
}

export function readFiniteProjectionNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}
