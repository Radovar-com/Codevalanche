import { runState, statePolicy } from "../../../lib/agent/codevalanchePassiveReads.ts"
import { invalidRunId } from "../../../lib/agent/codevalancheRunRecoveryRead.ts"
import { requestCodevalancheRoute } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import {
  buildExternalDiffPreview,
  buildWorkspaceMutationAuditPreview,
} from "@/lib/agent/codevalancheAgentStudioProjectionExternalPreview.ts"
import { redactCodevalancheAgentStudioProjectionText } from "@/lib/agent/codevalancheAgentStudioProjectionRedaction.ts"
import { isRecord } from "../../../lib/isRecord.ts"
import { agentMessageRoutes } from "../../../lib/generated/contracts/agent-message/index.ts"

const NATIVE_WORKSPACE_OBSERVATION_FORMAT = "codevalanche.native_workspace_observation.v1"

export type CodevalancheStudioRunDiffInspectionTarget = {
  readonly workspaceId: string | null
  readonly conversationId: string | null
  readonly runId: string | null
  readonly artifactId: string | null
}

export type CodevalancheStudioRunDiffInspectionResult =
  | { readonly status: "ready"; readonly diff: string; readonly changedPaths: readonly string[] }
  | { readonly status: "unavailable" }
  /**
   * The engine did not answer, or answered that it could not right now (28 Nov
   * 2026): unlike `unavailable`, asking again can help, so the dialog offers
   * Retry. `timeout` is the shared door's time limit.
   */
  | { readonly status: "failed"; readonly reason: "timeout" | "unreachable" }

/**
 * Read only the exact persisted run and artifact requested by the Changes row.
 * This intentionally has no workspace-latest or active-run fallback.
 */
export async function readCodevalancheStudioRunDiffInspection(
  target: CodevalancheStudioRunDiffInspectionTarget,
): Promise<CodevalancheStudioRunDiffInspectionResult> {
  const { workspaceId, conversationId, runId, artifactId } = target
  if (!workspaceId || !conversationId || !runId || invalidRunId(runId) || !artifactId) return { status: "unavailable" }

  try {
    let response: Response
    try {
      response = await requestCodevalancheRoute(agentMessageRoutes["runs.read"].path(runId), {
        cache: "no-store",
        method: agentMessageRoutes["runs.read"].method,
        timeoutMs: statePolicy.deadlines.inspection.value,
      })
    } catch (error) {
      const timedOut = (error as { code?: unknown } | null)?.code === "native_request_timeout"
      return { status: "failed", reason: timedOut ? "timeout" : "unreachable" }
    }
    if (response.status >= 500) return { status: "failed", reason: "unreachable" }
    if (!response.ok || response.status !== 200) return { status: "unavailable" }
    const state = readInspectableRunState(runState(response.ok, await response.json(), runId))
    if (
      !state
      || state.runId !== runId
      || state.workspace?.id !== workspaceId
      || state.workspace?.conversationId !== conversationId
    ) return { status: "unavailable" }

    // Do not display whichever copy came first if multiple calls claim this artifact.
    const owners = state.toolCalls.filter(({ toolCallId, output }) => {
      const diff = isRecord(output.diffArtifact) ? output.diffArtifact : null
      const audit = isRecord(output.workspaceMutationAudit) ? output.workspaceMutationAudit : null
      return (diff && (readString(diff.artifactId) || `diff_${toolCallId}`) === artifactId) ||
        (audit && readString(audit.artifactId) === artifactId)
    })
    if (owners.length > 1) return { status: "unavailable" }

    for (const toolCall of state.toolCalls) {
      const { output } = toolCall

      const audit = isRecord(output.workspaceMutationAudit) ? output.workspaceMutationAudit : null
      const diffArtifact = isRecord(output.diffArtifact) ? output.diffArtifact : null
      if (diffArtifact && diffArtifact.unavailable !== undefined && typeof diffArtifact.unavailable !== "boolean") {
        if (audit?.format === NATIVE_WORKSPACE_OBSERVATION_FORMAT) return { status: "unavailable" }
        continue
      }
      if (audit?.format === NATIVE_WORKSPACE_OBSERVATION_FORMAT) {
        const projectedAudit = buildWorkspaceMutationAuditPreview(toolCall, state)
        const projectedArtifactId = projectedAudit?.artifactId ?? null
        const artifactId = readString(diffArtifact?.artifactId)
        const derivedArtifactId = artifactId || `diff_${toolCall.toolCallId}`
        const exactAuditOrArtifact = target.artifactId === projectedArtifactId
          || target.artifactId === artifactId
          || target.artifactId === derivedArtifactId
        if (
          !projectedAudit
          || projectedAudit.status !== "captured"
          || projectedArtifactId !== readString(audit.artifactId)
          || projectedAudit.workspaceId !== workspaceId
          || !exactAuditOrArtifact
          || diffArtifact?.format !== "unified_diff"
          || typeof diffArtifact.content !== "string"
          || diffArtifact.unavailable === true
          || !diffArtifact.content.trim()
        ) return { status: "unavailable" }

        // The production projection accepts this native audit only after it
        // binds the actual sibling diff bytes to audit.diffSha256 and paths.
        // Redact the complete preserved bytes for display after that check.
        return {
          status: "ready",
          diff: redactCodevalancheAgentStudioProjectionText(diffArtifact.content),
          changedPaths: projectedAudit.changedPaths,
        }
      }

      if (!diffArtifact || typeof diffArtifact.content !== "string"
        || (diffArtifact.artifactId != null && typeof diffArtifact.artifactId !== "string")
        || (output.worktreePath != null && typeof output.worktreePath !== "string")) continue
      const external = buildExternalDiffPreview(toolCall, state.evidence)
      if (
        diffArtifact?.unavailable !== true
        && external?.artifactId === target.artifactId
        && external.unifiedDiff.trim()
      ) {
        return {
          status: "ready",
          diff: external.unifiedDiff,
          changedPaths: external.changedPaths,
        }
      }

      if (audit && readString(audit.artifactId) === target.artifactId) {
        const projectedAudit = buildWorkspaceMutationAuditPreview(toolCall, state)
        if (
          !projectedAudit
          || projectedAudit.status !== "captured"
          || !diffArtifact
          || diffArtifact.format !== "unified_diff"
          || typeof diffArtifact.content !== "string"
          || diffArtifact.unavailable === true
          || !diffArtifact.content.trim()
          || !(await matchesSha256(diffArtifact.content, audit.diffSha256))
        ) return { status: "unavailable" }
        return {
          status: "ready",
          diff: redactCodevalancheAgentStudioProjectionText(diffArtifact.content),
          changedPaths: projectedAudit.changedPaths,
        }
      }
    }
  } catch {
    // A read failure is an unavailable inspection, never permission to use a
    // different run's live or workspace-latest compare.
    return { status: "unavailable" }
  }

  return { status: "unavailable" }
}

function readInspectableRunState(value: unknown) {
  if (
    !isRecord(value)
    || typeof value.runId !== "string"
    || !isRecord(value.workspace)
    || typeof value.workspace.id !== "string"
    || typeof value.workspace.conversationId !== "string"
    || !Array.isArray(value.toolCalls)
    || !Array.isArray(value.evidence)
  ) return null
  const choice = isRecord(value.engine) && isRecord(value.engine.modelChoice) ? value.engine.modelChoice : null
  const harnessId = typeof choice?.harnessId === "string" ? choice.harnessId : null
  return {
    runId: value.runId,
    workspace: { id: value.workspace.id, conversationId: value.workspace.conversationId },
    engine: { modelChoice: { harnessId } },
    toolCalls: value.toolCalls.flatMap((call: unknown) => {
      if (!isRecord(call) || call.capabilityId !== "external_agent.run" || call.providerId !== "external-agent"
        || call.status !== "resolved" || typeof call.toolCallId !== "string" || !call.toolCallId.trim()
        || !isRecord(call.output)) return []
      return [{ toolCallId: call.toolCallId, capabilityId: call.capabilityId, providerId: call.providerId,
        status: call.status, input: call.input, output: call.output } as const]
    }),
    evidence: value.evidence.flatMap((item: unknown) =>
      isRecord(item) && typeof item.toolCallId === "string" && item.toolCallId.trim() ? [{ toolCallId: item.toolCallId }] : []),
  }
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null
}

async function matchesSha256(content: string, expected: unknown): Promise<boolean> {
  if (typeof expected !== "string" || !/^[a-f0-9]{64}$/u.test(expected)) return false
  const subtle = globalThis.crypto?.subtle
  if (!subtle) return false
  const digest = await subtle.digest("SHA-256", new TextEncoder().encode(content))
  const actual = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
  return actual === expected
}
