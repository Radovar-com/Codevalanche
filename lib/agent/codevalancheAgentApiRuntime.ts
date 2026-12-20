import { stableCodevalancheAgentApiJson, canonicalizeCodevalancheAgentPersistedJson } from "./codevalancheAgentPersistedJson.ts"
import { redactCodevalancheAgentApiText, redactCodevalancheAgentApiStructure } from "./codevalancheAgentApiTextRedaction.ts" // Lot G — G3 (TR-13e)
export { canonicalizeCodevalancheAgentPersistedJson } from "./codevalancheAgentPersistedJson.ts"
import { createHash } from "node:crypto"
import { continuationAdmissionRequestId } from "./codevalancheUsageLimitContinuation.ts"
import path from "node:path"

import type {
  CodevalancheAgentApprovalPayload,
  CodevalancheAgentBudgetUpdatedPayload,
  CodevalancheAgentCancelPolicy,
  CodevalancheAgentEvidencePayload,
  CodevalancheAgentEvent,
  CodevalancheAgentExternalDiffDecidedPayload,
  CodevalancheAgentPermission,
  CodevalancheAgentProviderRequest,
  CodevalancheAgentProviderResult,
  CodevalancheAgentRecoveryDecision,
  CodevalancheAgentRunStartedPayload,
  CodevalancheAgentRunState,
  CodevalancheAgentToolRequestedPayload,
  CodevalancheAgentUserQuestionAnswers,
} from "./codevalancheAgentPlatformKernel.ts"
import {
  replayCodevalancheAgentRun,
  validateCodevalancheAgentEventLog,
} from "./codevalancheAgentPlatformKernel.ts"
import {
  createCodevalancheAgentRunOwner,
  createFakeCodevalancheAgentFsReadFileProvider,
  createFakeCodevalancheAgentFsListDirProvider,
  createFakeCodevalancheAgentFsWriteFileProvider,
  createFakeCodevalancheAgentGitDiffProvider,
  createFakeCodevalancheAgentGitStatusProvider,
  createFakeCodevalancheAgentModelInvokeProvider,
  createFakeCodevalancheAgentPlannerProvider,
  createFakeCodevalancheAgentTerminalExecProvider,
  readCodevalancheAgentEventsForProjection,
  CODEVALANCHE_AGENT_RUN_START_TIMED_OUT_REASON, // Lot G — G1 (TR-05)
  type CodevalancheAgentEventStore,
  type CodevalancheAgentRunOwnerDeps,
  type CodevalancheAgentProviderExecutor,
} from "./codevalancheAgentRunOwner.ts"
import {
  forEachCodevalancheAgentRunStartedEvent,
  readCodevalancheAgentActiveRunsProjection,
  readCodevalancheAgentRunEventsProjection,
  resolveCodevalancheAgentProjectionSource,
  type CodevalancheAgentProjectionSource,
} from "./codevalancheAgentDurableEventLogProjections.ts"
import type { CodevalancheAgentToolOperationRuntimeIdentity } from "./codevalancheAgentToolOperationEnvelope.ts"
import {
  CODEVALANCHE_AGENT_RECOVERY_CHOICE_NOT_OFFERED,
  CODEVALANCHE_AGENT_RECOVERY_HANDOFF_REQUIRED,
  isCodevalancheAgentNativeInterruptedRun,
  isCodevalancheAgentRecoveryHandoffRunId,
  resolveCodevalancheAgentRecoveryChoices,
  resolveCodevalancheAgentRecoveryVerifyMode,
} from "./codevalancheAgentInterruptedRunRecovery.ts"
import {
  createFakeCodevalancheAgentExternalAgentRunProvider,
  CODEVALANCHE_AGENT_EXTERNAL_AGENT_RUN_CAPABILITY,
} from "./codevalancheAgentExternalAgentRun.ts"
import {
  buildCodevalancheAgentRunOsProjectionBundle,
} from "./codevalancheAgentRunOsProjection.ts"
import { type CodevalancheRuntimeTruth } from "./codevalancheAgentRuntimeTruth.ts"
import type { CodevalancheAgentRunEventsProjection } from "./codevalancheAgentRunControlProjection.ts" // E1 (F01)
import type { CodevalancheAgentRunEventsPageRequest } from "./codevalancheAgentRunEventsPage.ts" // P3
import { answerCodevalancheAgentRunEventsCursorRead } from "./codevalancheAgentRunEventsCursorRead.ts" // C7 / F01 / P3
import { answerCodevalancheAgentRunEventsPageBehindHead } from "./codevalancheAgentRunBoundedRead.ts" // #124
import { journalCodevalancheWorkspaceTokenBudgetAtStart } from "./codevalancheWorkspaceTokenBudget.ts" // UPF S4
import type { CodevalancheAgentApiResponse } from "./codevalancheAgentApiResponse.ts"
export type { CodevalancheAgentApiResponse } from "./codevalancheAgentApiResponse.ts"
import { isCodevalancheSubscriptionQuotaExhaustedError } from "../ai/subscriptionQuota.ts"
import { keepCodevalancheAgentAbandonedRunAfterReconcile, keepCodevalancheAgentAbandonedRunBeforeSettling } from "./codevalancheAgentAbandonedRunKeep.ts"
import {
  buildCodevalancheAgentRuntimeTruthMutationRejection,
  isCodevalancheAgentMutatingCapability,
  isCodevalancheAgentMutatingPermissionScope,
} from "./codevalancheAgentRuntimeTruthPolicy.ts"
import {
  type CodevalancheToolPolicyPermissionMode,
} from "./codevalancheAgentToolPolicyResolver.ts"

export type CodevalancheAgentApiRuntimeDeps = {
  /** Private owner selection preparation, under native admission lock and before reservation/publication. */
  prepareNativeRun?(start: CodevalancheAgentApiStartRunAction): Promise<void>
  humanResponse?: CodevalancheAgentRunOwnerDeps["humanResponse"]
  /** Server-owned publication scope, including replay and asynchronous reservation. */
  withStartRunAdmission?: (workspace: CodevalancheAgentRunStartedPayload["workspace"], operation: () => Promise<CodevalancheAgentApiResponse>) => Promise<CodevalancheAgentApiResponse>
  withNativeProvider?: CodevalancheAgentRunOwnerDeps["withNativeProvider"]
  /** Server-owned admission seam, never accepted from an API request payload. */
  reserveNativeRun?: (input: { runId: string; requestedRunId?: string; admissionRequestId: string; requestSha256: string; workspace: CodevalancheAgentRunStartedPayload["workspace"] }) =>
    Promise<NonNullable<CodevalancheAgentRunStartedPayload["nativeRunBinding"]>>
  store: CodevalancheAgentEventStore
  runtimeTruth?: CodevalancheRuntimeTruth
  providers: Record<string, CodevalancheAgentProviderExecutor>
  now: () => string
  newId: (prefix: string) => string
  runtimeIdentity?: CodevalancheAgentToolOperationRuntimeIdentity
  isRunWorkerActive?: (runId: string) => boolean
  claimRunWorkerLiveness?: CodevalancheAgentRunOwnerDeps["claimRunWorkerLiveness"]
  readRunStopRequest?: CodevalancheAgentRunOwnerDeps["readRunStopRequest"]
  readRunRestartIntent?: CodevalancheAgentRunOwnerDeps["readRunRestartIntent"]
  readRunHostShutdown?: CodevalancheAgentRunOwnerDeps["readRunHostShutdown"] // Lot F — F1 (Q104)
  runLimits?: CodevalancheAgentRunOwnerDeps["runLimits"] // UPF 1.5
  workspaceTokenBudget?: CodevalancheAgentRunOwnerDeps["workspaceTokenBudget"] // UPF S4
  hasPersistedRecoveredRunConversation?: (state: CodevalancheAgentRunState) => Promise<boolean>
  /**
   * `options.stoppedBecause` is set only by the startup settlement of a run the
   * app lost (H97), so the conversation says WHY it stopped instead of reading
   * like a person pressed Stop. Every other caller omits it.
   */
  persistRecoveredRunConversation?: (
    state: CodevalancheAgentRunState,
    options?: { readonly stoppedBecause?: "codevalanche_closed" },
  ) => Promise<boolean | void>
  /**
   * `context.source` is the verified journal the CALLER already holds, offered
   * so a settlement check does not have to re-verify the whole log to read one
   * immutable event. Optional on both sides: an implementation that ignores it
   * behaves exactly as before, and a caller that has no source omits it. See
   * `app/api/codevalanche-desktop/agent/_runtimeTranscript.ts` for the 5 691 ms
   * this removed from one boot.
   */
  settleNativeRecoveredRun?: (
    state: CodevalancheAgentRunState,
    context?: { readonly source?: CodevalancheAgentProjectionSource | null },
  ) => Promise<void>
  /** See CodevalancheAgentRunOwnerDeps: canonical policy binding for run pauses. */
  bindPolicyApprovalRequest?: CodevalancheAgentRunOwnerDeps["bindPolicyApprovalRequest"]
}

export type CodevalancheAgentApiStartRunAction = {
  action: "start_run"
  nativePermission?: import("../ai/codevalancheNativePermission.ts").CodevalancheNativePermission | null
  nativeParameter?: import("../ai/codevalancheComposerFastModeCapability.ts").CodevalancheComposerNativeParameter | null
  executionContext?: import("../codevalanche/workspace/workspaceExecutionContext.ts").CodevalancheComposerExecutionContext | null
  serverRunId?: string
  admissionKey?: string
  acceptedPrompt?: string
  parentRunId?: string | null
  actor?: CodevalancheAgentRunStartedPayload["actor"]
  workspace: CodevalancheAgentRunStartedPayload["workspace"]
  goal?: CodevalancheAgentRunStartedPayload["goal"]
  engine?: CodevalancheAgentRunStartedPayload["engine"]
  permissionMode?: CodevalancheToolPolicyPermissionMode
  permissionSnapshot?: CodevalancheAgentPermission[]
  fullAccessAuthority?: CodevalancheAgentRunStartedPayload["fullAccessAuthority"]
  retryOfRunId?: string | null
}

export type CodevalancheAgentApiRequestToolAction = {
  action: "request_tool"
  capabilityId: string
  providerId: string
  toolCallId?: string
  toolInput: unknown
  cancelPolicy?: CodevalancheAgentCancelPolicy
  deadlineAt?: string | null
}

export type CodevalancheAgentApiRunNextActionsAction = { action: "run_next_actions" }
export type CodevalancheAgentApiRecoverRunAction = {
  action: "recover_run"
  decision: CodevalancheAgentRecoveryDecision
  /**
   * H112: the new run that carries Continue / Repeat (or a Verify that asks
   * the agent) of a native run, set by the desktop's choice executor once that
   * run started (`lib/desktop/codevalancheDesktopInterruptedRunChoice.ts`);
   * the `/recover` route never reads it from a body. Checked against the
   * journal: it must be a run of the same project and conversation.
   */
  handoffRunId?: string
}

export type CodevalancheAgentApiGrantApprovalAction = {
  action: "grant_approval"
  approvalId: string
  scope: CodevalancheAgentApprovalPayload["scope"]
  grant?: CodevalancheAgentApprovalPayload["grant"]
  boundary?: CodevalancheAgentApprovalPayload["boundary"]
  batched?: boolean
  reason?: string
}

export type CodevalancheAgentApiRequestCancelAction = {
  action: "request_cancel"
  autoCancelIfSafe?: boolean
  reason?: string
}

export type CodevalancheAgentApiAnswerUserQuestionAction = {
  action: "answer_user_question"
  requestId: string
  answers: CodevalancheAgentUserQuestionAnswers
}

export type CodevalancheAgentApiFinishRunAction = {
  action: "finish_run"
  reason?: string
  /** A refusal of a run nothing started: closed `failed` with `reason`. */
  failed?: boolean
}

export type CodevalancheAgentApiRecordBudgetUpdatedAction = {
  action: "record_budget_updated"
  budget: CodevalancheAgentBudgetUpdatedPayload
}

export type CodevalancheAgentApiRecordEvidenceAction = {
  action: "record_evidence"
  evidence: CodevalancheAgentEvidencePayload
}

/**
 * Write the outcome of a workspace diff produced by an external agent turn
 * into the run's own ledger.
 *
 * The decision is a STATEMENT OF FACT about a change, not a request for one:
 * the caller has already established what happened to the diff. The only
 * production caller is the settle step in
 * `app/api/codevalanche-desktop/agent/_runtimeQuota.ts`, which records
 * "applied" for a native turn that wrote the workspace directly, immediately
 * before finishing the run. It must therefore be appended BEFORE the terminal
 * event: the event-log validator refuses anything after one.
 */
export type CodevalancheAgentApiRecordExternalDiffDecidedAction = {
  action: "record_external_diff_decided"
  decision: CodevalancheAgentExternalDiffDecidedPayload
}

export type CodevalancheAgentApiGetStateAction = { action: "get_state" }
export type CodevalancheAgentApiListEventsAction = {
  action: "list_events"
  /** Lot C — C7: only the events after this seq (a whole number); absent reads the whole run. */
  afterSeq?: number
  projection?: CodevalancheAgentRunEventsProjection // E1 (F01): with `afterSeq` and nothing new, the run's control instead of its state
  page?: CodevalancheAgentRunEventsPageRequest // P3: opt-in, a bounded page from `afterSeq` (codevalancheAgentRunEventsCursorRead.ts)
}

export type CodevalancheAgentApiAction =
  | CodevalancheAgentApiStartRunAction
  | CodevalancheAgentApiRequestToolAction
  | CodevalancheAgentApiRunNextActionsAction
  | CodevalancheAgentApiRecoverRunAction
  | CodevalancheAgentApiGrantApprovalAction
  | CodevalancheAgentApiRequestCancelAction
  | CodevalancheAgentApiAnswerUserQuestionAction
  | CodevalancheAgentApiFinishRunAction
  | CodevalancheAgentApiRecordBudgetUpdatedAction
  | CodevalancheAgentApiRecordEvidenceAction
  | CodevalancheAgentApiRecordExternalDiffDecidedAction
  | CodevalancheAgentApiGetStateAction
  | CodevalancheAgentApiListEventsAction

export type CodevalancheAgentApiRequest = {
  id: string
  timestamp: string
  runId?: string
  payload: CodevalancheAgentApiAction
}

export function buildCodevalancheAgentApiRequest(input: {
  id: string
  timestamp: string
  runId?: string
  payload: CodevalancheAgentApiAction
}): CodevalancheAgentApiRequest {
  return {
    id: input.id,
    timestamp: input.timestamp,
    runId: input.runId,
    payload: input.payload,
  }
}

export function validateCodevalancheAgentApiRequest(request: CodevalancheAgentApiRequest): { ok: boolean; errors: string[] } {
  const errors: string[] = []
  if (!request.id) errors.push("missing_request_id")
  if (!request.timestamp) errors.push("missing_timestamp")
  if (!request.payload?.action) errors.push("missing_action")

  if (request.payload?.action === "start_run") {
    if (!request.payload.workspace?.id) errors.push("missing_workspace_id")
    if (!request.payload.workspace?.rootRef) errors.push("missing_workspace_root_ref")
  } else if (!request.runId) {
    errors.push("missing_run_id")
  }

  if (request.payload?.action === "request_tool") {
    if (!request.payload.capabilityId) errors.push("missing_capability_id")
    if (!request.payload.providerId) errors.push("missing_provider_id")
    if (request.payload.deadlineAt !== undefined && request.payload.deadlineAt !== null &&
      !isCanonicalCodevalancheAgentApiTimestamp(request.payload.deadlineAt)) {
      errors.push("invalid_operation_deadline")
    }
  }

  if (request.payload?.action === "grant_approval") {
    if (!request.payload.approvalId) errors.push("missing_approval_id")
    if (!request.payload.scope) errors.push("missing_approval_scope")
  }

  if (request.payload?.action === "answer_user_question") {
    if (!request.payload.requestId) errors.push("missing_user_question_request_id")
    if (!request.payload.answers || typeof request.payload.answers !== "object") errors.push("missing_user_question_answers")
  }

  if (request.payload?.action === "recover_run") {
    if (!["continue", "verify", "repeat", "stop"].includes(request.payload.decision)) {
      errors.push("invalid_recovery_decision")
    }
    if (request.payload.handoffRunId !== undefined && !isCodevalancheAgentRecoveryHandoffRunId(request.payload.handoffRunId)) {
      errors.push("invalid_recovery_handoff_run")
    }
  }

  if (request.payload?.action === "record_budget_updated") {
    if (!request.payload.budget?.budgetId) errors.push("missing_budget_id")
    if (!request.payload.budget?.metric) errors.push("missing_budget_metric")
    if (typeof request.payload.budget?.current !== "number") errors.push("missing_budget_current")
  }

  if (request.payload?.action === "record_external_diff_decided") {
    const decision = request.payload.decision
    if (!decision?.approvalId) errors.push("missing_external_diff_approval_id")
    if (!decision?.toolCallId) errors.push("missing_external_diff_tool_call_id")
    if (!decision?.artifactId) errors.push("missing_external_diff_artifact_id")
    if (!decision?.result) errors.push("missing_external_diff_result")
  }

  if (request.payload?.action === "record_evidence") {
    if (!request.payload.evidence?.kind) errors.push("missing_evidence_kind")
    if (typeof request.payload.evidence?.content !== "string") errors.push("missing_evidence_content")
  }

  return { ok: errors.length === 0, errors }
}

/**
 * The external harness spawns its CLI in `toolInput.workspaceRoot`
 * (`codexCliExternalAgentProvider.ts:391,1032` — `worktreePath` at `:1506`;
 * `claudeCliExternalAgentProvider.ts:881,1243`). That value arrives from the
 * CLIENT (`codevalancheAgentProtocolClient.ts:219`), while the run's workspace
 * is server-attested exactly once, in `run.started`. C7/F1: nothing compared
 * the two, so the run-scope guard proved the RUN belongs to this tenant's
 * registered workspace while the directory the model actually read and wrote
 * was a different, unchecked folder.
 *
 * The rule, applied at the one entry both `POST /agent/runs/[runId]/input` and
 * the generic `POST /agent/runs/[runId]` funnel through:
 *
 *   - a declared root that does not RESOLVE to the attested one is refused;
 *   - a run with no attested `local:` root runs no external harness at all;
 *   - what is persisted — and therefore what the CLI is spawned with — is the
 *     attested root, never the caller's spelling of it.
 *
 * The harness's own native permission profile is untouched: this decides WHERE
 * the child runs, not what it may do there.
 */
export const CODEVALANCHE_AGENT_RUN_WORKSPACE_ROOT_MISMATCH = "codevalanche_agent_run_workspace_root_mismatch"

export function readCodevalancheAgentAttestedWorkspaceRoot(
  events: readonly CodevalancheAgentEvent[],
): string | null {
  const started = events.find((event) => event.kind === "run.started")
  if (!started) return null
  const rootRef = (started.payload as CodevalancheAgentRunStartedPayload).workspace?.rootRef
  if (typeof rootRef !== "string" || !rootRef.startsWith("local:")) return null
  const workspaceRoot = rootRef.slice("local:".length).trim()
  return workspaceRoot ? path.resolve(workspaceRoot) : null
}

function isSameCodevalancheAgentResolvedPath(left: string, right: string): boolean {
  const normalize = (value: string) => {
    const resolved = path.resolve(value)
    return process.platform === "win32" ? resolved.toLowerCase() : resolved
  }
  return normalize(left) === normalize(right)
}

export function bindCodevalancheAgentToolInputToAttestedWorkspaceRoot(input: {
  readonly events: readonly CodevalancheAgentEvent[]
  readonly capabilityId: string
  readonly toolInput: unknown
}): { ok: true; toolInput: unknown } | { ok: false; error: string } {
  const declared = input.toolInput && typeof input.toolInput === "object" && !Array.isArray(input.toolInput)
    ? (input.toolInput as Record<string, unknown>).workspaceRoot
    : undefined
  const external = input.capabilityId === CODEVALANCHE_AGENT_EXTERNAL_AGENT_RUN_CAPABILITY.id
  if (!external && declared === undefined) return { ok: true, toolInput: input.toolInput }

  const attested = readCodevalancheAgentAttestedWorkspaceRoot(input.events)
  if (!attested) return { ok: false, error: CODEVALANCHE_AGENT_RUN_WORKSPACE_ROOT_MISMATCH }
  if (declared !== undefined) {
    if (typeof declared !== "string" || !declared.trim()) {
      return { ok: false, error: CODEVALANCHE_AGENT_RUN_WORKSPACE_ROOT_MISMATCH }
    }
    if (!isSameCodevalancheAgentResolvedPath(declared, attested)) {
      return { ok: false, error: CODEVALANCHE_AGENT_RUN_WORKSPACE_ROOT_MISMATCH }
    }
  }
  // Reached only for the external harness, or for an input that named a root
  // itself: what is persisted is the SERVER's root, so a caller's equivalent
  // spelling cannot be what the CLI is handed.
  const base = input.toolInput && typeof input.toolInput === "object" && !Array.isArray(input.toolInput)
    ? input.toolInput as Record<string, unknown>
    : {}
  if (base.workspaceRoot === attested) return { ok: true, toolInput: input.toolInput }
  return { ok: true, toolInput: { ...base, workspaceRoot: attested } }
}

export async function executeCodevalancheAgentApiRequest(
  deps: CodevalancheAgentApiRuntimeDeps,
  request: CodevalancheAgentApiRequest,
): Promise<CodevalancheAgentApiResponse> {
  const validation = validateCodevalancheAgentApiRequest(request)
  if (!validation.ok) {
    return sanitizeCodevalancheAgentApiResponse({
      requestId: request.id,
      ok: false,
      runId: request.runId || null,
      error: validation.errors.join(","),
    })
  }

  try {
    const owner = createCodevalancheAgentRunOwner(deps)
    const action = request.payload
    const rejectMutation = (capabilityOrScope: string) => buildCodevalancheAgentRuntimeTruthMutationRejection({
      runtimeTruth: deps.runtimeTruth,
      capabilityOrScope,
      requestId: request.id,
      runId: request.runId || null,
    })

    if (action.action === "start_run") {
      const capturedStart = structuredClone(action)
      if (deps.reserveNativeRun && deps.withStartRunAdmission) {
        return await deps.withStartRunAdmission(capturedStart.workspace, () => executeCodevalancheAgentApiRequest({ ...deps, withStartRunAdmission: undefined }, { ...request, payload: capturedStart }))
      }
      const admissionRequestId = resolveCodevalancheAgentAdmissionRequestId(request.id, capturedStart)
      const admissionRequestHash = createHash("sha256")
        .update(stableCodevalancheAgentApiJson(capturedStart))
        .digest("hex")
      // Streamed and stopped at the first match. This is a genuine
      // whole-journal question -- "has this admission request already started a
      // run" -- and it is asked of every run's `run.started` only: one line per
      // run, not every event of every run (lane MB, 24 Sep 2026; see
      // forEachCodevalancheAgentRunStartedEvent).
      const replayAdmission = () => {
        const admissionMatches: CodevalancheAgentEvent[] = []
        forEachCodevalancheAgentRunStartedEvent(
          resolveCodevalancheAgentProjectionSource(deps.store),
          (event) => {
            if (
              event.kind !== "run.started"
              || (event.payload as CodevalancheAgentRunStartedPayload).admissionRequestId !== admissionRequestId
            ) return undefined
            admissionMatches.push(event)
            return "stop"
          },
        )
        const existingAdmission = admissionMatches[0]
        if (existingAdmission) {
          const payload = existingAdmission.payload as CodevalancheAgentRunStartedPayload
          if (payload.admissionRequestHash !== admissionRequestHash) {
            return sanitizeCodevalancheAgentApiResponse({
              requestId: request.id,
              ok: false,
              runId: existingAdmission.runId,
              error: "start_request_conflict",
            })
          }
          const events = readCodevalancheAgentEventsForProjection(deps.store, existingAdmission.runId)
          const state = replayCodevalancheAgentRun(events)
          return sanitizeCodevalancheAgentApiResponse({
            requestId: request.id,
            ok: true,
            runId: state.runId,
            state,
          })
        }
        return undefined
      }
      const existing = replayAdmission()
      if (existing) return existing
      await deps.prepareNativeRun?.(structuredClone(capturedStart))
      const nativeRunBinding = deps.reserveNativeRun ? await deps.reserveNativeRun({
        runId: capturedStart.serverRunId || deps.newId("run"), admissionRequestId, requestSha256: admissionRequestHash,
        workspace: structuredClone(capturedStart.workspace),
        requestedRunId: capturedStart.serverRunId,
      }) : undefined
      if (deps.reserveNativeRun) {
        if (!nativeRunBinding) throw new Error("backend_admission_binding_required")
        // Another request may have published while native admission awaited its
        // reply. Recheck here; no await separates this read from startRun's
        // synchronous journal append.
        const raced = replayAdmission()
        if (raced) return raced
      }
      const state = journalCodevalancheWorkspaceTokenBudgetAtStart(deps.workspaceTokenBudget, owner, owner.startRun({
        runId: nativeRunBinding?.runId || capturedStart.serverRunId,
        nativeRunBinding,
        admissionRequestId,
        admissionRequestHash,
        parentRunId: capturedStart.parentRunId || null,
        actor: capturedStart.actor || { id: "local-user", kind: "local_user" },
        workspace: capturedStart.workspace,
        goal: capturedStart.goal || null,
        engine: capturedStart.engine,
        permissionMode: capturedStart.permissionMode,
        permissionSnapshot: capturedStart.permissionSnapshot || [],
        fullAccessAuthority: capturedStart.fullAccessAuthority || null,
        retryOfRunId: capturedStart.retryOfRunId || null,
      }))
      return sanitizeCodevalancheAgentApiResponse({
        requestId: request.id,
        ok: true,
        runId: state.runId,
        state,
      })
    }

    if (action.action === "get_state" || action.action === "list_events") {
      // #124: a page that cannot reach the head is read as that page (no state, so nothing to settle or replay).
      const behindHead = action.action === "list_events" ? answerCodevalancheAgentRunEventsPageBehindHead({ store: deps.store, requestId: request.id,
        runId: request.runId!, afterSeq: action.afterSeq, page: action.page, runtimeTruth: deps.runtimeTruth, sanitize: sanitizeCodevalancheAgentApiResponse }) : null
      if (behindHead) return behindHead
      await reconcileCodevalancheAgentApiRuntimeInterruptedRuns(deps, request.runId!)
      const events = readCodevalancheAgentEventsForProjection(deps.store, request.runId!)
      if (events.length === 0) throw new Error("run_not_found")
      const validation = validateCodevalancheAgentEventLog(events)
      if (!validation.ok) throw new Error(`invalid_codevalanche_agent_event_log:${validation.errors.join(",")}`)
      // Lot C — C7 (RC-5): a cursor read -- the events after `afterSeq`, not the
      // whole run every 5 s (14.8 MB at the end of a 2,669-event run). E1 (F01):
      // the control at the head; P3: a bounded page. See the module it calls.
      if (action.action === "list_events" && (action.page !== undefined || (Number.isSafeInteger(action.afterSeq) && action.afterSeq! >= 0))) {
        return answerCodevalancheAgentRunEventsCursorRead({ requestId: request.id, runId: request.runId, afterSeq: action.afterSeq, projection: action.projection,
          page: action.page, readState: () => replayCodevalancheAgentRun(events), events, runtimeTruth: deps.runtimeTruth, sanitize: sanitizeCodevalancheAgentApiResponse })
      }
      const state = replayCodevalancheAgentRun(events)
      return sanitizeCodevalancheAgentApiResponse({
        requestId: request.id, ok: true, runId: request.runId,
        state,
        ...(action.action === "list_events" ? { events } : {}),
        ...(deps.runtimeTruth ? { runtimeTruth: deps.runtimeTruth } : {}),
        codevalancheRun: buildCodevalancheAgentRunOsProjectionBundle({
          state,
          events,
          generatedAt: request.timestamp,
        }) || undefined,
      })
    }

    // C7/F1: the workspace the tool input names is bound to the run's attested
    // `run.started` root BEFORE anything else looks at this request — the
    // replay comparison below included, so a re-send of the same input reaches
    // the same canonical form and stays idempotent.
    let boundToolInput: unknown = action.action === "request_tool" ? action.toolInput : undefined
    if (action.action === "request_tool") {
      const bound = bindCodevalancheAgentToolInputToAttestedWorkspaceRoot({
        events: readCodevalancheAgentEventsForProjection(deps.store, request.runId!),
        capabilityId: action.capabilityId,
        toolInput: action.toolInput,
      })
      if (!bound.ok) {
        return sanitizeCodevalancheAgentApiResponse({
          requestId: request.id,
          ok: false,
          runId: request.runId || null,
          error: bound.error,
        })
      }
      boundToolInput = bound.toolInput
    }

    if (action.action === "request_tool") {
      const replayedRequest = resolveCodevalancheAgentApiToolRequestReplay(
        readCodevalancheAgentEventsForProjection(deps.store, request.runId!),
        { ...action, toolInput: boundToolInput },
      )
      if (replayedRequest?.kind === "conflict") {
        return sanitizeCodevalancheAgentApiResponse({
          requestId: request.id,
          ok: false,
          runId: request.runId || null,
          error: "tool_request_conflict",
        })
      }
      if (replayedRequest?.kind === "exact") {
        return sanitizeCodevalancheAgentApiResponse({
          requestId: request.id,
          ok: true,
          runId: replayedRequest.state.runId,
          state: replayedRequest.state,
        })
      }
    }

    owner.resumeRun(request.runId!)
    // Every action below this line MUTATES the run, so this is the caller that
    // asks for the settle. assertRunMutable only looks for a terminal EVENT, not
    // for a reduced state that already implies one, so a run that crashed
    // mid-flight would otherwise be treated as still writable. Reads never reach
    // here: get_state and list_events returned above.
    owner.settleInterruptedRunTerminal()

    if (action.action === "request_tool") {
      if (isLiteralSecretTerminalRequest(action)) {
        return sanitizeCodevalancheAgentApiResponse({
          requestId: request.id,
          ok: false,
          runId: request.runId || null,
          error: "terminal_literal_secret_rejected",
        })
      }
      const mutationBlock = rejectMutation(action.capabilityId)
      if (mutationBlock) return sanitizeCodevalancheAgentApiResponse(mutationBlock)
      let state: CodevalancheAgentRunState
      try {
        state = owner.requestTool({
          capabilityId: action.capabilityId,
          providerId: action.providerId,
          toolCallId: action.toolCallId,
          toolInput: boundToolInput,
          cancelPolicy: action.cancelPolicy,
          deadlineAt: action.deadlineAt,
        })
      } catch (error) {
        const racedRequest = resolveCodevalancheAgentApiToolRequestReplay(
          readCodevalancheAgentEventsForProjection(deps.store, request.runId!),
          { ...action, toolInput: boundToolInput },
        )
        if (racedRequest?.kind === "exact") {
          return sanitizeCodevalancheAgentApiResponse({
            requestId: request.id,
            ok: true,
            runId: racedRequest.state.runId,
            state: racedRequest.state,
          })
        }
        if (racedRequest?.kind === "conflict") {
          return sanitizeCodevalancheAgentApiResponse({
            requestId: request.id,
            ok: false,
            runId: request.runId || null,
            error: "tool_request_conflict",
          })
        }
        throw error
      }
      return sanitizeCodevalancheAgentApiResponse({ requestId: request.id, ok: true, runId: state.runId, state })
    }

    if (action.action === "run_next_actions") {
      const pendingMutation = owner.replay().toolCalls.find((toolCall) =>
        toolCall.status === "requested" && isCodevalancheAgentMutatingCapability(toolCall.capabilityId)
      )
      if (pendingMutation) {
        const mutationBlock = rejectMutation(pendingMutation.capabilityId)
        if (mutationBlock) return sanitizeCodevalancheAgentApiResponse(mutationBlock)
      }
      const state = await owner.runNextActions()
      return sanitizeCodevalancheAgentApiResponse({ requestId: request.id, ok: true, runId: state.runId, state })
    }

    if (action.action === "recover_run") {
      // H112: a native run's Continue / Repeat (and a Verify that asks the
      // agent) is carried by a NEW run -- this one can never execute its
      // harness again -- and a choice the run cannot carry is not accepted.
      // Recording the decision alone is what left the installed 0.2.7811
      // showing "Working · 0s" with nothing running.
      const current = owner.replay()
      if (current.status === "interrupted" && isCodevalancheAgentNativeInterruptedRun(current)) {
        const events = readCodevalancheAgentEventsForProjection(deps.store, request.runId!)
        const offered = resolveCodevalancheAgentRecoveryChoices({ state: current, events })
        const needsNewRun = action.decision === "continue" || action.decision === "repeat"
          || (action.decision === "verify" && resolveCodevalancheAgentRecoveryVerifyMode({ state: current, events }) === "agent")
        if (!offered.includes(action.decision) || (!needsNewRun && action.handoffRunId)) {
          return sanitizeCodevalancheAgentApiResponse({
            requestId: request.id, ok: false, runId: request.runId || null, error: CODEVALANCHE_AGENT_RECOVERY_CHOICE_NOT_OFFERED,
          })
        }
        if (needsNewRun && !action.handoffRunId) {
          return sanitizeCodevalancheAgentApiResponse({
            requestId: request.id, ok: false, runId: request.runId || null, error: CODEVALANCHE_AGENT_RECOVERY_HANDOFF_REQUIRED,
          })
        }
        // The run named as carrying the choice must be a real run of the same
        // project and conversation, so no request can close this run pointing
        // at a run that does not carry it.
        if (action.handoffRunId) {
          const handoffEvents = readCodevalancheAgentEventsForProjection(deps.store, action.handoffRunId)
          const handoff = handoffEvents.length > 0 ? replayCodevalancheAgentRun(handoffEvents) : null
          if (
            !handoff
            || handoff.workspace?.id !== current.workspace?.id
            || handoff.workspace?.rootRef !== current.workspace?.rootRef
            || (handoff.workspace?.conversationId ?? null) !== (current.workspace?.conversationId ?? null)
          ) {
            return sanitizeCodevalancheAgentApiResponse({
              requestId: request.id, ok: false, runId: request.runId || null, error: "recovery_handoff_run_invalid",
            })
          }
        }
      }
      const state = owner.recoverInterruptedRun({
        decision: action.decision,
        ...(action.handoffRunId ? { handoffRunId: action.handoffRunId } : {}),
      })
      return sanitizeCodevalancheAgentApiResponse({ requestId: request.id, ok: true, runId: state.runId, state })
    }

    if (action.action === "grant_approval") {
      if (action.grant !== "deny" && isCodevalancheAgentMutatingPermissionScope(action.scope)) {
        const mutationBlock = rejectMutation(action.scope)
        if (mutationBlock) return sanitizeCodevalancheAgentApiResponse(mutationBlock)
      }
      const state = action.grant === "deny"
        ? owner.rejectApproval({
          approvalId: action.approvalId,
          scope: action.scope,
          boundary: action.boundary,
          reason: normalizeCodevalancheAgentApprovalReason(action.reason),
        })
        : owner.grantApproval({
          approvalId: action.approvalId,
          scope: action.scope,
          grant: action.grant,
          boundary: action.boundary,
          batched: action.batched,
        })
      return sanitizeCodevalancheAgentApiResponse({ requestId: request.id, ok: true, runId: state.runId, state })
    }

    if (action.action === "request_cancel") {
      const state = owner.requestCancel({
        autoCancelIfSafe: action.autoCancelIfSafe,
        reason: action.reason,
      })
      return sanitizeCodevalancheAgentApiResponse({ requestId: request.id, ok: true, runId: state.runId, state })
    }

    if (action.action === "answer_user_question") {
      owner.answerUserQuestion({ requestId: action.requestId, answers: action.answers })
      const state = await owner.runNextActions()
      return sanitizeCodevalancheAgentApiResponse({ requestId: request.id, ok: true, runId: state.runId, state })
    }

    if (action.action === "finish_run") {
      const state = owner.finishRun({ reason: action.reason, failed: action.failed === true })
      return sanitizeCodevalancheAgentApiResponse({ requestId: request.id, ok: true, runId: state.runId, state })
    }

    if (action.action === "record_budget_updated") {
      const state = owner.recordBudgetUpdated(action.budget)
      return sanitizeCodevalancheAgentApiResponse({ requestId: request.id, ok: true, runId: state.runId, state })
    }

    if (action.action === "record_evidence") {
      const state = owner.recordEvidence(action.evidence)
      return sanitizeCodevalancheAgentApiResponse({ requestId: request.id, ok: true, runId: state.runId, state })
    }

    if (action.action === "record_external_diff_decided") {
      const state = owner.recordExternalDiffDecided(action.decision)
      return sanitizeCodevalancheAgentApiResponse({ requestId: request.id, ok: true, runId: state.runId, state })
    }

    return sanitizeCodevalancheAgentApiResponse({
      requestId: request.id,
      ok: true,
      runId: request.runId,
      state: owner.replay(),
    })
  } catch (error) {
    if (isCodevalancheSubscriptionQuotaExhaustedError(error)) throw error
    return sanitizeCodevalancheAgentApiResponse({
      requestId: request.id,
      ok: false,
      runId: request.runId || null,
      error: error instanceof Error ? error.message : "unknown_error",
    })
  }
}

export async function reconcileCodevalancheAgentApiRuntimeInterruptedRuns(
  deps: CodevalancheAgentApiRuntimeDeps,
  onlyRunId?: string,
): Promise<void> {
  if (!deps.runtimeIdentity || deps.runtimeTruth?.truthMode !== "durable") return
  // The candidate set comes from the run-summary projection, which knows every
  // run id without reading an event, and -- for the sweep over ALL runs -- names
  // only the runs whose journal tail is not terminal. A finished run cannot
  // replay to `running` or `interrupted`, so reading and replaying it was work
  // whose answer was already on record.
  const source = resolveCodevalancheAgentProjectionSource(deps.store)
  const runIds = onlyRunId
    ? [onlyRunId]
    : readCodevalancheAgentActiveRunsProjection({ source }).value.active.map((summary) => summary.runId)
  for (const candidateRunId of runIds) {
    const events = readCodevalancheAgentRunEventsProjection({ source, runId: candidateRunId }).value.events
    if (events.length === 0 || !validateCodevalancheAgentEventLog(events).ok) continue
    const state = replayCodevalancheAgentRun(events)
    const interruptedRestart = state.status === "interrupted"
    const nativeTerminalRead = Boolean(onlyRunId)
      && ["finished", "failed", "cancelled"].includes(state.status)
      && Boolean((events[0]?.payload as CodevalancheAgentRunStartedPayload | undefined)?.nativeRunBinding)
    // A crash can follow run.finished but precede transcript/Undo persistence.
    // Retry that projection only for the requested run, never by scanning all
    // terminal history or executing the provider again.
    const finishedNativeRead = Boolean(onlyRunId)
      && state.status === "finished"
      && state.toolCalls.some((tool) => tool.capabilityId === "external_agent.run" && tool.status === "resolved")
      && deps.isRunWorkerActive?.(candidateRunId) !== true
    // Live register #28: a Stop whose worker died (`cancel_requested`) is asked about like a running run.
    const ownerRule = ["running", "waiting_approval", "cancel_requested"].includes(state.status)
    if (!ownerRule && !interruptedRestart && !finishedNativeRead && !nativeTerminalRead) continue
    let recovered = state
    if (ownerRule) {
      const owner = createCodevalancheAgentRunOwner(deps)
      owner.resumeRun(candidateRunId)
      recovered = owner.reconcileInterruptedExternalAgentRun({
        workerActive: deps.isRunWorkerActive?.(candidateRunId) === true,
      })
    }
    if (
      recovered.status === "interrupted"
      || recovered.status === "finished"
      || nativeTerminalRead
      // Lot G — G1 (TR-05) / #28: a run nothing drove, or a Stop, closed just now: its turn is written, its native admission settled.
      || (state.status !== recovered.status
        && (recovered.status === "cancelled" || recovered.failedReason === CODEVALANCHE_AGENT_RUN_START_TIMED_OUT_REASON))
    ) {
      // The dead worker lease is LEFT here: while the run is not ended it ties it to a
      // real pid and End run's process inventory is rooted at it (removing it demoted
      // every verified stop of a crashed run). Once the run carries its terminal event a
      // provably dead lease is swept at startup (`deadRunWorkerLeaseSweep.ts`).
      let alreadyPersisted = false
      try {
        alreadyPersisted = await deps.hasPersistedRecoveredRunConversation?.(recovered) === true
      } catch {
        alreadyPersisted = false
      }
      if (!alreadyPersisted) {
        try {
          await deps.persistRecoveredRunConversation?.(recovered)
        } catch {
          // The durable terminal event remains authoritative. A later read retries
          // canonical conversation persistence, whose message ids are idempotent.
        }
      }
      // Settlement-only recovery performs its own durable readbacks. A transport
      // failure leaves native Unknown untouched and a later read can retry.
      //
      // THE SOURCE IS HANDED OVER, and that is the whole of lot M's goal 3: the
      // settlement check reads one immutable event per run, and without this it
      // re-verified the entire journal to do it -- three of the boot's nine
      // recovered runs, 5 691 ms measured on a 472 MB journal. It is resolved
      // once above, for every run in this loop.
      try { await deps.settleNativeRecoveredRun?.(recovered, { source }) } catch { /* native obligation remains outstanding */ }
    }
  }
}

export type CodevalancheAgentApiAbandonedRunSettlement =
  | { readonly outcome: "settled"; readonly status: CodevalancheAgentRunState["status"] }
  | { readonly outcome: "already_terminal" }
  | {
      readonly outcome: "kept"
      readonly why:
        | "not_settleable_here"
        | "missing"
        | "unreadable"
        | "waiting_on_user"
        | "waiting_for_limit_reset"
        | "tool_still_running"
    }

const CODEVALANCHE_AGENT_TERMINAL_EVENT_KINDS = new Set(["run.finished", "run.failed", "run.cancelled"])

/**
 * H97: close ONE run whose worker is gone and that has been silent for longer
 * than the recovery window, with the authority that already owns every step.
 *
 * The CALLER decides that the run is a candidate -- old enough, provably no
 * worker, shown to this tenant (`lib/codevalanche/recovery/
 * startupInterruptedRunReconciliation.ts`). This function decides nothing of
 * that kind. It only refuses what must never be closed, and otherwise closes
 * the run exactly the way a person closing it would have, through the run
 * owner's own methods:
 *
 *   - a run waiting on the user (an approval, a question) or on a usage limit
 *     to reset is KEPT: those survive restarts by design, and the background
 *     resumer drives the second kind -- #83: see `codevalancheAgentAbandonedRunKeep.ts`;
 *   - a turn cut off mid-way first goes through the existing run-owner rule
 *     (`reconcileInterruptedExternalAgentRun`), which records the interruption
 *     and never assumes a completion; a tool it cannot account for is KEPT;
 *   - a run whose reduced state already implies its end (it failed, or a stop
 *     was already asked for) gets the terminal event that state implies
 *     (`settleInterruptedRunTerminal`), nothing invented;
 *   - everything else is stopped with `requestCancel` -- the owner method the
 *     `request_cancel` action of the Running panel's Stop and of End run
 *     calls -- carrying `input.reason`.
 *
 * ONE OWNER, ONE RESUME. Every owner call re-reads and re-replays the run, and
 * on the owner's heaviest run (14 604 events) each pass is ~0.1 s of CPU. Going
 * through `executeCodevalancheAgentApiRequest` as well cost a second resume and
 * a second settle pass for nothing (measured 1.8 s for that run on the replica,
 * see the L2-B README), so the owner is driven directly and its own returned
 * state is used instead of reading the run again.
 *
 * EXACTLY ONCE is the journal's, not this function's: appends are serialized by
 * the log's cross-process lock and every append is validated against the run's
 * committed events (`duplicate_cancel_request`, `event_after_terminal`,
 * `non_contiguous_seq`). A second boot that lost the race is refused, re-reads,
 * finds the terminal event and answers `already_terminal`. A refusal that is
 * NOT that -- an expired lease of a dead owner, most of all -- is thrown, so the
 * caller can take the lease over (End run's mechanism) and ask once more.
 */
export async function settleCodevalancheAgentApiRuntimeAbandonedRun(
  deps: CodevalancheAgentApiRuntimeDeps,
  runId: string,
  input: {
    /** Recorded on `run.cancel.requested`. */
    readonly reason: string
    /** Passed to the conversation writer when THIS call stopped the run. */
    readonly stoppedBecause?: "codevalanche_closed"
    /** #83: silent 48 h with no worker -- see `codevalancheAgentAbandonedRunKeep.ts`. */
    readonly closeWaitingOnUser?: boolean
  },
): Promise<CodevalancheAgentApiAbandonedRunSettlement> {
  if (!deps.runtimeIdentity || deps.runtimeTruth?.truthMode !== "durable") {
    return { outcome: "kept", why: "not_settleable_here" }
  }
  const terminalOnDisk = () => readCodevalancheAgentEventsForProjection(deps.store, runId)
    .some((event) => CODEVALANCHE_AGENT_TERMINAL_EVENT_KINDS.has(event.kind))
  const owner = createCodevalancheAgentRunOwner(deps)
  let state: CodevalancheAgentRunState
  try {
    // Validates the run's whole log and refuses a closed one: the same door
    // every mutating API action goes through.
    state = owner.resumeRun(runId)
  } catch (error) {
    const message = error instanceof Error ? error.message : ""
    if (message === "run_not_found") return { outcome: "kept", why: "missing" }
    if (message.startsWith("run_terminal:")) return { outcome: "already_terminal" }
    if (message.startsWith("invalid_codevalanche_agent_event_log:")) return { outcome: "kept", why: "unreadable" }
    throw error
  }

  const closeWaitingOnUser = input.closeWaitingOnUser === true
  const keptBefore = keepCodevalancheAgentAbandonedRunBeforeSettling(state, closeWaitingOnUser)
  if (keptBefore) return keptBefore

  let stoppedHere = false
  try {
    // A turn cut off mid-way: the run-owner rule that already owns this
    // records the interruption (and declines the native requests that died
    // with it) before anything else is decided. It is the same rule opening the
    // project's history applies.
    if (
      (state.status === "running" || state.status === "waiting_approval" || state.status === "cancel_requested")
      && state.toolCalls.some((toolCall) => toolCall.status === "running")
    ) {
      state = owner.reconcileInterruptedExternalAgentRun({ workerActive: false })
    }
    if (!hasCodevalancheAgentRunEnded(state)) {
      // An approval a person can still give, a tool nobody can account for.
      const kept = keepCodevalancheAgentAbandonedRunAfterReconcile(state, closeWaitingOnUser)
      if (kept) return kept
      if (state.status === "failed" || state.cancelRequested) {
        state = owner.settleInterruptedRunTerminal()
      } else {
        state = owner.requestCancel({ reason: input.reason })
        stoppedHere = true
      }
    }
  } catch (error) {
    // Somebody else closed it between our read and our write: that is the
    // answer, not a failure. Anything else is the caller's to handle.
    if (terminalOnDisk()) return { outcome: "already_terminal" }
    throw error
  }
  if (!hasCodevalancheAgentRunEnded(state)) return { outcome: "kept", why: "tool_still_running" }

  // The same tail the interrupted-run reconciliation runs: the conversation
  // gets the turn once (message ids are idempotent), and a native run's
  // settlement obligation is offered the terminal event it was waiting for.
  let alreadyPersisted = false
  try {
    alreadyPersisted = await deps.hasPersistedRecoveredRunConversation?.(state) === true
  } catch {
    alreadyPersisted = false
  }
  if (!alreadyPersisted) {
    try {
      await deps.persistRecoveredRunConversation?.(
        state,
        stoppedHere && input.stoppedBecause ? { stoppedBecause: input.stoppedBecause } : undefined,
      )
    } catch {
      // The terminal event is authoritative; a later read retries the transcript.
    }
  }
  try {
    await deps.settleNativeRecoveredRun?.(state, { source: resolveCodevalancheAgentProjectionSource(deps.store) })
  } catch { /* the native obligation stays outstanding for a later read */ }
  return { outcome: "settled", status: state.status }
}

/**
 * True only when the run carries its terminal EVENT. A reduced `failed` without
 * one (a tool failed, the process died before `run.failed`) is not ended: it
 * is exactly the run `settleInterruptedRunTerminal` exists to close. Only a
 * terminal event stamps `finishedAt`.
 */
function hasCodevalancheAgentRunEnded(state: CodevalancheAgentRunState): boolean {
  return state.status === "finished" || state.status === "cancelled"
    || (state.status === "failed" && Boolean(state.finishedAt))
}


function resolveCodevalancheAgentApiToolRequestReplay(
  events: readonly CodevalancheAgentEvent[],
  action: CodevalancheAgentApiRequestToolAction,
): { kind: "exact"; state: CodevalancheAgentRunState } | { kind: "conflict" } | null {
  if (!action.toolCallId) return null
  const existing = events.find((event) =>
    event.kind === "tool.requested" &&
    (event.payload as CodevalancheAgentToolRequestedPayload).toolCallId === action.toolCallId
  )
  if (!existing) return null
  const validation = validateCodevalancheAgentEventLog(events)
  if (!validation.ok) {
    throw new Error(`invalid_codevalanche_agent_event_log:${validation.errors.join(",")}`)
  }
  const payload = existing.payload as CodevalancheAgentToolRequestedPayload
  const exact = payload.capabilityId === action.capabilityId &&
    payload.providerId === action.providerId &&
    canonicalizeCodevalancheAgentPersistedJson(payload.input) ===
      canonicalizeCodevalancheAgentPersistedJson(action.toolInput)
  return exact
    ? { kind: "exact", state: replayCodevalancheAgentRun(events) }
    : { kind: "conflict" }
}

export function resolveCodevalancheAgentAdmissionRequestId(
  requestId: string,
  action: Pick<CodevalancheAgentApiStartRunAction, "admissionKey" | "workspace">,
): string {
  const admissionKey = action.admissionKey?.trim()
  if (!admissionKey) return requestId
  const workspaceScope = {
    admissionKey,
    workspaceId: action.workspace.id,
    workspaceRootRef: action.workspace.rootRef,
    conversationId: action.workspace.conversationId || null,
  }
  return continuationAdmissionRequestId(admissionKey, `admission_${createHash("sha256")
    .update(stableCodevalancheAgentApiJson(workspaceScope))
    .digest("hex")}`)
}

function isCanonicalCodevalancheAgentApiTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value
}

function isLiteralSecretTerminalRequest(action: CodevalancheAgentApiRequestToolAction): boolean {
  if (action.capabilityId !== "terminal.exec") return false
  if (!action.toolInput || typeof action.toolInput !== "object" || Array.isArray(action.toolInput)) return false
  const command = (action.toolInput as { command?: unknown }).command
  if (typeof command !== "string") return false
  // Keep this agent-layer gate in parity with the browser-safe terminal detector.
  // Importing lib/desktop here would invert the enforced agent/desktop boundary.
  return [
    /\b[A-Z][A-Z0-9_]{0,}(?:_KEY|_TOKEN|_SECRET|_API_KEY|_API_TOKEN|_PASSWORD|_PASS|_PWD)\s*=/i,
    /\bAuthorization[ \t]*:[ \t]*Bearer[ \t]+[A-Za-z0-9\-._~+/]+=*/i,
    /\bsk-[A-Za-z0-9_-]{20,}/,
    /\bghp_[A-Za-z0-9]{20,}/,
    /\bAIza[A-Za-z0-9_-]{35}/,
  ].some((pattern) => pattern.test(command))
}

export function createFakeCodevalancheAgentApiProviderRegistry(input: {
  files?: Record<string, string>
  listDirEntries?: Parameters<typeof createFakeCodevalancheAgentFsListDirProvider>[0]["entries"]
  gitStatusPorcelain?: string
  gitDiff?: string
  modelText?: string
  plannerSummary?: string
  terminalStdout?: string[]
  externalAgentProvider?: CodevalancheAgentProviderExecutor
} = {}): Record<string, CodevalancheAgentProviderExecutor> {
  return {
    "local-fs-read": createFakeCodevalancheAgentFsReadFileProvider({
      id: "local-fs-read",
      transport: "in_process",
      files: input.files,
    }),
    "local-fs-list": createFakeCodevalancheAgentFsListDirProvider({
      id: "local-fs-list",
      transport: "in_process",
      entries: input.listDirEntries,
    }),
    "local-fs-write": createFakeCodevalancheAgentFsWriteFileProvider({
      id: "local-fs-write",
      transport: "in_process",
      files: input.files,
    }),
    "local-git-status": createFakeCodevalancheAgentGitStatusProvider({
      id: "local-git-status",
      transport: "in_process",
      porcelain: input.gitStatusPorcelain,
      branch: "main",
    }),
    "local-git-diff": createFakeCodevalancheAgentGitDiffProvider({
      id: "local-git-diff",
      transport: "in_process",
      diff: input.gitDiff,
    }),
    "local-terminal": createFakeCodevalancheAgentTerminalExecProvider({
      id: "local-terminal",
      transport: "in_process",
      stdout: input.terminalStdout,
    }),
    "local-model": createFakeCodevalancheAgentModelInvokeProvider({
      id: "local-model",
      transport: "in_process",
      text: input.modelText,
    }),
    "local-planner": createFakeCodevalancheAgentPlannerProvider({
      id: "local-planner",
      transport: "in_process",
      plan: input.plannerSummary ? { summary: input.plannerSummary } : undefined,
    }),
    "external-agent":
      input.externalAgentProvider ||
      createFakeCodevalancheAgentExternalAgentRunProvider({
        id: "external-agent",
        transport: "worker",
        worktreeFiles: input.files || {},
        evidence: ["created sandbox worktree", "captured external agent stream"],
        diffArtifact: {
          artifactId: "diff_external_agent_preview",
          format: "unified_diff",
          content: "--- a/app/page.tsx\n+++ b/app/page.tsx\n@@\n-previous\n+next\n",
        },
      }),
  }
}

export function createCountingCodevalancheAgentProvider(
  provider: CodevalancheAgentProviderExecutor,
  calls: { count: number; requests: CodevalancheAgentProviderRequest[] },
): CodevalancheAgentProviderExecutor {
  const executeStreaming = provider.executeStreaming
  return {
    ...provider,
    async execute(request: CodevalancheAgentProviderRequest): Promise<CodevalancheAgentProviderResult> {
      calls.count += 1
      calls.requests.push(request)
      return provider.execute(request)
    },
    executeStreaming: executeStreaming
      ? async (request, emit) => {
          calls.count += 1
          calls.requests.push(request)
          return executeStreaming(request, emit)
        }
      : undefined,
  }
}

export function sanitizeCodevalancheAgentApiResponse(response: CodevalancheAgentApiResponse): CodevalancheAgentApiResponse {
  const sanitized = redactCodevalancheAgentApiStructure(response)
  return restoreCodevalancheAgentUnifiedDiffPayloadBytes(response, sanitized)
}

/**
 * BYTE-EXACT ON PURPOSE — a unified-diff artifact in a resolved tool call is
 * the mutation payload: the desktop diff decision path reads it back out of
 * this response's state and pipes it to `git apply` against the user's real
 * workspace. The wholesale text pass above rewrote ordinary source inside it
 * (`const token = 'x'` became `const [REDACTED]`), which corrupted the user's
 * files on apply. Everything else in the response stays sanitized; the
 * apply-time plan validator still refuses payloads that carry secret-like
 * text, so restoring bytes cannot smuggle an applied secret past a guard.
 */
function restoreCodevalancheAgentUnifiedDiffPayloadBytes(
  original: CodevalancheAgentApiResponse,
  sanitized: CodevalancheAgentApiResponse,
): CodevalancheAgentApiResponse {
  const originalCalls = readToolCallsWithUnifiedDiff(original)
  if (originalCalls.size === 0) return sanitized
  const sanitizedState = (sanitized as { state?: { toolCalls?: unknown[] } }).state
  if (!Array.isArray(sanitizedState?.toolCalls)) return sanitized
  for (const call of sanitizedState.toolCalls) {
    if (!call || typeof call !== "object") continue
    const record = call as { toolCallId?: unknown; output?: { diffArtifact?: { format?: unknown; content?: unknown } } }
    const preserved = typeof record.toolCallId === "string" ? originalCalls.get(record.toolCallId) : undefined
    if (preserved === undefined) continue
    if (record.output?.diffArtifact?.format !== "unified_diff") continue
    if (record.output.diffArtifact.content !== preserved) record.output.diffArtifact.content = preserved // unchanged = caller's (maybe frozen) object
  }
  return sanitized
}

function readToolCallsWithUnifiedDiff(response: CodevalancheAgentApiResponse): Map<string, string> {
  const byToolCallId = new Map<string, string>()
  const state = (response as { state?: { toolCalls?: unknown[] } }).state
  if (!Array.isArray(state?.toolCalls)) return byToolCallId
  for (const call of state.toolCalls) {
    if (!call || typeof call !== "object") continue
    const record = call as { toolCallId?: unknown; output?: { diffArtifact?: { format?: unknown; content?: unknown } } }
    if (typeof record.toolCallId !== "string") continue
    if (record.output?.diffArtifact?.format !== "unified_diff") continue
    if (typeof record.output.diffArtifact.content !== "string") continue
    byToolCallId.set(record.toolCallId, record.output.diffArtifact.content)
  }
  return byToolCallId
}

function normalizeCodevalancheAgentApprovalReason(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = replaceCodevalancheAgentApiControlCharacters(value.trim()).trim()
  if (!trimmed) return undefined
  return redactCodevalancheAgentApiText(trimmed).slice(0, 160)
}

function replaceCodevalancheAgentApiControlCharacters(text: string): string {
  return Array.from(text, (character) => {
    const code = character.charCodeAt(0)
    return code <= 0x1f || code === 0x7f ? " " : character
  }).join("")
}

// Lot G — G3 (TR-13e): `redactCodevalancheAgentApiText` moved, unchanged, to
// codevalancheAgentApiTextRedaction.ts, the one source the Studio's streamed-event pass also uses.
