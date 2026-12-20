import { agentMessageRunStatuses } from "../generated/contracts/agent-message/index.ts"
import type { CodevalancheAgentApiResponse } from "./codevalancheAgentApiRuntime.ts"
import type { CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"
import type {
  CodevalancheAgentRunHistoryResponse,
} from "./codevalancheAgentProtocolClient.ts"
import type { CodevalancheAgentStudioRunHistoryItem } from "./codevalancheAgentStudioProjection.ts"

export function parseCodevalancheAgentProtocolSseEvent(chunk: string): { event: string; data: unknown } | null {
  const lines = chunk.split(/\r?\n/)
  const event = lines.find((line) => line.startsWith("event: "))?.slice("event: ".length).trim()
  const dataText = lines
    .filter((line) => line.startsWith("data: "))
    .map((line) => line.slice("data: ".length))
    .join("\n")
  if (!event || !dataText) return null
  try {
    return { event, data: JSON.parse(dataText) as unknown }
  } catch {
    return null
  }
}

export function isCodevalancheAgentEvent(value: unknown): value is CodevalancheAgentEvent {
  const event = value as Partial<CodevalancheAgentEvent> | null
  return Boolean(event && typeof event.runId === "string" && typeof event.seq === "number" && typeof event.kind === "string")
}

export function isCodevalancheAgentApiResponse(value: unknown): value is CodevalancheAgentApiResponse {
  const response = value as Partial<CodevalancheAgentApiResponse> | null
  return Boolean(response && typeof response.requestId === "string" && typeof response.ok === "boolean")
}

export function readCodevalancheAgentProtocolStreamMessage(value: unknown): string | null {
  const record = value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
  const message = record?.message
  return typeof message === "string" && message.trim() ? message.trim() : null
}

export async function parseCodevalancheAgentProtocolResponse(response: {
  ok: boolean
  json(): Promise<unknown>
}): Promise<CodevalancheAgentApiResponse> {
  try {
    const payload = (await response.json()) as CodevalancheAgentApiResponse
    return payload
  } catch {
    return {
      requestId: "unknown",
      ok: false,
      error: "invalid_agent_protocol_response",
    }
  }
}

export async function parseCodevalancheAgentRunHistoryResponse(response: {
  ok: boolean
  json(): Promise<unknown>
}): Promise<CodevalancheAgentRunHistoryResponse> {
  try {
    const payload = (await response.json()) as Partial<CodevalancheAgentRunHistoryResponse>
    return {
      ok: payload.ok === true,
      runs: Array.isArray(payload.runs)
        ? payload.runs.map(parseCodevalancheAgentRunHistoryItem).filter(Boolean) as CodevalancheAgentStudioRunHistoryItem[]
        : [],
      error: typeof payload.error === "string" ? payload.error : undefined,
    }
  } catch {
    return {
      ok: false,
      runs: [],
      error: "invalid_agent_run_history_response",
    }
  }
}

export function parseCodevalancheNativeRunStatus(value: unknown) {
  return agentMessageRunStatuses.find(status => status === value)
}

function parseCodevalancheAgentRunHistoryItem(value: unknown): CodevalancheAgentStudioRunHistoryItem | null {
  const item = value as Partial<CodevalancheAgentStudioRunHistoryItem> | null
  if (!item || typeof item.runId !== "string" || !item.runId.trim()) return null
  const nativeRunStatus = parseCodevalancheNativeRunStatus(item.nativeRunStatus)
  const confirmedAttachments = Array.isArray(item.confirmedAttachments)
    ? item.confirmedAttachments
      .filter((entry) => typeof entry?.id === "string" && entry.id.trim()
        && typeof entry.batchId === "string" && entry.batchId.trim())
      .map(({ id, batchId }) => ({ id, batchId }))
    : []
  return {
    runId: item.runId,
    ...(confirmedAttachments.length ? { confirmedAttachments } : {}),
    status: item.status || "idle",
    ...(nativeRunStatus ? { nativeRunStatus } : {}),
    summary: typeof item.summary === "string" ? item.summary : "",
    durationMs: typeof item.durationMs === "number" && Number.isFinite(item.durationMs) && item.durationMs >= 0
      ? item.durationMs
      : null,
    workspaceId: typeof item.workspaceId === "string" ? item.workspaceId : null,
    workspaceRoot: typeof item.workspaceRoot === "string" ? item.workspaceRoot : null,
    workspaceRootRef: typeof item.workspaceRootRef === "string" ? item.workspaceRootRef : null,
    conversationId: typeof item.conversationId === "string" ? item.conversationId : null,
    engineLabel: typeof item.engineLabel === "string" ? item.engineLabel : null,
    proofCardStatus: parseCodevalancheAgentProofCardStatus(item.proofCardStatus),
    proofVerified: item.proofVerified === true,
    proofClaimCounts: parseCodevalancheAgentProofClaimCounts(item.proofClaimCounts),
    changedPathCount: typeof item.changedPathCount === "number" ? item.changedPathCount : 0,
    diffDecisionResult: typeof item.diffDecisionResult === "string" ? item.diffDecisionResult : null,
    eventCount: typeof item.eventCount === "number" ? item.eventCount : 0,
    lastSeq: typeof item.lastSeq === "number" ? item.lastSeq : 0,
    lastTs: typeof item.lastTs === "string" ? item.lastTs : "",
    ...parseCodevalancheAgentRunTasks(item.tasks),
  }
}

/** f64: the run's task list, kept only when every row is whole. */
function parseCodevalancheAgentRunTasks(value: unknown): Pick<CodevalancheAgentStudioRunHistoryItem, "tasks"> {
  if (!Array.isArray(value) || value.length === 0) return {}
  const tasks = value.filter((task): task is NonNullable<CodevalancheAgentStudioRunHistoryItem["tasks"]>[number] =>
    typeof task?.id === "string" && typeof task.title === "string" && (task.state === "pending" || task.state === "in_progress" || task.state === "done"))
    .map(({ id, title, state }) => ({ id, title, state }))
  return tasks.length === value.length ? { tasks } : {}
}

function parseCodevalancheAgentProofCardStatus(value: unknown): CodevalancheAgentStudioRunHistoryItem["proofCardStatus"] {
  return value === "verified" || value === "verified-with-waiver" || value === "partial" || value === "failed" || value === "empty" ? value : "empty"
}

function parseCodevalancheAgentProofClaimCounts(value: unknown): CodevalancheAgentStudioRunHistoryItem["proofClaimCounts"] {
  const counts = value as Partial<CodevalancheAgentStudioRunHistoryItem["proofClaimCounts"]> | null
  return {
    verified: typeof counts?.verified === "number" ? counts.verified : 0,
    unverified: typeof counts?.unverified === "number" ? counts.unverified : 0,
    unknown: typeof counts?.unknown === "number" ? counts.unknown : 0,
    failed: typeof counts?.failed === "number" ? counts.failed : 0,
    waived: typeof counts?.waived === "number" ? counts.waived : 0,
  }
}
