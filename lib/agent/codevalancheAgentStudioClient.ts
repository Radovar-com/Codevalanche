import { operationContracts } from "../generated/contracts/agent-actions/index.ts"
import type { AgentMessageResponses } from "./codevalancheAgentMessage.generated.ts"
import { isCodevalancheStopTimeout, readCodevalancheAgentStopResult } from "./codevalancheAgentStopResult.ts"
import { codevalancheHeldAsks } from "../client-runtime/codevalancheHeldAsks.ts"
import type { CodevalancheProjectsActionChange } from "../projects/codevalancheProjectsActionChanges.ts"
import { agentMessageNativeTerminalOutcomes, agentMessageRoutes } from "../generated/contracts/agent-message/index.ts"
import { buildCodevalancheVoiceTurnPrompt, stripCodevalancheVoiceTurnInstruction } from "../codevalanche/voice/codevalancheVoiceSpokenReply.ts"
import {
  createCodevalancheAgentProtocolRequestId,
  getCodevalancheAgentRunHistory,
  getCodevalancheAgentRunEvents,
  getCodevalancheAgentRunEventsSince,
  lookupCodevalancheAgentSendReceipt,
  parseCodevalancheAgentReceivedSendReceipt,
  buildCodevalancheAgentStudioSend,
  requestCodevalancheAgentRunCancel,
  runCodevalancheAgentNextActions,
  type CodevalancheAgentEvent,
  type CodevalancheAgentProtocolFetch,
  type CodevalancheAgentRunHistoryInput,
  type CodevalancheAgentRunHistoryResponse as CodevalancheAgentStudioRunHistoryResult,
} from "./codevalancheAgentProtocolClient.ts"
import {
  buildCodevalancheAgentStudioProjection,
  buildCodevalancheAgentStudioRunHistoryRow,
  matchesCodevalancheAgentStudioRunHistoryFilters,
  projectCodevalancheAgentStudioContextOccupancy,
  type CodevalancheAgentStudioProjection,
  type CodevalancheAgentStudioRunHistoryItem,
} from "./codevalancheAgentStudioProjection.ts"
import type { CodevalancheAgentApprovalPayload, CodevalancheAgentRunStartedPayload, CodevalancheAgentRunState, CodevalancheAgentRunStatus } from "./codevalancheAgentPlatformKernel.ts"
import { projectHumanQuestionRequest } from "./codevalancheAgentHumanRequestOccurrence.ts"
import { presentCodevalancheAgentStudioSendDecisions } from "./codevalancheChatStudioPresentation.ts"
import { NativeRunBindingSchema } from "./codevalancheAgentNativeSettlementContract.ts"
import { isCodevalancheAgentDefaultRunChoice } from "./codevalancheAgentRunSelection.ts"
import { isCodevalancheAgentRunControlOf } from "./codevalancheAgentRunControlProjection.ts" // E1 (F01)
import { readCodevalancheAgentStudioSendStream } from "./codevalancheAgentProtocolStreamClient.ts"
import { parseCodevalancheNativeRunStatus } from "./codevalancheAgentProtocolParsers.ts"
import { historyPolicy, receiptPolicy } from "./codevalancheProtocolReads.ts"
import { CODEVALANCHE_AGENT_SEND_RECEIPT_LOOKUP_MS, startCodevalancheAgentSendReceiptDeadline } from "./codevalancheAgentSendReceiptDeadline.ts"
import { redactCodevalancheAgentStudioStreamedEvent } from "./codevalancheAgentStudioClientRunLedger.ts"
import type { CodevalancheAgentRunStreamHeartbeat } from "./codevalancheAgentRunStreamHeartbeat.ts"
import { buildReportFromProjectionReplay } from "../codevalanche/workspace/recoveryReport.ts"
import {
  buildFailedStudioClientResult,
  buildQuotaPauseRefusedStudioClientResult, // N28
  buildStudioClientResultFromResponse,
  buildTransportLostStudioClientResult, // Lot G — G1 (TR-03)
  isCodevalancheAgentStudioStreamTransportFailure, // Lot G — G1 (TR-03)
  type CodevalancheAgentStudioClientResult,
} from "./codevalancheAgentStudioClientResults.ts"
import { hasCodevalancheAgentSubscriptionQuotaPause } from "./codevalancheAgentSubscriptionQuotaContract.ts"
import { createCodevalancheClientRuntime, prepareCodevalancheClientRunCancel } from "../client-runtime/codevalancheClientRuntime.ts"
import { eventReadPolicy } from "./codevalancheEventReads.ts"
import { codevalancheRouteFetch, codevalancheRouteFetchWithin } from "../client-runtime/codevalancheRouteRequest.ts"
// P09 P9: the blank run state only; the run-state reducer stays out of the screen bundle (engine + table test only).
import { createEmptyCodevalancheChatKernelState as createEmptyCodevalancheAgentRunState } from "./codevalancheAgentRunStateHelpers.ts"
import { hasCodevalancheAgentRunStatusCapability } from "./codevalancheAgentRunStatusTable.ts"
import type { CodevalancheNativePermission } from "../ai/codevalancheNativePermission.ts"
import type { CodevalancheComposerNativeParameter } from "../ai/codevalancheComposerFastModeCapability.ts"
import { createLiveCodevalancheAgentContextOccupancyReader } from "./codevalancheAgentContextOccupancy.ts"
import {
  appendCodevalancheAgentStudioRunLedgerEvents,
  createCodevalancheAgentStudioRunEventLedger,
  type CodevalancheAgentStudioRunEventLedger,
} from "./codevalancheAgentStudioRunLedger.ts"
import {
  readCodevalancheAgentStudioRunPages,
  readCodevalancheAgentStudioRunWholeInPages, // #124
  type CodevalancheAgentStudioRunReadCursor,
} from "./codevalancheAgentStudioRunPagedRead.ts" // P3

export type { CodevalancheAgentStudioClientResult } from "./codevalancheAgentStudioClientResults.ts"

const readStudioRunWithinDeadline = codevalancheRouteFetchWithin(eventReadPolicy.deadlines.clientAttempt.value)
/** The browser's fetch or the door with its default limits: a run read then takes the shorter local-read deadline. */
const isPlainRouteFetch = (candidate: unknown) => candidate === fetch || candidate === codevalancheRouteFetch

export type CodevalancheAgentStudioSendResult = CodevalancheAgentStudioClientResult & {
  finalText?: string
  assistantBodySha256?: string
  runHistoryItem?: CodevalancheAgentStudioRunHistoryItem
  /** A durable admission whose dispatch failed without proven claim or settlement. */
  retryAdmittedSend?: { runId: string }
  restoreSend?: (onEvents: (events: readonly CodevalancheAgentEvent[]) => void) => Promise<CodevalancheAgentStudioRestoreResult>
  /** The events this send has delivered: what follows the run after its stream continues from them. */
  sendLedger?: CodevalancheAgentStudioRunEventLedger
  sendStream: true
}

export type { CodevalancheAgentStudioRunHistoryResult }

export async function fetchCodevalancheAgentStudioRunHistory(
  input: Pick<CodevalancheAgentRunHistoryInput, "workspaceRoot" | "fetchImpl"> = {},
): Promise<CodevalancheAgentStudioRunHistoryResult> {
  const fetchImpl = input.fetchImpl && !isPlainRouteFetch(input.fetchImpl) ? input.fetchImpl : codevalancheRouteFetchWithin(historyPolicy.deadlines.clientAttempt.value)
  const response = await getCodevalancheAgentRunHistory({
    workspaceRoot: input.workspaceRoot || null,
    fetchImpl,
  }).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "native_request_timeout") {
      return { ok: false, runs: [], error: error.code }
    }
    throw error
  })
  const clientRuntime = createCodevalancheClientRuntime({ listRuns: async () => response })
  const { runs } = await clientRuntime.listRuns()
  // The shared runtime must preserve the normalized list, including any partial result.
  if (runs !== response.runs) return { ok: false, runs: [], error: historyPolicy.errors[1] }
  return response
}

export async function cancelCodevalancheAgentStudioRun(input: {
  projection: CodevalancheAgentStudioProjection
  reason?: string
  fetchImpl?: CodevalancheAgentProtocolFetch
}): Promise<CodevalancheAgentStudioClientResult & Pick<AgentMessageResponses["runs.cancel"], "answerKept">> {
  const { projection, fetchImpl = fetch } = input
  if (!projection.runId) return { ok: false, runId: null, projection, error: "missing_run_id" }
  const { runId, operation: cancel } = prepareCodevalancheClientRunCancel(projection.runId, requestCodevalancheAgentRunCancel)
  let receipt: AgentMessageResponses["runs.cancel"] | undefined
  let expired: unknown
  try {
    receipt = await cancel({ runId, reason: input.reason, autoCancelIfSafe: true }, fetchImpl)
  } catch (error) {
    if (!isCodevalancheStopTimeout(error)) throw error
    expired = error
  }
  if (receipt && !receipt.ok) {
    return { ok: false, runId, projection, error: receipt.error || "agent_protocol_failed", queuePause: receipt.queuePause }
  }
  // An acknowledgement and a lost reply each need just one read. Keep the two effects separate.
  const result = await readCodevalancheAgentStopResult(runId, fetchImpl).catch((error: unknown) => {
    if (expired) throw expired
    if (isCodevalancheStopTimeout(error) || (error instanceof Error && "code" in error && error.code === "native_request_timeout")) {
      return undefined
    }
    throw error
  })
  const { confirmedStatus, pendingStatus } = operationContracts["runs.cancel"].policy.values
  if (expired && result?.state.status !== confirmedStatus[0] && result?.state.status !== pendingStatus[0]) throw expired
  const effects = { queuePause: receipt?.queuePause, answerKept: receipt?.answerKept }
  if (result) {
    const next = buildCodevalancheAgentStudioProjection(result)
    if (next.runId === runId) return { ok: true, runId, projection: next, ...effects }
  }
  // A legacy receipt may contain only a status. Never treat it as a full run snapshot.
  const status = receipt?.state?.status
  if (receipt?.runId === runId && receipt.state?.runId === runId && (status === confirmedStatus[0] || status === pendingStatus[0])) {
    const ended = status === confirmedStatus[0]
    return { ok: true, runId, ...effects, projection: {
      ...projection, status, nativeRunStatus: status,
      cancellation: { requested: true, phase: ended ? confirmedStatus[0] : "requested", boundaryLabel: null, detail: null },
      ...(ended ? { pendingApproval: null, pendingRemoteApproval: null, olderPendingApprovals: [],
        pendingUserQuestion: null, runningExternalToolCallId: null } : {}),
    } }
  }
  return { ok: false, runId, projection, error: "invalid_agent_protocol_response", ...effects }
}

/**
 * How a restore ended, as a fact the caller can act on (mandate 13.2/13.4, lot
 * D14).
 *
 * Restore used to answer with `ok: false` and nothing else, so a GET that never
 * came back and a run this account may not read were the same answer — and the
 * caller above deleted the stored run id for both. A failed read is a statement
 * about the transport; only the last two members below are statements about the
 * RUN, and only they justify forgetting it.
 */
export type CodevalancheAgentStudioRestoreState =
  /** The run was read; the projection is its own. */
  | "attached"
  /** Nothing was learned. The identity is retained and the read may be repeated. */
  | "reconnecting"
  /** This reader ended; its late response must have no effects or fallback reads. */
  | "superseded"
  /** This tenant may not read this run. Definitive. */
  | "unauthorized"
  /** The run does not exist in the durable log. Definitive. */
  | "gone"

export type CodevalancheAgentStudioRestoreResult = CodevalancheAgentStudioClientResult & {
  restoreState: CodevalancheAgentStudioRestoreState
  /** Engine status for a restore scoped to a native journal binding. */
  nativeRunStatus?: CodevalancheAgentRunStatus
  /** P3: a paged read's two cursors -- how far the pages carried it, and what the ledger applied. */
  readCursor?: CodevalancheAgentStudioRunReadCursor
}

function readNativeRunStatus(
  state: Pick<CodevalancheAgentRunState, "runId" | "status">,
  events: readonly CodevalancheAgentEvent[],
): Pick<CodevalancheAgentStudioRestoreResult, "nativeRunStatus"> {
  const start = events[0]
  if (start?.kind !== "run.started" || start.seq !== 1 || start.runId !== state.runId) return {}
  const nativeRunStatus = parseCodevalancheNativeRunStatus(state.status)
  if (!nativeRunStatus) return {}
  const binding = NativeRunBindingSchema.safeParse((start.payload as CodevalancheAgentRunStartedPayload | null)?.nativeRunBinding)
  return binding.success && binding.data.runId === state.runId ? { nativeRunStatus } : {}
}

function readNativeTerminalOutcome(
  status: CodevalancheAgentRunStatus | undefined,
  outcome: unknown,
): Pick<CodevalancheAgentStudioProjection, "nativeTerminalOutcome"> {
  if (!hasCodevalancheAgentRunStatusCapability(status, "terminal")) return {}
  const nativeTerminalOutcome = agentMessageNativeTerminalOutcomes.find(value => value === outcome)
  return nativeTerminalOutcome ? { nativeTerminalOutcome } : {}
}

function buildStudioProjectionFromRead(
  state: CodevalancheAgentRunState,
  events: readonly CodevalancheAgentEvent[],
  stateSeq = events.at(-1)?.seq,
  nativeTerminalOutcome?: unknown,
) {
  const nativeStatus = readNativeRunStatus(state, events)
  const nativeCursor = nativeStatus.nativeRunStatus && stateSeq !== undefined ? { nativeSnapshotSeq: stateSeq } : {}
  const nativeOutcome = readNativeTerminalOutcome(nativeStatus.nativeRunStatus, nativeTerminalOutcome)
  return { ...nativeStatus, projection: { ...buildCodevalancheAgentStudioProjection({ state, events }), ...nativeStatus, ...nativeCursor, ...nativeOutcome } }
}

/** True when the caller may forget this run id; false keeps the breadcrumb. */
export function isCodevalancheAgentStudioRestoreDefinitive(
  restoreState: CodevalancheAgentStudioRestoreState,
): boolean {
  return restoreState === "unauthorized" || restoreState === "gone"
}

function classifyCodevalancheAgentStudioRestoreFailure(error: string | undefined): CodevalancheAgentStudioRestoreState {
  const reason = (error || "").trim()
  if (!reason) return "reconnecting"
  // The route's own refusal for a run outside this tenant's reach.
  if (reason === "codevalanche_agent_run_workspace_not_authorized") return "unauthorized"
  if (/^(run_not_found|not_found)$/u.test(reason)) return "gone"
  // Everything else — a 500, an unreachable server, a body that did not parse —
  // describes the read, not the run.
  return "reconnecting"
}

export async function restoreCodevalancheAgentStudioRun(input: {
  runId: string
  fetchImpl?: CodevalancheAgentProtocolFetch
  /** Durable events for an existing live owner to replay after its stream closes. */
  onEvents?: (events: readonly CodevalancheAgentEvent[]) => void
  /**
   * #124: the conversation that OPENS the run reads it in bounded pages
   * (`readCodevalancheAgentStudioRunWholeInPages`), not in one answer. The same
   * Pages that cannot reach the head return an unattached result, never an
   * unbounded fallback. An older server can still answer the first page whole.
   */
  pageEvents?: { pageSize?: number }
  observeOnly?: boolean
  signal?: AbortSignal
  isCurrent?: () => boolean
  ledger?: CodevalancheAgentStudioRunEventLedger
  expectedScope?: { workspaceId: string; conversationId: string }
  onNewEvents?: (events: readonly CodevalancheAgentEvent[]) => void
  /** Verified current activity only; the final transcript is returned at the contiguous head. */
  onSnapshot?: (projection: CodevalancheAgentStudioProjection) => void
}): Promise<CodevalancheAgentStudioRestoreResult> {
  const fetchImpl = input.fetchImpl && !isPlainRouteFetch(input.fetchImpl) ? input.fetchImpl : readStudioRunWithinDeadline
  const runId = input.runId.trim()
  const isCurrent = () => !input.signal?.aborted && (input.isCurrent?.() ?? true)
  const unattached = (error: string, restoreState: CodevalancheAgentStudioRestoreState = "reconnecting"): CodevalancheAgentStudioRestoreResult => ({
    ok: false, runId, projection: buildCodevalancheAgentStudioProjection({ state: { ...createEmptyCodevalancheAgentRunState(), runId } }), error, restoreState,
  })
  if (!isCurrent()) return unattached("desktop_agent_run_read_superseded", "superseded")
  const ledger = input.ledger ?? createCodevalancheAgentStudioRunEventLedger(runId)
  if (ledger.runId !== runId) return unattached("desktop_agent_run_scope_mismatch")
  const matchesScope = (workspace: CodevalancheAgentRunState["workspace"] | undefined) => !input.expectedScope
    || (workspace?.id === input.expectedScope.workspaceId && workspace.conversationId === input.expectedScope.conversationId)
  const acceptsStart = (first: CodevalancheAgentEvent | undefined) => {
    if (!input.expectedScope) return true
    return first?.runId === runId && first.seq === 1 && first.kind === "run.started"
      && matchesScope((first.payload as CodevalancheAgentRunStartedPayload)?.workspace)
  }
  const acceptEvents = (events: readonly CodevalancheAgentEvent[]) => acceptsStart(ledger.events[0] ?? events[0])
  if (!runId) {
    return {
      ...buildFailedStudioClientResult({ requestId: "restore", ok: false, runId: null, error: "missing_run_id" }),
      restoreState: "gone",
    }
  }
  // The protocol answer is captured as it arrives, because the client runtime
  // throws on any body without an `events` array — which is exactly what a
  // refusal or a 500 looks like. Losing that body is how a typed refusal became
  // an exception nobody could classify.
  let rawEventsResponse: Awaited<ReturnType<typeof getCodevalancheAgentRunEvents>> | null = null
  let pagedFailure: string | null = null
  let snapshotRead = false
  const clientRuntime = createCodevalancheClientRuntime({
    readRunEvents: async (targetRunId) => {
      const paged = input.pageEvents
        ? await readCodevalancheAgentStudioRunWholeInPages({ runId: targetRunId, fetchImpl, ...input.pageEvents, ledger,
          isCurrent, signal: input.signal, acceptEvents, onNewEvents: input.onNewEvents,
          onPage: async headSeq => {
            if (snapshotRead || !input.onSnapshot || ledger.events.length >= headSeq) return
            snapshotRead = true
            // This cursor asks for actual native state without transporting the
            // historical journal again. Its tail never crosses our ledger gap.
            const current = await getCodevalancheAgentRunEventsSince(runId, headSeq, fetchImpl, { signal: input.signal }).catch(() => null)
            if (!isCurrent()) return
            if (!current?.ok || !current.state) return
            if (current.state.runId !== runId || !matchesScope(current.state.workspace)) return false
            const stateSeq = current.events?.at(-1)?.seq ?? headSeq
            const { projection, nativeRunStatus } = buildStudioProjectionFromRead(current.state, ledger.events, stateSeq, current.nativeTerminalOutcome)
            if (hasCodevalancheAgentRunStatusCapability(nativeRunStatus ?? projection.status, "occupiesTurn")) {
              // Activity and current gates are authoritative; answer settlement
              // still belongs to the page reaching the contiguous head.
              input.onSnapshot({ ...projection, assistantMessage: null, nativeFinalAnswer: undefined, messageParts: [] })
            }
          },
        })
        : null
      if (!isCurrent() || paged?.kind === "superseded") { pagedFailure = "desktop_agent_run_read_superseded"; return { ok: false, runId, error: pagedFailure } }
      if (paged && paged.kind !== "head" && paged.kind !== "unpaged") {
        pagedFailure = paged.kind === "refused" ? `desktop_agent_run_page_refused:${paged.error}` : "desktop_agent_run_restore_unavailable"
        rawEventsResponse = paged.kind === "failed" ? paged.response : null
        return rawEventsResponse ?? { ok: false, runId, error: pagedFailure }
      }
      rawEventsResponse = paged ? paged.response : await getCodevalancheAgentRunEvents(targetRunId, fetchImpl, { signal: input.signal })
      return rawEventsResponse
    },
  })
  try {
    await clientRuntime.readRunEvents(runId)
  } catch {
    // Swallowed on purpose: `rawEventsResponse` still holds whatever the server
    // said, and a null one means the transport itself never answered.
  }
  if (!isCurrent() || pagedFailure === "desktop_agent_run_read_superseded") return unattached("desktop_agent_run_read_superseded", "superseded")
  if (pagedFailure && !rawEventsResponse) return unattached(pagedFailure)
  const eventsResponse = rawEventsResponse as Awaited<ReturnType<typeof getCodevalancheAgentRunEvents>> | null
  if (!eventsResponse || !eventsResponse.ok || !eventsResponse.state) {
    const restoreState = eventsResponse
      ? classifyCodevalancheAgentStudioRestoreFailure(eventsResponse.error)
      : "reconnecting"
    const error = eventsResponse?.error || "desktop_agent_run_restore_unavailable"
    if (!isCodevalancheAgentStudioRestoreDefinitive(restoreState)) {
      // NOTHING is asserted about the run: no `failed` projection is synthesized
      // for it, because a synthesized failure is what the caller above deleted
      // the run id on. The identity is handed back untouched.
      return {
        ok: false,
        runId,
        projection: buildCodevalancheAgentStudioProjection({
          state: { ...createEmptyCodevalancheAgentRunState(), runId },
        }),
        error,
        restoreState,
      }
    }
    return {
      ...buildFailedStudioClientResult({
        requestId: eventsResponse?.requestId || "restore",
        ok: false,
        runId,
        error,
      }),
      restoreState,
    }
  }
  if (eventsResponse.state.runId !== runId || !matchesScope(eventsResponse.state.workspace) || !acceptEvents(eventsResponse.events || [])) return unattached("desktop_agent_run_scope_mismatch")
  if (!input.observeOnly && eventsResponse.state.status === "running" && hasCodevalancheAgentSubscriptionQuotaPause(eventsResponse.state.toolCalls)) {
    // The result helper fetches the final full history. Replay that batch only,
    // rather than delivering both this earlier snapshot and the refreshed one.
    const response = await runCodevalancheAgentNextActions(runId, fetchImpl)
    if (!isCurrent()) return unattached("desktop_agent_run_read_superseded", "superseded")
    if (input.expectedScope && (response.ok || response.quotaCheckpoint) &&
        (response.state?.runId !== runId || !matchesScope(response.state.workspace))) return unattached("desktop_agent_run_scope_mismatch")
    // N28: a refused resume is shown on the history just read (see the helper).
    const refused = buildQuotaPauseRefusedStudioClientResult({ response, runId, state: eventsResponse.state, events: eventsResponse.events || [] })
    if (refused) {
      if (refused.projection.runId === runId) input.onEvents?.(eventsResponse.events || [])
      return { ...refused, restoreState: "attached" }
    }
    const resumed = await buildStudioClientResultFromResponse(
        response,
        fetchImpl,
        input.onEvents ? { runId, onEvents: events => { if (isCurrent()) input.onEvents?.(events) } } : undefined,
        // This is a new whole journal. Its first event must stand on its own, even with a populated ledger.
        input.expectedScope ? fresh => fresh.ok && fresh.state?.runId === runId &&
          matchesScope(fresh.state.workspace) && acceptsStart(fresh.events?.[0]) : undefined,
      )
    if (!isCurrent()) return unattached("desktop_agent_run_read_superseded", "superseded")
    if (resumed.transportLost) return unattached(resumed.error ?? "desktop_agent_run_restore_unavailable")
    return {
      ...resumed,
      restoreState: "attached",
    }
  }
  const snapshot = buildStudioProjectionFromRead(eventsResponse.state, eventsResponse.events || [], undefined, eventsResponse.nativeTerminalOutcome)
  // An older server ignored paging. Deliver its checked contiguous events once.
  if (input.onNewEvents && ledger.events.length === 0) {
    const { appended, gap } = appendCodevalancheAgentStudioRunLedgerEvents(ledger, eventsResponse.events || [])
    if (gap) return unattached("desktop_agent_run_page_refused:page_not_contiguous")
    input.onNewEvents(appended)
  }
  if (snapshot.projection.runId === runId) input.onEvents?.(eventsResponse.events || [])
  return {
    ok: true,
    runId,
    ...snapshot,
    recoveryReport: buildReportFromProjectionReplay({ operation: "studio-run-restore", runId, eventCount: eventsResponse.events?.length || 0 }),
    restoreState: "attached",
  }
}

/**
 * E1 (F01): the run's state a watching ledger last read, and the last seq of
 * the log it was folded from. The log is append-only, so the state at that seq
 * never changes; it stands for the state while the ledger's cursor is that seq
 * and the server's control agrees. Kept beside the ledger, and gone with it.
 */
const heldCodevalancheAgentRunStates = new WeakMap<CodevalancheAgentStudioRunEventLedger, { seq: number; state: CodevalancheAgentRunState }>()

/**
 * Lot C — C7 (RC-5): what `restoreCodevalancheAgentStudioRun` answers, for a
 * view that WATCHES a run and already holds its events up to a cursor.
 *
 * RETIRED HERE for the watching view: reading the whole run every 5 s (list,
 * validate, replay, project, sanitize and serialize every event, 14.8 MB per
 * answer at the end of a 2,669-event run). The route replays the run for its
 * state as before; only the events after the ledger's last seq travel, and the
 * projection is built from that state and the whole ledger -- the same inputs
 * the full read gave it. The one branch that acts on the run (a quota pause,
 * which the full restore resumes) and a history that does not extend the
 * ledger both take the full read, as before.
 */
export async function restoreCodevalancheAgentStudioRunSince(input: {
  ledger: CodevalancheAgentStudioRunEventLedger
  /** Named by the caller: this module's raw-fetch sites are counted. */
  fetchImpl?: CodevalancheAgentProtocolFetch
  /** The events this read added to the ledger, in order, each once. */
  onNewEvents?: (events: readonly CodevalancheAgentEvent[]) => void
  /**
   * Lot fidelity F-C: whether the reader that asked is still there to take the
   * answer. The ledger outlives one reader (the watching view keeps it across
   * re-runs of its effect) and the next read starts after its last event, so
   * events may only enter it through a reader that will draw them: an answer
   * landing after its reader ended is dropped WITHOUT touching the ledger, and
   * the next reader asks for those events again. RETIRED HERE: appending first
   * and handing the events to a reader that had already gone -- the deltas
   * were in the ledger, never on screen, and never asked for again.
   */
  isCurrent?: () => boolean
  signal?: AbortSignal
  /**
   * E1 (F01): the periodic read of a watching view. Once this ledger holds the
   * run's state at its cursor, a read asks for the run's control instead: with
   * nothing new, the answer is a few hundred bytes rather than the whole state
   * again, and the projection is built from the held state, which the control
   * proves current. Any other answer reads as before.
   */
  controlAtHead?: boolean
  /**
   * P3: follow in bounded pages (`pageVersion=1`, `codevalancheAgentStudioRunPagedRead.ts`).
   * Attached only once the pages reach the head; behind it, or past a refused
   * page or chunk, the answer asserts nothing and the ledger keeps what was
   * applied. A desktop that does not page answers the cursor read, read as before.
   */
  pageEvents?: { pageSize?: number; maxPagesPerRead?: number }
  observeOnly?: boolean
}): Promise<CodevalancheAgentStudioRestoreResult> {
  const fetchImpl = input.fetchImpl && !isPlainRouteFetch(input.fetchImpl) ? input.fetchImpl : readStudioRunWithinDeadline
  const ledger = input.ledger
  const runId = ledger.runId
  const isCurrent = () => !input.signal?.aborted && (input.isCurrent?.() ?? true)
  const readFullHistory = () => restoreCodevalancheAgentStudioRun({
    runId,
    fetchImpl,
    isCurrent, signal: input.signal, observeOnly: input.observeOnly,
    onEvents: (events) => {
      if (!isCurrent()) return
      const { appended } = appendCodevalancheAgentStudioRunLedgerEvents(ledger, events)
      if (appended.length > 0) input.onNewEvents?.(appended)
    },
  })
  if (!runId) return readFullHistory()
  const unattached = (error: string, readCursor?: CodevalancheAgentStudioRunReadCursor): CodevalancheAgentStudioRestoreResult => ({
    ok: false, runId, projection: buildCodevalancheAgentStudioProjection({ state: { ...createEmptyCodevalancheAgentRunState(), runId } }),
    error, restoreState: "reconnecting", ...(readCursor ? { readCursor } : {}),
  })
  let afterSeq = ledger.events.length
  // E1 (F01): the state this ledger holds at exactly this cursor, if any.
  const held = input.controlAtHead ? heldCodevalancheAgentRunStates.get(ledger) : undefined
  const paged = input.pageEvents ? await readCodevalancheAgentStudioRunPages({
    ledger, fetchImpl, isCurrent, signal: input.signal, onNewEvents: input.onNewEvents, heldStateAt: (seq) => (held && held.seq === seq ? held.state : undefined),
    pageSize: input.pageEvents.pageSize, maxPages: input.pageEvents.maxPagesPerRead,
  }) : null
  if (paged?.kind === "behind") return unattached("desktop_agent_run_read_behind", paged.cursor)
  if (paged?.kind === "refused") return unattached(`desktop_agent_run_page_refused:${paged.error}`, paged.cursor)
  if (!isCurrent() || paged?.kind === "superseded") return { ...unattached("desktop_agent_run_read_superseded", paged?.cursor), restoreState: "superseded" }
  if (paged?.kind === "unpaged" || paged?.kind === "failed") afterSeq = paged.afterSeq
  const heldAtCursor = held && held.seq === afterSeq ? held : undefined
  let response: Awaited<ReturnType<typeof getCodevalancheAgentRunEventsSince>> | null = null
  try {
    response = paged ? paged.response : await getCodevalancheAgentRunEventsSince(runId, afterSeq, fetchImpl, { ...(heldAtCursor ? { projection: "control" } : {}), signal: input.signal })
    if (!isCurrent()) return { ...unattached("desktop_agent_run_read_superseded", paged?.cursor), restoreState: "superseded" }
    if (paged?.kind !== "head" && response && response.ok && !response.state && response.control) {
      // Nothing new: the held state stands only if the control is its own; otherwise the state is read whole.
      response = heldAtCursor && (response.events?.length ?? 0) === 0 && isCodevalancheAgentRunControlOf(
        response.control, heldAtCursor.state, { eventCount: afterSeq, lastSeq: ledger.events[afterSeq - 1]?.seq ?? 0 },
      ) ? { ...response, state: heldAtCursor.state } : await getCodevalancheAgentRunEventsSince(runId, afterSeq, fetchImpl, { signal: input.signal })
    }
  } catch {
    response = null
  }
  if (!isCurrent()) return { ...unattached("desktop_agent_run_read_superseded", paged?.cursor), restoreState: "superseded" }
  const appliedSeq = ledger.events.length
  if (!response || !response.ok || response.state?.runId !== runId) {
    const restoreState = response ? classifyCodevalancheAgentStudioRestoreFailure(response.error) : "reconnecting"
    const error = response?.error || "desktop_agent_run_restore_unavailable"
    // The run was seen again after the missing-run read began.
    if (restoreState === "gone" && afterSeq < appliedSeq) {
      return unattached("desktop_agent_run_read_behind", { receivedSeq: Math.max(paged?.cursor.receivedSeq ?? afterSeq, appliedSeq), appliedSeq })
    }
    if (!isCodevalancheAgentStudioRestoreDefinitive(restoreState)) return { ...unattached(error), restoreState }
    return {
      ...buildFailedStudioClientResult({ requestId: response?.requestId || "restore", ok: false, runId, error }),
      restoreState,
    }
  }
  // The live stream or another recovery read may have advanced the ledger
  // while this snapshot was in transit, even if the answer was not paged.
  const stateSeq = paged?.kind === "head" ? paged.headSeq
    : (response.events || []).reduce((last, event) => (event.runId === runId && event.seq > last ? event.seq : last), afterSeq)
  if (paged?.kind === "head" ? stateSeq !== appliedSeq : stateSeq < appliedSeq) {
    return unattached("desktop_agent_run_read_behind", { receivedSeq: Math.max(paged?.cursor.receivedSeq ?? stateSeq, appliedSeq), appliedSeq })
  }
  if (!input.observeOnly && response.state.status === "running" && hasCodevalancheAgentSubscriptionQuotaPause(response.state.toolCalls)) {
    return readFullHistory()
  }
  // Nothing is asserted about the run, and the ledger is left as it was.
  if (!isCurrent()) return unattached("desktop_agent_run_read_superseded", paged?.cursor)
  if (paged?.kind !== "head") {
    const { appended, gap } = appendCodevalancheAgentStudioRunLedgerEvents(ledger, response.events || [])
    if (appended.length > 0) input.onNewEvents?.(appended)
    if (gap) return readFullHistory()
  }
  if (input.controlAtHead) {
    heldCodevalancheAgentRunStates.set(ledger, { seq: stateSeq, state: response.state })
  }
  return {
    ok: true,
    runId,
    ...buildStudioProjectionFromRead(response.state, ledger.events, stateSeq, response.nativeTerminalOutcome),
    recoveryReport: buildReportFromProjectionReplay({ operation: "studio-run-restore", runId, eventCount: ledger.events.length }),
    restoreState: "attached",
    ...(paged?.kind === "head" ? { readCursor: { ...paged.cursor } } : {}),
  }
}

/** Thin pass-through into the selected native harness. */
export async function startCodevalancheAgentStudioExternalRun(input: {
  queuePayloadVersion?: 2
  workspaceRoot: string
  workspaceId?: string | null
  admissionKey?: string | null
  incidentId?: string
  prompt: string
  displayPrompt?: string | null
  /**
   * A hands-free turn. The words the person said are what the run records and
   * the transcript shows; the harness alone also receives the voice instruction.
   */
  voiceTurn?: boolean
  promptCreatedAt?: string | null
  promptWorkspaceRevision?: string | null
  conversationId?: string | null
  goal?: CodevalancheAgentRunStartedPayload["goal"] | null
  selectedModelId?: string | null
  modelChoice?: NonNullable<CodevalancheAgentRunStartedPayload["engine"]>["modelChoice"] | null
  reasoningEffort?: string | null
  mode?: "write" | "evaluate" | "plan" | "chat"
  executionContext?: import("../codevalanche/workspace/workspaceExecutionContext.ts").CodevalancheComposerExecutionContext
  nativePermission?: CodevalancheNativePermission | null
  nativeParameter?: CodevalancheComposerNativeParameter | null
  attachmentBatchId?: string | null
  attachmentIds?: string[] | null
  fetchImpl?: CodevalancheAgentProtocolFetch
  onEvent?: (event: CodevalancheAgentEvent, skipApprovalWaitingLabel?: true) => void
  /** Liveness frames carrying the run's server-derived age (see heartbeat contract). */
  onHeartbeat?: (heartbeat: CodevalancheAgentRunStreamHeartbeat) => void
  /** Highest event seq delivered so far, for reattachment after an early end. */
  onEventCursor?: (seq: number) => void
  onProjectsAction?: (change: CodevalancheProjectsActionChange) => void
  onProjection?: (projection: CodevalancheAgentStudioProjection) => void
  onContextOccupancy?: (occupancy: CodevalancheAgentStudioProjection["contextOccupancy"]) => void
  onRunStarted?: (runId: string) => void | Promise<void>
  hasPendingAuthorizedStop?: () => boolean
  signal?: AbortSignal
  /**
   * Lets the stream's connection go once the engine has confirmed the message; the run goes on.
   * The answer is the one of a lost connection: the caller follows the run from `sendLedger`.
   */
  park?: AbortSignal
  queueClaim?: import("../codevalanche/workspace/workspacePromptQueueRunBinding.ts").WorkspacePromptQueueRunBinding | null
}): Promise<CodevalancheAgentStudioSendResult> {
  const fetchImpl = input.fetchImpl || fetch
  const voiceTurn = input.voiceTurn === true
  const displayPrompt = voiceTurn
    ? stripCodevalancheVoiceTurnInstruction(input.displayPrompt || input.prompt)
    : input.displayPrompt ?? input.prompt
  const readLiveContext = createLiveCodevalancheAgentContextOccupancyReader({
    selectedModelId: input.selectedModelId?.trim() || "",
    connectionId: input.modelChoice?.connectionId?.trim() || "",
    modelChoice: input.modelChoice,
  })
  let ledger: CodevalancheAgentStudioRunEventLedger | undefined
  let terminalReceiptSeq = 0
  let nativeStateReceipt: { state: CodevalancheAgentRunState; seq: number } | undefined
  let waitingDecisionReceipt: { state: CodevalancheAgentRunState; approvalIds?: Set<string> } | undefined
  let decisionReceipt: CodevalancheAgentRunState | undefined
  let deferredReceiptProjection: CodevalancheAgentStudioProjection | undefined
  let lastNativeStatus: CodevalancheAgentRunStatus | undefined
  // P09 P2+P3: the engine's last state on this stream -- the receipt's, then
  // each `run_state` frame laid over it. The client never folds the journal
  // itself; an engine without the frame keeps its last state on screen.
  let liveState: { state: CodevalancheAgentRunState; seq: number } | undefined
  let streamSettled = false
  // Plan in chat (Maintainer, 7 Dec 2026): a plan line the agent publishes mid-turn -- a task added
  // or ticked, the step it is on -- shows when it arrives. Past the receipt nothing else redraws
  // the screen until the run's state changes, which for a working turn is only at its end.
  let presentDecisionsAgain: (() => void) | undefined
  let planRedraw: ReturnType<typeof setTimeout> | undefined
  const redrawForPlanLine = () => {
    if (planRedraw !== undefined) return
    planRedraw = setTimeout(() => {
      planRedraw = undefined
      if (streamSettled || input.signal?.aborted) return
      if (decisionReceipt) presentDecisionsAgain?.()
      else presentLiveState()
    }, CODEVALANCHE_PLAN_LINE_REDRAW_MS)
  }
  const presentLiveState = () => {
    if (!liveState || !ledger || !input.onProjection || streamSettled) return
    // Decisions are batched at the window head. A Stop boundary can change
    // mid-window or without any new decision card.
    if (decisionReceipt) {
      decisionReceipt = liveState.state
      if (!decisionReceipt.stopBoundary) return // legacy window protocol
      presentDecisionsAgain = undefined
    }
    const { projection, nativeRunStatus } = buildStudioProjectionFromRead(liveState.state, ledger.events, liveState.seq)
    if (nativeRunStatus) lastNativeStatus = nativeRunStatus
    // Never expose an approval or question withdrawn later in this batch.
    // Only the window decision can authorize an actionable card.
    input.onProjection(decisionReceipt
      ? { ...projection, pendingApproval: null, pendingRemoteApproval: null, pendingUserQuestion: null }
      : projection)
  }
  // A `partial` frame was cut to its status: the rest of that state is read from the run.
  const readPartialLiveState = async (runId: string, seq: number) => {
    const readFetch = isPlainRouteFetch(fetchImpl) ? readStudioRunWithinDeadline : fetchImpl
    const read = await getCodevalancheAgentRunEventsSince(runId, seq, readFetch, { signal: input.signal }).catch(() => null)
    if (!read?.ok || read.state?.runId !== runId || liveState?.seq !== seq || input.signal?.aborted) return
    const { pendingApprovalIds, pendingUserQuestion, recovery } = read.state
    liveState = { seq, state: { ...liveState.state, pendingApprovalIds, pendingUserQuestion, recovery } }
    presentLiveState()
  }
  const lost = (held: CodevalancheAgentStudioRunEventLedger, error: string): CodevalancheAgentStudioSendResult => ({
    ...buildTransportLostStudioClientResult(held.runId, error),
    sendStream: true,
    sendLedger: held,
    // A parked stream never brings its last frame, so a quota pause is asked for, as on reopening.
    restoreSend: (onNewEvents) => restoreCodevalancheAgentStudioRunSince({
      ledger: held, fetchImpl, signal: input.signal, observeOnly: !parking.signal.aborted, pageEvents: {}, onNewEvents,
    }),
  })
  const retryAdmitted = (runId: string, error: string): CodevalancheAgentStudioSendResult => ({
    ...buildTransportLostStudioClientResult(runId, error), runId: null,
    retryAdmittedSend: { runId }, sendStream: true,
  })
  const normalizedRun = {
    ...input,
    admissionKey: input.admissionKey?.trim() || createCodevalancheAgentProtocolRequestId("send"),
    voiceTurn,
    displayPrompt,
    mode: input.mode || "chat",
  } as const
  const adoptRun = async (runId: string) => {
    const admitted = createCodevalancheAgentStudioRunEventLedger(runId)
    ledger = admitted
    await input.onRunStarted?.(admitted.runId)
    input.signal?.throwIfAborted()
    return admitted
  }
  const workspaceId = normalizedRun.workspaceId?.trim()
  const conversationId = normalizedRun.conversationId
  const receiptScope = workspaceId && conversationId ? {
    workspaceId, conversationId, admissionKey: normalizedRun.admissionKey,
    workspaceRoot: normalizedRun.workspaceRoot, incidentId: normalizedRun.incidentId?.trim(),
  } : null
  const lookupReceipt = async (timeoutMs: number) => {
    if (!receiptScope || input.signal?.aborted) return null
    const deadline = AbortSignal.timeout(timeoutMs)
    const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline
    const receipt = await lookupCodevalancheAgentSendReceipt(receiptScope, fetchImpl, signal).catch(() => null)
    return signal.aborted ? null : receipt
  }
  // A failed connection can lose the receipt after the engine took the message.
  const recoverSendReceipt = async (error: string, receiptExpired = false) => {
    const pendingStop = input.hasPendingAuthorizedStop?.() === true
    const stopOnly = !receiptExpired && (pendingStop || voiceTurn || Boolean(normalizedRun.queueClaim))
    if (stopOnly && !pendingStop) return null
    const receipt = await lookupReceipt(stopOnly ? receiptPolicy.deadlines.pendingStop.value : CODEVALANCHE_AGENT_SEND_RECEIPT_LOOKUP_MS)
    if (!receipt) return null
    const stopStillPending = input.hasPendingAuthorizedStop?.() === true
    if (stopOnly && !stopStillPending) return null
    // The original command is durable, but a worker has not claimed it.
    if (receipt.phase === "unclaimed" && !stopStillPending && !voiceTurn && !normalizedRun.queueClaim) {
      return retryAdmitted(receipt.runId, error)
    }
    return lost(await adoptRun(receipt.runId), error)
  }
  const receiptDeadline = startCodevalancheAgentSendReceiptDeadline(input.signal)
  // Before the receipt this request is the message itself, and is never let go.
  const parking = new AbortController()
  let receiptTaken = false
  const park = () => { if (receiptTaken) parking.abort(new DOMException("The run stream was let go.", "AbortError")) }
  input.park?.addEventListener("abort", park, { once: true })
  const streamSignal = input.park ? AbortSignal.any([receiptDeadline.signal, parking.signal]) : receiptDeadline.signal
  const { selectedModelId, ...toolRun } = normalizedRun
  const send = buildCodevalancheAgentStudioSend(normalizedRun, {
    ...toolRun,
    prompt: voiceTurn ? buildCodevalancheVoiceTurnPrompt(input.prompt) : input.prompt,
    ...(isCodevalancheAgentDefaultRunChoice(input.modelChoice) ? {} : { selectedModelId }),
  }, streamSignal)
  // A Send goes ahead of the held asks, as a Stop does, until the engine has it.
  const releaseUrgent = codevalancheHeldAsks.beginUrgent()
  try {
    const pendingSend = fetchImpl(agentMessageRoutes["runs.start"].path, send)
    const response = await readCodevalancheAgentStudioSendStream(await pendingSend, {
      workspaceRoot: normalizedRun.workspaceRoot,
      admissionKey: normalizedRun.admissionKey,
      incidentId: input.incidentId?.trim(),
      workspaceId: input.workspaceId?.trim(),
      conversationId: input.conversationId,
      signal: streamSignal,
      onHeartbeat: input.onHeartbeat,
      onProjectsAction: input.onProjectsAction,
      onChunk: voiceTurn ? undefined : () => {
        if (ledger) receiptDeadline.renewIdle()
      },
      onReceipt: async (started, seqs) => {
        receiptDeadline.settle()
        releaseUrgent()
        // adoptRun registers the id synchronously, then may await a queue
        // claim or a latched Stop. Publish its binding in the same turn,
        // before any follow-up can observe the id without its selector.
        const admitted = started.state?.turnModel && started.state.runId === started.runId && seqs.state
          && !input.signal?.aborted && input.onProjection
          ? buildCodevalancheAgentStudioProjection({ state: started.state }) : undefined
        const registering = adoptRun(started.runId!)
        try {
          if (admitted && !input.signal?.aborted) input.onProjection?.(admitted)
        } finally {
          await registering
        }
        if (!voiceTurn) receiptDeadline.renewIdle()
        if (!input.signal?.aborted && started.state) {
          liveState = { state: started.state, seq: seqs.state ?? 0 }
          if (!voiceTurn && seqs.state) nativeStateReceipt = { state: started.state, seq: seqs.state }
          // Older engines only report the terminal event sequence.
          if (!voiceTurn && seqs.terminal && hasCodevalancheAgentRunStatusCapability(started.state.status, "terminal")) {
            terminalReceiptSeq = seqs.terminal
          }
          if (!voiceTurn && started.state.status === "waiting_user_input" && started.state.pendingUserQuestion?.status === "waiting") {
            waitingDecisionReceipt = { state: started.state }
          }
          if (!voiceTurn && started.state.status === "waiting_approval" && started.state.pendingApprovalIds?.length) {
            waitingDecisionReceipt = { state: started.state, approvalIds: new Set(started.state.pendingApprovalIds) }
          }
          if (input.onProjection) {
            const projection = admitted ?? buildCodevalancheAgentStudioProjection({ state: started.state })
            if (seqs.decisionVersion === 1) decisionReceipt = started.state
            // An applied diff can look finished while the engine still has work.
            // Wait for the journal binding before showing that receipt projection.
            if (nativeStateReceipt && hasCodevalancheAgentRunStatusCapability(started.state.status, "occupiesTurn")
              && hasCodevalancheAgentRunStatusCapability(projection.status, "endedForConversation")) {
              deferredReceiptProjection = projection
            } else if (!admitted) input.onProjection(projection)
          }
        }
        receiptTaken = true
        if (input.park?.aborted) park()
      },
      onEvent: (event) => {
        const nativeReceiptState = nativeStateReceipt?.state ?? waitingDecisionReceipt?.state
        if (nativeReceiptState && event.seq === 1) {
          lastNativeStatus = readNativeRunStatus(nativeReceiptState, [event]).nativeRunStatus
          if (!lastNativeStatus) {
            nativeStateReceipt = undefined
            waitingDecisionReceipt = undefined
            decisionReceipt = undefined
          }
        }
        const pendingApprovalIds = nativeStateReceipt && event.seq <= nativeStateReceipt.seq
          ? nativeStateReceipt.state.pendingApprovalIds : undefined
        const approvalId = event.kind === "approval.requested"
          ? (event.payload as Partial<CodevalancheAgentApprovalPayload> | null)?.approvalId : undefined
        if (typeof approvalId === "string" && approvalId.length > 0
          && (Array.isArray(pendingApprovalIds)
            ? !pendingApprovalIds.includes(approvalId)
            : decisionReceipt !== undefined)) {
          // Keep replaying the event even when the receipt has already settled its approval.
          input.onEvent?.(event, true)
        } else {
          input.onEvent?.(event)
        }
        ledger?.events.push(redactCodevalancheAgentStudioStreamedEvent(event))
        input.onEventCursor?.(event.seq)
        const liveContext = projectCodevalancheAgentStudioContextOccupancy(readLiveContext(event))
        if (liveContext) input.onContextOccupancy?.(liveContext)
        if (!input.onProjection || !ledger) return
        if (deferredReceiptProjection && event.seq === 1) {
          input.onProjection({ ...deferredReceiptProjection, ...(lastNativeStatus ? { nativeRunStatus: lastNativeStatus } : {}) })
          deferredReceiptProjection = undefined
        }
        if (nativeStateReceipt && event.seq > nativeStateReceipt.seq) {
          nativeStateReceipt = undefined
          waitingDecisionReceipt = undefined
        }
        if (!waitingDecisionReceipt && isCodevalancheAgentPlanLine(event)) redrawForPlanLine()
        if (waitingDecisionReceipt) {
          const { state, approvalIds } = waitingDecisionReceipt
          // Keep the receipt's current requests while replay supplies their request revisions.
          if (approvalIds) {
            if (event.kind !== "approval.requested") return
            const request = event.payload as Partial<CodevalancheAgentApprovalPayload> | null
            if (typeof request?.approvalId !== "string" || !approvalIds.delete(request.approvalId)) return
            if (approvalIds.size === 0) waitingDecisionReceipt = undefined
          } else {
            const question = state.pendingUserQuestion
            if (!question || event.kind !== "user_question.requested" || event.ts !== question.requestedAt) return
            const request = projectHumanQuestionRequest(question, [event])
            if (!request || !("expectedRequestRevision" in request) || request.expectedRequestRevision !== event.seq) return
            waitingDecisionReceipt = undefined
          }
          input.onProjection(buildStudioProjectionFromRead(state, ledger.events).projection)
        }
        // Past the receipt, the screen changes only with the engine's own state (`onRunState`).
      },
      onRunState: (frame) => {
        if (!ledger || !liveState || input.signal?.aborted) return
        const { partial, stateSeq, status, cancelRequested } = frame
        liveState = {
          seq: stateSeq,
          state: {
            ...liveState.state, status, cancelRequested, stopBoundary: frame.state?.stopBoundary,
            ...(partial ? {} : {
              pendingApprovalIds: frame.pendingApprovalIds ?? [], pendingUserQuestion: frame.pendingUserQuestion, recovery: frame.recovery,
            }),
          },
        }
        if (partial) void readPartialLiveState(ledger.runId, stateSeq)
        presentLiveState()
      },
      onDecisions: !voiceTurn && input.onProjection ? ({ decisions, stateSeq }) => {
        if (!decisionReceipt || !ledger) return
        if (liveState && stateSeq < liveState.seq) return
        if (decisions && liveState?.seq === stateSeq && liveState.state.status !== decisions.status) return
        if (decisions) {
          lastNativeStatus = readNativeRunStatus({ runId: ledger.runId, status: decisions.status }, ledger.events).nativeRunStatus
        }
        presentDecisionsAgain = () => {
          if (!decisionReceipt || !ledger || streamSettled) return
          const previous = buildCodevalancheAgentStudioProjection({ state: decisionReceipt, events: ledger.events })
          input.onProjection?.({
            ...presentCodevalancheAgentStudioSendDecisions(previous, decisions, ledger.events, decisionReceipt.stopBoundary),
            ...(lastNativeStatus ? { nativeRunStatus: lastNativeStatus, nativeSnapshotSeq: stateSeq } : {}),
          })
        }
        presentDecisionsAgain()
      } : undefined,
    })
    // The stream's own answer now speaks for the run; a late partial-state read stays silent.
    streamSettled = true
    if (!ledger && !voiceTurn && !normalizedRun.queueClaim && !response.ok && response.receipt?.received === true) {
      const receipt = receiptScope && parseCodevalancheAgentReceivedSendReceipt(response.receipt, receiptScope)
      if (!receipt || receipt.runId !== response.runId) {
        return { ...buildFailedStudioClientResult({ ...response, runId: null }), sendStream: true }
      }
      const checked = receipt.phase === "unknown" ? await lookupReceipt(CODEVALANCHE_AGENT_SEND_RECEIPT_LOOKUP_MS) : receipt
      input.signal?.throwIfAborted()
      const error = response.error || "agent_protocol_failed"
      if (checked?.runId === receipt.runId && (checked.phase === "claimed" || checked.phase === "terminal")) {
        return lost(await adoptRun(receipt.runId), error)
      }
      return retryAdmitted(receipt.runId, error)
    }
    if (response.error && isCodevalancheAgentStudioStreamTransportFailure(response.error)) {
      if (ledger) return lost(ledger, response.error)
      const recovered = await recoverSendReceipt(response.error)
      if (recovered) return recovered
    }
    // A final frame cannot reopen a run whose receipt already confirmed it ended.
    if (ledger && terminalReceiptSeq > 0 && response.ok && !response.quotaCheckpoint
      && !hasCodevalancheAgentRunStatusCapability(response.state?.status, "terminal")) {
      return lost(ledger, "stream_run_incomplete_projection")
    }
    // An engine whose quota checkpoint has no state keeps the last state it sent on this stream.
    const state = response.state ?? (response.quotaCheckpoint && ledger ? liveState?.state : undefined)
    const nativeStatus = state && ledger ? readNativeRunStatus(state, ledger.events) : {}
    const nativeOutcome = readNativeTerminalOutcome(nativeStatus.nativeRunStatus, response.nativeTerminalOutcome)
    const projection = state && ledger
      ? { ...buildCodevalancheAgentStudioProjection({ state, events: ledger.events }), ...(!voiceTurn ? { ...nativeStatus, ...nativeOutcome } : {}) }
      : undefined
    const result = response.ok && projection && ledger
      ? { ok: true, runId: ledger.runId, projection }
      : buildFailedStudioClientResult({ ...response, runId: ledger?.runId ?? response.runId }, projection)
    const history = ledger && buildCodevalancheAgentStudioRunHistoryRow(ledger.events, state)
    return {
      ...result, sendStream: true,
      ...(typeof response.finalText === "string" ? { finalText: response.finalText } : {}),
      ...(typeof response.assistantBodySha256 === "string" ? { assistantBodySha256: response.assistantBodySha256 } : {}),
      ...(history && matchesCodevalancheAgentStudioRunHistoryFilters(history, { workspaceRoot: input.workspaceRoot })
        ? { runHistoryItem: { ...history.item, ...nativeStatus } } : {}),
    }
  } catch (error) {
    if (input.signal?.aborted) throw error
    if (ledger) return lost(ledger, "stream_run_transport_lost")
    const recovered = await recoverSendReceipt("stream_run_transport_lost", receiptDeadline.expired())
    if (recovered) return recovered
    return {
      ...buildFailedStudioClientResult({ requestId: "req_studio_send", ok: false, error: "stream_run_transport_lost" }),
      sendStream: true,
    }
  } finally {
    streamSettled = true
    releaseUrgent()
    input.park?.removeEventListener("abort", park)
    receiptDeadline.settle()
  }
}

/** How long a burst of plan lines waits before one redraw (a task list arrives a task at a time). */
const CODEVALANCHE_PLAN_LINE_REDRAW_MS = 150

/** A stdout line carrying the agent's plan (`codevalanche.agent_plan.v1`). */
function isCodevalancheAgentPlanLine(event: { kind: string; payload: unknown }): boolean {
  if (event.kind !== "tool.stdout") return false
  const chunk = (event.payload as { chunk?: unknown } | null)?.chunk
  return typeof chunk === "string" && chunk.includes("codevalanche.agent_plan.v1")
}
