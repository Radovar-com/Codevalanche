import type {
  CodevalancheRunActor,
  CodevalancheRunContext,
  CodevalancheRunErrorPayload,
  CodevalancheRunEventEnvelope,
  CodevalancheRunEventPayload,
  CodevalancheRunId,
  CodevalancheRunKind,
  CodevalancheRunRedaction,
} from "./contracts.ts"
import type { CodevalancheWorkspaceConversationEntry } from "../workspace/workspaceSchemas.ts"
import type { CodevalancheAgentRunState } from "../../agent/codevalancheAgentWireTypes.ts"
import type { CodevalancheAgentRunStatusOutcome } from "../../agent/codevalancheAgentRunStatusOutcomeTypes.ts"

export type CodevalancheRunCurrentEventLike =
  | CodevalancheRunEventEnvelope
  | CodevalancheAgentEventLike
  | CodevalancheAgentLoopStreamEventLike
  | CodevalancheWorkspaceConversationEntryLike
  | CodevalancheClarificationRequestLike

export type CodevalancheAgentEventLike = {
  v?: number
  runId: string
  seq: number
  ts: string
  kind: string
  payloadV: number
  payload: unknown
}

export type CodevalancheAgentLoopStreamEventLike = {
  type: string
  data?: unknown
}

export type CodevalancheWorkspaceConversationEntryLike = {
  id: string
  kind: "system" | "user" | "agent" | "artifact"
  title: string
  body: string
  status: "neutral" | "success" | "warning" | "blocked"
  changedPaths?: string[]
  relatedId?: string | null
  createdAt: string
}

export type CodevalancheClarificationRequestLike = {
  pausedRunId: string
  workspaceId: string
  prompt: string
  createdAt: string
  questions: Array<{
    id: string
    question: string
    required?: boolean
    blocksExecution?: boolean
    options?: Array<{
      id: string
      label: string
      recommended?: boolean
    }>
  }>
}

export type CodevalancheRunAdapterDefaults = {
  runId: CodevalancheRunId | string
  runKind: CodevalancheRunKind
  context: CodevalancheRunContext
  actor?: CodevalancheRunActor
  redaction?: CodevalancheRunRedaction
  timestamp?: string
}

export type CodevalancheRunActiveProjectionContext = {
  runId?: CodevalancheRunId | string | null
  workspaceId?: string | null
  conversationId?: string | null
}

export type CodevalancheRunProjectedMessage = Pick<
  CodevalancheWorkspaceConversationEntry,
  "id" | "kind" | "title" | "body" | "status" | "changedPaths" | "relatedId" | "createdAt"
>

type ProjectedToolEvent = Extract<CodevalancheRunEventPayload, { kind: `tool.${string}` }>

export type CodevalancheRunProjectedTool = Pick<
  ProjectedToolEvent,
  "toolCallId" | "capabilityId" | "providerId"
> & {
  id: string
  status: "pending" | "running" | "completed" | "failed"
  label: ProjectedToolEvent["capabilityId"]
  detail: string | null
  input: Extract<ProjectedToolEvent, { kind: "tool.requested" }>["input"] | undefined
  output: Extract<ProjectedToolEvent, { kind: "tool.completed" }>["output"] | undefined
  error: Extract<ProjectedToolEvent, { kind: "tool.failed" }>["error"] | null
}

type ProjectedApprovalOrigin = Extract<CodevalancheRunEventPayload, { kind: `approval.${string}` }>

export type CodevalancheRunProjectedApproval = Pick<ProjectedApprovalOrigin, "approvalId" | "scope" | "grant" | "boundary" | "reason"> & {
  id: string
  status: ProjectedApprovalOrigin["kind"] extends `approval.${infer Status}` ? Status : never
}

export type CodevalancheRunProjectedQuestion = Pick<
  Extract<CodevalancheRunEventPayload, { kind: "question.requested" }>,
  "questionId" | "prompt" | "questions" | "blocksExecution"
> & {
  id: string
  answers: Extract<CodevalancheRunEventPayload, { kind: "question.answered" }>["answers"] | null
}

export type CodevalancheRunProjectedError =
  Pick<CodevalancheRunErrorPayload, "source" | "recoverable"> &
  Pick<CodevalancheRunErrorPayload["error"], "code" | "message"> & { id: string }

export type CodevalancheRunProjectedMessagePartKind =
  | "text"
  | "tool_call"
  | "diff"
  | "approval"
  | "question"
  | "verification"
  | "evidence"

export type CodevalancheRunProjectedMessagePartStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "blocked"
  | "warning"
  | "unknown"

export type CodevalancheRunProjectedMessagePart = {
  id: string
  runId: string
  seq: number
  kind: CodevalancheRunProjectedMessagePartKind
  eventKind: string
  title: string
  body: string | null
  status: CodevalancheRunProjectedMessagePartStatus
  relatedId: string | null
  changedPaths: string[]
  createdAt: string
  metadata: Record<string, string | number | boolean | null>
}

export type CodevalancheRunDroppedProjectionEvent = {
  runId: string
  seq: number
  kind: string
  reason: "stale_context" | "unsupported_payload_version" | "kind_payload_mismatch" | "unsupported_event_kind" | "unhandled_event"
  detail: string
}

/**
 * P09 P10: the engine's reading of the run -- the run read (`run_state`) the
 * projection is built from. Run-OS takes the run's lifecycle from it and never
 * from the run's lifecycle events.
 */
export type CodevalancheRunEngineReading = Pick<CodevalancheAgentRunState, "status" | "finishedAt" | "failedReason">

/** The run's lifecycle as the engine recorded it; absent when the projection has no engine reading. */
export type CodevalancheRunProjectedLifecycle = {
  status: CodevalancheAgentRunState["status"]
  /** How the run ended (`stopped` for a Stop the engine recorded), or null while it has not ended. */
  outcome: CodevalancheAgentRunStatusOutcome | null
  finishedAt: string | null
}

export type CodevalancheRunCurrentViewModelProjection = {
  messages: CodevalancheRunProjectedMessage[]
  tools: CodevalancheRunProjectedTool[]
  approvals: CodevalancheRunProjectedApproval[]
  questions: CodevalancheRunProjectedQuestion[]
  errors: CodevalancheRunProjectedError[]
  messageParts: CodevalancheRunProjectedMessagePart[]
  droppedEvents: CodevalancheRunDroppedProjectionEvent[]
  lifecycle?: CodevalancheRunProjectedLifecycle
}
