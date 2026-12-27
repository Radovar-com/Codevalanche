import {
  upcastCodevalancheRunEventEnvelope,
  type CodevalancheRunEventEnvelope,
  type CodevalancheRunEventPayload,
} from "./contracts.ts"
import {
  projectCodevalancheRunLifecycleMessagePart,
  projectCodevalancheRunMessagePart,
} from "./projectionMessageParts.ts"
import { readCodevalancheAgentRunStatusOutcome } from "../../agent/codevalancheAgentRunStatusTable.ts"
import type {
  CodevalancheRunActiveProjectionContext,
  CodevalancheRunEngineReading,
  CodevalancheRunCurrentViewModelProjection,
  CodevalancheRunDroppedProjectionEvent,
  CodevalancheRunProjectedApproval,
  CodevalancheRunProjectedError,
  CodevalancheRunProjectedMessage,
  CodevalancheRunProjectedMessagePart,
  CodevalancheRunProjectedQuestion,
  CodevalancheRunProjectedTool,
} from "./projectionTypes.ts"

/**
 * Run-OS: messages, tools, approvals, questions and errors from the run's
 * events. P09 P10: the run's lifecycle (finished, being stopped, stopped,
 * failed, cut off) is the engine's -- `engine`, the run read the projection is
 * built from -- and never decided from the run's lifecycle events. Without an
 * engine reading, Run-OS states no lifecycle.
 */
export function createCodevalancheChatRunOsState(
  activeContext?: CodevalancheRunActiveProjectionContext,
  engine?: CodevalancheRunEngineReading | null,
) {
  let messages: CodevalancheRunProjectedMessage[] = []
  let tools: CodevalancheRunProjectedTool[] = []
  let approvals: CodevalancheRunProjectedApproval[] = []
  let questions: CodevalancheRunProjectedQuestion[] = []
  let errors: CodevalancheRunProjectedError[] = []
  let messageParts: CodevalancheRunProjectedMessagePart[] = []
  let droppedEvents: CodevalancheRunDroppedProjectionEvent[] = []
  // Placement only for the engine's lifecycle line: the run it belongs to and
  // the last event Run-OS read (its seq orders the line, its time dates it when
  // the engine has no finish time).
  let lastRunId: string | null = null
  let lastSeq = 0
  let lastTimestamp: string | null = null

  const placeAfter = (seq: number, timestamp: string) => {
    if (seq < lastSeq) return
    lastSeq = seq
    lastTimestamp = timestamp
  }

  let borrowed = false
  return {
    /** A journal event Run-OS has no reading for still moves the engine's line after it. */
    passOver(event: { runId: string; seq: number; ts: string }) {
      if (activeContext?.runId && event.runId !== String(activeContext.runId)) return
      placeAfter(event.seq, event.ts)
    },
    apply(rawEvent: CodevalancheRunEventEnvelope) {
    if (borrowed) {
      messages = [...messages]
      tools = [...tools]
      approvals = [...approvals]
      questions = [...questions]
      errors = [...errors]
      messageParts = [...messageParts]
      droppedEvents = [...droppedEvents]
      borrowed = false
    }
    const upcast = upcastCodevalancheRunEventEnvelope(rawEvent)
    if ("error" in upcast) {
      droppedEvents.push(dropProjectionEvent(rawEvent, upcast.error.code, upcast.error.message))
      return
    }

    const event = upcast.event
    if (!matchesActiveContext(event, activeContext)) {
      droppedEvents.push(dropProjectionEvent(event, "stale_context", "Event does not match the active run context."))
      return
    }

    lastRunId = String(event.runId)
    placeAfter(event.seq, event.timestamp)

    const payload = event.payload
    const messagePart = projectCodevalancheRunMessagePart(event, payload)
    if (messagePart) messageParts.push(messagePart)

    if (payload.kind === "chat.message") {
      messages.push(projectChatPayload(event, payload))
      return
    }

    if (isCodevalancheRunToolPayload(payload)) {
      tools = upsertProjectedTool(tools, event, payload)
      return
    }

    if (isCodevalancheRunApprovalPayload(payload)) {
      approvals = upsertProjectedApproval(approvals, payload)
      return
    }

    if (payload.kind === "question.requested" || payload.kind === "question.answered") {
      questions = upsertProjectedQuestion(questions, payload)
      return
    }

    if (payload.kind === "error.raised") {
      errors.push({
        id: `error:${event.runId}:${event.seq}`,
        source: payload.source,
        code: payload.error.code,
        message: payload.error.message,
        recoverable: payload.recoverable,
      })
      return
    }

    if (messagePart) return

    droppedEvents.push(dropProjectionEvent(event, "unhandled_event", `Unhandled event kind: ${payload.kind}`))
    },
    snapshot(): CodevalancheRunCurrentViewModelProjection {
      borrowed = true
      if (!engine) return { messages, tools, approvals, questions, errors, messageParts, droppedEvents }
      const runId = activeContext?.runId ? String(activeContext.runId) : lastRunId
      const lifecycleLine = runId ? projectCodevalancheRunLifecycleMessagePart({ engine, runId, lastSeq, lastTimestamp }) : null
      const outcome = readCodevalancheAgentRunStatusOutcome(engine.status)
      const runError: CodevalancheRunProjectedError | null = runId && outcome === "failed" ? {
        id: `error:${runId}:run`,
        source: "run",
        code: engine.failedReason || "run_failed",
        message: engine.failedReason || "Run failed.",
        recoverable: false,
      } : null
      return {
        messages, tools, approvals, questions,
        errors: runError ? [...errors, runError] : errors,
        messageParts: lifecycleLine ? [...messageParts, lifecycleLine] : messageParts,
        droppedEvents,
        lifecycle: { status: engine.status, outcome, finishedAt: engine.finishedAt },
      }
    },
  }
}

function projectChatPayload(
  event: CodevalancheRunEventEnvelope,
  payload: Extract<CodevalancheRunEventPayload, { kind: "chat.message" }>,
): CodevalancheRunProjectedMessage {
  return {
    id: payload.messageId,
    kind: payload.role === "assistant" ? "agent" : payload.role,
    title: payload.title,
    body: payload.body,
    status: payload.status === "failed" ? "blocked" : payload.status === "streaming" || payload.status === "pending" ? "neutral" : "success",
    changedPaths: [...payload.changedPaths],
    relatedId: payload.relatedId || String(event.runId),
    createdAt: event.timestamp,
  }
}

function upsertProjectedTool(
  tools: CodevalancheRunProjectedTool[],
  event: CodevalancheRunEventEnvelope,
  payload: Extract<CodevalancheRunEventPayload, { kind: `tool.${string}` }>,
): CodevalancheRunProjectedTool[] {
  const existing = tools.find((tool) => tool.toolCallId === payload.toolCallId)
  const next: CodevalancheRunProjectedTool = {
    id: existing?.id || `tool:${event.runId}:${payload.toolCallId}`,
    toolCallId: payload.toolCallId,
    capabilityId: payload.capabilityId,
    providerId: payload.providerId,
    status: projectToolStatus(payload),
    label: payload.capabilityId,
    detail: projectToolDetail(payload),
    input: payload.kind === "tool.requested" ? payload.input : existing?.input,
    output: payload.kind === "tool.completed" ? payload.output : existing?.output,
    error: payload.kind === "tool.failed" ? payload.error : existing?.error || null,
  }
  return existing
    ? tools.map((tool) => (tool.toolCallId === payload.toolCallId ? next : tool))
    : [...tools, next]
}

function upsertProjectedApproval(
  approvals: CodevalancheRunProjectedApproval[],
  payload: Extract<CodevalancheRunEventPayload, { kind: `approval.${string}` }>,
): CodevalancheRunProjectedApproval[] {
  const next: CodevalancheRunProjectedApproval = {
    id: `approval:${payload.approvalId}`,
    approvalId: payload.approvalId,
    scope: payload.scope,
    status: payload.kind.replace("approval.", "") as CodevalancheRunProjectedApproval["status"],
    grant: payload.grant,
    boundary: payload.boundary,
    reason: payload.reason,
  }
  return approvals.some((approval) => approval.approvalId === payload.approvalId)
    ? approvals.map((approval) => (approval.approvalId === payload.approvalId ? next : approval))
    : [...approvals, next]
}

function upsertProjectedQuestion(
  questions: CodevalancheRunProjectedQuestion[],
  payload: Extract<CodevalancheRunEventPayload, { kind: "question.requested" | "question.answered" }>,
): CodevalancheRunProjectedQuestion[] {
  if (payload.kind === "question.answered") {
    return questions.map((question) =>
      question.questionId === payload.questionId ? { ...question, answers: { ...payload.answers } } : question,
    )
  }
  const next: CodevalancheRunProjectedQuestion = {
    id: `question:${payload.questionId}`,
    questionId: payload.questionId,
    prompt: payload.prompt,
    questions: payload.questions.map((question) => ({
      id: question.id,
      question: question.question,
      required: question.required,
      options: question.options.map((option) => ({ ...option })),
    })),
    blocksExecution: payload.blocksExecution,
    answers: null,
  }
  return questions.some((question) => question.questionId === payload.questionId)
    ? questions.map((question) => (question.questionId === payload.questionId ? next : question))
    : [...questions, next]
}

function projectToolStatus(payload: Extract<CodevalancheRunEventPayload, { kind: `tool.${string}` }>): CodevalancheRunProjectedTool["status"] {
  if (payload.kind === "tool.requested") return "pending"
  if (payload.kind === "tool.started" || payload.kind === "tool.output") return "running"
  if (payload.kind === "tool.failed") return "failed"
  return "completed"
}

function projectToolDetail(payload: Extract<CodevalancheRunEventPayload, { kind: `tool.${string}` }>): string | null {
  if (payload.kind === "tool.output") return payload.chunk || null
  if (payload.kind === "tool.completed") return typeof payload.exitCode === "number" ? `exit ${payload.exitCode}` : "completed"
  if (payload.kind === "tool.failed") return `${payload.error.code}: ${payload.error.message}`
  return null
}

function isCodevalancheRunToolPayload(
  payload: CodevalancheRunEventPayload,
): payload is Extract<CodevalancheRunEventPayload, { kind: `tool.${string}` }> {
  return payload.kind.startsWith("tool.")
}

function isCodevalancheRunApprovalPayload(
  payload: CodevalancheRunEventPayload,
): payload is Extract<CodevalancheRunEventPayload, { kind: `approval.${string}` }> {
  return payload.kind.startsWith("approval.")
}

function matchesActiveContext(
  event: CodevalancheRunEventEnvelope,
  activeContext: CodevalancheRunActiveProjectionContext | undefined,
): boolean {
  if (!activeContext) return true
  if (activeContext.runId && String(event.runId) !== String(activeContext.runId)) return false
  if (activeContext.workspaceId && event.context.workspaceId !== activeContext.workspaceId) return false
  if (activeContext.conversationId && event.context.conversationId !== activeContext.conversationId) return false
  return true
}

function dropProjectionEvent(
  event: Pick<CodevalancheRunEventEnvelope, "runId" | "seq" | "kind">,
  reason: CodevalancheRunDroppedProjectionEvent["reason"],
  detail: string,
): CodevalancheRunDroppedProjectionEvent {
  return {
    runId: String(event.runId),
    seq: event.seq,
    kind: event.kind,
    reason,
    detail,
  }
}
