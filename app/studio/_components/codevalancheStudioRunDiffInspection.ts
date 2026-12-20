import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, requestCodevalancheRoute } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import type {
  CodevalancheAgentRunState,
  CodevalancheAgentToolCallProjection,
} from "@/lib/agent/codevalancheAgentWireTypes.ts"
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
  if (!workspaceId || !conversationId || !runId || !artifactId) return { status: "unavailable" }

  try {
    let response: Response
    try {
      response = await requestCodevalancheRoute(agentMessageRoutes["runs.read"].path(runId), {
        cache: "no-store",
        timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS,
      })
    } catch (error) {
      const timedOut = (error as { code?: unknown } | null)?.code === "native_request_timeout"
      return { status: "failed", reason: timedOut ? "timeout" : "unreachable" }
    }
    if (response.status >= 500) return { status: "failed", reason: "unreachable" }
    if (!response.ok) return { status: "unavailable" }
    const payload: unknown = await response.json()
    if (!isRecord(payload) || payload.ok !== true || payload.runId !== runId) {
      return { status: "unavailable" }
    }
    const state = readInspectableRunState(payload.state)
    if (
      !state
      || state.runId !== runId
      || state.workspace?.id !== workspaceId
      || state.workspace?.conversationId !== conversationId
    ) return { status: "unavailable" }

    for (const toolCall of state.toolCalls) {
      if (!isInspectableDiffToolCall(toolCall)) continue
      const output = isRecord(toolCall.output) ? toolCall.output : null
      if (!output) continue

      const audit = isRecord(output.workspaceMutationAudit) ? output.workspaceMutationAudit : null
      const diffArtifact = isRecord(output.diffArtifact) ? output.diffArtifact : null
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
  }

  return { status: "unavailable" }
}

function readInspectableRunState(value: unknown): CodevalancheAgentRunState | null {
  if (
    !isRecord(value)
    || typeof value.runId !== "string"
    || !isRecord(value.workspace)
    || !Array.isArray(value.toolCalls)
    || !Array.isArray(value.evidence)
  ) return null
  return value as unknown as CodevalancheAgentRunState
}

function isInspectableDiffToolCall(value: CodevalancheAgentToolCallProjection): boolean {
  return value.capabilityId === "external_agent.run"
    && value.status === "resolved"
    && typeof value.toolCallId === "string"
    && value.providerId === "external-agent"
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
