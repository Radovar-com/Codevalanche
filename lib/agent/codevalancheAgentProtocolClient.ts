import { agentMessageRoutes, type AgentMessageRequests } from "../generated/contracts/agent-message/index.ts"
import type { AgentMessageResponses } from "./codevalancheAgentMessage.generated.ts"
import { codevalancheRoutePath } from "../generated/contracts/workspace-routes/index.ts"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRouteFetch, codevalancheRouteFetchWithin } from "../client-runtime/codevalancheRouteRequest.ts"
import { codevalancheHeldAsks, type CodevalancheHeldAsks } from "../client-runtime/codevalancheHeldAsks.ts"
import type { CodevalancheAgentApiResponse } from "./codevalancheAgentApiRuntime.ts"
import type { CodevalancheAgentHumanResponseExpectedRequest } from "./codevalancheAgentHumanResponseProvenance.ts"
import type { CodevalancheAgentStudioRunHistoryItem } from "./codevalancheAgentStudioProjection.ts"
import type {
  CodevalancheAgentEvent,
  CodevalancheAgentReasoningEffort,
  CodevalancheAgentRunState,
  CodevalancheAgentRunStartedPayload,
  CodevalancheAgentElicitationAnswer,
  CodevalancheAgentUserQuestionAnswers,
} from "./codevalancheAgentPlatformKernel.ts"
import { buildCodevalancheAgentRunEngineMetadata } from "./codevalancheAgentEngineMetadata.ts"
import { readCodevalancheAgentDefaultRunSelection } from "./codevalancheAgentRunSelection.ts"
import { assertClaudeCliSelectedModelId } from "../desktop/claudeCliInvocationIdentity.ts"
import {
  parseCodevalancheAgentProtocolResponse,
  parseCodevalancheAgentRunHistoryResponse,
} from "./codevalancheAgentProtocolParsers.ts"
import { normalizeCodevalancheAgentProtocolIdPrefix } from "./codevalancheAgentProtocolClientUtils.ts"
import type { CodevalancheAgentRunEventDetailResponse, CodevalancheAgentRunEventRef } from "./codevalancheAgentRunEventsPage.ts"
import type { WorkspacePromptQueueRunBinding } from "../codevalanche/workspace/workspacePromptQueueRunBinding.ts"
import type { CodevalancheNativePermission } from "../ai/codevalancheNativePermission.ts"
export {
  CODEVALANCHE_AGENT_PROTOCOL_SSE_PROJECTION_BUFFER_CHAR_LIMIT,
  runCodevalancheAgentNextActionsStreamed,
} from "./codevalancheAgentProtocolStreamClient.ts"
export type {
  CodevalancheAgentProtocolDiagnostic,
  CodevalancheAgentProtocolStreamFetch,
} from "./codevalancheAgentProtocolStreamClient.ts"
export type { CodevalancheAgentApiResponse, CodevalancheAgentEvent, CodevalancheAgentRunState }

export type CodevalancheAgentProtocolFetch = (
  input: string,
  init?: {
    method?: string
    headers?: Record<string, string>
    body?: string
    signal?: AbortSignal
    cache?: RequestCache
  },
) => Promise<{
  ok: boolean
  body?: ReadableStream<Uint8Array> | null
  json(): Promise<unknown>
}>

export type CodevalancheAgentProtocolRunInput = {
  queuePayloadVersion?: 2
  executionContext?: import("../codevalanche/workspace/workspaceExecutionContext.ts").CodevalancheComposerExecutionContext
  nativePermission?: CodevalancheNativePermission | null
  workspaceRoot: string
  /**
   * The registered workspace the caller believes owns `workspaceRoot`. A hint
   * the server checks, never authority: it lets the start read that one
   * manifest instead of the whole registry, and a wrong one costs only that.
   */
  workspaceId?: string | null
  admissionKey?: string | null
  prompt: string
  displayPrompt?: string | null
  promptCreatedAt?: string | null
  // The workspace revision recorded on the durable queue row being drained,
  // restated into queueRequest so the binding can hold the run to it.
  promptWorkspaceRevision?: string | null
  conversationId?: string | null
  goal?: CodevalancheAgentRunStartedPayload["goal"] | null
  selectedModelId?: string | null
  /** Exact connection/model/harness binding, copied immutably into the run. */
  modelChoice?: NonNullable<CodevalancheAgentRunStartedPayload["engine"]>["modelChoice"] | null
  reasoningEffort?: CodevalancheAgentReasoningEffort | null
  nativeParameter?: import("../ai/codevalancheComposerFastModeCapability.ts").CodevalancheComposerNativeParameter | null
  mode?: "write" | "evaluate" | "plan" | "chat"
  queueClaim?: WorkspacePromptQueueRunBinding | null
  attachmentBatchId?: string | null
  attachmentIds?: string[] | null
}

export type CodevalancheAgentRunHistoryResponse = {
  ok: boolean
  runs: CodevalancheAgentStudioRunHistoryItem[]
  error?: string
}

export type CodevalancheAgentRunHistoryRequest = {
  workspaceRoot?: string | null
  capabilityId?: string | null
  fetchImpl?: CodevalancheAgentProtocolFetch
}

let codevalancheAgentProtocolRequestCounter = 0

export function createCodevalancheAgentProtocolRequestId(prefix: string): string {
  const normalizedPrefix = normalizeCodevalancheAgentProtocolIdPrefix(prefix)
  const cryptoLike = globalThis.crypto as {
    randomUUID?: () => string
    getRandomValues?: <T extends ArrayBufferView>(array: T) => T
  } | undefined
  if (typeof cryptoLike?.randomUUID === "function") {
    return `${normalizedPrefix}_${cryptoLike.randomUUID()}`
  }
  if (typeof cryptoLike?.getRandomValues === "function") {
    const bytes = cryptoLike.getRandomValues(new Uint8Array(16))
    const token = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")
    return `${normalizedPrefix}_${token}`
  }
  codevalancheAgentProtocolRequestCounter += 1
  return `${normalizedPrefix}_fallback_${codevalancheAgentProtocolRequestCounter}`
}

/**
 * One command id per user action (17 Dec 2026): the engine runs a command once per id, so a
 * retry of the same action (a resend after a dropped connection) gets the first answer instead
 * of a second execution. Mint it once per action and reuse it on every retry; requests without
 * it behave as before.
 */
export const CODEVALANCHE_AGENT_COMMAND_ID_HEADER = "x-codevalanche-command-id"

function commandHeaders(commandId: string | undefined, prefix: string): Record<string, string> {
  const id = commandId ?? createCodevalancheAgentProtocolRequestId(prefix)
  // An id the engine would refuse is left out: the command then runs as it always did.
  return /^[A-Za-z0-9_.:-]{1,160}$/.test(id)
    ? { "content-type": "application/json", [CODEVALANCHE_AGENT_COMMAND_ID_HEADER]: id }
    : { "content-type": "application/json" }
}

function buildCodevalancheAgentProtocolStartBody(input: CodevalancheAgentProtocolRunInput & { incidentId?: string }) {
  const nativeDefault = readCodevalancheAgentDefaultRunSelection(input)
  assertClaudeCliSelectedModelId(input.selectedModelId)
  const selectedModelId = input.selectedModelId?.trim() || ""
  const engine = buildCodevalancheAgentRunEngineMetadata({
    ...(nativeDefault ? {} : { selectedModelId }),
    reasoningEffort: input.reasoningEffort,
    source: "manual",
    modelChoice: input.modelChoice ?? null,
  })
  const incidentId = input.incidentId?.trim()
  return {
    id: incidentId ? `req_start_${incidentId}` : createCodevalancheAgentProtocolRequestId("req_start"),
    ...(incidentId ? { incidentId } : {}),
    ...(input.admissionKey?.trim() ? { admissionKey: input.admissionKey.trim() } : {}),
    acceptedPrompt: input.displayPrompt !== undefined && input.displayPrompt !== null
      ? input.displayPrompt
      : input.prompt,
    ...(!input.queueClaim ? { nativePermission: input.nativePermission ?? null, nativeParameter: input.nativeParameter ?? null,
      executionContext: input.executionContext ?? null } : {}),
    ...(input.goal ? { goal: input.goal } : {}),
    workspace: {
      // The project is the key; no placeholder (ui-1141). Without an id the
      // server resolves the folder alone.
      id: input.workspaceId?.trim() || null,
      rootRef: `local:${input.workspaceRoot}`,
      conversationId: input.conversationId || null,
      ...(input.queueClaim ? {
        queueClaim: input.queueClaim,
        queueRequest: {
          ...(input.queuePayloadVersion === 2 ? { queuePayloadVersion: 2, nativePermission: input.nativePermission ?? null } : {}),
          prompt: input.prompt,
          displayPrompt: input.displayPrompt ?? input.prompt,
          submittedAt: input.promptCreatedAt,
          ...(nativeDefault ? {} : { modelId: input.selectedModelId }),
          modelChoice: input.modelChoice,
          reasoningEffort: input.reasoningEffort,
          nativeParameter: input.nativeParameter ?? undefined,
          executionContext: input.executionContext,
          mode: input.mode ?? "chat",
          attachmentBatchId: input.attachmentBatchId ?? undefined,
          attachmentIds: input.attachmentIds ?? [],
          workspaceRevision: input.promptWorkspaceRevision ?? undefined,
        },
      } : {}),
    },
    engine,
  } satisfies AgentMessageRequests["runs.start"]
}

export async function startCodevalancheAgentProtocolRun(
  input: CodevalancheAgentProtocolRunInput & { incidentId?: string },
  fetchImpl: CodevalancheAgentProtocolFetch = fetch,
): Promise<CodevalancheAgentApiResponse> {
  const response = await fetchImpl(agentMessageRoutes["runs.start"].path, {
    method: agentMessageRoutes["runs.start"].method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(buildCodevalancheAgentProtocolStartBody(input)),
  })
  return parseCodevalancheAgentProtocolResponse(response)
}

type CodevalancheAgentSendReceiptScope = {
  admissionKey: string
  workspaceId: string
  workspaceRoot: string
  conversationId: string
  incidentId?: string
}

export function parseCodevalancheAgentReceivedSendReceipt(payload: unknown, scope: CodevalancheAgentSendReceiptScope) {
  if (!payload || typeof payload !== "object") return null
  const receipt = payload as Partial<AgentMessageResponses["admissions.receipt"]>
  if (receipt.received !== true || receipt.admissionKey !== scope.admissionKey || receipt.workspaceId !== scope.workspaceId
    || receipt.conversationId !== scope.conversationId || (scope.incidentId && receipt.incidentId !== scope.incidentId)
    || typeof receipt.runId !== "string" || !receipt.runId.trim()) return null

  const { runId, claimSeq, terminalSeq } = receipt
  if (typeof terminalSeq === "number" && Number.isSafeInteger(terminalSeq) && terminalSeq > 0) return { runId, phase: "terminal" as const }
  if (typeof claimSeq === "number" && Number.isSafeInteger(claimSeq) && claimSeq > 0) return { runId, phase: "claimed" as const }
  if (terminalSeq === null && claimSeq === null) return { runId, phase: "unclaimed" as const }
  return { runId, phase: "unknown" as const }
}

export async function lookupCodevalancheAgentSendReceipt(
  scope: CodevalancheAgentSendReceiptScope,
  fetchImpl: CodevalancheAgentProtocolFetch,
  signal: AbortSignal,
) {
  const route = agentMessageRoutes["admissions.receipt"]
  const { admissionKey, workspaceId, workspaceRoot, conversationId } = scope
  const response = await fetchImpl(route.path, {
    method: route.method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ admissionKey, workspaceId, workspaceRoot, conversationId }),
    cache: "no-store",
    signal,
  })
  if (!response.ok || signal.aborted) return null
  const receipt = await response.json() as Partial<AgentMessageResponses["admissions.receipt"]> | null
  if (signal.aborted || receipt?.ok !== true || receipt.status !== "accepted") return null
  return parseCodevalancheAgentReceivedSendReceipt(receipt, scope)
}

export async function readCodevalancheAgentSendReceipt(
  scope: CodevalancheAgentSendReceiptScope,
  fetchImpl: CodevalancheAgentProtocolFetch,
  signal: AbortSignal,
): Promise<string | null> {
  return (await lookupCodevalancheAgentSendReceipt(scope, fetchImpl, signal))?.runId ?? null
}

export async function requestCodevalancheAgentTool(
  input: {
    runId: string
    capabilityId: string
    providerId: string
    toolCallId?: string
    toolInput: unknown
    deadlineAt?: string | null
  },
  fetchImpl: CodevalancheAgentProtocolFetch = fetch,
): Promise<CodevalancheAgentApiResponse> {
  const response = await fetchImpl(agentMessageRoutes["runs.input"].path(input.runId), {
    method: agentMessageRoutes["runs.input"].method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: createCodevalancheAgentProtocolRequestId("req_tool"),
      capabilityId: input.capabilityId,
      providerId: input.providerId,
      toolCallId: input.toolCallId || createCodevalancheAgentProtocolRequestId("tool"),
      toolInput: input.toolInput,
      ...(input.deadlineAt !== undefined ? { deadlineAt: input.deadlineAt } : {}),
    } satisfies AgentMessageRequests["runs.input"]),
  })
  return parseCodevalancheAgentProtocolResponse(response)
}

type CodevalancheAgentExternalToolInput = {
  queuePayloadVersion?: 2
  workspaceRoot: string
  prompt: string
  displayPrompt?: string | null
  promptCreatedAt?: string | null
  selectedModelId?: string | null
  /** Exact connection/model/harness binding; the server re-ratifies it. */
  modelChoice?: NonNullable<CodevalancheAgentRunStartedPayload["engine"]>["modelChoice"] | null
  reasoningEffort?: CodevalancheAgentReasoningEffort | null
  mode?: "write" | "evaluate" | "plan" | "chat"
  executionContext?: import("../codevalanche/workspace/workspaceExecutionContext.ts").CodevalancheComposerExecutionContext
  nativePermission?: CodevalancheNativePermission | null
  nativeParameter?: import("../ai/codevalancheComposerFastModeCapability.ts").CodevalancheComposerNativeParameter | null
  attachmentBatchId?: string | null
  attachmentIds?: string[] | null
}

function buildCodevalancheAgentExternalTool(input: CodevalancheAgentExternalToolInput) {
  const nativeDefault = readCodevalancheAgentDefaultRunSelection(input)
  assertClaudeCliSelectedModelId(input.selectedModelId)
  const selectedModelId = input.selectedModelId?.trim() || ""
  const attachmentBatchId = input.attachmentBatchId?.trim() || ""
  const attachmentIds = (input.attachmentIds || [])
    .map((attachmentId) => attachmentId.trim())
    .filter(Boolean)
  return {
    capabilityId: "external_agent.run",
    providerId: "external-agent",
    toolInput: {
      workspaceRoot: input.workspaceRoot,
      ...(nativeDefault ? {} : { selectedModelId }),
      // The selection-time binding rides the tool input so the EXECUTION side
      // (authority + router + provider) can honor the exact account × harness,
      // not just record it (owner mandate 2026-08-18).
      ...(input.modelChoice ? { modelChoice: structuredClone(input.modelChoice) } : {}),
      ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.queuePayloadVersion === 2
        // Version already lives in run.started. Do not add a new tool-input
        // field to existing non-null selections: replay fingerprints stay exact.
        ? { nativePermission: input.nativePermission ?? null }
        : input.nativePermission ? { nativePermission: input.nativePermission } : {}),
      ...(input.nativeParameter ? { nativeParameter: { ...input.nativeParameter } } : {}),
      ...(input.executionContext ? { executionContext: structuredClone(input.executionContext) } : {}),
      prompt: input.prompt,
      ...(typeof input.displayPrompt === "string" ? { displayPrompt: input.displayPrompt } : {}),
      ...(input.promptCreatedAt?.trim() ? { submittedAt: input.promptCreatedAt } : {}),
      ...(attachmentBatchId ? { attachmentBatchId } : {}),
      ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
    },
  }
}

export async function requestCodevalancheAgentExternalRun(
  input: CodevalancheAgentExternalToolInput & { runId: string },
  fetchImpl: CodevalancheAgentProtocolFetch = fetch,
): Promise<CodevalancheAgentApiResponse> {
  return requestCodevalancheAgentTool({
    ...buildCodevalancheAgentExternalTool(input),
    runId: input.runId,
    toolCallId: `external_${input.runId}`,
  }, fetchImpl)
}

export function buildCodevalancheAgentStudioSend(
  input: CodevalancheAgentProtocolRunInput & { incidentId?: string; voiceTurn: boolean },
  toolInput: CodevalancheAgentExternalToolInput,
  signal?: AbortSignal,
) {
  return {
    method: agentMessageRoutes["runs.start"].method,
    headers: { "content-type": "application/json", accept: "text/event-stream" },
    // Probe T03: a Send's run start goes ahead of the reads queued for the six connections.
    priority: "high" as const,
    body: JSON.stringify({
      ...buildCodevalancheAgentProtocolStartBody(input),
      send: { voiceTurn: input.voiceTurn, ...buildCodevalancheAgentExternalTool(toolInput) },
    }),
    signal,
  }
}

export function requestCodevalancheAgentFileWrite(
  input: { runId: string; relativePath: string; content: string },
  fetchImpl: CodevalancheAgentProtocolFetch = fetch,
): Promise<CodevalancheAgentApiResponse> {
  return requestCodevalancheAgentTool({
    runId: input.runId,
    capabilityId: "fs.write_file",
    providerId: "local-fs-write",
    toolCallId: createCodevalancheAgentProtocolRequestId("write"),
    toolInput: {
      relativePath: input.relativePath,
      content: input.content,
      encoding: "utf8",
    },
  }, fetchImpl)
}

export async function runCodevalancheAgentNextActions(
  runId: string,
  fetchImpl: CodevalancheAgentProtocolFetch = fetch,
): Promise<CodevalancheAgentApiResponse> {
  const response = await fetchImpl(agentMessageRoutes["runs.execute"].path(runId), {
    method: agentMessageRoutes["runs.execute"].method,
    headers: { "content-type": "application/json" },
    body: "{}",
  })
  return parseCodevalancheAgentProtocolResponse(response)
}

export async function finishCodevalancheAgentRun(
  input: { runId: string; reason?: string },
  fetchImpl: CodevalancheAgentProtocolFetch = fetch,
): Promise<CodevalancheAgentApiResponse> {
  const response = await fetchImpl(agentMessageRoutes["runs.execute"].path(input.runId), {
    method: agentMessageRoutes["runs.execute"].method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: createCodevalancheAgentProtocolRequestId("req_finish"),
      action: "finish_run",
      reason: input.reason || "completed",
    } satisfies AgentMessageRequests["runs.execute"]),
  })
  return parseCodevalancheAgentProtocolResponse(response)
}

export async function approveCodevalancheAgentRun(
  input: { runId: string; approvalId: string; scope: string; batched?: boolean; resumePrompt?: string; commandId?: string } & CodevalancheAgentHumanResponseExpectedRequest,
  fetchImpl: CodevalancheAgentProtocolFetch = codevalancheRouteFetch,
): Promise<AgentMessageResponses["runs.approve"]> {
  const response = await fetchImpl(agentMessageRoutes["runs.approve"].path(input.runId), {
    method: agentMessageRoutes["runs.approve"].method,
    headers: commandHeaders(input.commandId, "cmd_approve"),
    body: JSON.stringify({
      approvalId: input.approvalId,
      scope: input.scope,
      grant: input.batched ? "batch" : "auto",
      batched: input.batched,
      ...(input.resumePrompt ? { resumePrompt: input.resumePrompt } : {}),
      ...(input.expectedRequestEventRef !== undefined ? { expectedRequestEventRef: input.expectedRequestEventRef } : {}),
      ...(input.expectedRequestRevision !== undefined ? { expectedRequestRevision: input.expectedRequestRevision } : {}),
    } satisfies AgentMessageRequests["runs.approve"]),
  })
  return parseCodevalancheAgentProtocolResponse(response)
}

export async function rejectCodevalancheAgentRunApproval(
  input: { runId: string; approvalId: string; scope: string; reason?: string; resumePrompt?: string; commandId?: string } & CodevalancheAgentHumanResponseExpectedRequest,
  fetchImpl: CodevalancheAgentProtocolFetch = codevalancheRouteFetch,
): Promise<AgentMessageResponses["runs.approve"]> {
  const response = await fetchImpl(agentMessageRoutes["runs.approve"].path(input.runId), {
    method: agentMessageRoutes["runs.approve"].method,
    headers: commandHeaders(input.commandId, "cmd_deny"),
    body: JSON.stringify({
      approvalId: input.approvalId,
      scope: input.scope,
      grant: "deny",
      batched: false,
      ...(input.reason ? { reason: input.reason } : {}),
      ...(input.resumePrompt ? { resumePrompt: input.resumePrompt } : {}),
      ...(input.expectedRequestEventRef !== undefined ? { expectedRequestEventRef: input.expectedRequestEventRef } : {}),
      ...(input.expectedRequestRevision !== undefined ? { expectedRequestRevision: input.expectedRequestRevision } : {}),
    } satisfies AgentMessageRequests["runs.approve"]),
  })
  return parseCodevalancheAgentProtocolResponse(response)
}

/**
 * How long one Stop request waits for the engine (28 Nov 2026). Until then it had no limit: an
 * engine that never answered left Stop hanging with nothing on screen. The engine answers a Stop
 * as soon as it has asked the agent to stop (`cancel_requested`), not when the agent is gone, so
 * this is the time to take a request, never the time to end a run.
 */
const CODEVALANCHE_AGENT_RUN_CANCEL_TIMEOUT_MS = 8_000

type AgentRunCancelCommand = {
  runId: string
  requestId?: string
  reason?: string
  autoCancelIfSafe?: boolean
  pressedAtMs?: number
  viewEpoch?: string
  viewSeq?: number
}

/**
 * Stop addresses the exact run in the route. For a composer Stop, `pressedAtMs` is the moment of
 * the press on the machine that stamps the journal, so the engine can check the target's start.
 *
 * One silent retry after a timeout, with the SAME request id and the same press: the engine
 * judges it exactly as it judged the first.
 *
 * COR-STOP3: Stop is urgent. The held asks let go of their connections first, so the request
 * is not left in the browser's queue behind them (six connections per address, all busy while
 * a run is live) until it runs out of time.
 */
export function prepareCodevalancheAgentRunCancel(
  input: AgentRunCancelCommand,
  timeoutMs: number = CODEVALANCHE_AGENT_RUN_CANCEL_TIMEOUT_MS,
  heldAsks: CodevalancheHeldAsks = codevalancheHeldAsks,
) {
  // The press's id is also its command id: the one timeout retry reuses both.
  const id = input.requestId ?? createCodevalancheAgentProtocolRequestId("req_cancel")
  const body = JSON.stringify({
    id,
    ...(typeof input.pressedAtMs === "number" && Number.isFinite(input.pressedAtMs)
      ? { pressedAt: new Date(input.pressedAtMs).toISOString() }
      : {}),
    viewEpoch: input.viewEpoch,
    viewSeq: input.viewSeq,
    reason: input.reason || "user",
    autoCancelIfSafe: input.autoCancelIfSafe !== false,
  } satisfies AgentMessageRequests["runs.cancel"])
  const release = heldAsks.beginUrgent()
  try {
    const signal = AbortSignal.timeout(timeoutMs)
    const route = agentMessageRoutes["runs.cancel"]
    return {
      runId: input.runId,
      path: route.path(input.runId),
      init: { method: route.method, headers: commandHeaders(id, "req_cancel"), body, signal },
      timeoutMs, release,
    }
  } catch (error) {
    release()
    throw error
  }
}

type StartedCancel = {
  started: ReturnType<typeof prepareCodevalancheAgentRunCancel>
  pending: ReturnType<CodevalancheAgentProtocolFetch>
}

/** Older replies omit IDs and a retry can have its own request ID. Every named run must still be the target. */
export function isAgentRunCancelReceiptConsistent(value: unknown, runId: string): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const receipt = value as Partial<AgentMessageResponses["runs.cancel"]>
  const { ok, requestId, stoppedRunId, state, answerKept, error, queuePause } = receipt
  if (typeof ok !== "boolean" || (requestId !== undefined && typeof requestId !== "string")) return false
  if ((receipt.runId != null && receipt.runId !== runId)
    || (stoppedRunId !== undefined && stoppedRunId !== runId)
    || (state?.runId !== undefined && state.runId !== runId)) return false
  if (state !== undefined && (!state || typeof state !== "object" || Array.isArray(state)
    || typeof state.status !== "string")) return false
  if (answerKept !== undefined && answerKept !== true) return false
  if (error != null && (typeof error !== "string" || (ok && error.length > 0))) return false
  if (queuePause === undefined) return true
  return !!queuePause && typeof queuePause.attempted === "boolean" && typeof queuePause.paused === "boolean"
    && (!queuePause.paused || queuePause.attempted)
    && (queuePause.error === null || (typeof queuePause.error === "string" && queuePause.attempted && !queuePause.paused))
}

/** An admitted Stop can hand over its in-flight POST. Only its timeout can start another POST. */
export async function requestCodevalancheAgentRunCancel(
  input: AgentRunCancelCommand | StartedCancel,
  fetchImpl: CodevalancheAgentProtocolFetch = fetch,
  timeoutMs: number = CODEVALANCHE_AGENT_RUN_CANCEL_TIMEOUT_MS,
  heldAsks: CodevalancheHeldAsks = codevalancheHeldAsks,
): Promise<AgentMessageResponses["runs.cancel"]> {
  const request = "runId" in input ? prepareCodevalancheAgentRunCancel(input, timeoutMs, heldAsks) : input.started
  try {
    for (let attempt = 1; ; attempt += 1) {
      const signal = attempt === 1 ? request.init.signal : AbortSignal.timeout(request.timeoutMs)
      try {
        const pending = attempt === 1 && !("runId" in input) ? input.pending
          : fetchImpl(request.path, { ...request.init, signal })
        const response = await pending.catch((error: unknown) => {
          signal.throwIfAborted()
          throw error
        })
        const result = await parseCodevalancheAgentProtocolResponse(response)
        // The parser's invalid-response fallback also covers an aborted JSON read.
        signal.throwIfAborted()
        if (!isAgentRunCancelReceiptConsistent(result, request.runId) || (result.ok && !response.ok)) {
          return { ok: false, requestId: "unknown", error: "invalid_agent_protocol_response" }
        }
        return result
      } catch (error) {
        // Only the first attempt is retried, and only when it ran out of time.
        if (attempt > 1 || !isCodevalancheAgentRunCancelTimeout(error)) throw error
      }
    }
  } finally {
    request.release()
  }
}

/** The Stop request ran out of time (as opposed to a refusal or a broken connection). */
function isCodevalancheAgentRunCancelTimeout(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { name?: unknown }).name === "TimeoutError"
}

/** H112: a choice carried by a new run (Continue, Repeat, a Verify that asks the agent) answers with that run. */
export type CodevalancheAgentRunRecoveryResponse = AgentMessageResponses["runs.recover"]

export async function requestCodevalancheAgentRunRecovery(
  input: {
    runId: string
    decision: AgentMessageRequests["runs.recover"]["decision"]
    /** Continue / Verify: the words the conversation shows for a new run's prompt. */
    displayPrompt?: string | null
    signal?: AbortSignal
  },
  fetchImpl: CodevalancheAgentProtocolFetch = fetch,
): Promise<CodevalancheAgentRunRecoveryResponse> {
  const response = await fetchImpl(agentMessageRoutes["runs.recover"].path(input.runId), {
    method: agentMessageRoutes["runs.recover"].method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: createCodevalancheAgentProtocolRequestId("req_recover"),
      decision: input.decision,
      ...(input.displayPrompt ? { displayPrompt: input.displayPrompt } : {}),
    } satisfies AgentMessageRequests["runs.recover"]),
    ...(input.signal ? { signal: input.signal } : {}),
  })
  return parseCodevalancheAgentProtocolResponse(response)
}

export async function answerCodevalancheAgentUserQuestion(
  input: { runId: string; requestId: string; answers: CodevalancheAgentUserQuestionAnswers; resumePrompt?: string; commandId?: string } & CodevalancheAgentHumanResponseExpectedRequest,
  fetchImpl: CodevalancheAgentProtocolFetch = codevalancheRouteFetch,
): Promise<CodevalancheAgentApiResponse> {
  const response = await fetchImpl(agentMessageRoutes["runs.question"].path(input.runId), {
    method: agentMessageRoutes["runs.question"].method,
    headers: commandHeaders(input.commandId, "cmd_answer"),
    body: JSON.stringify({
      id: createCodevalancheAgentProtocolRequestId("req_question"),
      requestId: input.requestId,
      answers: input.answers,
      ...(input.resumePrompt ? { resumePrompt: input.resumePrompt } : {}),
      ...(input.expectedRequestEventRef !== undefined ? { expectedRequestEventRef: input.expectedRequestEventRef } : {}),
      ...(input.expectedRequestRevision !== undefined ? { expectedRequestRevision: input.expectedRequestRevision } : {}),
    } satisfies AgentMessageRequests["runs.question"]),
  })
  return parseCodevalancheAgentProtocolResponse(response)
}

/**
 * n10 V5: the owner's answer to an MCP server's form or link, on the question route (C-6 contract v2).
 * A refusal comes back with its own status (400 `elicitation_content_invalid` {details:{field, rule}},
 * 409 `elicitation_closed`) and is read from the body like any other.
 */
export async function answerCodevalancheAgentElicitation(
  input: { runId: string; requestId: string; elicitation: CodevalancheAgentElicitationAnswer; commandId?: string } & CodevalancheAgentHumanResponseExpectedRequest,
  fetchImpl: CodevalancheAgentProtocolFetch = codevalancheRouteFetch,
): Promise<CodevalancheAgentApiResponse & { details?: { field?: unknown; rule?: unknown } }> {
  const response = await fetchImpl(agentMessageRoutes["runs.question"].path(input.runId), {
    method: agentMessageRoutes["runs.question"].method,
    headers: commandHeaders(input.commandId, "cmd_answer"),
    body: JSON.stringify({
      id: createCodevalancheAgentProtocolRequestId("req_question"),
      requestId: input.requestId,
      elicitation: input.elicitation,
      ...(input.expectedRequestEventRef !== undefined ? { expectedRequestEventRef: input.expectedRequestEventRef } : {}),
      ...(input.expectedRequestRevision !== undefined ? { expectedRequestRevision: input.expectedRequestRevision } : {}),
    } satisfies AgentMessageRequests["runs.question"]),
  })
  return parseCodevalancheAgentProtocolResponse(response)
}

const fetchRunEventsWithinDeadline = codevalancheRouteFetchWithin(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)

export async function getCodevalancheAgentRunEvents(
  runId: string,
  fetchImpl: CodevalancheAgentProtocolFetch = fetchRunEventsWithinDeadline,
  options: { signal?: AbortSignal } = {},
): Promise<AgentMessageResponses["runs.events"]> {
  const response = await fetchImpl(agentMessageRoutes["runs.events"].path(runId), {
    method: agentMessageRoutes["runs.events"].method,
    cache: "no-store",
    ...(options.signal ? { signal: options.signal } : {}),
  })
  return parseCodevalancheAgentProtocolResponse(response)
}

/**
 * Lot C — C7 (RC-5): the run's state and only the events after `afterSeq`
 * (a cursor read). The caller merges them with what it already holds, and
 * names its transport (no default: this module's raw-fetch sites are counted).
 *
 * E1 (F01): `projection: "control"` is for a caller that holds the run's state
 * at `afterSeq`: with nothing new, the answer carries the run's `control` in
 * place of its state (`codevalancheAgentRunControlProjection.ts`).
 */
export async function getCodevalancheAgentRunEventsSince(
  runId: string,
  afterSeq: number,
  fetchImpl: CodevalancheAgentProtocolFetch,
  options: { projection?: "control"; signal?: AbortSignal } = {},
): Promise<AgentMessageResponses["runs.events"]> {
  const projection = options.projection === "control" ? "&projection=control" : ""
  const response = await fetchImpl(
    `${agentMessageRoutes["runs.events"].path(runId)}?afterSeq=${Math.max(0, Math.trunc(afterSeq))}${projection}`,
    { method: agentMessageRoutes["runs.events"].method, cache: "no-store", ...(options.signal ? { signal: options.signal } : {}) },
  )
  return parseCodevalancheAgentProtocolResponse(response)
}

/**
 * P3: one bounded page of the run's events after `afterSeq` (`pageVersion=1`):
 * at most `pageSize` (1..128) events and 256 KiB, in `page`; the state (or,
 * with `projection: "control"` and nothing new, the control) only on the page
 * that reaches the head. The caller checks the page before applying any of it
 * (`readCodevalancheAgentRunEventsPage`).
 */
export async function getCodevalancheAgentRunEventsPage(
  runId: string,
  afterSeq: number,
  fetchImpl: CodevalancheAgentProtocolFetch,
  options: { pageSize: number; projection?: "control"; signal?: AbortSignal },
): Promise<AgentMessageResponses["runs.events"]> {
  const projection = options.projection === "control" ? "&projection=control" : ""
  const response = await fetchImpl(
    `${agentMessageRoutes["runs.events"].path(runId)}?afterSeq=${Math.max(0, Math.trunc(afterSeq))}&pageVersion=1&pageSize=${Math.trunc(options.pageSize)}${projection}`,
    { method: agentMessageRoutes["runs.events"].method, cache: "no-store", ...(options.signal ? { signal: options.signal } : {}) },
  )
  return parseCodevalancheAgentProtocolResponse(response)
}

/** P3: one chunk of the exact bytes of the event a page's gap named, from `offset` (UTF-8 bytes). */
export async function getCodevalancheAgentRunEventDetail(
  ref: CodevalancheAgentRunEventRef,
  offset: number,
  fetchImpl: CodevalancheAgentProtocolFetch,
  options: { signal?: AbortSignal } = {},
): Promise<CodevalancheAgentRunEventDetailResponse> {
  const journal = ref.journalLogId ? `&journalLogId=${encodeURIComponent(ref.journalLogId)}` : ""
  const path = codevalancheRoutePath("/api/codevalanche-desktop/agent/runs/:param/events/detail", ref.runId)
  const response = await fetchImpl(
    `${path}?pageVersion=1&seq=${Math.trunc(ref.seq)}&offset=${Math.max(0, Math.trunc(offset))}${journal}`,
    { cache: "no-store", ...(options.signal ? { signal: options.signal } : {}) },
  )
  return parseCodevalancheAgentProtocolResponse(response) as Promise<CodevalancheAgentRunEventDetailResponse>
}

export async function getCodevalancheAgentRunHistory(inputOrFetch: CodevalancheAgentRunHistoryRequest | CodevalancheAgentProtocolFetch = {}): Promise<CodevalancheAgentRunHistoryResponse> {
  const input = typeof inputOrFetch === "function" ? { fetchImpl: inputOrFetch } : inputOrFetch
  const fetchImpl = input.fetchImpl || fetch
  const workspaceRoot = input.workspaceRoot?.trim() || ""
  const capabilityId = input.capabilityId?.trim() || ""
  const searchParams: string[] = []
  if (workspaceRoot) searchParams.push(`workspaceRoot=${encodeURIComponent(workspaceRoot)}`)
  if (capabilityId) searchParams.push(`capabilityId=${encodeURIComponent(capabilityId)}`)
  const query = searchParams.length > 0 ? `?${searchParams.join("&")}` : ""
  const response = await fetchImpl(`${agentMessageRoutes["runs.list"].path}${query}`, {
    method: agentMessageRoutes["runs.list"].method,
    cache: "no-store",
  })
  return parseCodevalancheAgentRunHistoryResponse(response)
}

export async function executeCodevalancheAgentProtocolPrompt(
  input: CodevalancheAgentProtocolRunInput,
  fetchImpl: CodevalancheAgentProtocolFetch = fetch,
): Promise<CodevalancheAgentApiResponse[]> {
  const started = await startCodevalancheAgentProtocolRun(input, fetchImpl)
  if (!started.ok || !started.runId) return [started]
  const requested = await requestCodevalancheAgentExternalRun({ ...input, runId: started.runId }, fetchImpl)
  const waiting = await runCodevalancheAgentNextActions(started.runId, fetchImpl)
  const approvalId = waiting.state?.pendingApprovalIds[0]
  if (!approvalId) return [started, requested, waiting]
  const approved = await approveCodevalancheAgentRun({
    runId: started.runId,
    approvalId,
    scope: "remote.execute",
    batched: true,
  }, fetchImpl)
  const resolved = await runCodevalancheAgentNextActions(started.runId, fetchImpl)
  const events = await getCodevalancheAgentRunEvents(started.runId, fetchImpl)
  return [started, requested, waiting, approved, resolved, events]
}
