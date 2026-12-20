import {
  CODEVALANCHE_RUN_DEFAULT_REDACTION,
  CODEVALANCHE_RUN_PAYLOAD_VERSION,
  toCodevalancheRunId,
  type AppendCodevalancheRunEventInput,
  type CodevalancheRunActor,
  type CodevalancheRunContext,
  type CodevalancheRunEventEnvelope,
  type CodevalancheRunEventPayload,
  type CodevalancheRunKind,
  type CodevalancheRunPermissionMode,
} from "./contracts.ts"
import type {
  CodevalancheAgentEventLike,
  CodevalancheAgentLoopStreamEventLike,
  CodevalancheClarificationRequestLike,
  CodevalancheRunAdapterDefaults,
  CodevalancheRunCurrentEventLike,
  CodevalancheWorkspaceConversationEntryLike,
} from "./projectionTypes.ts"
import {
  asRecord,
  mapAgentEvidenceKindToCodevalancheRunEvidenceType,
  readActorKind,
  readBoundary,
  readBudgetMetric,
  readBudgetSeverity,
  readCancelPolicy,
  readExternalDiffDecision,
  readExternalDiffResult,
  readFiniteNumber,
  readGrant,
  readPermissionSnapshot,
  readString,
  readStringArray,
  readStringish,
} from "./projectionInputReaders.ts"

export function adaptCurrentEventLikeInputsToCodevalancheRunEvents(input: {
  events: readonly CodevalancheRunCurrentEventLike[]
  defaults: CodevalancheRunAdapterDefaults
  onAdapted?: (source: CodevalancheRunCurrentEventLike, event: CodevalancheRunEventEnvelope) => void
  onIgnored?: (source: CodevalancheRunCurrentEventLike) => void
}): CodevalancheRunEventEnvelope[] {
  // Appended in place: copying the list for every event made a long run's
  // view cost seconds. The highest seq per run is kept as events are added, so
  // a draft gets the seq `appendCodevalancheRunEventEnvelope` would give it.
  const adapted: CodevalancheRunEventEnvelope[] = []
  const maxSeqByRun = new Map<string, number>()
  const add = (event: CodevalancheRunEventEnvelope, source: CodevalancheRunCurrentEventLike) => {
    input.onAdapted?.(source, event)
    adapted.push(event)
    maxSeqByRun.set(event.runId, Math.max(maxSeqByRun.get(event.runId) ?? 0, event.seq))
  }
  for (const eventLike of input.events) {
    if (isCodevalancheRunEventEnvelope(eventLike)) {
      add(eventLike, eventLike)
      continue
    }

    if (isCodevalancheAgentEventLike(eventLike)) {
      const event = adaptCodevalancheAgentEventToCodevalancheRunEvent(eventLike, input.defaults)
      if (event) add(event, eventLike)
      else input.onIgnored?.(eventLike)
      continue
    }

    const draft = buildDraftFromCurrentEventLike(eventLike, input.defaults)
    if (draft) {
      add({
        ...draft,
        seq: (maxSeqByRun.get(draft.runId) ?? 0) + 1,
        payloadVersion: draft.payloadVersion ?? CODEVALANCHE_RUN_PAYLOAD_VERSION,
      }, eventLike)
    } else input.onIgnored?.(eventLike)
  }
  return adapted
}

export function adaptCodevalancheAgentEventToCodevalancheRunEvent(
  event: CodevalancheAgentEventLike,
  defaults: CodevalancheRunAdapterDefaults,
): CodevalancheRunEventEnvelope | null {
  const payload = mapCodevalancheAgentEventPayload(event)
  if (!payload) return null
  const context = resolveContextFromCodevalancheAgentEvent(event, defaults)
  return {
    seq: event.seq,
    runId: toCodevalancheRunId(event.runId),
    runKind: defaults.runKind,
    kind: payload.kind,
    payloadVersion: event.payloadV,
    timestamp: event.ts || defaults.timestamp || new Date(0).toISOString(),
    actor: context.actor,
    redaction: defaults.redaction || CODEVALANCHE_RUN_DEFAULT_REDACTION,
    context,
    payload,
  }
}

function buildDraftFromCurrentEventLike(
  eventLike: CodevalancheRunCurrentEventLike,
  defaults: CodevalancheRunAdapterDefaults,
): AppendCodevalancheRunEventInput | null {
  if (isAgentLoopStreamEventLike(eventLike)) return buildDraftFromAgentLoopStreamEvent(eventLike, defaults)
  if (isConversationEntryLike(eventLike)) return buildDraftFromConversationEntry(eventLike, defaults)
  if (isClarificationRequestLike(eventLike)) return buildDraftFromClarificationRequest(eventLike, defaults)
  return null
}

function buildDraftFromAgentLoopStreamEvent(
  event: CodevalancheAgentLoopStreamEventLike,
  defaults: CodevalancheRunAdapterDefaults,
): AppendCodevalancheRunEventInput | null {
  const data = asRecord(event.data)
  if (event.type === "assistant_message") {
    const runId = typeof data.runId === "string" && data.runId.trim() ? data.runId.trim() : String(defaults.runId)
    const text = typeof data.text === "string" ? data.text : ""
    return buildDraft(defaults, {
      kind: "chat.message",
      messageId: `assistant:${runId}`,
      role: "assistant",
      title: "Assistant",
      body: text,
      status: "completed",
      relatedId: runId,
      changedPaths: [],
    })
  }

  if (event.type === "tool_completed") {
    const toolName = readString(data, "toolName") || "tool"
    const status = readString(data, "status") || "completed"
    return buildDraft(defaults, {
      kind: status === "failed" ? "tool.failed" : "tool.completed",
      toolCallId: `stream:${toolName}`,
      capabilityId: toolName,
      providerId: "workspace-agent-loop",
      ...(status === "failed"
        ? { error: { code: "tool_failed", message: readString(data, "summary") || "Tool failed." } }
        : { output: { summary: readString(data, "summary"), changedPaths: readStringArray(data.changedPaths) }, exitCode: null }),
    } as CodevalancheRunEventPayload)
  }

  if (event.type === "error") {
    return buildDraft(defaults, {
      kind: "error.raised",
      source: "run",
      error: {
        code: readStringish(data, "status") || "agent_loop_error",
        message: readString(data, "message") || "Agent loop failed.",
      },
      recoverable: false,
    })
  }

  return null
}

function buildDraftFromConversationEntry(
  entry: CodevalancheWorkspaceConversationEntryLike,
  defaults: CodevalancheRunAdapterDefaults,
): AppendCodevalancheRunEventInput {
  return buildDraft(defaults, {
    kind: "chat.message",
    messageId: entry.id,
    role: entry.kind === "agent" ? "assistant" : entry.kind === "artifact" ? "system" : entry.kind,
    title: entry.title,
    body: entry.body,
    status: entry.status === "blocked" ? "failed" : "completed",
    relatedId: entry.relatedId || null,
    changedPaths: [...(entry.changedPaths || [])],
  }, entry.createdAt)
}

function buildDraftFromClarificationRequest(
  request: CodevalancheClarificationRequestLike,
  defaults: CodevalancheRunAdapterDefaults,
): AppendCodevalancheRunEventInput {
  return buildDraft({
    ...defaults,
    context: {
      ...defaults.context,
      workspaceId: request.workspaceId,
    },
    runId: request.pausedRunId || defaults.runId,
  }, {
    kind: "question.requested",
    questionId: request.pausedRunId,
    prompt: request.prompt,
    questions: request.questions.map((question) => ({
      id: question.id,
      question: question.question,
      required: question.required !== false,
      options: (question.options || []).map((option) => ({
        id: option.id,
        label: option.label,
        recommended: option.recommended === true,
      })),
    })),
    blocksExecution: request.questions.some((question) => question.blocksExecution !== false),
  }, request.createdAt)
}

function buildDraft<TPayload extends CodevalancheRunEventPayload>(
  defaults: CodevalancheRunAdapterDefaults,
  payload: TPayload,
  timestamp = defaults.timestamp || new Date(0).toISOString(),
): AppendCodevalancheRunEventInput<TPayload> {
  return {
    runId: toCodevalancheRunId(String(defaults.runId)),
    runKind: defaults.runKind,
    kind: payload.kind,
    payloadVersion: CODEVALANCHE_RUN_PAYLOAD_VERSION,
    timestamp,
    actor: defaults.actor || defaults.context.actor,
    redaction: defaults.redaction || CODEVALANCHE_RUN_DEFAULT_REDACTION,
    context: defaults.context,
    payload,
  }
}

function mapCodevalancheAgentEventPayload(event: CodevalancheAgentEventLike): CodevalancheRunEventPayload | null {
  const payload = asRecord(event.payload)
  if (event.kind === "run.started") {
    return {
      kind: "run.started",
      summary: null,
      permissionSnapshot: readPermissionSnapshot(payload.permissionSnapshot),
    }
  }
  // The kernel names its ask-the-user protocol `user_question.*`; run-os names it
  // `question.*`. Nothing translated between them, so every user question was
  // discarded here by returning null — a layer ABOVE the projection, which is
  // why it never even surfaced as an `unhandled_event`. A question the user
  // never sees is a run that waits forever for an answer nobody was asked for.
  if (event.kind === "user_question.requested") {
    const questions = Array.isArray(payload.questions) ? payload.questions : []
    return {
      kind: "question.requested",
      questionId: readString(payload, "requestId") ?? "",
      prompt: null,
      questions: questions.map((raw) => {
        const question = asRecord(raw)
        const options = Array.isArray(question.options) ? question.options : []
        return {
          id: readString(question, "id") ?? "",
          question: readString(question, "question") ?? "",
          required: question.required !== false,
          options: options.map((rawOption) => {
            const option = asRecord(rawOption)
            return {
              id: readString(option, "id") ?? "",
              label: readString(option, "label") ?? "",
              recommended: option.recommended === true,
            }
          }),
        }
      }),
      blocksExecution: questions.some((raw) => asRecord(raw).blocksExecution !== false),
    }
  }
  if (event.kind === "user_question.answered") {
    const rawAnswers = asRecord(payload.answers)
    const answers: Record<string, string> = {}
    for (const [questionId, rawAnswer] of Object.entries(rawAnswers)) {
      const answer = asRecord(rawAnswer)
      const selected = Array.isArray(answer.selectedOptionIds) ? answer.selectedOptionIds : []
      const freeText = readString(answer, "freeText")
      // run-os carries one string per question; the selected option ids are the
      // answer when there are any, and the free text is the answer when there
      // are not. Losing one or the other would make the receipt wrong.
      answers[questionId] = selected.length > 0 ? selected.join(",") : freeText ?? ""
    }
    return {
      kind: "question.answered",
      questionId: readString(payload, "requestId") ?? "",
      answers,
    }
  }
  // P09 P10: the run's end (finished, stop requested, stopped, failed) is not
  // translated from its events: Run-OS reads it from the engine's state
  // (`CodevalancheRunEngineReading`), so those events are left untranslated.

  if (event.kind === "tool.requested") {
    return {
      kind: "tool.requested",
      toolCallId: readString(payload, "toolCallId") || `tool:${event.seq}`,
      capabilityId: readString(payload, "capabilityId") || "unknown",
      providerId: readString(payload, "providerId") || "unknown",
      input: payload.input,
      cancelPolicy: readCancelPolicy(payload.cancelPolicy),
    }
  }
  if (event.kind === "tool.started") {
    return {
      kind: "tool.started",
      toolCallId: readString(payload, "toolCallId") || `tool:${event.seq}`,
      capabilityId: readString(payload, "capabilityId") || "unknown",
      providerId: readString(payload, "providerId") || "unknown",
      startedAt: readString(payload, "startedAt"),
    }
  }
  if (event.kind === "tool.stdout" || event.kind === "tool.stderr") {
    return {
      kind: "tool.output",
      toolCallId: readString(payload, "toolCallId") || `tool:${event.seq}`,
      capabilityId: readString(payload, "capabilityId") || "unknown",
      providerId: readString(payload, "providerId") || "unknown",
      channel: event.kind === "tool.stderr" ? "stderr" : "stdout",
      chunk: readString(payload, "chunk") || "",
    }
  }
  if (event.kind === "tool.exited") {
    return {
      kind: "tool.completed",
      toolCallId: readString(payload, "toolCallId") || `tool:${event.seq}`,
      capabilityId: readString(payload, "capabilityId") || "unknown",
      providerId: readString(payload, "providerId") || "unknown",
      output: null,
      exitCode: typeof payload.exitCode === "number" ? payload.exitCode : null,
    }
  }
  if (event.kind === "tool.resolved") {
    return {
      kind: "tool.completed",
      toolCallId: readString(payload, "toolCallId") || `tool:${event.seq}`,
      capabilityId: readString(payload, "capabilityId") || "unknown",
      providerId: readString(payload, "providerId") || "unknown",
      output: event.payloadV === 0 ? (payload.result ?? payload.output) : payload.output,
      exitCode: typeof payload.exitCode === "number" ? payload.exitCode : null,
    }
  }
  if (event.kind === "tool.failed") {
    const error = asRecord(payload.error)
    return {
      kind: "tool.failed",
      toolCallId: readString(payload, "toolCallId") || `tool:${event.seq}`,
      capabilityId: readString(payload, "capabilityId") || "unknown",
      providerId: readString(payload, "providerId") || "unknown",
      error: {
        code: readString(error, "code") || "tool_failed",
        message: readString(error, "message") || "Tool failed.",
      },
    }
  }

  if (
    event.kind === "approval.requested" ||
    event.kind === "approval.granted" ||
    event.kind === "approval.rejected" ||
    event.kind === "approval.batched"
  ) {
    return {
      kind: event.kind,
      approvalId: readString(payload, "approvalId") || `approval:${event.seq}`,
      scope: readString(payload, "scope") || "unknown",
      grant: readGrant(payload.grant, event.kind),
      boundary: readBoundary(payload.boundary),
      reason: readString(payload, "reason"),
    }
  }
  if (event.kind === "evidence.added") {
    return {
      kind: "evidence.added",
      evidenceId: `agent-evidence:${event.runId}:${event.seq}`,
      toolCallId: readString(payload, "toolCallId"),
      capabilityId: readString(payload, "capabilityId"),
      providerId: readString(payload, "providerId"),
      evidenceType: mapAgentEvidenceKindToCodevalancheRunEvidenceType(readString(payload, "kind")),
      label: readString(payload, "kind") || "Agent evidence",
      content: readString(payload, "content") || readString(payload, "line"),
      uri: null,
      line: null,
    }
  }
  if (event.kind === "budget.updated") {
    return {
      kind: "budget.updated",
      budgetId: readString(payload, "budgetId") || `budget:${event.runId}:${event.seq}`,
      metric: readBudgetMetric(payload.metric),
      current: readFiniteNumber(payload.current, 0),
      limit: payload.limit === null ? null : readFiniteNumber(payload.limit, null),
      severity: readBudgetSeverity(payload.severity),
      message: readString(payload, "message"),
    }
  }
  if (event.kind === "external_diff.decision_requested") {
    return {
      kind: "diff_review.requested",
      approvalId: readString(payload, "approvalId") || `external-diff:${event.seq}`,
      toolCallId: readString(payload, "toolCallId"),
      artifactId: readString(payload, "artifactId") || `external-diff-artifact:${event.seq}`,
      changedPaths: readStringArray(payload.changedPaths),
      diffSha256: readString(payload, "diffSha256"),
      diff: null,
      summary: readString(payload, "decision"),
    }
  }
  if (event.kind === "external_diff.decided") {
    return {
      kind: "diff_review.decided",
      approvalId: readString(payload, "approvalId") || `external-diff:${event.seq}`,
      artifactId: readString(payload, "artifactId") || `external-diff-artifact:${event.seq}`,
      decision: readExternalDiffDecision(payload.decision),
      result: readExternalDiffResult(payload.result),
      changedPaths: readStringArray(payload.changedPaths),
      diffSha256: readString(payload, "diffSha256"),
      applied: payload.applied === true,
      error: readString(payload, "error")
        ? { code: "external_diff_decision_error", message: readString(payload, "error") || "External diff decision failed." }
        : null,
    }
  }

  return null
}

function resolveContextFromCodevalancheAgentEvent(
  event: CodevalancheAgentEventLike,
  defaults: CodevalancheRunAdapterDefaults,
): CodevalancheRunContext {
  if (event.kind !== "run.started") return defaults.context
  const payload = asRecord(event.payload)
  const workspace = asRecord(payload.workspace)
  const actor = asRecord(payload.actor)
  const engine = asRecord(payload.engine)
  return {
    ...defaults.context,
    workspaceId: readString(workspace, "id") || defaults.context.workspaceId,
    conversationId: readString(workspace, "conversationId") || defaults.context.conversationId,
    actor: {
      id: readString(actor, "id") || defaults.context.actor.id,
      kind: readActorKind(actor.kind, defaults.context.actor.kind),
    },
    modelId: readString(engine, "selectedModelId") || defaults.context.modelId,
  }
}

function isCodevalancheRunEventEnvelope(value: unknown): value is CodevalancheRunEventEnvelope {
  const event = value as Partial<CodevalancheRunEventEnvelope> | null
  const payload = event?.payload as Partial<CodevalancheRunEventPayload> | null | undefined
  return Boolean(
    event &&
      typeof event.seq === "number" &&
      typeof event.runId === "string" &&
      typeof event.kind === "string" &&
      typeof event.payloadVersion === "number" &&
      typeof event.timestamp === "string" &&
      payload &&
      payload.kind === event.kind,
  )
}

function isCodevalancheAgentEventLike(value: unknown): value is CodevalancheAgentEventLike {
  const event = value as Partial<CodevalancheAgentEventLike> | null
  return Boolean(
    event &&
      typeof event.runId === "string" &&
      typeof event.seq === "number" &&
      typeof event.ts === "string" &&
      typeof event.kind === "string" &&
      typeof event.payloadV === "number",
  )
}

function isAgentLoopStreamEventLike(value: unknown): value is CodevalancheAgentLoopStreamEventLike {
  const event = value as Partial<CodevalancheAgentLoopStreamEventLike> | null
  return Boolean(event && typeof event.type === "string")
}

function isConversationEntryLike(value: unknown): value is CodevalancheWorkspaceConversationEntryLike {
  const entry = value as Partial<CodevalancheWorkspaceConversationEntryLike> | null
  return Boolean(
    entry &&
      typeof entry.id === "string" &&
      typeof entry.kind === "string" &&
      typeof entry.title === "string" &&
      typeof entry.body === "string" &&
      typeof entry.status === "string" &&
      typeof entry.createdAt === "string",
  )
}

function isClarificationRequestLike(value: unknown): value is CodevalancheClarificationRequestLike {
  const request = value as Partial<CodevalancheClarificationRequestLike> | null
  return Boolean(
    request &&
      typeof request.pausedRunId === "string" &&
      typeof request.workspaceId === "string" &&
      typeof request.prompt === "string" &&
      typeof request.createdAt === "string" &&
      Array.isArray(request.questions),
  )
}

export function buildCodevalancheRunAdapterDefaults(input: {
  runId: string
  runKind?: CodevalancheRunKind
  workspaceId: string
  conversationId: string
  actor?: CodevalancheRunActor
  permissionMode?: CodevalancheRunPermissionMode
  modelId?: string | null
  parentRunId?: string | null
  timestamp?: string
}): CodevalancheRunAdapterDefaults {
  const actor = input.actor || { id: "local-user", kind: "local_user" }
  return {
    runId: toCodevalancheRunId(input.runId),
    runKind: input.runKind || "main",
    context: {
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      actor,
      permissionMode: input.permissionMode || "unknown",
      modelId: input.modelId || null,
      parentRunId: input.parentRunId ? toCodevalancheRunId(input.parentRunId) : null,
    },
    actor,
    redaction: CODEVALANCHE_RUN_DEFAULT_REDACTION,
    timestamp: input.timestamp,
  }
}
