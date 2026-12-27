import { approveRun, answerQuestion, cancelRun, isAgentActionTimeout, isApprovalScope, operationContracts } from "../generated/contracts/agent-actions/index.ts"
import { agentMessageRoutes, type AgentMessageRequests } from "../generated/contracts/agent-message/index.ts"
import type { AgentMessageResponses } from "./codevalancheAgentMessage.generated.ts"
import { choicePrompt, choiceRefusal, choiceResult, commandAnswer, commandRefusal, executePolicy, finishRefusal, toolRefusal } from "./codevalancheRunCommands.generated.ts"
import { historyPolicy, historyQuery, isConfirmedStart, lookupSendReceipt, receivedSendReceipt, type SendReceiptTarget } from "./codevalancheProtocolReads.ts"
import { codevalancheRoutePath } from "../generated/contracts/workspace-routes/index.ts"
import { eventReadPolicy, validEventReply, eventCursorRefusal, eventPageRefusal, eventDetailRefusal, eventIdRefusal } from "./codevalancheEventReads.ts"
import { eventDetailPath, eventDetailQuery, eventDetailRoute } from "./codevalancheEventDetail.ts"
import { codevalancheRouteFetch, codevalancheRouteFetchWithin } from "../client-runtime/codevalancheRouteRequest.ts"
import { codevalancheHeldAsks, type CodevalancheHeldAsks } from "../client-runtime/codevalancheHeldAsks.ts"
import type { CodevalancheAgentApiResponse } from "./codevalancheAgentApiRuntime.ts"
import type { CodevalancheAgentHumanResponseExpectedRequest } from "./codevalancheAgentHumanResponseProvenance.ts"
import type { CodevalancheAgentStudioRunHistoryItem } from "./codevalancheAgentStudioProjection.ts"
import type {
  CodevalancheAgentEvent,
  CodevalancheAgentRunState,
  CodevalancheAgentRunStartedPayload,
  CodevalancheAgentElicitationAnswer,
  CodevalancheAgentUserQuestionAnswers,
} from "./codevalancheAgentPlatformKernel.ts"
import { buildCodevalancheAgentRunEngineMetadata } from "./codevalancheAgentEngineMetadata.ts"
import { readCodevalancheAgentDefaultRunSelection } from "./codevalancheAgentRunSelection.ts"
import { assertClaudeCliSelectedModelId } from "../desktop/claudeCliInvocationIdentity.ts"
import {
  readCodevalancheAgentEnvelope,
  parseCodevalancheAgentProtocolResponse,
  parseCodevalancheAgentRunHistoryResponse,
} from "./codevalancheAgentProtocolParsers.ts"
import { normalizeCodevalancheAgentProtocolIdPrefix } from "./codevalancheAgentProtocolClientUtils.ts"
import { readEventDetailHeader, type CodevalancheAgentRunEventDetailResponse, type CodevalancheAgentRunEventRef } from "./codevalancheAgentRunEventsPage.ts"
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
  status?: number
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
  reasoningEffort?: string | null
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

export type CodevalancheAgentRunHistoryInput = {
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
  return id.length <= operationContracts["runs.approve"].policy.limits.commandId.value && /^[A-Za-z0-9_.:-]+$/.test(id)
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
  const started = await parseCodevalancheAgentProtocolResponse(response)
  const status = response.status
  if (!started.ok || isConfirmedStart(started, status, input.incidentId?.trim())) return started
  return { requestId: "unknown", ok: false, error: eventReadPolicy.errors[3] }
}


export const parseCodevalancheAgentReceivedSendReceipt = receivedSendReceipt

export async function lookupCodevalancheAgentSendReceipt(
  scope: SendReceiptTarget,
  fetchImpl: CodevalancheAgentProtocolFetch,
  signal: AbortSignal,
) {
  return lookupSendReceipt(scope, fetchImpl, signal, agentMessageRoutes["admissions.receipt"])
}

export async function readCodevalancheAgentSendReceipt(
  scope: SendReceiptTarget,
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
  const invalid = toolRefusal(input)
  if (invalid) return invalid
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
  return commandAnswer("runs.input", input.runId, response.status, await parseCodevalancheAgentProtocolResponse(response, input.runId))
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
  reasoningEffort?: string | null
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
  const invalid = commandRefusal(runId)
  if (invalid) return invalid
  const response = await fetchImpl(agentMessageRoutes["runs.execute"].path(runId), {
    method: agentMessageRoutes["runs.execute"].method,
    headers: { "content-type": "application/json" },
    body: "{}",
  })
  return commandAnswer("runs.execute", runId, response.status, await parseCodevalancheAgentProtocolResponse(response, runId))
}

export async function finishCodevalancheAgentRun(
  input: { runId: string; reason?: string },
  fetchImpl: CodevalancheAgentProtocolFetch = fetch,
): Promise<CodevalancheAgentApiResponse> {
  const invalid = finishRefusal(input)
  if (invalid) return invalid
  const response = await fetchImpl(agentMessageRoutes["runs.execute"].path(input.runId), {
    method: agentMessageRoutes["runs.execute"].method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: createCodevalancheAgentProtocolRequestId("req_finish"),
      action: executePolicy.values.finish,
      reason: input.reason || executePolicy.values.defaultReason,
    } satisfies AgentMessageRequests["runs.execute"]),
  })
  return commandAnswer("runs.execute", input.runId, response.status, await parseCodevalancheAgentProtocolResponse(response, input.runId))
}

/**
 * A person's answer goes the way a Stop goes: the held asks give it their connections, and it is
 * ahead of the reads in the browser's queue. Send, an answer and Stop have the same priority, so
 * they reach the app in the order they were pressed.
 */
function sendDecision(
  fetchImpl: CodevalancheAgentProtocolFetch,
  headers: Record<string, string>,
  timeoutMs: number,
) {
  return (path: string, init: { method: string; body: string }) => {
    const urgent = { ...init, headers, timeoutMs, priority: "high" as const }
    return codevalancheHeldAsks.urgent(() => fetchImpl(path, urgent))
  }
}

export async function approveCodevalancheAgentRun(
  input: { runId: string; approvalId: string; scope: string; batched?: boolean; resumePrompt?: string; commandId?: string } & CodevalancheAgentHumanResponseExpectedRequest,
  fetchImpl: CodevalancheAgentProtocolFetch = codevalancheRouteFetch,
): Promise<AgentMessageResponses["runs.approve"]> {
  if (!isApprovalScope(input.scope)) throw new TypeError("Invalid approval scope")
  return approveRun(input.runId, {
    approvalId: input.approvalId,
    scope: input.scope,
    grant: input.batched ? "batch" : "auto",
    batched: input.batched,
    ...(input.resumePrompt ? { resumePrompt: input.resumePrompt } : {}),
    ...(input.expectedRequestEventRef !== undefined ? { expectedRequestEventRef: input.expectedRequestEventRef } : {}),
    ...(input.expectedRequestRevision !== undefined ? { expectedRequestRevision: input.expectedRequestRevision } : {}),
  }, sendDecision(fetchImpl, commandHeaders(input.commandId, "cmd_approve"), operationContracts["runs.approve"].policy.deadlines.clientAttempt.value))
}

export async function rejectCodevalancheAgentRunApproval(
  input: { runId: string; approvalId: string; scope: string; reason?: string; resumePrompt?: string; commandId?: string } & CodevalancheAgentHumanResponseExpectedRequest,
  fetchImpl: CodevalancheAgentProtocolFetch = codevalancheRouteFetch,
): Promise<AgentMessageResponses["runs.approve"]> {
  if (!isApprovalScope(input.scope)) throw new TypeError("Invalid approval scope")
  return approveRun(input.runId, {
    approvalId: input.approvalId,
    scope: input.scope,
    grant: "deny",
    batched: false,
    ...(input.reason ? { reason: input.reason } : {}),
    ...(input.resumePrompt ? { resumePrompt: input.resumePrompt } : {}),
    ...(input.expectedRequestEventRef !== undefined ? { expectedRequestEventRef: input.expectedRequestEventRef } : {}),
    ...(input.expectedRequestRevision !== undefined ? { expectedRequestRevision: input.expectedRequestRevision } : {}),
  }, sendDecision(fetchImpl, commandHeaders(input.commandId, "cmd_deny"), operationContracts["runs.approve"].policy.deadlines.clientAttempt.value))
}

/**
 * How long one Stop request waits for the engine (28 Nov 2026). Until then it had no limit: an
 * engine that never answered left Stop hanging with nothing on screen. The engine answers a Stop
 * as soon as it has asked the agent to stop (`cancel_requested`), not when the agent is gone, so
 * this is the time to take a request, never the time to end a run.
 */
const cancelPolicy = operationContracts["runs.cancel"].policy
const CODEVALANCHE_AGENT_RUN_CANCEL_TIMEOUT_MS = cancelPolicy.deadlines.clientAttempt.value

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
  const prepared = cancelRun.prepare(input.runId, {
    id,
    ...(typeof input.pressedAtMs === "number" && Number.isFinite(input.pressedAtMs)
      ? { pressedAt: new Date(input.pressedAtMs).toISOString() }
      : {}),
    viewEpoch: input.viewEpoch,
    viewSeq: input.viewSeq,
    reason: input.reason || cancelPolicy.values.defaultReason[0],
    autoCancelIfSafe: input.autoCancelIfSafe !== false,
  })
  const release = heldAsks.beginUrgent()
  try {
    const signal = AbortSignal.timeout(timeoutMs)
    return {
      runId: input.runId,
      path: prepared.path,
      init: { method: prepared.method, headers: commandHeaders(id, "req_cancel"), body: prepared.body, signal, priority: "high" as const },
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
  return cancelRun.accepts(runId, value)
}

/** An admitted Stop can hand over its in-flight POST. Only its timeout can start another POST. */
export async function requestCodevalancheAgentRunCancel(
  input: AgentRunCancelCommand | StartedCancel,
  fetchImpl: CodevalancheAgentProtocolFetch = fetch,
  timeoutMs?: number,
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
        const result = await cancelRun.read(request.runId, response)
        // A timeout while reading JSON is still a timeout of this attempt.
        signal.throwIfAborted()
        return result
      } catch (error) {
        // Only the first attempt is retried, and only when it ran out of time.
        if (attempt > cancelPolicy.limits.timeoutRetries.value || !isAgentActionTimeout(error)) throw error
      }
    }
  } finally {
    request.release()
  }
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
  const invalid = choiceRefusal(input.runId, input.decision)
  if (invalid) return invalid
  const response = await fetchImpl(agentMessageRoutes["runs.recover"].path(input.runId), {
    method: agentMessageRoutes["runs.recover"].method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: createCodevalancheAgentProtocolRequestId("req_recover"),
      decision: input.decision,
      ...choicePrompt(input.displayPrompt),
    } satisfies AgentMessageRequests["runs.recover"]),
    ...(input.signal ? { signal: input.signal } : {}),
  })
  return choiceResult(input.runId, await parseCodevalancheAgentProtocolResponse(response, input.runId))
}

export async function answerCodevalancheAgentUserQuestion(
  input: { runId: string; requestId: string; answers: CodevalancheAgentUserQuestionAnswers; resumePrompt?: string; commandId?: string } & CodevalancheAgentHumanResponseExpectedRequest,
  fetchImpl: CodevalancheAgentProtocolFetch = codevalancheRouteFetch,
): Promise<AgentMessageResponses["runs.question"]> {
  return answerQuestion(input.runId, {
    id: createCodevalancheAgentProtocolRequestId("req_question"),
    requestId: input.requestId,
    answers: input.answers,
    ...(input.resumePrompt ? { resumePrompt: input.resumePrompt } : {}),
    ...(input.expectedRequestEventRef !== undefined ? { expectedRequestEventRef: input.expectedRequestEventRef } : {}),
    ...(input.expectedRequestRevision !== undefined ? { expectedRequestRevision: input.expectedRequestRevision } : {}),
  }, sendDecision(fetchImpl, commandHeaders(input.commandId, "cmd_answer"), operationContracts["runs.question"].policy.deadlines.clientAttempt.value))
}

/**
 * n10 V5: the owner's answer to an MCP server's form or link, on the question route (C-6 contract v2).
 * A refusal comes back with its own status (400 `elicitation_content_invalid` {details:{field, rule}},
 * 409 `elicitation_closed`) and is read from the body like any other.
 */
export async function answerCodevalancheAgentElicitation(
  input: { runId: string; requestId: string; elicitation: CodevalancheAgentElicitationAnswer; commandId?: string } & CodevalancheAgentHumanResponseExpectedRequest,
  fetchImpl: CodevalancheAgentProtocolFetch = codevalancheRouteFetch,
): Promise<AgentMessageResponses["runs.question"]> {
  return answerQuestion(input.runId, {
    id: createCodevalancheAgentProtocolRequestId("req_question"),
    requestId: input.requestId,
    elicitation: input.elicitation,
    ...(input.expectedRequestEventRef !== undefined ? { expectedRequestEventRef: input.expectedRequestEventRef } : {}),
    ...(input.expectedRequestRevision !== undefined ? { expectedRequestRevision: input.expectedRequestRevision } : {}),
  }, sendDecision(fetchImpl, commandHeaders(input.commandId, "cmd_answer"), operationContracts["runs.question"].policy.deadlines.clientAttempt.value))
}

async function parseRunEvents(response: Awaited<ReturnType<CodevalancheAgentProtocolFetch>>, runId: string) {
  const invalid = { requestId: "unknown", ok: false as const, error: eventReadPolicy.errors[3] }
  let value: unknown
  try { value = await response.json() } catch { return invalid }
  if (!validEventReply(value, response.status)) return invalid
  const body = readCodevalancheAgentEnvelope(value, response.ok, runId)
  if (!body?.ok) return body ?? invalid
  const { state, control, page } = body
  // A page must identify a single head before the viewer appends any events.
  if ((state && (control || state.runId !== runId || !state.status ||
        eventReadPolicy.values.stateArrays.some(key => !Array.isArray(state[key])))) ||
      (control && (control.runId !== runId || body.events?.length || page?.events?.length || page?.gap)) ||
      (page && "runId" in page && page.runId !== runId)) {
    return invalid
  }
  return body
}

const fetchRunEventsWithinDeadline = codevalancheRouteFetchWithin(eventReadPolicy.deadlines.clientAttempt.value)

export async function getCodevalancheAgentRunEvents(
  runId: string,
  fetchImpl: CodevalancheAgentProtocolFetch = fetchRunEventsWithinDeadline,
  options: { signal?: AbortSignal } = {},
): Promise<AgentMessageResponses["runs.events"]> {
  const invalid = eventIdRefusal(runId)
  if (invalid) return invalid
  const response = await fetchImpl(agentMessageRoutes["runs.events"].path(runId), {
    method: agentMessageRoutes["runs.events"].method,
    cache: "no-store",
    ...(options.signal ? { signal: options.signal } : {}),
  })
  return parseRunEvents(response, runId)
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
  const invalid = eventIdRefusal(runId) ?? eventCursorRefusal(afterSeq)
  if (invalid) return invalid
  const projection = options.projection === "control" ? "&projection=control" : ""
  const response = await fetchImpl(
    `${agentMessageRoutes["runs.events"].path(runId)}?afterSeq=${afterSeq}${projection}`,
    { method: agentMessageRoutes["runs.events"].method, cache: "no-store", ...(options.signal ? { signal: options.signal } : {}) },
  )
  return parseRunEvents(response, runId)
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
  const invalid = eventIdRefusal(runId) ?? eventPageRefusal(afterSeq, options.pageSize)
  if (invalid) return invalid
  const projection = options.projection === "control" ? "&projection=control" : ""
  const response = await fetchImpl(
    `${agentMessageRoutes["runs.events"].path(runId)}?afterSeq=${afterSeq}&pageVersion=${eventReadPolicy.values.pageVersion}&pageSize=${options.pageSize}${projection}`,
    { method: agentMessageRoutes["runs.events"].method, cache: "no-store", ...(options.signal ? { signal: options.signal } : {}) },
  )
  return parseRunEvents(response, runId)
}

/** P3: one chunk of the exact bytes of the event a page's gap named, from `offset` (UTF-8 bytes). */
export async function getCodevalancheAgentRunEventDetail(
  ref: CodevalancheAgentRunEventRef,
  offset: number,
  fetchImpl: CodevalancheAgentProtocolFetch,
  options: { signal?: AbortSignal } = {},
): Promise<CodevalancheAgentRunEventDetailResponse> {
  const invalid = eventDetailRefusal(ref, offset)
  if (invalid) return invalid
  const response = await fetchImpl(
    `${eventDetailPath(ref.runId)}?${eventDetailQuery(ref, offset)}`,
    { method: eventDetailRoute.method, cache: "no-store", ...(options.signal ? { signal: options.signal } : {}) },
  )
  const result = await parseCodevalancheAgentProtocolResponse(response, ref.runId)
  if (!result.ok) {
    const { requestId, runId, error } = result
    return { requestId, ok: false, ...(runId !== undefined ? { runId } : {}), ...(error !== undefined ? { error } : {}) }
  }
  const status = "status" in response ? response.status : undefined
  if ((status !== undefined && status !== eventDetailRoute.values.successStatus) ||
      ["reason", "code", "errorInfo", "state", "control", "page", "events"].some(key => key in result)) {
    return { requestId: "unknown", ok: false, error: eventReadPolicy.errors[3] }
  }
  const checked = readEventDetailHeader("detail" in result ? result.detail : undefined, { ref, offset })
  return checked.ok ? { ...result, detail: checked.detail } : checked
}

export async function getCodevalancheAgentRunHistory(inputOrFetch: CodevalancheAgentRunHistoryInput | CodevalancheAgentProtocolFetch = {}): Promise<CodevalancheAgentRunHistoryResponse> {
  const input = typeof inputOrFetch === "function" ? { fetchImpl: inputOrFetch } : inputOrFetch
  const query = historyQuery(input)
  if (query === null) return { ok: false, runs: [], error: historyPolicy.errors[0] }
  const fetchImpl = input.fetchImpl || codevalancheRouteFetchWithin(historyPolicy.deadlines.clientAttempt.value)
  let response: Awaited<ReturnType<CodevalancheAgentProtocolFetch>>
  try {
    response = await fetchImpl(`${agentMessageRoutes["runs.list"].path}${query}`, {
      method: agentMessageRoutes["runs.list"].method,
      cache: "no-store",
    })
  } catch (error) {
    // Preserve the existing Studio timeout signal. A failed transport supplied no JSON.
    if (error instanceof Error && "code" in error && error.code === "native_request_timeout") throw error
    return { ok: false, runs: [], error: historyPolicy.errors[2] }
  }
  return parseCodevalancheAgentRunHistoryResponse(response)
}

export async function executeCodevalancheAgentProtocolPrompt(
  input: CodevalancheAgentProtocolRunInput,
  fetchImpl: CodevalancheAgentProtocolFetch = fetch,
): Promise<CodevalancheAgentApiResponse[]> {
  const started = await startCodevalancheAgentProtocolRun(input, fetchImpl)
  if (!started.ok || !started.runId) return [started]
  const requested = await requestCodevalancheAgentExternalRun({ ...input, runId: started.runId }, fetchImpl)
  if (!requested.ok) return [started, requested]
  const waiting = await runCodevalancheAgentNextActions(started.runId, fetchImpl)
  // A pending id alone conveys neither the requested scope nor a person's decision.
  return [started, requested, waiting]
}
