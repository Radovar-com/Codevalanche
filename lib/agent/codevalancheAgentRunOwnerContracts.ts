import type {
  CodevalancheAgentApprovalPayload,
  CodevalancheAgentBudgetUpdatedPayload,
  CodevalancheAgentEvidencePayload,
  CodevalancheAgentEvent,
  CodevalancheAgentExternalDiffDecidedPayload,
  CodevalancheAgentExternalDiffDecisionRequestedPayload,
  CodevalancheAgentPermission,
  CodevalancheAgentPermissionScope,
  CodevalancheAgentProviderRequest,
  CodevalancheAgentProviderResult,
  CodevalancheAgentRecoveryDecision,
  CodevalancheAgentRunStartedPayload,
  CodevalancheAgentRunState,
  CodevalancheAgentToolRequestedPayload,
  CodevalancheAgentUserQuestion,
  CodevalancheAgentUserQuestionAnswers,
} from "./codevalancheAgentPlatformKernel.ts"
import type { CodevalancheAgentEventStore } from "./codevalancheAgentEventStore.ts"
import type { CodevalancheRuntimeTruth } from "./codevalancheAgentRuntimeTruth.ts"
import type { CodevalancheAgentToolOperationRuntimeIdentity } from "./codevalancheAgentToolOperationEnvelope.ts"
import type { CodevalancheAgentClaimWaiverGrant } from "./codevalancheAgentClaimWaiver.ts"
import type { CodevalancheAgentRunLimits } from "./codevalancheAgentRunLimitPolicy.ts"
import type { CodevalancheWorkspaceTokenBudget } from "./codevalancheWorkspaceTokenBudget.ts"
import type { CodevalancheAgentHumanResponsePort } from "./codevalancheAgentHumanResponseProvenance.ts"

export type CodevalancheAgentProviderExecutor = {
  /** Server-created adapter property; never read from a provider request. */
  nativeProcessOwned?: true
  id: string
  transport: "in_process" | "http" | "websocket" | "ssh" | "worker"
  execute(request: CodevalancheAgentProviderRequest): Promise<CodevalancheAgentProviderResult>
  executeStreaming?: (
    request: CodevalancheAgentProviderRequest,
    emit: CodevalancheAgentRunOwnerStreamEmitter,
  ) => Promise<CodevalancheAgentProviderResult>
}

export type CodevalancheAgentRunOwnerStreamEmitter = {
  started(): void
  stdout(chunk: string): void
  stderr(chunk: string): void
  evidence(input: { kind: CodevalancheAgentEvidencePayload["kind"]; content: string; stdoutLine?: true }): void
  approvalRequested(input: {
    approvalId: string
    scope: CodevalancheAgentApprovalPayload["scope"]
    grant?: CodevalancheAgentApprovalPayload["grant"]
    boundary?: CodevalancheAgentApprovalPayload["boundary"]
    reason?: string
    nativeRequest: NonNullable<CodevalancheAgentApprovalPayload["nativeRequest"]>
  }): void
  /**
   * N1-01 (13 Oct 2026): the harness itself withdrew a native request it had
   * asked for (Claude Code's `control_cancel_request`) and goes on with its
   * turn. Its card leaves the run now; nothing was allowed or denied by the
   * person. A request already answered, or one the run no longer waits on, is
   * ignored. Absent where a run has no native requests.
   */
  approvalWithdrawn?(input: { approvalId: string }): void
  /**
   * #56 (owner GO, 11 Oct 2026): a question the harness holds its turn for
   * (Claude Code's AskUserQuestion on stdio). The question card shows it while
   * the turn waits; resolves with the person's answers, rejects when the
   * question is withdrawn (Stop, `signal`). Absent where a run cannot show it.
   */
  askUserQuestion?(input: {
    requestId: string
    questions: CodevalancheAgentUserQuestion[]
    signal: AbortSignal
  }): Promise<CodevalancheAgentUserQuestionAnswers>
  exited(exitCode: number): void
  /**
   * N24 (13 Oct 2026): resolves once the output chunks streamed so far are
   * durable, written off the event loop; never rejects. Every other member is
   * a synchronous journal write that first writes every chunk queued before
   * it ON the loop, so a turn that streamed a burst awaits this before its
   * last writes (`exited`, closing evidence) -- at a point where a Stop landing
   * during the wait cannot change the turn's verdict. Absent where nothing streams.
   */
  settleOutput?(): Promise<void>
}

export type CodevalancheAgentRunOwnerDeps = {
  /** Actual authenticated response provenance, checked after canonical pending guards. */
  humanResponse?: CodevalancheAgentHumanResponsePort
  withNativeProvider?: <T>(binding: CodevalancheAgentRunStartedPayload["nativeRunBinding"], operation: () => Promise<T>) => Promise<T>
  store: CodevalancheAgentEventStore
  runtimeTruth?: CodevalancheRuntimeTruth
  providers: Record<string, CodevalancheAgentProviderExecutor>
  now: () => string
  newId: (prefix: string) => string
  runtimeIdentity?: CodevalancheAgentToolOperationRuntimeIdentity
  isRunWorkerActive?: (runId: string) => boolean
  claimRunWorkerLiveness?: (input: {
    runId: string
    runtimeIdentity: CodevalancheAgentToolOperationRuntimeIdentity
  }) => { release(): void }
  /**
   * The Stop a person asked for on this run, as the process that ended the
   * harness recorded it at the moment it did so -- or null.
   *
   * Stop reaches the harness first (the abort) and the journal second (the
   * `request_cancel` that follows the queue pause). When the aborted harness
   * reports back before that journal write lands, the failure it reports is
   * the person's Stop, not a fault. Measured on 0.2.7793, 2026-09-23: a
   * DeepSeek turn through the Claude Code harness was stopped mid-tool and the
   * journal read `tool.failed claude_cli_turn_cancelled_or_timed_out` then
   * `run.failed`, with no cancel request at all; the transcript said "The run
   * failed". The run owner reads this before it records a failed result, so
   * the terminal classification is made with the Stop in hand.
   *
   * `answeredAtStop`: the harness already had its complete answer when this
   * Stop reached it, and keeps it (#53); a cancel request then files nothing
   * while the harness settles that answer (`codevalancheAgentAnsweredStop.ts`).
   */
  readRunStopRequest?: (runId: string) => { readonly reason: string; readonly answeredAtStop?: boolean } | null
  /**
   * The restart a person confirmed while this run was working (update, going
   * back, Restart Sidecar), recorded before the shell shut anything down -- or
   * null. H104: the shutdown ends the harness while this process still hears
   * it, and the failure the harness then reports is the restart, not a fault.
   */
  readRunRestartIntent?: (runId: string) => { readonly reason: string } | null
  /**
   * Lot F — F1 (Q104): the desktop shell answered that it stopped serving this
   * run's processes -- the Studio was closed, the session is ending, or the
   * generation was retired -- or null. The shell ends the native harness
   * children first and the sidecar a moment later, so the failure the harness
   * adapter reports in between is the app going away, not a fault; it is
   * written as the next start would write a kill: interrupted.
   */
  readRunHostShutdown?: (runId: string) => { readonly reason: string } | null
  /**
   * UPF 1.5: the per-run step and token limits (`codevalancheAgentRunLimits.ts`).
   * Omitted: the defaults, or the person's `CODEVALANCHE_AGENT_RUN_MAX_*`. A
   * reader (review F3): the person's Settings, read for a run's starting limits
   * and again at each check, so a raise or an Off applies to a running run.
   */
  runLimits?: CodevalancheAgentRunLimits | (() => CodevalancheAgentRunLimits)
  /**
   * UPF S4: the token budget the person set on a workspace, counted across its
   * runs (`codevalancheWorkspaceTokenBudget.ts`). Omitted: no workspace budget
   * is counted. A budget that is configured warns at 80% and announces 100%;
   * the run keeps going (n10 I2).
   */
  workspaceTokenBudget?: CodevalancheWorkspaceTokenBudget
  /**
   * Binds a run pause to the canonical one-time Studio approval document and
   * returns the document's approval request id (`studio-approval:*`), or null
   * when the pause has no policy identity (unmapped scope, missing tenant
   * context, unregistered workspace). The policy document is the ONE minting
   * authority for that id; the kernel only records the reference on the
   * `approval.requested` payload. Implementations must not throw — a policy
   * store failure must never lose the pause itself.
   */
  bindPolicyApprovalRequest?: (input: {
    approvalId: string
    scope: CodevalancheAgentPermissionScope
    runId: string | null
    workspaceId: string | null
  }) => string | null
}

export type CodevalancheAgentRunOwner = {
  startRun(input: {
    runId?: string
    admissionRequestId?: string
    admissionRequestHash?: string
    nativeRunBinding?: CodevalancheAgentRunStartedPayload["nativeRunBinding"]
    parentRunId?: string | null
    actor: CodevalancheAgentRunStartedPayload["actor"]
    workspace: CodevalancheAgentRunStartedPayload["workspace"]
    goal?: CodevalancheAgentRunStartedPayload["goal"]
    engine?: CodevalancheAgentRunStartedPayload["engine"]
    permissionMode?: CodevalancheAgentRunState["permissionMode"]
    permissionSnapshot: CodevalancheAgentPermission[]
    fullAccessAuthority?: CodevalancheAgentRunStartedPayload["fullAccessAuthority"]
    retryOfRunId?: string | null
  }): CodevalancheAgentRunState
  resumeRun(runId: string): CodevalancheAgentRunState
  /**
   * Settle a run that was interrupted mid-flight: fail its still-`requested`
   * tool calls and append the terminal event its reduced state already implies.
   *
   * This is deliberately NOT part of resumeRun. Restoring in-memory state and
   * closing a run are two different acts, and only the second one writes to the
   * signed log — so only a caller that means to write asks for it. Idempotent:
   * a run that already carries a terminal event is left alone.
   */
  settleInterruptedRunTerminal(): CodevalancheAgentRunState
  requestTool(input: {
    capabilityId: string
    providerId: string
    toolCallId?: string
    toolInput: unknown
    cancelPolicy?: CodevalancheAgentToolRequestedPayload["cancelPolicy"]
    deadlineAt?: string | null
  }): CodevalancheAgentRunState
  runNextActions(): Promise<CodevalancheAgentRunState>
  answerUserQuestion(input: {
    requestId: string
    answers: CodevalancheAgentUserQuestionAnswers
  }): CodevalancheAgentRunState
  grantApproval(input: {
    approvalId: string
    scope: CodevalancheAgentApprovalPayload["scope"]
    grant?: CodevalancheAgentApprovalPayload["grant"]
    boundary?: CodevalancheAgentApprovalPayload["boundary"]
    batched?: boolean
  }): CodevalancheAgentRunState
  rejectApproval(input: {
    approvalId: string
    scope: CodevalancheAgentApprovalPayload["scope"]
    boundary?: CodevalancheAgentApprovalPayload["boundary"]
    reason?: string
  }): CodevalancheAgentRunState
  requestCancel(input?: { autoCancelIfSafe?: boolean; reason?: string }): CodevalancheAgentRunState
  recordExternalDiffDecisionRequested(input: CodevalancheAgentExternalDiffDecisionRequestedPayload): CodevalancheAgentRunState
  recordExternalDiffDecided(input: CodevalancheAgentExternalDiffDecidedPayload): CodevalancheAgentRunState
  recordBudgetUpdated(input: CodevalancheAgentBudgetUpdatedPayload): CodevalancheAgentRunState
  recordEvidence(input: CodevalancheAgentEvidencePayload): CodevalancheAgentRunState
  recordClaimWaived(input: CodevalancheAgentClaimWaiverGrant): CodevalancheAgentRunState
  reconcileInterruptedExternalAgentRun(input: { workerActive: boolean }): CodevalancheAgentRunState
  /**
   * `handoffRunId`: Continue / Repeat carried by a new run that has started
   * (H112). This run records the new run's id and ends.
   */
  recoverInterruptedRun(input: { decision: CodevalancheAgentRecoveryDecision; handoffRunId?: string }): CodevalancheAgentRunState
  finishRun(input?: { reason?: string; failed?: boolean }): CodevalancheAgentRunState
  /**
   * N28: ends, `failed` with the refusal as its reason, a run whose usage-limit
   * pause could not be written (`readCodevalancheAgentRefusedQuotaPauseFailure`).
   */
  failRunAtRefusedQuotaPause(input: { reason: string }): CodevalancheAgentRunState
  replay(): CodevalancheAgentRunState
  events(): CodevalancheAgentEvent[]
}
