/**
 * H112 — WHAT EACH CHOICE ON THE "RUN INTERRUPTED" ROW DOES, AND WHEN IT IS OFFERED.
 *
 * Measured on the installed 0.2.7811 (24 Sep 2026): an in-app update restarted
 * the app while a native DeepSeek run through the Claude Code harness was
 * working. The run came back `interrupted` with Continue / Verify / Repeat /
 * Stop. Verify and Continue only journaled `run.recovery.decision` (seq 1009,
 * 1010 on run_0051eed8…); nothing executed, and Continue left the run reduced
 * to `running` with no tool to run, which the conversation drew as
 * "Working · 0s — Running node…" for as long as it stayed open.
 *
 * Why nothing could execute: a native run's harness goes through the backend
 * operation admitted for THAT run in THAT process
 * (`lib/desktop/codevalancheDesktopNativeRunTransport.ts`). After the restart
 * the operation is recovery-only -- `getCodevalancheNativeRunTransport` throws
 * `backend_operation_recovery_only` -- so the interrupted run itself can never
 * run its harness again. The recorded decision had no executor at all.
 *
 * The rules, one module for the row (what it offers) and the server (what it
 * accepts), so the two cannot disagree:
 *
 *   - Stop: closes the run. Always offered.
 *   - Continue: a NEW run in the same conversation, same model, harness and
 *     permission; the harness resumes its own session for the conversation,
 *     which already holds the request and its files. This run then ends,
 *     pointing at the new one (`handoffRunId`).
 *   - Repeat: a NEW run with the same prompt (and attachments). Same hand-off.
 *   - Verify, for a harness that records its steps (Claude Code, Codex publish
 *     the plan activity while they work): reads this run's own record and
 *     records what it shows -- the last step, and whether it had finished.
 *     Nothing is executed; the row keeps its choices and shows the result.
 *   - Verify, for a harness that records none (or a run from before the model
 *     binding named its harness): a NEW run that asks the agent to check
 *     whether its last step finished. Same hand-off; the answer is the new
 *     run's reply.
 *
 * #55 (owner, 11 Oct 2026): what the agent receives for Continue and for an
 * asked-the-agent Verify is ONE short neutral sentence, the very words the
 * conversation shows for the new turn ("Continue where you left off.", "Check
 * whether your last step finished."). It used to be a paragraph of the app's
 * own instructions ("Codevalanche restarted while you were working... Do not
 * redo work...", the record's finding) above the request repeated, none of
 * which the person saw.
 *   - Verify is offered once: after its result is recorded it is not offered
 *     again, because the record cannot change while the run waits.
 *
 * A run whose interrupted step is not a native harness turn has nothing that
 * could carry Continue, Verify or Repeat, so only Stop is offered; nor is a
 * choice that needs a new run offered when the step does not carry what a new
 * run needs (its prompt, its project folder, its model).
 */
import {
  parseCodevalancheAgentPlanEnvelope,
  type CodevalancheAgentPlanActivity,
} from "./codevalancheAgentPlanEnvelope.ts"
import type {
  CodevalancheAgentEvent,
  CodevalancheAgentRecoveryDecision,
  CodevalancheAgentRecoveryFinding,
  CodevalancheAgentRecoveryVerification,
  CodevalancheAgentRunState,
  CodevalancheAgentToolCallProjection,
} from "./codevalancheAgentPlatformKernel.ts"
import { isCodevalancheAgentDefaultRunChoice, type CodevalancheAgentDefaultChoice } from "../ai/codevalancheProviderContracts.ts"
import type { CodevalancheAgentExactRunModelChoice } from "./codevalancheAgentRunSelection.ts"
import { readCodevalancheAgentDefaultRunSelection } from "./codevalancheAgentRunSelection.ts"
import { stableCodevalancheAgentApiJson } from "./codevalancheAgentPersistedJson.ts"

export const CODEVALANCHE_AGENT_RECOVERY_CONTINUED_REASON = "recovery_continued_in_new_run"
export const CODEVALANCHE_AGENT_RECOVERY_REPEATED_REASON = "recovery_repeated_in_new_run"
export const CODEVALANCHE_AGENT_RECOVERY_CHECKED_REASON = "recovery_checked_in_new_run"

export const CODEVALANCHE_AGENT_RECOVERY_CHOICE_NOT_OFFERED = "recovery_choice_not_offered"
export const CODEVALANCHE_AGENT_RECOVERY_HANDOFF_REQUIRED = "recovery_handoff_required"

const EXTERNAL_AGENT_CAPABILITY_ID = "external_agent.run"
const EXTERNAL_AGENT_PROVIDER_ID = "external-agent"
/** The harnesses whose collectors publish `codevalanche.agent_plan.v1` activity. */
const STEP_TRAIL_HARNESS_IDS: ReadonlySet<string> = new Set(["claude-code", "codex"])
const RUN_ID_PATTERN = /^[A-Za-z0-9_-]{1,160}$/u
const RECOVERY_MODES = new Set(["write", "evaluate", "plan", "chat"])

export function isCodevalancheAgentRecoveryHandoffRunId(value: unknown): value is string {
  return typeof value === "string" && RUN_ID_PATTERN.test(value)
}

function findUncertainToolCall(state: CodevalancheAgentRunState): CodevalancheAgentToolCallProjection | null {
  const uncertainToolCallId = state.recovery?.uncertainToolCallId
  if (!uncertainToolCallId) return null
  return state.toolCalls.find((toolCall) => toolCall.toolCallId === uncertainToolCallId) ?? null
}

/** The interrupted step is a native harness turn: the only kind Continue, Verify and Repeat can carry. */
export function isCodevalancheAgentNativeInterruptedRun(state: CodevalancheAgentRunState): boolean {
  const uncertain = findUncertainToolCall(state)
  return Boolean(uncertain)
    && uncertain!.capabilityId === EXTERNAL_AGENT_CAPABILITY_ID
    && uncertain!.providerId === EXTERNAL_AGENT_PROVIDER_ID
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function readText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null
}

function readHarnessId(state: CodevalancheAgentRunState, input: Record<string, unknown> | null): string | null {
  const fromEngine = state.engine?.modelChoice?.harnessId
  if (fromEngine) return fromEngine
  const fromInput = readRecord(input?.modelChoice)?.harnessId
  return typeof fromInput === "string" && fromInput ? fromInput : null
}

function readWorkspaceRoot(state: CodevalancheAgentRunState): string | null {
  const rootRef = state.workspace?.rootRef
  if (typeof rootRef !== "string" || !rootRef.startsWith("local:")) return null
  return readText(rootRef.slice("local:".length).trim())
}

/** Every plan envelope the interrupted step published, in journal order. */
function readInterruptedStepPlans(
  state: CodevalancheAgentRunState,
  events: readonly CodevalancheAgentEvent[],
): Array<{ activity: CodevalancheAgentPlanActivity | null }> {
  const uncertainToolCallId = state.recovery?.uncertainToolCallId
  if (!uncertainToolCallId) return []
  const chunks: string[] = []
  const fromEvents = [...events]
    .filter((event) => event.kind === "tool.stdout"
      && (event.payload as { toolCallId?: unknown } | null)?.toolCallId === uncertainToolCallId)
    .sort((left, right) => left.seq - right.seq)
  if (fromEvents.length > 0) {
    for (const event of fromEvents) {
      const chunk = (event.payload as { chunk?: unknown }).chunk
      if (typeof chunk === "string") chunks.push(chunk)
    }
  } else {
    // A caller that holds only the reduced state (bounded stdout) still reads what it has.
    chunks.push(...(findUncertainToolCall(state)?.stdout ?? []))
  }
  const plans: Array<{ activity: CodevalancheAgentPlanActivity | null }> = []
  for (const chunk of chunks) {
    for (const line of chunk.split("\n")) {
      const plan = parseCodevalancheAgentPlanEnvelope(line)
      if (plan) plans.push({ activity: plan.activity })
    }
  }
  return plans
}

function hasStepTrail(state: CodevalancheAgentRunState, events: readonly CodevalancheAgentEvent[]): boolean {
  const uncertain = findUncertainToolCall(state)
  const harnessId = readHarnessId(state, readRecord(uncertain?.input))
  if (harnessId && STEP_TRAIL_HARNESS_IDS.has(harnessId)) return true
  return readInterruptedStepPlans(state, events).length > 0
}

/**
 * What a new run for Continue or Repeat is started with, read from the
 * interrupted step itself: the same workspace, conversation, model, harness,
 * effort, mode and native permission the person chose for it. Null when the
 * step does not carry what a new run needs, and then the choice is not offered.
 */
export type CodevalancheAgentRecoveryRunRequest = {
  executionContext?: import("../codevalanche/workspace/workspaceExecutionContext.ts").CodevalancheComposerExecutionContext
  workspaceRoot: string
  conversationId: string | null
  prompt: string
  displayPrompt: string
  reasoningEffort: string | null
  mode: "write" | "evaluate" | "plan" | "chat"
  nativePermission: unknown
  nativeParameter: unknown
  attachmentBatchId: string | null
  attachmentIds: string[]
} & RecoverySelection

type RecoverySelection =
  | { selectedModelId: string; modelChoice: CodevalancheAgentExactRunModelChoice | null }
  | { selectedModelId?: never; modelChoice: CodevalancheAgentDefaultChoice }

type RecoveryRunSource = {
  workspaceRoot: string
  conversationId: string | null
  prompt: string
  visiblePrompt: string
  input: Record<string, unknown>
} & RecoverySelection

function readRecoveryRunSource(state: CodevalancheAgentRunState): RecoveryRunSource | null {
  if (!isCodevalancheAgentNativeInterruptedRun(state)) return null
  const input = readRecord(findUncertainToolCall(state)?.input)
  if (!input) return null
  const prompt = readText(input.prompt)
  const workspaceRoot = readWorkspaceRoot(state)
  const selectedModelId = readText(input.selectedModelId)?.trim() || state.engine?.selectedModelId?.trim() || ""
  if (!prompt || !workspaceRoot) return null
  const inputChoice = readRecord(input.modelChoice)
  if (isCodevalancheAgentDefaultRunChoice(state.engine?.modelChoice) || isCodevalancheAgentDefaultRunChoice(inputChoice)) {
    try {
      const fromEngine = readCodevalancheAgentDefaultRunSelection(state.engine)
      const fromInput = readCodevalancheAgentDefaultRunSelection(input)
      if (state.engine && ("selectedModelId" in state.engine || "modelId" in state.engine)) return null
      if ((state.engine?.modelChoice && !fromEngine) || (inputChoice && !fromInput)) return null
      if ("selectedModelId" in input || "modelId" in input) return null
      if (fromEngine && fromInput && stableCodevalancheAgentApiJson(fromEngine) !== stableCodevalancheAgentApiJson(fromInput)) return null
      const modelChoice = fromEngine ?? fromInput
      if (!modelChoice) return null
      return {
        workspaceRoot, conversationId: state.workspace?.conversationId ?? null, prompt,
        visiblePrompt: readText(input.companionSourcePrompt) ?? readText(input.displayPrompt) ?? prompt,
        input, modelChoice,
      }
    } catch { return null }
  }
  if (!selectedModelId) return null
  const modelChoice = state.engine?.modelChoice
    ?? (inputChoice && typeof inputChoice.connectionId === "string" && typeof inputChoice.driverId === "string"
      && typeof inputChoice.modelId === "string"
      ? inputChoice as unknown as CodevalancheAgentExactRunModelChoice
      : null)
  return {
    workspaceRoot,
    conversationId: state.workspace?.conversationId ?? null,
    prompt,
    // The words the person saw for the prompt, as the transcript writes them.
    visiblePrompt: readText(input.companionSourcePrompt) ?? readText(input.displayPrompt) ?? prompt,
    input,
    selectedModelId,
    modelChoice,
  }
}

/**
 * The choices this interrupted run can really carry, in the row's order.
 * Empty for a run that is not interrupted.
 */
export function resolveCodevalancheAgentRecoveryChoices(input: {
  state: CodevalancheAgentRunState
  events?: readonly CodevalancheAgentEvent[]
}): CodevalancheAgentRecoveryDecision[] {
  const { state } = input
  if (state.status !== "interrupted" || !state.recovery) return []
  if (!isCodevalancheAgentNativeInterruptedRun(state)) return ["stop"]
  const canStartNewRun = readRecoveryRunSource(state) !== null
  const canVerify = resolveCodevalancheAgentRecoveryVerifyMode({ state, events: input.events ?? [] }) !== null
  return [
    ...(canStartNewRun ? ["continue" as const] : []),
    ...(canVerify ? ["verify" as const] : []),
    ...(canStartNewRun ? ["repeat" as const] : []),
    "stop",
  ]
}

/**
 * How Verify is carried for this run: `record` reads the run's own record of
 * the agent's steps; `agent` asks the agent in a new run; null when it cannot
 * be carried (already checked, not a native harness turn, or neither way).
 */
export function resolveCodevalancheAgentRecoveryVerifyMode(input: {
  state: CodevalancheAgentRunState
  events: readonly CodevalancheAgentEvent[]
}): "record" | "agent" | null {
  const { state } = input
  if (state.status !== "interrupted" || !state.recovery || state.recovery.finding) return null
  if (!isCodevalancheAgentNativeInterruptedRun(state)) return null
  if (hasStepTrail(state, input.events)) return "record"
  return readRecoveryRunSource(state) ? "agent" : null
}

/**
 * Verify: what the run's own record says about the agent's last step. The
 * harness publishes the step it is on (`activity`) and clears it when the step
 * returns; a step still published when the run was interrupted had not
 * finished. `thinking` is not a step.
 */
export function checkCodevalancheAgentInterruptedStep(input: {
  state: CodevalancheAgentRunState
  events: readonly CodevalancheAgentEvent[]
}): { verification: CodevalancheAgentRecoveryVerification; finding: CodevalancheAgentRecoveryFinding } {
  if (!hasStepTrail(input.state, input.events)) {
    return {
      verification: "inconclusive",
      finding: { stepTrail: false, lastStepKind: null, lastStepTarget: null, lastStepToolName: null, lastStepFinished: null },
    }
  }
  let lastStarted: CodevalancheAgentPlanActivity | null = null
  let current: CodevalancheAgentPlanActivity | null = null
  for (const plan of readInterruptedStepPlans(input.state, input.events)) {
    current = plan.activity && plan.activity.kind !== "thinking" ? plan.activity : null
    if (current) lastStarted = current
  }
  if (!lastStarted) {
    return {
      verification: "confirmed_succeeded",
      finding: { stepTrail: true, lastStepKind: null, lastStepTarget: null, lastStepToolName: null, lastStepFinished: null },
    }
  }
  const finished = current === null
  return {
    verification: finished ? "confirmed_succeeded" : "confirmed_failed",
    finding: {
      stepTrail: true,
      lastStepKind: lastStarted.kind,
      lastStepTarget: lastStarted.target ?? null,
      lastStepToolName: lastStarted.toolName ?? null,
      lastStepFinished: finished,
    },
  }
}

/** The request a Continue, Repeat or asked-the-agent Verify run is started with, or null when this run cannot carry it. */
export function buildCodevalancheAgentRecoveryRunRequest(input: {
  state: CodevalancheAgentRunState
  decision: "continue" | "repeat" | "verify"
  /** Continue and Verify: the words shown for the new run's prompt in the conversation, and all the agent receives. */
  displayPrompt: string
}): CodevalancheAgentRecoveryRunRequest | null {
  const source = readRecoveryRunSource(input.state)
  if (!source) return null
  const toolInput = source.input
  const mode = typeof toolInput.mode === "string" && RECOVERY_MODES.has(toolInput.mode)
    ? toolInput.mode as CodevalancheAgentRecoveryRunRequest["mode"]
    : "chat"
  const repeat = input.decision === "repeat"
  // #55: only Repeat sends the request again, so only Repeat carries its files;
  // Continue's resumed session already holds them.
  const attachmentIds = repeat && Array.isArray(toolInput.attachmentIds)
    ? (toolInput.attachmentIds as unknown[]).filter((id): id is string => typeof id === "string" && Boolean(id.trim()))
    : []
  return {
    workspaceRoot: source.workspaceRoot,
    conversationId: source.conversationId,
    // #55 (owner, 11 Oct 2026): the one neutral sentence the person sees.
    prompt: repeat ? source.prompt : input.displayPrompt,
    displayPrompt: repeat ? source.visiblePrompt : input.displayPrompt,
    ...(source.selectedModelId === undefined
      ? { modelChoice: structuredClone(source.modelChoice) }
      : { selectedModelId: source.selectedModelId, modelChoice: source.modelChoice ? structuredClone(source.modelChoice) : null }),
    reasoningEffort: readText(toolInput.reasoningEffort) ?? input.state.engine?.reasoningEffort ?? null,
    mode,
    nativePermission: readRecord(toolInput.nativePermission) ? structuredClone(toolInput.nativePermission) : null,
    nativeParameter: readRecord(toolInput.nativeParameter) ? structuredClone(toolInput.nativeParameter) : null,
    ...(readRecord(toolInput.executionContext) ? { executionContext: structuredClone(toolInput.executionContext) as CodevalancheAgentRecoveryRunRequest["executionContext"] } : {}),
    attachmentBatchId: repeat ? readText(toolInput.attachmentBatchId) : null,
    attachmentIds,
  }
}
