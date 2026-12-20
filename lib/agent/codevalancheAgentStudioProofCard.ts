import { formatCodevalancheAgentEnginePostureDetail } from "./codevalancheAgentStudioEngineProjection.ts"
import type {
  CodevalancheAgentExternalDiffDecisionProjection,
  CodevalancheAgentRunState,
  CodevalancheAgentToolCallProjection,
} from "./codevalancheAgentPlatformKernel.ts"
import { formatCodevalancheAgentUserFacingError } from "./codevalancheAgentErrorPresentation.ts"
import {
  buildExternalDiffPreview,
  buildWorkspaceMutationAuditPreview,
  findLatestExternalAgentToolCall,
  normalizeComparablePath,
} from "./codevalancheAgentStudioProjectionExternalPreview.ts"
import { redactCodevalancheAgentStudioProjectionText } from "./codevalancheAgentStudioProjectionRedaction.ts"
import { applyProofClaimWaivers, sanitizeProjectionClaimWaiver } from "./codevalancheAgentStudioProofWaiver.ts"
import { buildExternalAgentModelIdentityProofClaim } from "./codevalancheAgentExternalAgentIdentity.ts"
import { deriveCodevalancheNativeExternalDiffVerification } from "./codevalancheAgentVerificationDerivation.ts"
import type {
  CodevalancheAgentStudioExternalDiffPreview,
  CodevalancheAgentStudioExternalDiffDecision,
  CodevalancheAgentStudioProofClaimStatus,
  CodevalancheAgentStudioProofClaim,
  CodevalancheAgentStudioProofCardStatus,
  CodevalancheAgentStudioProofCard,
} from "./codevalancheAgentStudioProjectionTypes.ts"

function summarizeCodevalancheAgentStudioNativeCommandEvidence(
  state: CodevalancheAgentRunState,
  externalToolCall: CodevalancheAgentToolCallProjection | null,
): {
  toolCallId: string
  commandCount: number
  exitZeroCount: number
  nonzeroExitCount: number
} | null {
  if (
    !externalToolCall
    || externalToolCall.capabilityId !== "external_agent.run"
    || externalToolCall.providerId !== "external-agent"
    || (externalToolCall.status !== "resolved" && externalToolCall.status !== "failed")
  ) {
    return null
  }
  if (!buildWorkspaceMutationAuditPreview(externalToolCall, state)) return null
  const seenItemIds = new Set<string>()
  let commandCount = 0
  let exitZeroCount = 0
  let nonzeroExitCount = 0
  for (const evidence of state.evidence) {
    if (
      evidence.toolCallId !== externalToolCall.toolCallId
      || evidence.capabilityId !== "external_agent.run"
      || evidence.providerId !== "external-agent"
      || (evidence.kind !== "artifact" && evidence.kind !== "stream_json")
    ) {
      continue
    }
    const parsed = parseCodevalancheAgentStudioJsonRecord(evidence.content)
    if (
      !parsed
      || !isCodevalancheAgentHarnessSemanticEventSchema(parsed.schema)
      || parsed.harnessId !== "codex"
      || parsed.eventType !== "item/completed"
    ) {
      continue
    }
    const raw = parsed.raw && typeof parsed.raw === "object" && !Array.isArray(parsed.raw)
      ? parsed.raw as Record<string, unknown>
      : null
    const details = raw?.item
    if (
      !details
      || typeof details !== "object"
      || Array.isArray(details)
      || (details as { type?: unknown }).type !== "commandExecution"
    ) {
      continue
    }
    const itemId = typeof (details as { id?: unknown }).id === "string"
      ? String((details as { id: string }).id).trim()
      : ""
    if (!itemId || seenItemIds.has(itemId)) continue
    const command = (details as { command?: unknown }).command
    const exitCode = (details as { exitCode?: unknown }).exitCode
    const detailStatus = (details as { status?: unknown }).status
    if (
      typeof command !== "string"
      || !command.trim()
      || (detailStatus !== "completed" && detailStatus !== "failed")
      || typeof exitCode !== "number"
      || !Number.isInteger(exitCode)
    ) {
      continue
    }
    seenItemIds.add(itemId)
    commandCount += 1
    if (exitCode === 0) exitZeroCount += 1
    else nonzeroExitCount += 1
  }
  return commandCount > 0
    ? {
        toolCallId: externalToolCall.toolCallId,
        commandCount,
        exitZeroCount,
        nonzeroExitCount,
      }
    : null
}

export function buildCodevalancheAgentStudioProofCard(input: {
  state: CodevalancheAgentRunState
  externalDiff?: CodevalancheAgentStudioExternalDiffPreview | null
  externalDiffDecision?: CodevalancheAgentStudioExternalDiffDecision | null
}): CodevalancheAgentStudioProofCard {
  const state = input.state
  const externalToolCall = findLatestExternalAgentToolCall(state.toolCalls)
  const externalDiff = input.externalDiff ?? buildExternalDiffPreview(externalToolCall || emptyToolCall(), state.evidence)
  const externalDiffDecision = input.externalDiffDecision ?? (externalDiff
    ? buildExternalDiffDecisionPreview(findLatestExternalDiffDecision(state.externalDiffDecisions, externalDiff))
    : null)
  const claims: CodevalancheAgentStudioProofClaim[] = []

  if (state.engine?.selectedModelId) {
    const enginePosture = formatCodevalancheAgentEnginePostureDetail(state.engine)
    claims.push({
      id: "engine_selected",
      claim: "Selected engine and cost posture were recorded when the run started.",
      status: "verified",
      evidenceRefs: [`engine:${redactCodevalancheAgentStudioProjectionText(state.engine.selectedModelId)}`],
      note: redactCodevalancheAgentStudioProjectionText(enginePosture || `source:${state.engine.source}`),
    })
  }

  const externalModelIdentityClaim = buildExternalAgentModelIdentityProofClaim(externalToolCall, redactCodevalancheAgentStudioProjectionText)
  if (externalModelIdentityClaim) claims.push(externalModelIdentityClaim)
  if (externalDiff) {
    claims.push({
      id: "external_diff_artifact",
      claim: "Sandbox run produced proposed workspace changes.",
      status: "verified",
      evidenceRefs: [externalDiff.artifactId],
      note: `${externalDiff.changedPaths.length} changed path(s) extracted from diff.`,
    })
    claims.push({
      id: "external_diff_paths",
      claim: "Changed files are known before apply.",
      status: externalDiff.changedPaths.length > 0 ? "verified" : "unverified",
      evidenceRefs: externalDiff.changedPaths,
      note: externalDiff.changedPaths.length > 0 ? null : "No changed path could be extracted from the diff.",
    })
    claims.push({
      id: "external_agent_evidence",
      claim: "Workspace evidence was captured while changes were prepared.",
      status: externalDiff.evidenceCount > 0 ? "verified" : "unverified",
      evidenceRefs: [`evidence_count:${externalDiff.evidenceCount}`],
      note: externalDiff.evidenceCount > 0 ? null : "No external evidence stream was captured.",
    })
  }

  if (externalToolCall?.workerBoundary && !externalToolCall.workerBoundary.clean) {
    claims.push({
      id: "worker_boundary",
      claim: "External worker output stayed inside the proposal boundary.",
      status: "unverified",
      evidenceRefs: [externalToolCall.toolCallId],
      note: `Worker attempted out-of-contract fields: ${externalToolCall.workerBoundary.strippedFields.join(", ")}.`,
    })
  }

  const verification = findLatestVerificationToolCall(state.toolCalls, externalDiff)
  const nativeVerification = externalDiff
    ? deriveCodevalancheAgentStudioNativeExternalDiffVerification(state, externalDiff)
    : null
  const nativeCommandEvidence = summarizeCodevalancheAgentStudioNativeCommandEvidence(
    state,
    externalToolCall,
  )
  if (verification) {
    const exitCode = readCodevalancheAgentToolCallExitCode(verification)
    const failed = verification.status === "failed" || (typeof exitCode === "number" && exitCode !== 0)
    claims.push({
      id: "verification_command",
      claim: "Verification command completed after the agent run.",
      status: failed ? "failed" : readCodevalancheAgentToolCallDerivationOutcome(verification) === "unavailable"
        ? "unknown"
        : verification.status === "resolved"
          ? "verified"
          : "unverified",
      evidenceRefs: [verification.toolCallId],
      note: failed
        ? formatCodevalancheAgentUserFacingError(verification.error?.message || `Exit code ${exitCode ?? "unknown"}.`)
        : readCodevalancheAgentToolCallDerivationOutcome(verification) === "unavailable"
          ? "Verification ran, but its source material was unavailable."
        : null,
    })
  } else if (nativeVerification?.outcome === "verified" && externalDiff) {
    claims.push({
      id: "verification_command",
      claim: "Native verification command completed after the file change.",
      status: "verified",
      evidenceRefs: [externalDiff.toolCallId],
      note: null,
    })
  } else if (!externalDiff && nativeCommandEvidence) {
    claims.push({
      id: "verification_command",
      claim: "Native command execution evidence was captured during the agent run.",
      status: "unknown",
      evidenceRefs: [
        nativeCommandEvidence.toolCallId,
        `command_execution_count:${nativeCommandEvidence.commandCount}`,
        `exit_zero_count:${nativeCommandEvidence.exitZeroCount}`,
        `nonzero_exit_count:${nativeCommandEvidence.nonzeroExitCount}`,
      ],
      note: `${nativeCommandEvidence.commandCount} completed native ${
        nativeCommandEvidence.commandCount === 1 ? "command" : "commands"
      } recorded: ${nativeCommandEvidence.exitZeroCount} exited 0; ${
        nativeCommandEvidence.nonzeroExitCount
      } exited non-zero. No explicit verification outcome was bound.`,
    })
  } else if (externalDiff || state.runId) {
    claims.push({
      id: "verification_command",
      claim: "Verification command completed after the agent run.",
      status: "unverified",
      evidenceRefs: [],
      note: "No build, test, preview, or terminal verification evidence is attached yet.",
    })
  }

  if (state.status === "failed") {
    claims.push({
      id: "run_failed",
      claim: "Run failed.",
      status: "failed",
      evidenceRefs: [],
      note: formatCodevalancheAgentUserFacingError(state.failedReason || "No failure reason was recorded."),
    })
  }

  if (externalDiffDecision) {
    const failed = externalDiffDecision.result === "blocked" || externalDiffDecision.result === "failed"
    claims.push({
      id: "external_diff_decision",
      claim: "Change review decision was recorded in the run log.",
      status: failed ? "failed" : externalDiffDecision.result ? "verified" : "unverified",
      evidenceRefs: [
        externalDiffDecision.approvalId,
        externalDiffDecision.artifactId,
        externalDiffDecision.diffSha256 ? `sha256:${externalDiffDecision.diffSha256}` : "sha256:missing",
      ],
      note: failed
        ? formatCodevalancheAgentUserFacingError(externalDiffDecision.error || "Change review failed.")
        : formatCodevalancheAgentStudioExternalDiffDecisionNote(externalDiffDecision),
    })
  }

  const sanitizedClaims = applyProofClaimWaivers(claims, state.claimWaivers).map((claim) => ({
    ...claim,
    claim: redactCodevalancheAgentStudioProjectionText(claim.claim),
    evidenceRefs: claim.evidenceRefs.map(redactCodevalancheAgentStudioProjectionText),
    note: claim.note ? redactCodevalancheAgentStudioProjectionText(claim.note) : null,
    ...(claim.waiver ? { waiver: sanitizeProjectionClaimWaiver(claim.waiver) } : {}),
  }))

  const sortedClaims = sortCodevalancheAgentStudioProofClaims(sanitizedClaims)

  return {
    runId: state.runId,
    status: summarizeProofCardStatus(sortedClaims),
    claims: sortedClaims,
  }
}

function formatCodevalancheAgentStudioExternalDiffDecisionNote(
  decision: CodevalancheAgentStudioExternalDiffDecision,
): string {
  const result = decision.result || "requested"
  const sandbox = decision.disposedSandbox ? "sandbox discarded" : "sandbox retained"
  const workspace = decision.applied ? "workspace changed" : "workspace unchanged"
  return `${decision.decision}:${result}; ${workspace}; ${sandbox}`
}

export function isCodevalancheAgentHarnessSemanticEventSchema(value: unknown): boolean {
  return value === "codevalanche.harness_semantic_event.v1"
    || value === "creator.harness_semantic_event.v1"
}

export function parseCodevalancheAgentStudioJsonRecord(value: string | null): Record<string, unknown> | null {
  if (!value) return null
  try {
    const parsed = JSON.parse(value) as unknown
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch {
    return null
  }
}

export function findLatestExternalDiffDecision(
  decisions: CodevalancheAgentExternalDiffDecisionProjection[] = [],
  externalDiff: CodevalancheAgentStudioExternalDiffPreview,
): CodevalancheAgentExternalDiffDecisionProjection | null {
  for (const decision of [...decisions].reverse()) {
    if (decision.approvalId === externalDiff.approvalId || decision.toolCallId === externalDiff.toolCallId) {
      return decision
    }
  }
  return null
}

export function buildExternalDiffDecisionPreview(
  decision: CodevalancheAgentExternalDiffDecisionProjection | null,
): CodevalancheAgentStudioExternalDiffDecision | null {
  if (!decision) return null
  return {
    approvalId: redactCodevalancheAgentStudioProjectionText(decision.approvalId),
    toolCallId: redactCodevalancheAgentStudioProjectionText(decision.toolCallId),
    artifactId: redactCodevalancheAgentStudioProjectionText(decision.artifactId),
    decision: decision.decision,
    result: decision.result,
    applied: decision.applied,
    disposedSandbox: decision.disposedSandbox,
    worktreePath: decision.worktreePath ? redactCodevalancheAgentStudioProjectionText(decision.worktreePath) : null,
    changedPaths: decision.changedPaths.map(redactCodevalancheAgentStudioProjectionText),
    diffSha256: decision.diffSha256,
    requestedAt: decision.requestedAt,
    decidedAt: decision.decidedAt,
    error: decision.error ? redactCodevalancheAgentStudioProjectionText(decision.error) : undefined,
  }
}

function findLatestVerificationToolCall(
  toolCalls: CodevalancheAgentToolCallProjection[],
  externalDiff?: CodevalancheAgentStudioExternalDiffPreview | null,
): CodevalancheAgentToolCallProjection | null {
  const candidates: CodevalancheAgentToolCallProjection[] = []
  for (const toolCall of [...toolCalls].reverse()) {
    if (toolCall.capabilityId === "terminal.exec") {
      if (!externalDiff || isVerificationToolCallForExternalDiff(toolCall, externalDiff)) candidates.push(toolCall)
      continue
    }
    if (!externalDiff && toolCall.capabilityId === "preview") candidates.push(toolCall)
    if (!externalDiff && toolCall.capabilityId === "browser") candidates.push(toolCall)
  }
  if (!externalDiff) return candidates[0] || null
  return candidates.find(isCodevalancheAgentToolCallExecutionAttempted) || candidates[0] || null
}

function isCodevalancheAgentToolCallExecutionAttempted(toolCall: CodevalancheAgentToolCallProjection): boolean {
  if (toolCall.status === "resolved") return true
  return typeof readCodevalancheAgentToolCallExitCode(toolCall) === "number"
}

export function readCodevalancheAgentToolCallExitCode(toolCall: CodevalancheAgentToolCallProjection): number | null {
  if (typeof toolCall.exitCode === "number") return toolCall.exitCode
  const output = toolCall.output as { exitCode?: unknown } | null
  return typeof output?.exitCode === "number" ? output.exitCode : null
}

function readCodevalancheAgentToolCallDerivationOutcome(toolCall: CodevalancheAgentToolCallProjection): string | null {
  const output = toolCall.output as { derivation?: { outcome?: unknown } } | null
  if (typeof output?.derivation?.outcome === "string") return output.derivation.outcome
  const input = toolCall.input as { externalDiffVerification?: { derivation?: { outcome?: unknown } } } | null
  return typeof input?.externalDiffVerification?.derivation?.outcome === "string"
    ? input.externalDiffVerification.derivation.outcome
    : null
}

function isVerificationToolCallForExternalDiff(
  toolCall: CodevalancheAgentToolCallProjection,
  externalDiff: CodevalancheAgentStudioExternalDiffPreview,
): boolean {
  const input = toolCall.input as { cwd?: unknown } | undefined
  const cwd = typeof input?.cwd === "string" ? input.cwd : ""
  return normalizeComparablePath(cwd) === normalizeComparablePath(externalDiff.worktreePath)
}

export function deriveCodevalancheAgentStudioNativeExternalDiffVerification(
  state: CodevalancheAgentRunState,
  externalDiff: CodevalancheAgentStudioExternalDiffPreview,
) {
  const externalToolCall = state.toolCalls.find((toolCall) => (
    toolCall.toolCallId === externalDiff.toolCallId &&
    toolCall.capabilityId === "external_agent.run" &&
    toolCall.providerId === "external-agent"
  ))
  const output = externalToolCall?.output as { diffArtifact?: { content?: unknown } } | undefined
  return deriveCodevalancheNativeExternalDiffVerification({
    externalToolCall,
    evidence: state.evidence,
    changedPaths: externalDiff.changedPaths,
    unifiedDiff: typeof output?.diffArtifact?.content === "string" ? output.diffArtifact.content : "",
  })
}

function summarizeProofCardStatus(claims: CodevalancheAgentStudioProofClaim[]): CodevalancheAgentStudioProofCardStatus {
  if (claims.length === 0) return "empty"
  if (claims.some((claim) => claim.status === "failed")) return "failed"
  if (claims.every((claim) => claim.status === "verified")) {
    return claims.some((claim) => claim.waiver) ? "verified-with-waiver" : "verified"
  }
  return "partial"
}

function sortCodevalancheAgentStudioProofClaims(claims: CodevalancheAgentStudioProofClaim[]): CodevalancheAgentStudioProofClaim[] {
  return claims
    .map((claim, index) => ({ claim, index }))
    .sort((left, right) => {
      const priority = getCodevalancheAgentStudioProofClaimPriority(left.claim.status)
        - getCodevalancheAgentStudioProofClaimPriority(right.claim.status)
      return priority || left.index - right.index
    })
    .map((item) => item.claim)
}

function getCodevalancheAgentStudioProofClaimPriority(status: CodevalancheAgentStudioProofClaimStatus): number {
  if (status === "failed") return 0
  if (status === "unknown") return 1
  if (status === "unverified") return 2
  return 3
}

function emptyToolCall(): CodevalancheAgentToolCallProjection {
  return {
    toolCallId: "",
    capabilityId: "",
    providerId: "",
    status: "requested",
    cancelPolicy: "reversible",
    stdout: [],
    stderr: [],
  }
}
