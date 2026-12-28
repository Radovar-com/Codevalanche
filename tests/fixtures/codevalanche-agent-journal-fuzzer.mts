/**
 * A seeded generator of VALID run journals, a renderer, and a shrinker.
 *
 * Why this exists. D9, D12, D20, D29 and D42 (COMPUTER-USE-TEST-20260904.md)
 * were all found by a human driving the installed binary: an answer persisted
 * but never shown, a live row frozen at "Starting workspace run 0s", a
 * "Run failed 0s" pill under an already-written verdict, a queued prompt
 * sorting above the prompt sent before it, a run lost while the model thought.
 * Every one of them is a disagreement between the journal, the state folded
 * from it, the projection shown for it and the transcript persisted from it.
 * Those four are pure functions of the journal, so the disagreement can be
 * searched for by machine: generate thousands of journals the owner could have
 * written, fold, project, persist, and assert the invariants that were
 * violated on screen.
 *
 * Validity by construction. Journals are not random event soup. A scenario is
 * a list of STEPS (a tool lifecycle, a budget update, a cancel, a recovery
 * decision, the end) and the renderer turns steps into events the way
 * createCodevalancheAgentRunOwner would: contiguous seq, run.started first,
 * every approval decided against its request, requested tools failed before a
 * run terminal, nothing after the terminal. Because the renderer owns the
 * legality, a shrunk scenario (steps removed, fields simplified) still renders
 * to a valid journal — which is what makes shrinking to a MINIMAL failing
 * sequence possible. The property test still runs every rendered journal
 * through validateCodevalancheAgentEventLog, so a generator bug cannot
 * silently weaken the properties.
 */
import type {
  CodevalancheAgentApprovalPayload,
  CodevalancheAgentEvent,
  CodevalancheAgentEventKind,
  CodevalancheAgentPermissionScope,
} from "../../lib/agent/codevalancheAgentPlatformKernel.ts"

export type JournalRng = {
  readonly seed: number
  next(): number
  int(min: number, max: number): number
  pick<T>(items: readonly T[]): T
  chance(probability: number): boolean
}

/** mulberry32: small, fast, deterministic, good enough to explore a state space. */
export function createJournalRng(seed: number): JournalRng {
  let state = seed >>> 0
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    seed,
    next,
    int(min, max) {
      return min + Math.floor(next() * (max - min + 1))
    },
    pick(items) {
      if (items.length === 0) throw new Error("journal_rng_pick_empty")
      return items[Math.floor(next() * items.length)] as (typeof items)[number]
    },
    chance(probability) {
      return next() < probability
    },
  }
}

export type JournalToolCapability =
  | "external_agent.run"
  | "terminal.exec"
  | "fs.write_file"
  | "model.invoke"
  | "fs.read_file"

export type JournalToolStep = {
  kind: "tool"
  capability: JournalToolCapability
  /** Decided against the request; "none" for auto-granted capabilities. */
  approval: "none" | "granted" | "batched" | "rejected"
  /** A Stop pressed while the tool waits for an approval, a question, or runs. */
  cancelDuring: null | "approval" | "question" | "running"
  providerEntered: boolean
  stdout: string[]
  stderr: string[]
  exitCode: number | null
  /** A provider question raised while the tool runs (external agents only). */
  question: null | { resolution: "answered" | "cancelled" | "timed_out" }
  outcome: "resolved" | "failed" | "interrupted"
  failureCode: string
  evidence: boolean
  /** The words the tool produced (assistantMessage / text). May be empty. */
  assistantMessage: string
  /** An external agent that also produced a diff artifact with content. */
  diff: boolean
  /** Seconds between the request (or the approval) and the tool start. */
  startDelaySec: number
  durationSec: number
}

export type JournalStep =
  | {
      kind: "start"
      queued: boolean
      /** Seconds BEFORE run.started at which the queued prompt was submitted. */
      queueSubmittedOffsetSec: number
      conversationId: string
      modelId: string
      prompt: string
    }
  | JournalToolStep
  | { kind: "budget"; severity: "info" | "warning"; current: number; limit: number | null }
  | { kind: "lease" }
  | { kind: "recovery"; decision: "continue" | "verify" | "repeat" | "stop" }
  | { kind: "cancel" }
  | { kind: "end"; terminal: "finished" | "none" }

export type JournalScenario = {
  seed: number
  runId: string
  /** Epoch ms of run.started. */
  startedAtMs: number
  steps: JournalStep[]
}

export type JournalTerminalKind = "run.finished" | "run.failed" | "run.cancelled"

export type RenderedJournal = {
  scenario: JournalScenario
  events: CodevalancheAgentEvent[]
  /** The terminal event, or null for an in-flight (prefix) journal. */
  terminal: CodevalancheAgentEvent | null
  terminalKind: JournalTerminalKind | null
  /** The reason the renderer wrote into run.failed, when it did. */
  failedReason: string | null
  /** Approval ids that were requested and never decided when the run ended. */
  undecidedApprovalIds: string[]
  /** True when a provider question was still waiting at the terminal. */
  questionWaitingAtTerminal: boolean
  /** ISO of the first tool.started, or null. */
  firstToolStartedAt: string | null
  /** ISO of run.started. */
  startedAt: string
  /** ISO of the queued prompt's submission, when the run was queued. */
  queueSubmittedAt: string | null
}

const TOOL_CAPABILITIES: readonly JournalToolCapability[] = [
  "external_agent.run",
  "terminal.exec",
  "fs.write_file",
  "model.invoke",
  "fs.read_file",
]

const FAILURE_CODES = [
  "claude_cli_external_agent_failed",
  "codex_cli_run_failed",
  "codevalanche_engine_host_not_ready",
  "context_window_exceeded",
  "tool_timeout",
  "permission_not_granted",
]

const INTERRUPTED_CODE = "external_agent_interrupted_by_runtime_restart"

const ASSISTANT_MESSAGES = [
  "",
  "Done.",
  "I'll check the project first.\n\nThen I will write the file.",
  "Workflow is running in the background (build -> review -> verify). I'll report back.",
  "Changed index.html: fixed the collide() floor check and added merge().",
]

export function approvalScopeForCapability(capability: JournalToolCapability): CodevalancheAgentPermissionScope | null {
  if (capability === "terminal.exec") return "terminal.exec"
  if (capability === "fs.write_file") return "fs.write"
  if (capability === "external_agent.run") return "remote.execute"
  return null
}

export function generateJournalScenario(
  rng: JournalRng,
  options: { maxSteps?: number; runId?: string; queued?: boolean | null } = {},
): JournalScenario {
  const maxSteps = options.maxSteps ?? 8
  const queued = options.queued ?? rng.chance(0.3)
  const steps: JournalStep[] = [{
    kind: "start",
    queued,
    queueSubmittedOffsetSec: queued ? rng.int(1, 120) : 0,
    conversationId: rng.pick(["default", "cq_13b58857", "conv-luna"]),
    modelId: rng.pick(["claude:claude-sonnet-5", "codex:gpt-5.6-sol", "local:gemma-4-26b-a4b"]),
    prompt: rng.pick([
      "Create a snake arcade game in this project.",
      "Refactor the LICENSE header.",
      "Add a Next-piece preview.",
      "Reply after the command.",
    ]),
  }]
  const middleCount = rng.int(0, maxSteps)
  for (let index = 0; index < middleCount; index += 1) {
    const roll = rng.next()
    if (roll < 0.62) steps.push(generateToolStep(rng))
    else if (roll < 0.72) steps.push({ kind: "budget", severity: rng.pick(["info", "warning"]), current: rng.int(0, 900), limit: rng.chance(0.5) ? null : 1000 })
    else if (roll < 0.78) steps.push({ kind: "lease" })
    else if (roll < 0.9) steps.push({ kind: "recovery", decision: rng.pick(["continue", "verify", "repeat", "stop"]) })
    else steps.push({ kind: "cancel" })
  }
  steps.push({ kind: "end", terminal: rng.chance(0.8) ? "finished" : "none" })
  return {
    seed: rng.seed,
    runId: options.runId ?? `run_${rng.int(100, 999)}_${rng.int(0, 0xffffff).toString(16).padStart(6, "0")}`,
    startedAtMs: Date.UTC(2026, 8, 4, 18, 14, 19) + rng.int(0, 3600) * 1000,
    steps,
  }
}

function generateToolStep(rng: JournalRng): JournalToolStep {
  const capability = rng.pick(TOOL_CAPABILITIES)
  const scope = approvalScopeForCapability(capability)
  const approval = scope && rng.chance(0.45) ? rng.pick(["granted", "batched", "rejected"] as const) : "none"
  const outcomeRoll = rng.next()
  const outcome = outcomeRoll < 0.72 ? "resolved" : outcomeRoll < 0.9 ? "failed" : "interrupted"
  const cancelRoll = rng.next()
  const cancelDuring = cancelRoll < 0.86
    ? null
    : cancelRoll < 0.9 && approval !== "none"
      ? "approval"
      : cancelRoll < 0.94
        ? "question"
        : "running"
  return {
    kind: "tool",
    capability,
    approval,
    cancelDuring,
    providerEntered: rng.chance(0.3),
    stdout: Array.from({ length: rng.int(0, 3) }, (_, index) => rng.pick(["hello ", "world\n", `chunk-${index}\n`, "{\"kind\":\"noise\"}\n"])),
    stderr: rng.chance(0.2) ? ["warning: something\n"] : [],
    exitCode: capability === "terminal.exec" || capability === "external_agent.run" ? rng.pick([0, 0, 1, null]) : null,
    question: capability === "external_agent.run" && rng.chance(0.25)
      ? { resolution: rng.pick(["answered", "answered", "cancelled", "timed_out"]) }
      : null,
    outcome: capability === "external_agent.run" || outcome !== "interrupted" ? outcome : "failed",
    failureCode: rng.pick(FAILURE_CODES),
    evidence: rng.chance(0.2),
    assistantMessage: rng.pick(ASSISTANT_MESSAGES),
    diff: capability === "external_agent.run" && rng.chance(0.2),
    startDelaySec: rng.chance(0.7) ? rng.int(0, 2) : rng.int(3, 120),
    durationSec: rng.int(0, 180),
  }
}

/**
 * Steps to events, the way the owner would have written them. The renderer is
 * total: any step list renders to a valid journal, skipping steps that are not
 * legal in the run's current phase (a tool while interrupted, a recovery
 * decision while running, anything after a terminal).
 */
export function renderJournalScenario(scenario: JournalScenario): RenderedJournal {
  const start = scenario.steps[0]
  if (!start || start.kind !== "start") throw new Error("journal_scenario_must_start_with_start")
  const events: CodevalancheAgentEvent[] = []
  let seq = 0
  let clockMs = scenario.startedAtMs
  let status: "running" | "interrupted" | "failed" | "terminal" = "running"
  let cancelRequested = false
  let terminal: CodevalancheAgentEvent | null = null
  let failedReason: string | null = null
  const pendingApprovalIds: string[] = []
  let questionWaiting = false
  let firstToolStartedAt: string | null = null
  let interruptedTool: { toolCallId: string; capability: JournalToolCapability } | null = null
  let toolCounter = 0
  let approvalCounter = 0
  let questionCounter = 0
  const providerId = "desktop-agent-provider"
  const workspaceRoot = "C:/Users/tester/Desktop/snake-arcade"
  const iso = () => new Date(clockMs).toISOString()
  const advance = (seconds: number) => {
    clockMs += Math.max(0, seconds) * 1000
  }
  const append = (kind: CodevalancheAgentEventKind, payload: unknown): CodevalancheAgentEvent => {
    if (terminal) throw new Error(`journal_renderer_append_after_terminal:${kind}`)
    seq += 1
    const event: CodevalancheAgentEvent = { v: 1, runId: scenario.runId, seq, ts: iso(), kind, payloadV: 1, payload }
    events.push(event)
    return event
  }
  const finishRun = (kind: JournalTerminalKind, payload: unknown) => {
    advance(1)
    terminal = append(kind, payload)
    status = "terminal"
  }
  const failRun = (reason: string) => {
    failedReason = reason
    finishRun("run.failed", { reason })
  }
  const settleRun = () => {
    // Mirrors settleRunTerminalIfNeeded: a failed status becomes run.failed
    // unless a cancel was requested and can be honoured.
    if (cancelRequested) {
      finishRun("run.cancelled", { reason: "safe_boundary_reached" })
      return
    }
    if (status === "failed") failRun(failedReason || "run_failed")
  }

  const startedAt = iso()
  const queueSubmittedAt = start.queued
    ? new Date(scenario.startedAtMs - start.queueSubmittedOffsetSec * 1000).toISOString()
    : null
  append("run.started", {
    actor: { id: "local-user", kind: "local_user" },
    workspace: {
      id: "cws_fdb61bff",
      rootRef: `local:${workspaceRoot}`,
      conversationId: start.conversationId,
      ...(start.queued
        ? {
            queueClaim: {
              rowId: "pqr_00000001",
              claimantId: "codevalanche-agent-run-owner",
              claimId: "claim_1",
              snapshotSha256: "a".repeat(64),
            },
            queueRequest: {
              prompt: start.prompt,
              displayPrompt: start.prompt,
              submittedAt: queueSubmittedAt,
              modelId: start.modelId,
              mode: "write",
              attachmentIds: [],
            },
          }
        : {}),
    },
    goal: null,
    engine: { selectedModelId: start.modelId, source: "manual" },
    permissionMode: "ask",
    permissionSnapshot: [],
    fullAccessAuthority: null,
    retryOfRunId: null,
  })

  const renderTool = (step: JournalToolStep, toolCallId: string, repeatOf: JournalToolCapability | null): void => {
    const capability = repeatOf ?? step.capability
    const input = buildToolInput(capability, start.prompt, workspaceRoot)
    advance(1)
    append("tool.requested", {
      toolCallId,
      capabilityId: capability,
      providerId,
      input,
      cancelPolicy: capability === "external_agent.run" ? "boundary_only" : "reversible",
    })
    const scope = approvalScopeForCapability(capability)
    if (scope && step.approval !== "none" && !repeatOf) {
      approvalCounter += 1
      const approvalId = `approval_${scope.replaceAll(".", "_")}_${approvalCounter}`
      const requestPayload: CodevalancheAgentApprovalPayload = {
        approvalId,
        scope,
        grant: "ask",
        boundary: "run",
        toolCallId,
        capabilityId: capability,
        providerId,
        ...(capability === "external_agent.run"
          ? { nativeRequest: { harnessId: "claude-code", method: "tool_use", commandPreview: "powershell -c Set-Content index.html", cwd: workspaceRoot } }
          : {}),
      }
      advance(1)
      append("approval.requested", requestPayload)
      pendingApprovalIds.push(approvalId)
      if (step.cancelDuring === "approval") {
        advance(step.startDelaySec)
        append("run.cancel.requested", { reason: "user_stopped" })
        cancelRequested = true
        advance(1)
        append("tool.failed", {
          toolCallId,
          capabilityId: capability,
          providerId,
          error: { code: "run_cancelled_before_tool_start", message: "The run was cancelled before this tool started." },
        })
        settleRun()
        return
      }
      advance(step.startDelaySec)
      const decisionPayload: CodevalancheAgentApprovalPayload = {
        approvalId,
        scope,
        grant: step.approval === "rejected" ? "deny" : step.approval === "batched" ? "batch" : "auto",
        boundary: "run",
        toolCallId,
        capabilityId: capability,
        providerId,
      }
      if (step.approval === "rejected") {
        append("approval.rejected", decisionPayload)
        pendingApprovalIds.splice(pendingApprovalIds.indexOf(approvalId), 1)
        status = "failed"
        failedReason = `approval_rejected:${scope}`
        advance(1)
        append("tool.failed", {
          toolCallId,
          capabilityId: capability,
          providerId,
          error: { code: "run_failed_before_tool_start", message: "The run failed before this tool started." },
        })
        settleRun()
        return
      }
      append(step.approval === "batched" ? "approval.batched" : "approval.granted", decisionPayload)
      pendingApprovalIds.splice(pendingApprovalIds.indexOf(approvalId), 1)
    } else {
      advance(step.startDelaySec)
    }
    const startedAtIso = iso()
    append("tool.started", { toolCallId, capabilityId: capability, providerId, startedAt: startedAtIso })
    if (firstToolStartedAt === null) firstToolStartedAt = startedAtIso
    if (step.providerEntered) {
      advance(1)
      append("tool.provider_entered", { toolCallId, capabilityId: capability, providerId, enteredAt: iso() })
    }
    for (const chunk of step.stdout) {
      advance(1)
      append("tool.stdout", { toolCallId, capabilityId: capability, providerId, chunk })
    }
    for (const chunk of step.stderr) {
      advance(1)
      append("tool.stderr", { toolCallId, capabilityId: capability, providerId, chunk })
    }
    if (step.question && capability === "external_agent.run" && !repeatOf) {
      questionCounter += 1
      const requestId = `uq_${questionCounter}`
      const identity = { requestId, toolCallId, providerId }
      advance(1)
      append("user_question.requested", {
        ...identity,
        expiresAt: new Date(clockMs + 15 * 60 * 1000).toISOString(),
        questions: [{
          id: "q1",
          prompt: "Which file should I edit?",
          multiSelect: false,
          allowOther: false,
          options: [{ id: "a", label: "index.html" }, { id: "b", label: "main.js" }],
        }],
      })
      questionWaiting = true
      if (step.cancelDuring === "question") {
        advance(step.durationSec)
        append("run.cancel.requested", { reason: "user_stopped" })
        cancelRequested = true
        advance(1)
        append("user_question.cancelled", identity)
        questionWaiting = false
        advance(1)
        append("tool.failed", {
          toolCallId,
          capabilityId: capability,
          providerId,
          error: { code: "user_question_cancelled", message: "The question was cancelled." },
        })
        status = "failed"
        failedReason = "user_question_cancelled"
        settleRun()
        return
      }
      advance(step.durationSec)
      if (step.question.resolution === "answered") {
        append("user_question.answered", { ...identity, answers: { q1: { selectedOptionIds: ["a"] } } })
        advance(1)
        append("user_question.resume_started", identity)
        questionWaiting = false
      } else {
        const kind = step.question.resolution === "cancelled" ? "user_question.cancelled" : "user_question.timed_out"
        append(kind, identity)
        questionWaiting = false
        advance(1)
        const code = step.question.resolution === "cancelled" ? "user_question_cancelled" : "user_question_timed_out"
        append("tool.failed", {
          toolCallId,
          capabilityId: capability,
          providerId,
          error: { code, message: "The provider question was not answered." },
        })
        status = "failed"
        failedReason = code
        settleRun()
        return
      }
    }
    if (step.cancelDuring === "running") {
      advance(1)
      append("run.cancel.requested", { reason: "user_stopped" })
      cancelRequested = true
    }
    advance(step.durationSec)
    if (step.exitCode !== null) {
      append("tool.exited", { toolCallId, capabilityId: capability, providerId, exitCode: step.exitCode })
      advance(1)
    }
    const outcome = step.cancelDuring === "running" && step.outcome === "interrupted" ? "resolved" : step.outcome
    if (outcome === "resolved") {
      append("tool.resolved", {
        toolCallId,
        capabilityId: capability,
        providerId,
        output: buildToolOutput(capability, step, start.modelId, scenario.runId),
      })
      if (step.evidence) {
        advance(1)
        append("evidence.added", { toolCallId, capabilityId: capability, providerId, kind: "summary", content: "Verified by the fuzzer." })
      }
      if (cancelRequested) settleRun()
      return
    }
    if (outcome === "interrupted") {
      append("tool.failed", {
        toolCallId,
        capabilityId: capability,
        providerId,
        error: { code: INTERRUPTED_CODE, message: "The runtime restarted while this tool ran." },
      })
      status = "interrupted"
      interruptedTool = { toolCallId, capability }
      return
    }
    append("tool.failed", {
      toolCallId,
      capabilityId: capability,
      providerId,
      error: { code: step.failureCode, message: `The provider refused: ${step.failureCode}.` },
    })
    status = "failed"
    failedReason = step.failureCode
    settleRun()
  }

  for (const step of scenario.steps.slice(1)) {
    if (terminal) break
    if (step.kind === "tool") {
      if (status !== "running") continue
      toolCounter += 1
      renderTool(step, `tool_${toolCounter}`, null)
      continue
    }
    if (step.kind === "budget") {
      if (status !== "running") continue
      advance(1)
      append("budget.updated", {
        budgetId: "tokens-run",
        metric: "tokens",
        current: step.current,
        limit: step.limit,
        severity: step.severity,
        message: null,
      })
      continue
    }
    if (step.kind === "lease") {
      if (status !== "running" && status !== "interrupted") continue
      advance(1)
      append("lease.takeover", {
        ownerId: "codevalanche-agent-run-owner#2",
        previousOwnerId: "codevalanche-agent-run-owner#1",
        acquiredAt: iso(),
        heartbeatAt: iso(),
        expiresAt: new Date(clockMs + 30_000).toISOString(),
        reason: "takeover",
      })
      continue
    }
    if (step.kind === "recovery") {
      if (status !== "interrupted" || !interruptedTool) continue
      advance(1)
      const uncertain = interruptedTool
      if (step.decision === "continue") {
        append("run.recovery.decision", { decision: "continue", uncertainToolCallId: uncertain.toolCallId, verification: "confirmed_succeeded" })
        status = "running"
        interruptedTool = null
        continue
      }
      if (step.decision === "verify") {
        append("run.recovery.decision", { decision: "verify", uncertainToolCallId: uncertain.toolCallId, verification: "inconclusive" })
        continue
      }
      if (step.decision === "repeat") {
        append("run.recovery.decision", { decision: "repeat", uncertainToolCallId: uncertain.toolCallId, verification: "confirmed_failed" })
        status = "running"
        interruptedTool = null
        toolCounter += 1
        renderTool({
          kind: "tool",
          capability: uncertain.capability,
          approval: "none",
          cancelDuring: null,
          providerEntered: false,
          stdout: [],
          stderr: [],
          exitCode: null,
          question: null,
          outcome: "resolved",
          failureCode: "",
          evidence: false,
          assistantMessage: "Repeated after the restart.",
          diff: false,
          startDelaySec: 0,
          durationSec: 1,
        }, `tool_${toolCounter}`, uncertain.capability)
        continue
      }
      append("run.recovery.decision", { decision: "stop", uncertainToolCallId: uncertain.toolCallId, verification: "inconclusive" })
      advance(1)
      append("run.cancel.requested", { reason: "user_stopped_after_recovery" })
      cancelRequested = true
      settleRun()
      continue
    }
    if (step.kind === "cancel") {
      if (status === "terminal" || cancelRequested) continue
      advance(1)
      append("run.cancel.requested", { reason: "user_stopped" })
      cancelRequested = true
      settleRun()
      continue
    }
    if (step.kind === "end") {
      if (step.terminal === "finished" && status === "running" && !cancelRequested && pendingApprovalIds.length === 0) {
        finishRun("run.finished", { reason: "completed" })
      }
      break
    }
  }

  const terminalEvent: CodevalancheAgentEvent | null = terminal
  return {
    scenario,
    events,
    terminal: terminalEvent,
    terminalKind: terminalEvent ? (terminalEvent.kind as JournalTerminalKind) : null,
    failedReason: terminalEvent?.kind === "run.failed" ? failedReason : null,
    undecidedApprovalIds: [...pendingApprovalIds],
    questionWaitingAtTerminal: Boolean(terminalEvent) && questionWaiting,
    firstToolStartedAt,
    startedAt,
    queueSubmittedAt,
  }
}

function buildToolInput(capability: JournalToolCapability, prompt: string, workspaceRoot: string): unknown {
  if (capability === "external_agent.run") return { workspaceRoot, prompt, displayPrompt: prompt }
  if (capability === "terminal.exec") return { command: "npm test", cwd: workspaceRoot, timeoutMs: 60_000 }
  if (capability === "fs.write_file") return { path: "index.html", content: "<html></html>" }
  if (capability === "model.invoke") return { prompt, messages: [{ role: "user", content: prompt }] }
  return { path: "index.html" }
}

function buildToolOutput(capability: JournalToolCapability, step: JournalToolStep, modelId: string, runId: string): unknown {
  if (capability === "external_agent.run") {
    return {
      assistantMessage: step.assistantMessage,
      diffArtifact: {
        artifactId: `diff-${runId}`,
        format: "unified_diff",
        content: step.diff
          ? "diff --git a/index.html b/index.html\n--- a/index.html\n+++ b/index.html\n@@ -1 +1 @@\n-<html></html>\n+<html><body></body></html>\n"
          : "",
      },
    }
  }
  if (capability === "terminal.exec") return { exitCode: step.exitCode ?? 0, stdout: step.stdout.join(""), stderr: step.stderr.join("") }
  if (capability === "fs.write_file") return { path: "index.html", bytesWritten: 13 }
  if (capability === "model.invoke") return { text: step.assistantMessage, modelId }
  return { content: "<html></html>" }
}

/**
 * Greedy structural shrinking on scenario steps: remove steps, then simplify
 * each field towards its quietest value, keeping every change that still
 * fails. The renderer keeps every candidate valid, so the result is a MINIMAL
 * legal journal that still violates the property.
 */
export function shrinkJournalScenario(
  scenario: JournalScenario,
  fails: (candidate: JournalScenario) => boolean,
): JournalScenario {
  let current = scenario
  let changed = true
  while (changed) {
    changed = false
    for (let index = 1; index < current.steps.length; index += 1) {
      const candidate = { ...current, steps: current.steps.filter((_, position) => position !== index) }
      if (fails(candidate)) {
        current = candidate
        changed = true
        index -= 1
      }
    }
    for (let index = 0; index < current.steps.length; index += 1) {
      for (const simpler of simplerSteps(current.steps[index] as JournalStep)) {
        const candidate = { ...current, steps: current.steps.map((step, position) => (position === index ? simpler : step)) }
        if (fails(candidate)) {
          current = candidate
          changed = true
          break
        }
      }
    }
  }
  return current
}

function simplerSteps(step: JournalStep): JournalStep[] {
  if (step.kind === "start") {
    const candidates: JournalStep[] = []
    if (step.queued) candidates.push({ ...step, queued: false, queueSubmittedOffsetSec: 0 })
    if (step.queueSubmittedOffsetSec > 1) candidates.push({ ...step, queueSubmittedOffsetSec: 1 })
    return candidates
  }
  if (step.kind === "tool") {
    const candidates: JournalStep[] = []
    if (step.approval !== "none") candidates.push({ ...step, approval: "none", cancelDuring: step.cancelDuring === "approval" ? null : step.cancelDuring })
    if (step.cancelDuring !== null) candidates.push({ ...step, cancelDuring: null })
    if (step.providerEntered) candidates.push({ ...step, providerEntered: false })
    if (step.stdout.length > 0) candidates.push({ ...step, stdout: [] })
    if (step.stderr.length > 0) candidates.push({ ...step, stderr: [] })
    if (step.exitCode !== null) candidates.push({ ...step, exitCode: null })
    if (step.question !== null) candidates.push({ ...step, question: null, cancelDuring: step.cancelDuring === "question" ? null : step.cancelDuring })
    if (step.outcome !== "resolved") candidates.push({ ...step, outcome: "resolved" })
    if (step.evidence) candidates.push({ ...step, evidence: false })
    if (step.diff) candidates.push({ ...step, diff: false })
    if (step.assistantMessage !== "") candidates.push({ ...step, assistantMessage: "" })
    if (step.startDelaySec > 0) candidates.push({ ...step, startDelaySec: 0 })
    if (step.durationSec > 0) candidates.push({ ...step, durationSec: 0 })
    if (step.capability !== "external_agent.run") candidates.push({ ...step, capability: "external_agent.run" })
    return candidates
  }
  if (step.kind === "budget") {
    return step.severity === "warning" ? [{ ...step, severity: "info" }] : []
  }
  if (step.kind === "end") {
    return step.terminal === "finished" ? [] : [{ ...step, terminal: "finished" }]
  }
  return []
}

export function describeJournal(journal: RenderedJournal): string {
  const kinds = journal.events.map((event) => `${event.seq}:${event.kind}`).join(" ")
  return [
    `seed=${journal.scenario.seed} runId=${journal.scenario.runId} terminal=${journal.terminalKind ?? "none"}`,
    `events: ${kinds}`,
    `steps: ${JSON.stringify(journal.scenario.steps)}`,
  ].join("\n")
}

/**
 * The iteration count and base seed a property actually runs with, after the
 * CODEVALANCHE_JOURNAL_FUZZ_ITERATIONS and CODEVALANCHE_JOURNAL_FUZZ_SEED
 * overrides. `checkJournalProperty` reads its own counts through this, and it
 * is exported so a hand-rolled property loop soaks under exactly the same two
 * env vars instead of silently running a fixed count while the rest scale.
 */
export function resolveJournalFuzzRun(options: { iterations: number; seed: number }): {
  iterations: number
  seed: number
} {
  return {
    iterations: readIntegerEnv("CODEVALANCHE_JOURNAL_FUZZ_ITERATIONS") ?? options.iterations,
    seed: readIntegerEnv("CODEVALANCHE_JOURNAL_FUZZ_SEED") ?? options.seed,
  }
}

export type JournalPropertyOptions = {
  /** How many scenarios to generate. Overridable with CODEVALANCHE_JOURNAL_FUZZ_ITERATIONS. */
  iterations: number
  /** The base seed. Overridable with CODEVALANCHE_JOURNAL_FUZZ_SEED. */
  seed: number
  maxSteps?: number
  queued?: boolean | null
}

export type JournalPropertyFailure = {
  seed: number
  minimal: RenderedJournal
  original: RenderedJournal
  error: unknown
}

/**
 * Runs `property` over `iterations` generated journals. On the first failure
 * the scenario is shrunk to a minimal one that still fails, and an Error is
 * thrown that carries both the minimal journal (readable) and the original
 * seed (reproducible).
 */
export function checkJournalProperty(
  name: string,
  options: JournalPropertyOptions,
  property: (journal: RenderedJournal) => void,
): { cases: number; terminals: Record<string, number> } {
  const { iterations, seed: baseSeed } = resolveJournalFuzzRun(options)
  const terminals: Record<string, number> = {}
  for (let index = 0; index < iterations; index += 1) {
    const seed = (baseSeed + index * 7919) >>> 0
    const scenario = generateJournalScenario(createJournalRng(seed), { maxSteps: options.maxSteps, queued: options.queued })
    const journal = renderJournalScenario(scenario)
    terminals[journal.terminalKind ?? "none"] = (terminals[journal.terminalKind ?? "none"] ?? 0) + 1
    const failure = evaluate(property, journal)
    if (failure === null) continue
    const minimalScenario = shrinkJournalScenario(scenario, (candidate) => evaluate(property, renderJournalScenario(candidate)) !== null)
    const minimal = renderJournalScenario(minimalScenario)
    const minimalError = evaluate(property, minimal)
    throw new JournalPropertyError(name, {
      seed,
      minimal,
      original: journal,
      error: minimalError ?? failure,
    })
  }
  return { cases: iterations, terminals }
}

export class JournalPropertyError extends Error {
  readonly failure: JournalPropertyFailure
  constructor(name: string, failure: JournalPropertyFailure) {
    const cause = failure.error instanceof Error ? failure.error.message : String(failure.error)
    super([
      `journal property failed: ${name}`,
      `first failing seed: ${failure.seed} (original journal had ${failure.original.events.length} events)`,
      `minimal failing journal (${failure.minimal.events.length} events):`,
      describeJournal(failure.minimal),
      `error: ${cause}`,
    ].join("\n"))
    this.name = "JournalPropertyError"
    this.failure = failure
  }
}

function evaluate(property: (journal: RenderedJournal) => void, journal: RenderedJournal): unknown | null {
  try {
    property(journal)
    return null
  } catch (error) {
    return error ?? new Error("property threw a falsy value")
  }
}

function readIntegerEnv(name: string): number | null {
  const raw = process.env[name]
  if (!raw || !/^\d+$/u.test(raw.trim())) return null
  return Number.parseInt(raw.trim(), 10)
}
