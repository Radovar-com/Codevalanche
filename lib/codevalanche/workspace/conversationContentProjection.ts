import {
  hashCodevalancheConversationTurnValue,
  stableCodevalancheConversationTurnJson,
  type CodevalancheConversationAcceptedTurn,
  type CodevalancheConversationTurnLedgerSnapshot,
} from "./conversationTurnLedgerContract.ts"
import type { CodevalancheWorkspaceRunConversationMessage as CodevalancheWorkspaceConversationMessage } from "./workspaceConversationMessages.ts"
import type {
  CodevalancheWorkspaceAgentLoopRun,
  CodevalancheWorkspaceAssistantTurn,
} from "./workspaceSchemas.ts"
import { normalizeConversationId } from "./workspaceConversations.ts"
import { isCodevalancheAgentDefaultRunChoice } from "../../agent/codevalancheAgentRunSelection.ts"

export type CodevalancheConversationCanonicalEvidence =
  | Readonly<{
      state: "available"
      snapshot: CodevalancheConversationTurnLedgerSnapshot
    }>
  | Readonly<{
      state: "missing" | "unavailable"
    }>

export type CodevalancheConversationContentProjection = Readonly<{
  canonicalEvidenceState: CodevalancheConversationCanonicalEvidence["state"]
  externalConversationEpoch: string
  visiblePersistedMessages: readonly CodevalancheWorkspaceConversationMessage[]
  visibleAssistantTurns: readonly CodevalancheWorkspaceAssistantTurn[]
  visibleAgentLoopRuns: readonly CodevalancheWorkspaceAgentLoopRun[]
}>

type CoordinatedAgentLoopRun = CodevalancheWorkspaceAgentLoopRun & {
  driverRunId?: unknown
}

type ExternalContentRecord = Readonly<{
  source: "persisted-message" | "assistant-history" | "agent-loop-history"
  id: string
  createdAt: string
  contentHash: string
}>

/**
 * Derives both the user-visible conversation projection and the provider-neutral
 * epoch used to invalidate stale provider sessions. Canonical acceptance is the
 * only proof that a coordinated run may be projected; legacy pre-ledger runs
 * remain visible for backwards compatibility.
 */
export function buildCodevalancheConversationContentProjection(input: {
  tenantId: string
  workspaceId: string
  conversationId: string
  persistedMessages: readonly CodevalancheWorkspaceConversationMessage[]
  assistantTurns: readonly CodevalancheWorkspaceAssistantTurn[]
  agentLoopRuns: readonly CodevalancheWorkspaceAgentLoopRun[]
  canonicalEvidence: CodevalancheConversationCanonicalEvidence
}): CodevalancheConversationContentProjection {
  const conversationId = normalizeConversationId(input.conversationId)
  const evidence = normalizeCanonicalEvidence({
    tenantId: input.tenantId,
    workspaceId: input.workspaceId,
    conversationId,
    evidence: input.canonicalEvidence,
  })
  const acceptedTurns = evidence.state === "available"
    ? evidence.snapshot.acceptedTurns
    : []
  const acceptedByRunId = new Map<string, CodevalancheConversationAcceptedTurn>(
    acceptedTurns.map((turn) => [turn.runId, turn]),
  )
  const selectedRuns = input.agentLoopRuns.filter(
    (run) => normalizeConversationId(run.conversationId) === conversationId,
  )
  const hiddenCoordinatedRunIds = new Set<string>()
  const visibleAgentLoopRuns = selectedRuns.filter((run) => {
    const driverRunId = readCodevalancheCoordinatedRunDriverRunId(run)
    if (!driverRunId) return true
    const accepted = acceptedByRunId.get(run.id)
    const visible = Boolean(accepted && accepted.driverRunId === driverRunId)
    if (!visible) hiddenCoordinatedRunIds.add(run.id)
    return visible
  })

  const selectedMessages = dedupeProjectionMessages(
    input.persistedMessages.filter(
      (message) => normalizeConversationId(message.conversationId) === conversationId,
    ),
    acceptedByRunId,
  )
  const visiblePersistedMessages = selectedMessages.filter(
    (message) => !message.runId || !hiddenCoordinatedRunIds.has(message.runId),
  )
  const selectedAssistantTurns = input.assistantTurns.filter(
    (turn) => normalizeConversationId(turn.conversationId) === conversationId,
  )
  const visibleAssistantTurns = selectedAssistantTurns.filter(
    (turn) => !hiddenCoordinatedRunIds.has(turn.id),
  )

  const externalRecords: ExternalContentRecord[] = []
  for (const message of selectedMessages) {
    if (message.runId && hiddenCoordinatedRunIds.has(message.runId)) continue
    const accepted = message.runId ? acceptedByRunId.get(message.runId) : null
    if (accepted && isCanonicalMessageMirror(message, accepted)) continue
    externalRecords.push(buildExternalRecord("persisted-message", message.id, message.createdAt, {
      conversationId,
      role: message.role,
      title: message.title,
      body: message.body,
      modelId: message.modelId,
      ...(isCodevalancheAgentDefaultRunChoice(message.modelChoice) ? { modelChoice: message.modelChoice, effectiveModelId: message.effectiveModelId ?? null } : {}),
      runId: message.runId,
      runStatus: message.runStatus,
    }))
  }
  for (const turn of selectedAssistantTurns) {
    if (hiddenCoordinatedRunIds.has(turn.id)) continue
    if (acceptedByRunId.has(turn.id)) continue
    externalRecords.push(buildExternalRecord("assistant-history", turn.id, turn.createdAt, {
      conversationId,
      prompt: turn.prompt,
      summary: turn.summary,
      changedPaths: [...turn.changedPaths].sort(),
      modelId: turn.modelId,
      fallbackUsed: turn.fallbackUsed,
    }))
  }
  for (const run of selectedRuns) {
    if (readCodevalancheCoordinatedRunDriverRunId(run) && hiddenCoordinatedRunIds.has(run.id)) continue
    if (acceptedByRunId.has(run.id)) continue
    externalRecords.push(buildExternalRecord("agent-loop-history", run.id, run.completedAt, {
      conversationId,
      driverRunId: readCodevalancheCoordinatedRunDriverRunId(run),
      prompt: run.prompt,
      displayPrompt: run.displayPrompt ?? null,
      summary: run.summary,
      status: run.status,
      modelId: run.modelId,
      executedModelId: run.modelRouting?.executedModelId ?? null,
      reasoningEffort: run.reasoningEffort ?? run.replay?.model.reasoningEffort ?? null,
      mode: run.mode,
      requestedMode: run.modeResolution.requestedMode,
      effectiveMode: run.modeResolution.effectiveMode,
      fallbackUsed: run.fallbackUsed,
      changedPaths: [...run.changedPaths].sort(),
      startedAt: run.startedAt,
      completedAt: run.completedAt,
    }))
  }

  externalRecords.sort((left, right) =>
    left.createdAt.localeCompare(right.createdAt) ||
    left.source.localeCompare(right.source) ||
    left.id.localeCompare(right.id) ||
    left.contentHash.localeCompare(right.contentHash)
  )
  const externalConversationEpoch = hashCodevalancheConversationTurnValue(
    stableCodevalancheConversationTurnJson([
      "codevalanche-external-conversation-content-v1",
      externalRecords,
    ]),
  )

  return Object.freeze({
    canonicalEvidenceState: evidence.state,
    externalConversationEpoch,
    visiblePersistedMessages: Object.freeze([...visiblePersistedMessages]),
    visibleAssistantTurns: Object.freeze([...visibleAssistantTurns]),
    visibleAgentLoopRuns: Object.freeze([...visibleAgentLoopRuns]),
  })
}

function readCodevalancheCoordinatedRunDriverRunId(
  run: CodevalancheWorkspaceAgentLoopRun,
): string | null {
  const value = (run as CoordinatedAgentLoopRun).driverRunId
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null
}

function normalizeCanonicalEvidence(input: {
  tenantId: string
  workspaceId: string
  conversationId: string
  evidence: CodevalancheConversationCanonicalEvidence
}): CodevalancheConversationCanonicalEvidence {
  if (input.evidence.state !== "available") return input.evidence
  if (input.evidence.snapshot.repairedTornTail) {
    return Object.freeze({ state: "unavailable" as const })
  }
  const identity = input.evidence.snapshot.identity
  if (identity.tenantId !== input.tenantId ||
    identity.workspaceId !== input.workspaceId ||
    normalizeConversationId(identity.conversationId) !== input.conversationId) {
    return Object.freeze({ state: "unavailable" as const })
  }
  return input.evidence
}

function isCanonicalMessageMirror(
  message: CodevalancheWorkspaceConversationMessage,
  accepted: CodevalancheConversationAcceptedTurn,
): boolean {
  // Exact accepted-turn metadata cannot attest a model-less configuration tuple.
  if (isCodevalancheAgentDefaultRunChoice(message.modelChoice)) return false
  const canonical = message.role === "user"
    ? accepted.userMessage
    : accepted.assistantMessage
  return message.body === canonical.body &&
    (!message.modelId ||
      message.modelId === accepted.executed.selectedModelId ||
      message.modelId === accepted.executed.executedModelId) &&
    (!message.runStatus || message.runStatus === accepted.executed.terminalStatus)
}

function dedupeProjectionMessages(
  messages: readonly CodevalancheWorkspaceConversationMessage[],
  acceptedByRunId: ReadonlyMap<string, CodevalancheConversationAcceptedTurn>,
): CodevalancheWorkspaceConversationMessage[] {
  const byStableRole = new Map<string, CodevalancheWorkspaceConversationMessage>()
  for (const message of messages) {
    const key = `${normalizeConversationId(message.conversationId)}:${message.id}:${message.role}`
    const prior = byStableRole.get(key)
    byStableRole.set(
      key,
      prior ? pickProjectionMessage(prior, message, acceptedByRunId) : message,
    )
  }
  return [...byStableRole.values()].sort((left, right) => {
    const timeOrder = left.createdAt.localeCompare(right.createdAt)
    if (timeOrder !== 0) return timeOrder
    if (left.runId && left.runId === right.runId && left.role !== right.role) {
      return left.role === "user" ? -1 : 1
    }
    return left.id.localeCompare(right.id)
  })
}

function pickProjectionMessage(
  left: CodevalancheWorkspaceConversationMessage,
  right: CodevalancheWorkspaceConversationMessage,
  acceptedByRunId: ReadonlyMap<string, CodevalancheConversationAcceptedTurn>,
): CodevalancheWorkspaceConversationMessage {
  const leftAccepted = left.runId ? acceptedByRunId.get(left.runId) : null
  const rightAccepted = right.runId ? acceptedByRunId.get(right.runId) : null
  const leftExact = Boolean(leftAccepted && isCanonicalMessageMirror(left, leftAccepted))
  const rightExact = Boolean(rightAccepted && isCanonicalMessageMirror(right, rightAccepted))
  if (leftExact !== rightExact) return rightExact ? right : left
  if (Boolean(leftAccepted) !== Boolean(rightAccepted)) return rightAccepted ? right : left
  if (Boolean(left.runId) !== Boolean(right.runId)) return right.runId ? right : left
  if (Boolean(left.runStatus) !== Boolean(right.runStatus)) return right.runStatus ? right : left
  return right.createdAt >= left.createdAt ? right : left
}

function buildExternalRecord(
  source: ExternalContentRecord["source"],
  id: string,
  createdAt: string,
  content: unknown,
): ExternalContentRecord {
  return Object.freeze({
    source,
    id,
    createdAt,
    contentHash: hashCodevalancheConversationTurnValue(stableCodevalancheConversationTurnJson(content)),
  })
}
