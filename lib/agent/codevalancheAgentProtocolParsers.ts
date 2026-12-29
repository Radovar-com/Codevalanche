import { eventReadPolicy } from "./codevalancheEventReads.ts"
import { historyAnswer, historyPolicy, type StoredRunRow } from "./codevalancheProtocolReads.ts"
import { agentMessageProjectionStatuses, agentMessageRunStatuses } from "../generated/contracts/agent-message/index.ts"
import type { CodevalancheAgentApiResponse } from "./codevalancheAgentApiResponse.ts"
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
  return isRecord(value) && typeof value.runId === "string" && typeof value.seq === "number" && typeof value.kind === "string"
}

export function isCodevalancheAgentApiResponse(value: unknown): value is CodevalancheAgentApiResponse {
  return isRecord(value) && typeof value.requestId === "string" && typeof value.ok === "boolean"
}

export function readCodevalancheAgentProtocolStreamMessage(value: unknown): string | null {
  const record = value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
  const message = record?.message
  return typeof message === "string" && message.trim() ? message.trim() : null
}

// Page continuity, detail bytes and the held control are checked by their readers.
// At the HTTP boundary bind the envelope, state and any unpaged events to this run.
export function readCodevalancheAgentEnvelope(value: unknown, httpOk: boolean, expectedRunId?: string): CodevalancheAgentApiResponse | null {
  if (!isRecord(value)) return null
  // Native input errors and older answers can omit the request id.
  const body = "requestId" in value ? value : { ...value, requestId: "unknown" }
  if (!isCodevalancheAgentApiResponse(body) || (body.ok && !httpOk) ||
      (body.runId != null && (typeof body.runId !== "string" || !body.runId.trim())) ||
      (body.error !== undefined && (typeof body.error !== "string" || body.ok)) ||
      (body.holdingRunId !== undefined && typeof body.holdingRunId !== "string")) return null
  if (expectedRunId !== undefined && body.runId != null && body.runId !== expectedRunId) return null
  const runId = expectedRunId ?? body.runId
  for (const key of ["state", "control", "page", "detail", "runtimeTruth", "codevalancheRun", "quotaCheckpoint"] as const) {
    if (value[key] !== undefined && !isRecord(value[key])) return null
  }
  for (const key of ["state", "control"] as const) {
    const row = value[key]
    if (!isRecord(row)) continue
    if (row.runId != null && (typeof row.runId !== "string" || (runId != null && row.runId !== runId))) return null
    // A newer engine can name a status this window does not know; the readers below omit it.
    if (row.status !== undefined && (typeof row.status !== "string" || !row.status.trim())) return null
  }
  if (value.events !== undefined && (!Array.isArray(value.events) || !value.events.every(event =>
    isCodevalancheAgentEvent(event) && Number.isSafeInteger(event.seq) && event.seq > 0 &&
    event.kind.trim() && event.runId.trim() && (runId == null || event.runId === runId)))) return null
  if (value.nextRunId != null && (typeof value.nextRunId !== "string" || !value.nextRunId.trim())) return null
  return body
}

export async function parseCodevalancheAgentProtocolResponse(response: {
  ok: boolean
  json(): Promise<unknown>
}, expectedRunId?: string): Promise<CodevalancheAgentApiResponse> {
  const invalid = { requestId: "unknown", ok: false, error: eventReadPolicy.errors[3] }
  try {
    return readCodevalancheAgentEnvelope(await response.json(), response.ok, expectedRunId) ?? invalid
  } catch {
    return invalid
  }
}

export async function parseCodevalancheAgentRunHistoryResponse(response: {
  ok: boolean
  status?: number
  json(): Promise<unknown>
}): Promise<CodevalancheAgentRunHistoryResponse> {
  try {
    return historyAnswer(response.ok, await response.json(), parseCodevalancheAgentRunHistoryItem, response.status)
  } catch {
    return { ok: false, runs: [], error: historyPolicy.errors[1] }
  }
}

export function parseCodevalancheNativeRunStatus(value: unknown) {
  return agentMessageRunStatuses.find(status => status === value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function parseCodevalancheAgentRunHistoryItem(item: StoredRunRow): CodevalancheAgentStudioRunHistoryItem | null {
  const status = item.status == null ? "idle" : agentMessageProjectionStatuses.find(status => status === item.status)
  if (!status) return null
  const { nativeRunStatus: rawStatus, confirmedAttachments, tasks, ...rest } = item
  // A newer engine's state is omitted; the run itself stays, or an older one would open in its place.
  const nativeRunStatus = parseCodevalancheNativeRunStatus(rawStatus)
  return {
    ...rest,
    ...(confirmedAttachments?.length ? { confirmedAttachments } : {}),
    status,
    ...(nativeRunStatus ? { nativeRunStatus } : {}),
    summary: item.summary ?? "",
    durationMs: item.durationMs ?? null,
    workspaceId: item.workspaceId ?? null,
    workspaceRoot: item.workspaceRoot ?? null,
    workspaceRootRef: item.workspaceRootRef ?? null,
    conversationId: item.conversationId ?? null,
    engineLabel: item.engineLabel ?? null,
    proofCardStatus: item.proofCardStatus ?? "empty",
    proofVerified: item.proofVerified ?? false,
    proofClaimCounts: item.proofClaimCounts ?? { verified: 0, unverified: 0, unknown: 0, failed: 0, waived: 0 },
    changedPathCount: item.changedPathCount ?? 0,
    diffDecisionResult: item.diffDecisionResult ?? null,
    eventCount: item.eventCount ?? 0,
    lastSeq: item.lastSeq ?? 0,
    lastTs: item.lastTs ?? "",
    ...(tasks?.length ? { tasks: tasks.map(({ id, title, state }) => ({ id, title, state })) } : {}),
  }
}
