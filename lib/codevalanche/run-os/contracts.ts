export const CODEVALANCHE_RUN_PAYLOAD_VERSION = 1
declare const codevalancheRunIdBrand: unique symbol

export type CodevalancheRunId = string & { readonly [codevalancheRunIdBrand]: "CodevalancheRunId" }

export type CodevalancheRunKind =
  | "main" | "browser_preview" | "local_model" | "external_agent"
  | "verification" | "automation" | "compaction" | "subagent" | "sidecar"

export type CodevalancheRunActor = {
  id: string
  kind: "local_user" | "assistant" | "system" | "service_account" | "external_agent" | "automation" | "subagent"
}

export type CodevalancheRunPermissionMode = "ask" | "edit" | "plan" | "full" | "unknown"

export type CodevalancheRunContext = {
  workspaceId: string
  conversationId: string
  actor: CodevalancheRunActor
  permissionMode: CodevalancheRunPermissionMode
  modelId: string | null
  parentRunId: CodevalancheRunId | null
}

export type CodevalancheRunRedaction = {
  level: "none" | "metadata_only" | "content_redacted"
  fields: string[]
  reason: string | null
}

type CodevalancheRunLifecyclePayload =
  | {
      kind: "run.started"
      summary: string | null
      permissionSnapshot?: Array<{
        scope: string
        grant: string
        boundary: string
      }>
    }
  | {
      kind: "run.finished"
      summary: string | null
    }
  | {
      kind: "run.cancel.requested"
      reason: string | null
    }
  | {
      kind: "run.cancelled"
      reason: string | null
    }

type CodevalancheRunChatPayload = {
  kind: "chat.message"
  messageId: string
  role: "system" | "user" | "assistant"
  title: string
  body: string
  status: "pending" | "streaming" | "completed" | "failed"
  relatedId: string | null
  changedPaths: string[]
}

type CodevalancheRunToolPayload =
  | {
      kind: "tool.requested"
      toolCallId: string
      capabilityId: string
      providerId: string
      input: unknown
      cancelPolicy: "reversible" | "boundary_only" | "non_cancelable_after_start"
    }
  | {
      kind: "tool.started"
      toolCallId: string
      capabilityId: string
      providerId: string
      startedAt: string | null
    }
  | {
      kind: "tool.output"
      toolCallId: string
      capabilityId: string
      providerId: string
      channel: "stdout" | "stderr" | "summary"
      chunk: string
    }
  | {
      kind: "tool.completed"
      toolCallId: string
      capabilityId: string
      providerId: string
      output: unknown
      exitCode: number | null
    }
  | {
      kind: "tool.failed"
      toolCallId: string
      capabilityId: string
      providerId: string
      error: CodevalancheRunErrorDetail
    }

type CodevalancheRunApprovalPayload = {
  kind: "approval.requested" | "approval.granted" | "approval.rejected" | "approval.batched"
  approvalId: string
  scope: string
  grant: "ask" | "auto" | "batch" | "deny"
  boundary: "run" | "workspace" | "provider" | "global"
  reason: string | null
}

type CodevalancheRunQuestionOption = {
  id: string
  label: string
  recommended: boolean
}

type CodevalancheRunQuestion = {
  id: string
  question: string
  required: boolean
  options: CodevalancheRunQuestionOption[]
}

type CodevalancheRunQuestionPayload =
  | {
      kind: "question.requested"
      questionId: string
      prompt: string | null
      questions: CodevalancheRunQuestion[]
      blocksExecution: boolean
    }
  | {
      kind: "question.answered"
      questionId: string
      answers: Record<string, string>
    }

type CodevalancheRunErrorDetail = {
  code: string
  message: string
}

export type CodevalancheRunErrorPayload = {
  kind: "error.raised"
  source:
    | "run"
    | "chat"
    | "tool"
    | "approval"
    | "question"
    | "plan"
    | "evidence"
    | "diff_review"
    | "proof"
    | "progress"
    | "preview"
    | "budget"
    | "coordination"
  error: CodevalancheRunErrorDetail
  recoverable: boolean
}

type CodevalancheRunPlanStep = {
  id: string
  title: string
  detail: string | null
  status: "pending" | "in_progress" | "completed" | "skipped" | "failed"
}

type CodevalancheRunPlanPayload = {
  kind: "plan.proposed" | "plan.updated"
  planId: string
  providerId: string | null
  goal: string
  summary: string | null
  steps: CodevalancheRunPlanStep[]
}

type CodevalancheRunEvidencePayload = {
  kind: "evidence.added"
  evidenceId: string
  toolCallId: string | null
  capabilityId: string | null
  providerId: string | null
  evidenceType: "source" | "log" | "screenshot" | "trace" | "metric" | "summary" | "other"
  label: string
  content: string | null
  uri: string | null
  line: number | null
}

type CodevalancheRunDiffReviewPayload =
  | {
      kind: "diff_review.requested"
      approvalId: string
      toolCallId: string | null
      artifactId: string
      changedPaths: string[]
      diffSha256: string | null
      diff: string | null
      summary: string | null
    }
  | {
      kind: "diff_review.decided"
      approvalId: string
      artifactId: string
      decision: "approved" | "rejected" | "applied" | "discarded"
      result: "applied" | "rejected" | "failed" | "no_change"
      changedPaths: string[]
      diffSha256: string | null
      applied: boolean
      error: CodevalancheRunErrorDetail | null
    }

type CodevalancheRunProofArtifact = {
  id: string
  kind: "test" | "lint" | "typecheck" | "screenshot" | "trace" | "log" | "other"
  label: string
  uri: string | null
  sha256: string | null
}

type CodevalancheRunProofPayload = {
  kind: "proof.added"
  proofId: string
  title: string
  summary: string | null
  status: "passed" | "failed" | "warning" | "unknown"
  artifacts: CodevalancheRunProofArtifact[]
}

type CodevalancheRunProgressPayload = {
  kind: "progress.updated"
  phase: string
  label: string
  message: string | null
  percent: number | null
}

type CodevalancheRunPreviewPayload = {
  kind: "preview.updated"
  previewId: string
  status: "starting" | "ready" | "failed" | "stale" | "stopped"
  url: string | null
  summary: string | null
}

type CodevalancheRunBudgetPayload = {
  kind: "budget.updated"
  budgetId: string
  metric: "tokens" | "cost_usd" | "duration_ms" | "tool_calls" | "output_chars"
  current: number
  limit: number | null
  severity: "info" | "warning" | "blocked"
  message: string | null
}

type CodevalancheRunCoordinationPayload =
  | {
      kind: "coordination.paused"
      coordinationId: string
      reason: string
      blockingRunIds: CodevalancheRunId[]
      summary: string | null
    }
  | {
      kind: "coordination.resumed"
      coordinationId: string
      summary: string | null
    }

export type CodevalancheRunEventPayload =
  | CodevalancheRunLifecyclePayload
  | CodevalancheRunChatPayload
  | CodevalancheRunToolPayload
  | CodevalancheRunApprovalPayload
  | CodevalancheRunQuestionPayload
  | CodevalancheRunErrorPayload
  | CodevalancheRunPlanPayload
  | CodevalancheRunEvidencePayload
  | CodevalancheRunDiffReviewPayload
  | CodevalancheRunProofPayload
  | CodevalancheRunProgressPayload
  | CodevalancheRunPreviewPayload
  | CodevalancheRunBudgetPayload
  | CodevalancheRunCoordinationPayload

export const CODEVALANCHE_RUN_EVENT_KINDS = [
  "run.started",
  "run.finished",
  "run.cancel.requested",
  "run.cancelled",
  "chat.message",
  "tool.requested",
  "tool.started",
  "tool.output",
  "tool.completed",
  "tool.failed",
  "approval.requested",
  "approval.granted",
  "approval.rejected",
  "approval.batched",
  "question.requested",
  "question.answered",
  "error.raised",
  "plan.proposed",
  "plan.updated",
  "evidence.added",
  "diff_review.requested",
  "diff_review.decided",
  "proof.added",
  "progress.updated",
  "preview.updated",
  "budget.updated",
  "coordination.paused",
  "coordination.resumed",
] as const satisfies readonly CodevalancheRunEventPayload["kind"][]

type CodevalancheRunEventKind = (typeof CODEVALANCHE_RUN_EVENT_KINDS)[number]

export type CodevalancheRunEventEnvelope<TPayload extends CodevalancheRunEventPayload = CodevalancheRunEventPayload> = {
  seq: number
  runId: CodevalancheRunId
  runKind: CodevalancheRunKind
  kind: TPayload["kind"]
  payloadVersion: number
  timestamp: string
  actor: CodevalancheRunActor
  redaction: CodevalancheRunRedaction
  context: CodevalancheRunContext
  payload: TPayload
}

export type AppendCodevalancheRunEventInput<TPayload extends CodevalancheRunEventPayload = CodevalancheRunEventPayload> =
  Omit<CodevalancheRunEventEnvelope<TPayload>, "seq" | "payloadVersion"> & {
    payloadVersion?: number
  }

export type CodevalancheRunEventValidation = {
  ok: boolean
  errors: string[]
}

export type CodevalancheRunEventUpcastResult =
  | {
      ok: true
      event: CodevalancheRunEventEnvelope
    }
  | {
      ok: false
      error: {
        code: "unsupported_payload_version" | "kind_payload_mismatch" | "unsupported_event_kind"
        message: string
      }
    }

export function toCodevalancheRunId(value: string): CodevalancheRunId {
  const normalized = value.trim()
  if (!normalized) throw new Error("invalid_codevalanche_run_id")
  return normalized as CodevalancheRunId
}

export function appendCodevalancheRunEventEnvelope<TPayload extends CodevalancheRunEventPayload>(
  events: readonly CodevalancheRunEventEnvelope[],
  input: AppendCodevalancheRunEventInput<TPayload>,
): CodevalancheRunEventEnvelope[] {
  return [
    ...events,
    {
      ...input,
      seq: nextCodevalancheRunSeq(events, input.runId),
      payloadVersion: input.payloadVersion ?? CODEVALANCHE_RUN_PAYLOAD_VERSION,
    },
  ]
}

function nextCodevalancheRunSeq(
  events: readonly Pick<CodevalancheRunEventEnvelope, "runId" | "seq">[],
  runId: CodevalancheRunId,
): number {
  return events.reduce((maxSeq, event) => {
    if (event.runId !== runId) return maxSeq
    return Math.max(maxSeq, event.seq)
  }, 0) + 1
}

export function validateCodevalancheRunEventLog(events: readonly CodevalancheRunEventEnvelope[]): CodevalancheRunEventValidation {
  const errors: string[] = []
  const runIds = new Set(events.map((event) => event.runId))
  if (runIds.size > 1) errors.push("mixed_run_ids")

  let previousSeq = 0
  for (const event of events) {
    if (!Number.isInteger(event.seq) || event.seq < 1) {
      errors.push(`invalid_seq:${event.seq}`)
    } else if (event.seq <= previousSeq) {
      errors.push(`non_monotonic_seq:${event.seq}`)
    }
    previousSeq = event.seq

    const upcast = upcastCodevalancheRunEventEnvelope(event)
    if ("error" in upcast) errors.push(upcast.error.message)
  }

  return { ok: errors.length === 0, errors }
}

export function upcastCodevalancheRunEventEnvelope(event: CodevalancheRunEventEnvelope): CodevalancheRunEventUpcastResult {
  if (event.kind !== event.payload.kind) {
    return {
      ok: false,
      error: {
        code: "kind_payload_mismatch",
        message: `kind_payload_mismatch:${event.kind}:${event.payload.kind}`,
      },
    }
  }

  if (!isCodevalancheRunEventKind(event.kind)) {
    return {
      ok: false,
      error: {
        code: "unsupported_event_kind",
        message: `unsupported_event_kind:${event.kind}`,
      },
    }
  }

  if (event.payloadVersion === CODEVALANCHE_RUN_PAYLOAD_VERSION) {
    return { ok: true, event }
  }

  if (event.payloadVersion === 0 && event.kind === "tool.completed") {
    const payload = event.payload as Extract<CodevalancheRunToolPayload, { kind: "tool.completed" }> & {
      result?: unknown
    }
    const rawPayload = event.payload as unknown as Record<string, unknown>
    return {
      ok: true,
      event: {
        ...event,
        payloadVersion: CODEVALANCHE_RUN_PAYLOAD_VERSION,
        payload: {
          kind: "tool.completed",
          toolCallId: payload.toolCallId,
          capabilityId: payload.capabilityId,
          providerId: payload.providerId,
          output: rawPayload.output !== undefined ? rawPayload.output : rawPayload.result,
          exitCode: typeof payload.exitCode === "number" ? payload.exitCode : null,
        },
      },
    }
  }

  if (event.payloadVersion === 0 && event.kind === "tool.output") {
    const payload = event.payload as Extract<CodevalancheRunToolPayload, { kind: "tool.output" }> & {
      text?: unknown
    }
    return {
      ok: true,
      event: {
        ...event,
        payloadVersion: CODEVALANCHE_RUN_PAYLOAD_VERSION,
        payload: {
          kind: "tool.output",
          toolCallId: payload.toolCallId,
          capabilityId: payload.capabilityId,
          providerId: payload.providerId,
          channel: payload.channel === "stderr" || payload.channel === "summary" ? payload.channel : "stdout",
          chunk: typeof payload.chunk === "string" ? payload.chunk : String(payload.text || ""),
        },
      },
    }
  }

  return {
    ok: false,
    error: {
      code: "unsupported_payload_version",
      message: `unsupported_payload_version:${event.kind}:${event.payloadVersion}`,
    },
  }
}

function isCodevalancheRunEventKind(value: string): value is CodevalancheRunEventKind {
  return (CODEVALANCHE_RUN_EVENT_KINDS as readonly string[]).includes(value)
}

export const CODEVALANCHE_RUN_DEFAULT_REDACTION: CodevalancheRunRedaction = {
  level: "none",
  fields: [],
  reason: null,
}
