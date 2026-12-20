/**
 * VERBATIM COPY of `lib/codevalanche/run-os/projectionMessageParts.ts` as it
 * stands in the INSTALLED build this lane rolls back to:
 *
 *   version   0.2.7187
 *   commit    8621dea8deb7a01cf551deb21e327cb73ea0d25f
 *   sha256    12911b799a3e6c1bcbaae610543797a24029171c3d87e440bf8f4468d35210e3
 *
 * The ONLY edit is the two type import specifiers, rewritten for this
 * directory; `contracts.ts` and `projectionTypes.ts` are byte-identical between
 * that commit and this HEAD, so the behaviour under test is the old build's own.
 *
 * WHY IT IS HERE. Lane P4 has to answer what the OLD build does with a file the
 * NEW build wrote, and the only honest way to answer is to RUN the old reader.
 * Restating what it "would" do is the class of claim this plan forbids.
 *
 * DO NOT EDIT to make a test pass. This file is a record of a shipped build.
 */
import type {
  CodevalancheRunEventEnvelope,
  CodevalancheRunEventPayload,
} from "../../../lib/codevalanche/run-os/contracts.ts"
import type {
  CodevalancheRunProjectedMessagePart,
  CodevalancheRunProjectedMessagePartKind,
  CodevalancheRunProjectedMessagePartStatus,
} from "../../../lib/codevalanche/run-os/projectionTypes.ts"

export function projectCodevalancheRunMessagePart(
  event: CodevalancheRunEventEnvelope,
  payload: CodevalancheRunEventPayload,
): CodevalancheRunProjectedMessagePart | null {
  if (payload.kind === "chat.message") {
    return messagePart(event, payload, {
      kind: "text",
      title: payload.title,
      body: payload.body,
      status: projectChatMessagePartStatus(payload.status),
      relatedId: payload.relatedId || String(event.runId),
      changedPaths: payload.changedPaths,
      metadata: { role: payload.role, messageId: payload.messageId },
    })
  }

  if (isCodevalancheRunToolPayload(payload)) {
    return messagePart(event, payload, {
      kind: "tool_call",
      title: payload.capabilityId,
      body: projectToolMessagePartBody(payload),
      status: projectToolMessagePartStatus(payload),
      relatedId: payload.toolCallId,
      changedPaths: [],
      metadata: {
        toolCallId: payload.toolCallId,
        capabilityId: payload.capabilityId,
        providerId: payload.providerId,
        exitCode: payload.kind === "tool.completed" ? payload.exitCode : null,
      },
    })
  }

  if (isCodevalancheRunApprovalPayload(payload)) {
    return messagePart(event, payload, {
      kind: "approval",
      title: payload.scope,
      body: payload.reason,
      status: projectApprovalMessagePartStatus(payload.kind),
      relatedId: payload.approvalId,
      changedPaths: [],
      metadata: {
        approvalId: payload.approvalId,
        grant: payload.grant,
        boundary: payload.boundary,
      },
    })
  }

  if (payload.kind === "question.requested") {
    return messagePart(event, payload, {
      kind: "question",
      title: payload.prompt || "Question requested",
      body: null,
      status: payload.blocksExecution ? "blocked" : "pending",
      relatedId: payload.questionId,
      changedPaths: [],
      metadata: {
        questionId: payload.questionId,
        questionCount: payload.questions.length,
        blocksExecution: payload.blocksExecution,
      },
    })
  }

  if (payload.kind === "question.answered") {
    return messagePart(event, payload, {
      kind: "question",
      title: "Question answered",
      body: null,
      status: "completed",
      relatedId: payload.questionId,
      changedPaths: [],
      metadata: {
        questionId: payload.questionId,
        answerCount: Object.keys(payload.answers).length,
      },
    })
  }

  if (payload.kind === "error.raised") {
    return messagePart(event, payload, {
      kind: "verification",
      title: payload.error.code,
      body: null,
      status: "failed",
      relatedId: null,
      changedPaths: [],
      metadata: {
        source: payload.source,
        recoverable: payload.recoverable,
      },
    })
  }

  if (payload.kind === "evidence.added") {
    return messagePart(event, payload, {
      kind: "evidence",
      title: payload.label,
      body: payload.uri,
      status: "completed",
      relatedId: payload.evidenceId,
      changedPaths: [],
      metadata: {
        evidenceId: payload.evidenceId,
        evidenceType: payload.evidenceType,
        toolCallId: payload.toolCallId,
        capabilityId: payload.capabilityId,
        providerId: payload.providerId,
        line: payload.line,
      },
    })
  }

  if (payload.kind === "diff_review.requested") {
    return messagePart(event, payload, {
      kind: "diff",
      title: payload.summary || "Diff review requested",
      body: null,
      status: "pending",
      relatedId: payload.artifactId,
      changedPaths: payload.changedPaths,
      metadata: {
        approvalId: payload.approvalId,
        toolCallId: payload.toolCallId,
        artifactId: payload.artifactId,
        diffSha256: payload.diffSha256,
      },
    })
  }

  if (payload.kind === "diff_review.decided") {
    return messagePart(event, payload, {
      kind: "diff",
      title: payload.decision,
      body: null,
      status: projectDiffReviewMessagePartStatus(payload.result),
      relatedId: payload.artifactId,
      changedPaths: payload.changedPaths,
      metadata: {
        approvalId: payload.approvalId,
        artifactId: payload.artifactId,
        decision: payload.decision,
        result: payload.result,
        applied: payload.applied,
        diffSha256: payload.diffSha256,
        errorCode: payload.error?.code || null,
      },
    })
  }

  if (payload.kind === "proof.added") {
    return messagePart(event, payload, {
      kind: "verification",
      title: payload.title,
      body: payload.summary,
      status: projectProofMessagePartStatus(payload.status),
      relatedId: payload.proofId,
      changedPaths: [],
      metadata: {
        proofId: payload.proofId,
        artifactCount: payload.artifacts.length,
      },
    })
  }

  if (payload.kind === "run.started" || payload.kind === "run.finished") {
    return messagePart(event, payload, {
      kind: "text",
      title: payload.kind === "run.started" ? "Run started" : "Run finished",
      body: payload.summary,
      status: payload.kind === "run.started" ? "running" : "completed",
      relatedId: String(event.runId),
      changedPaths: [],
      metadata: {},
    })
  }

  if (payload.kind === "run.cancel.requested" || payload.kind === "run.cancelled") {
    return messagePart(event, payload, {
      kind: "text",
      title: payload.kind === "run.cancel.requested" ? "Cancel requested" : "Run cancelled",
      body: payload.reason,
      status: payload.kind === "run.cancel.requested" ? "blocked" : "failed",
      relatedId: String(event.runId),
      changedPaths: [],
      metadata: {},
    })
  }

  if (payload.kind === "plan.proposed" || payload.kind === "plan.updated") {
    return messagePart(event, payload, {
      kind: "text",
      title: payload.goal,
      body: payload.summary,
      status: projectPlanMessagePartStatus(payload.steps),
      relatedId: payload.planId,
      changedPaths: [],
      metadata: {
        planId: payload.planId,
        providerId: payload.providerId,
        stepCount: payload.steps.length,
      },
    })
  }

  if (payload.kind === "progress.updated") {
    return messagePart(event, payload, {
      kind: "text",
      title: payload.label,
      body: payload.message,
      status: payload.percent === 100 ? "completed" : "running",
      relatedId: payload.phase,
      changedPaths: [],
      metadata: {
        phase: payload.phase,
        percent: payload.percent,
      },
    })
  }

  if (payload.kind === "preview.updated") {
    return messagePart(event, payload, {
      kind: "evidence",
      title: `Preview ${payload.status}`,
      body: payload.summary,
      status: projectPreviewMessagePartStatus(payload.status),
      relatedId: payload.previewId,
      changedPaths: [],
      metadata: {
        previewId: payload.previewId,
        previewStatus: payload.status,
        urlKnown: Boolean(payload.url),
      },
    })
  }

  if (payload.kind === "budget.updated") {
    return messagePart(event, payload, {
      kind: "verification",
      title: payload.metric,
      body: payload.message,
      status: payload.severity === "blocked" ? "blocked" : payload.severity === "warning" ? "warning" : "completed",
      relatedId: payload.budgetId,
      changedPaths: [],
      metadata: {
        budgetId: payload.budgetId,
        metric: payload.metric,
        current: payload.current,
        limit: payload.limit,
      },
    })
  }

  if (payload.kind === "coordination.paused" || payload.kind === "coordination.resumed") {
    return messagePart(event, payload, {
      kind: "text",
      title: payload.kind === "coordination.paused" ? payload.reason : "Coordination resumed",
      body: payload.summary,
      status: payload.kind === "coordination.paused" ? "blocked" : "completed",
      relatedId: payload.coordinationId,
      changedPaths: [],
      metadata: {
        coordinationId: payload.coordinationId,
        blockingRunCount: payload.kind === "coordination.paused" ? payload.blockingRunIds.length : 0,
      },
    })
  }

  return null
}

function messagePart(
  event: CodevalancheRunEventEnvelope,
  payload: CodevalancheRunEventPayload,
  input: {
    kind: CodevalancheRunProjectedMessagePartKind
    title: string
    body: string | null
    status: CodevalancheRunProjectedMessagePartStatus
    relatedId: string | null
    changedPaths: readonly string[]
    metadata: Record<string, string | number | boolean | null | undefined>
  },
): CodevalancheRunProjectedMessagePart {
  return {
    id: `part:${event.runId}:${event.seq}`,
    runId: String(event.runId),
    seq: event.seq,
    kind: input.kind,
    eventKind: payload.kind,
    title: input.title,
    body: input.body,
    status: input.status,
    relatedId: input.relatedId,
    changedPaths: [...input.changedPaths],
    createdAt: event.timestamp,
    metadata: compactMetadata(input.metadata),
  }
}

function compactMetadata(
  metadata: Record<string, string | number | boolean | null | undefined>,
): Record<string, string | number | boolean | null> {
  return Object.fromEntries(
    Object.entries(metadata).filter((entry): entry is [string, string | number | boolean | null] => entry[1] !== undefined),
  )
}

function projectChatMessagePartStatus(
  status: Extract<CodevalancheRunEventPayload, { kind: "chat.message" }>["status"],
): CodevalancheRunProjectedMessagePartStatus {
  if (status === "pending") return "pending"
  if (status === "streaming") return "running"
  if (status === "failed") return "failed"
  return "completed"
}

function projectToolMessagePartStatus(
  payload: Extract<CodevalancheRunEventPayload, { kind: `tool.${string}` }>,
): CodevalancheRunProjectedMessagePartStatus {
  if (payload.kind === "tool.requested") return "pending"
  if (payload.kind === "tool.started" || payload.kind === "tool.output") return "running"
  if (payload.kind === "tool.failed") return "failed"
  return "completed"
}

function projectToolMessagePartBody(
  payload: Extract<CodevalancheRunEventPayload, { kind: `tool.${string}` }>,
): string | null {
  if (payload.kind === "tool.output") return payload.channel
  if (payload.kind === "tool.completed") return typeof payload.exitCode === "number" ? `exit ${payload.exitCode}` : "completed"
  if (payload.kind === "tool.failed") return payload.error.code
  return null
}

function projectApprovalMessagePartStatus(
  kind: Extract<CodevalancheRunEventPayload, { kind: `approval.${string}` }>["kind"],
): CodevalancheRunProjectedMessagePartStatus {
  if (kind === "approval.requested") return "pending"
  if (kind === "approval.rejected") return "failed"
  return "completed"
}

function projectDiffReviewMessagePartStatus(
  result: Extract<CodevalancheRunEventPayload, { kind: "diff_review.decided" }>["result"],
): CodevalancheRunProjectedMessagePartStatus {
  if (result === "failed") return "failed"
  if (result === "rejected") return "blocked"
  return "completed"
}

function projectProofMessagePartStatus(
  status: Extract<CodevalancheRunEventPayload, { kind: "proof.added" }>["status"],
): CodevalancheRunProjectedMessagePartStatus {
  if (status === "passed") return "completed"
  if (status === "failed") return "failed"
  if (status === "warning") return "warning"
  return "unknown"
}

function projectPlanMessagePartStatus(
  steps: Extract<CodevalancheRunEventPayload, { kind: "plan.proposed" | "plan.updated" }>["steps"],
): CodevalancheRunProjectedMessagePartStatus {
  if (steps.some((step) => step.status === "failed")) return "failed"
  if (steps.length > 0 && steps.every((step) => step.status === "completed" || step.status === "skipped")) return "completed"
  if (steps.some((step) => step.status === "in_progress")) return "running"
  return "pending"
}

function projectPreviewMessagePartStatus(
  status: Extract<CodevalancheRunEventPayload, { kind: "preview.updated" }>["status"],
): CodevalancheRunProjectedMessagePartStatus {
  if (status === "ready" || status === "stopped") return "completed"
  if (status === "failed") return "failed"
  if (status === "stale") return "warning"
  return "running"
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
