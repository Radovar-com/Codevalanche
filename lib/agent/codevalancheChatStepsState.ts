import { readCodevalancheChatRecovery } from "./codevalancheChatRecovery.ts"
import { announceCodevalancheChatCommand, codevalancheChatStepDuration, joinCodevalancheChatCommands, releaseCodevalancheChatCommands, type CodevalancheChatStepQueue } from "./codevalancheChatStepsQueue.ts"
import type { CodevalancheChatEvent } from "./codevalancheChatEvent.ts"
import type {
  CodevalancheAgentRunStepKind,
  CodevalancheAgentRunStepStatus,
  CodevalancheAgentRunStepFileAction,
  CodevalancheAgentRunStep,
  CodevalancheAgentRunNarration,
  CodevalancheAgentRunStepsSnapshot,
  CodevalancheAgentRunAnswerMark,
} from "./codevalancheAgentRunStepModel.ts"
import { CODEVALANCHE_AGENT_RUN_STEPS_FORMAT, CODEVALANCHE_AGENT_RUN_STEP_LIMITS, formatCodevalancheNativeCompactionNote, readClaudeCompactBoundaryNote, readCodevalancheNativeHarnessWarning, createCodevalancheNativeWarningOnce, buildCodevalancheAgentRunAnswerMarks } from "./codevalancheAgentRunStepModel.ts"
export type { CodevalancheAgentRunStepKind, CodevalancheAgentRunStepStatus, CodevalancheAgentRunStepFileAction, CodevalancheAgentRunStep, CodevalancheAgentRunNarration, CodevalancheAgentRunAnswerMark } from "./codevalancheAgentRunStepModel.ts"
// The wire parser lives beside the fold (11 Oct 2026, size ceiling); callers keep importing it from here.
export { parseCodevalancheAgentRunStepsSnapshot } from "./codevalancheAgentRunStepsWire.ts"
import { narrateCodevalancheAgentRunNotice, STEER_DELIVERED_PREFIX, STEER_WITHDRAWN_PREFIX, type MutableNarration } from "./codevalancheChatStepsNarration.ts"
import { readCodevalancheAgentBudgetNote } from "./codevalancheAgentRunLimitPolicy.ts" // UPF 1.5/S4: a run-limit or workspace-budget warning, said in the person's language

/**
 * THE STEPS OF ONE AGENT TURN: every command, file read, edit, search, browser
 * or computer-use action, question and approval, as one row each.
 *
 * WHY THIS EXISTS (lane ST, 25 Sep 2026). A 2 min 47 s Codex turn that built a
 * whole Vite app showed one line the whole time ("Running …", then "Done: …"
 * with the latest command) and afterwards "Worked for 2m 47s" with nothing
 * behind it. Everything the agent did was already in the run's journal -- the
 * harness items ride in `evidence.added` (`stream_json`), the questions and
 * approvals are kernel events -- and nothing turned it into a list.
 *
 * ONE FOLD, TWO CALLERS. The conversation folds the events it is already
 * streaming (incrementally: each event is read once, output is kept as a
 * bounded tail, a snapshot is rebuilt only when something changed and reuses
 * every row that did not). The steps route folds a finished run's journal on
 * the server, so a turn loaded from history ships its rows -- a few KB -- and
 * never its thousands of events.
 *
 * WHERE THE ROWS COME FROM, and nothing else is read:
 *   - Codex (app-server): `item/started` / `item/completed` for command,
 *     file-change, MCP, dynamic-tool (browser, computer use), web-search and
 *     image items, and `item/commandExecution/outputDelta` for live output. One
 *     row per item id. The spelling of the older `exec --json` stream
 *     (`item.started`, `command_execution`) is read too, for old history.
 *   - Claude Code: `tool_use` blocks of the main turn's assistant messages and
 *     their `tool_result`, one row per tool-use id. A subagent's own tools stay
 *     in its subagent row.
 *   - Codevalanche's own tools: `tool.requested` … `tool.resolved|failed`,
 *     grouped by tool call id (never the harness turn itself).
 *   - `approval.*` and `user_question.*`, one row each.
 * The plan (TodoWrite, Codex's plan item), the model's reasoning and its
 * messages are not steps: the plan block and the answer already show them.
 *
 * WHAT CODEX'S AUTOMATIC REVIEWER SAID (4 Oct 2026). With "Approve for me",
 * Codex's own reviewer decides each command and reports it as
 * `item/autoApprovalReview/completed` (`targetItemId`, `review.status`,
 * `review.rationale`); when it cannot review it also reports a
 * `guardianWarning`. Both were dropped: every command of the owner's local-model
 * run read only "Failed", with the reason nowhere. A review that did not
 * approve now rides on the step it names, and a `guardianWarning` is a warning
 * line in the turn's narration, both in the harness's own words. Codevalanche
 * decides nothing here; it shows what the harness reported.
 *
 * WHAT THE TURN SAID BETWEEN ITS STEPS (lot D, lane D3). Beside the rows, the
 * fold keeps the turn's narration, in order: the agent's own messages between
 * steps ("I'll start the project preview and check the page in the browser.")
 * and the messages the person steered into the turn while it ran. Each item
 * names the first step that came after it, so the finished turn can show them
 * where they happened, as Codex and Claude Code do. The final answer is not
 * narration: the answer entry shows it, so the last message of a turn that
 * finished is left out. Codex subagents are one row each
 * (`codevalancheAgentCodexSubagents.ts`), their `wait` calls folded into them.
 *
 * WHAT A ROW MAY SHOW. The command as the agent meant it (the shell wrapper
 * removed by the one formatter the live status line uses,
 * `describeCodevalancheShellCommand`), paths relative to the project, and the
 * last lines of its output. Every label and line passes the studio projection's
 * redaction and the terminal redaction before it leaves this module, and the
 * output of a step that prints environment values (`env`, `Get-ChildItem env:`,
 * reading a `.env` file) is not shown at all.
 */
import type { CodevalancheAgentEvent, CodevalancheAgentRunState } from "./codevalancheAgentPlatformKernel.ts"
import { hasCodevalancheAgentRunStatusCapability } from "./codevalancheAgentRunStatusTable.ts"
import {
  createCodevalancheCodexSubagentFold,
  isCodevalancheCodexSubagentItemType,
} from "./codevalancheAgentCodexSubagents.ts"
import { describeCodevalancheShellCommand } from "./codevalancheAgentShellCommandDisplay.ts"
import { createCodevalancheAgentRunKeptAnswer } from "./codevalancheAgentRunKeptAnswer.ts"
import { normalizeCodevalancheCodexItemStatus, presentCodevalancheAgentRunQuestion, readCodevalancheAgentRunQuestion, readCodevalancheAgentRunQuestionAnswers, readCodevalancheCodexUserMessageText, type CodevalancheAgentRunQuestionRecord } from "./codevalancheAgentRunItemReaders.ts"
import { CODEVALANCHE_ACP_SESSION_UPDATE_EVENT_TYPE, CODEVALANCHE_DEEPSEEK_HARNESS_ID, createCodevalancheHarnessToolCallReader, isCodevalancheZCodeEvidenceLine, readNativeShellFrames, type CodevalancheHarnessToolCallFrame } from "./codevalancheAgentRunHarnessToolCalls.ts"
// Lot E — E4 (F9).
import { isCodevalancheHarnessDeniedActionText } from "./codevalancheHarnessDeniedActionMessage.ts"
import {
  presentNarrationText,
  presentStepProse,
  sanitizeLabel,
  normalizeWorkspaceRoot,
  buildRootPattern,
  toProjectRelativePath,
  normalizeKey,
  readString,
  readFiniteNumber,
  readInteger,
  readTimestampMs,
  isRecord,
  readCodexContextTokens,
} from "./codevalancheAgentRunStepText.ts"
import {
  outputModeFor,
  createOutputBuffer,
  appendOutputText,
  presentOutput,
  type OutputBuffer,
} from "./codevalancheAgentRunStepOutput.ts"
import {
  describeCodexItem,
  describeCodexReviewAction,
  describeSubagentLabel,
  readCodexItemOutput,
  describeClaudeTool,
  describeNativeTool,
  readClaudeToolResultText,
} from "./codevalancheAgentRunStepDescriptions.ts"
export { isEnvironmentValueCommand } from "./codevalancheAgentRunStepOutput.ts"
export { redactCodevalancheAgentRunStepText } from "./codevalancheAgentRunStepText.ts"
type MutableStep = {
  id: string
  kind: CodevalancheAgentRunStepKind
  fileAction: CodevalancheAgentRunStepFileAction | null
  rawLabel: string
  toolName: string | null
  status: CodevalancheAgentRunStepStatus
  startedAtMs: number | null
  endedAtMs: number | null
  reportedDurationMs: number | null
  exitCode: number | null
  output: OutputBuffer | null
  /** Final output (aggregated, a result) replaced the streamed one; later deltas are ignored. */
  outputFinal: boolean
  outputHidden: boolean
  /** Lane D3: a subagent row's path, task and result (raw; bounded and redacted when presented). */
  subagent: { path: string | null; task: string | null; result: string | null } | null
  /** The harness's automatic reviewer did not approve it (raw; bounded and redacted when presented). */
  review: { status: string; rationale: string | null } | null
  /** 11 Oct 2026: the harness's own words for the step (Claude Code's Bash `description`), raw. */
  rawDescription: string
  /** 11 Oct 2026: a command started in the background, and whether the harness said it ended. */
  background: "running" | "ended" | null
  queue?: CodevalancheChatStepQueue
  /** 13 Oct 2026 (lane A): a question row's questions and the person's answers (raw; redacted when presented). */
  question?: CodevalancheAgentRunQuestionRecord
  version: number
  cache: { version: number; value: CodevalancheAgentRunStep } | null
}

const SEMANTIC_PREFIX_PATTERN =
  /^\{"schema":"(?:codevalanche|creator)\.harness_semantic_event\.v1","harnessId":"([^"]*)","eventType":"([^"]*)"/u
const CODEX_ITEM_EVENT_TYPES: ReadonlySet<string> = new Set([
  "item/started",
  "item/completed",
  "item.started",
  "item.updated",
  "item.completed",
])
const CODEX_OUTPUT_DELTA_EVENT_TYPE = "item/commandExecution/outputDelta"
/** Codex's automatic approval reviewer's verdict on one item ("Approve for me"). */
const CODEX_AUTO_REVIEW_COMPLETED_EVENT_TYPE = "item/autoApprovalReview/completed"
/** Native warning channels, including configuration recovery and its backup location. */
const CODEX_WARNING_EVENT_TYPES: ReadonlySet<string> = new Set([
  "guardianWarning", "configWarning", "warning", "deprecationNotice",
])
/** The harness turn itself and the planner: containers of steps, never steps. */
const NON_STEP_CAPABILITIES: ReadonlySet<string> = new Set(["external_agent.run", "planner.propose"])
// Built from raw text, as `codevalancheAgentErrorPresentation.ts` builds its
// own: terminal output is exactly where control characters are expected.

/**
 * `runState`: the engine's state at the head of the folded events (P09 P6).
 * When given, the turn is closed, interrupted and reopened from its `status`
 * alone; lifecycle events in the page are not read for it. A live fold is told
 * the engine's state as it changes (`acceptRunState`, P09 P7: the Send
 * stream's receipt and `run_state` frames and every read of the run reach it
 * through the projection the conversation shows). Explicit null waits for the
 * first projection. Only a fold with no state source (a journal page read
 * without its state, a subagent's own rows, an engine older than the frames)
 * still reads the run's end from its events.
 */
export function createCodevalancheChatStepsState(input: {
  workspaceRoot?: string | null
  runState?: Pick<CodevalancheAgentRunState, "status" | "finishedAt"> | null
} = {}) {
  let engineState = input.runState
  let lastEventTs: string | null = null
  let currentWire: unknown = null
  const limits = CODEVALANCHE_AGENT_RUN_STEP_LIMITS
  let root = normalizeWorkspaceRoot(input.workspaceRoot ?? null)
  let rootPattern = buildRootPattern(root)
  let runId: string | null = null
  let settled = false
  let version = 0
  let omittedStepCount = 0
  const steps = new Map<string, MutableStep>()
  const order: MutableStep[] = []
  const retired = new Set<string>()
  let snapshotCache: { version: number; value: CodevalancheAgentRunStepsSnapshot } | null = null
  // Lane D3: the turn's narration, its Codex subagents, and how the turn ended
  // (a finished turn's last message is its answer, not narration).
  let settledKind: CodevalancheAgentEvent["kind"] | null = null
  // Lot G — G1 (CT-01): settled by the run's interruption, not by its end.
  let settledByInterruption = false
  let interruptedCall: string | undefined
  const narration: MutableNarration[] = []
  const narrationById = new Map<string, MutableNarration>()
  const steerByMessageId = new Map<string, MutableNarration>()
  let pendingNarration: MutableNarration[] = []
  let omittedNarrationCount = 0
  let lastMessageId: string | null = null
  let codexPromptSeen = false
  const codexSubagents = createCodevalancheCodexSubagentFold()
  // Claude Code: each turn's result is the answer the transcript shows (a
  // steered run has one per turn), so the message that ended it is not narration.
  const claudeAnswerIds = new Set<string>()
  const claudeTextIdsByMessage = new Map<string, string[]>()
  let lastClaudeMessageKey: string | null = null
  const keptAnswer = createCodevalancheAgentRunKeptAnswer() // F1: words it holds are not narrated again
  const claudeBackgroundTasks = new Map<string, MutableStep>() // 11 Oct 2026: task id -> its Bash step
  // 11 Oct 2026: Gemini CLI, ZCode and the DeepSeek harness, read as Claude Code's tool calls.
  const harnessCalls = createCodevalancheHarnessToolCallReader()
  let harnessId = ""
  // #141: Codex's context before its compaction and the reading during it, for "258k → 31k".
  const codexContext = { tokens: null as number | null, atCompaction: new Map<string, number | null>() }
  const codexWarningOnce = createCodevalancheNativeWarningOnce() // F2: Codex's same words at process and thread start are one line

  function touch(step: MutableStep) {
    step.version += 1
  }

  function openStep(id: string, seed: {
    kind: CodevalancheAgentRunStepKind
    label: string
    fileAction?: CodevalancheAgentRunStepFileAction | null
    toolName?: string | null
    startedAtMs: number | null
    outputHidden?: boolean
    description?: string
    background?: boolean
  }): MutableStep | null {
    if (retired.has(id)) return null
    const existing = steps.get(id)
    if (existing) return existing
    const step: MutableStep = {
      id,
      kind: seed.kind,
      fileAction: seed.fileAction ?? null,
      rawLabel: seed.label,
      toolName: seed.toolName ?? null,
      status: settled ? "stopped" : "running",
      startedAtMs: seed.startedAtMs,
      endedAtMs: null,
      reportedDurationMs: null,
      exitCode: null,
      output: null,
      outputFinal: false,
      outputHidden: seed.outputHidden === true,
      subagent: null,
      review: null,
      rawDescription: seed.description ?? "",
      background: seed.background ? "running" : null,
      version: 0,
      cache: null,
    }
    steps.set(id, step)
    order.push(joinCodevalancheChatCommands(order, step))
    // Lane D3: what the turn said since the previous step belongs before this one.
    for (const item of pendingNarration) item.beforeStepId = id
    pendingNarration = []
    trimSteps()
    return step
  }

  // ── narration (lane D3) ─────────────────────────────────────────────────

  function recordNarration(item: MutableNarration) {
    narration.push(item)
    narrationById.set(item.id, item)
    if (item.messageId) steerByMessageId.set(item.messageId, item)
    pendingNarration.push(item)
    while (narration.length > limits.narrationItems) {
      const dropped = narration.shift()
      if (!dropped) break
      narrationById.delete(dropped.id)
      if (dropped.messageId) steerByMessageId.delete(dropped.messageId)
      pendingNarration = pendingNarration.filter((pending) => pending !== dropped)
      omittedNarrationCount += 1
    }
  }

  /** A Codex agent message, when it is complete. The last one of a finished turn is its answer. */
  function acceptCodexMessage(item: Record<string, unknown>): boolean {
    const itemId = readString(item.id)
    const text = typeof item.text === "string" ? item.text.trim() : ""
    if (!itemId || !text) return false
    const id = `message:${itemId}`
    const existing = narrationById.get(id)
    lastMessageId = id
    if (existing) {
      if (existing.text === text) return false
      existing.text = text
      return true
    }
    recordNarration({ id, kind: "message", text, messageId: null, beforeStepId: null })
    return true
  }

  /**
   * A Codex user message. Codex echoes a `turn/steer`'s text as a `userMessage`
   * item carrying the id the Studio sent (`clientId`); the turn's own prompt is
   * sent without one, and is the first user message of the turn.
   */
  function acceptCodexUserMessage(item: Record<string, unknown>): boolean {
    const itemId = readString(item.id)
    const clientId = readString(item.clientId)
    if (!clientId && !codexPromptSeen) {
      codexPromptSeen = true
      return false
    }
    const text = readCodevalancheCodexUserMessageText(item.content) || readString(item.text)
    const existing = narrationById.get(`steer:item:${itemId}`)
      ?? (clientId
        ? steerByMessageId.get(clientId)
        : findNewestSteer((steer) => steer.messageId !== null && !steer.text))
    if (existing) {
      if (!clientId && itemId) narrationById.set(`steer:item:${itemId}`, existing) // The same echo again is this message, not another.
      if (!text || existing.text === text) return false
      existing.text = text
      return true
    }
    recordNarration({
      id: clientId ? `steer:${clientId}` : `steer:item:${itemId}`,
      kind: "steer",
      text,
      messageId: clientId || null,
      beforeStepId: null,
    })
    return true
  }

  /** A text block of a Claude Code assistant message on the main thread. */
  function acceptClaudeText(messageId: string, value: unknown): boolean {
    const text = typeof value === "string" ? value.trim() : ""
    if (!text) return false
    const messageKey = messageId || `anonymous:${narration.length}`
    const ids = claudeTextIdsByMessage.get(messageKey) ?? []
    // The same block delivered twice is one block.
    if (ids.some((existingId) => narrationById.get(existingId)?.text === text)) return false
    const id = `message:claude:${messageKey}:${ids.length}`
    ids.push(id)
    claudeTextIdsByMessage.set(messageKey, ids)
    lastClaudeMessageKey = messageKey
    lastMessageId = id
    recordNarration({ id, kind: "message", text, messageId: null, beforeStepId: null })
    return true
  }

  /** A Claude Code turn ended: the text of its last message is that turn's answer. */
  function acceptClaudeTurnResult(result: Record<string, unknown>): boolean {
    if (result.is_error === true || typeof result.result !== "string" || !result.result.trim()) return false
    if (!lastClaudeMessageKey) return false
    let changed = false
    for (const id of claudeTextIdsByMessage.get(lastClaudeMessageKey) ?? []) {
      if (claudeAnswerIds.has(id)) continue
      claudeAnswerIds.add(id)
      changed = true
    }
    lastClaudeMessageKey = null
    return changed
  }

  /** The delivery record of a steered message: where it entered the turn, even when no echo follows. */
  function acceptSteerDelivered(): boolean {
    const messageId = readString(isRecord(currentWire) ? currentWire.messageId : null)
    if (!messageId || steerByMessageId.has(messageId)) return false
    // The echo came first and carried no client id: it is this message, and now says which.
    const echoed = findNewestSteer((steer) => steer.messageId === null)
    if (echoed) {
      echoed.messageId = messageId
      steerByMessageId.set(messageId, echoed)
      return true
    }
    recordNarration({ id: `steer:${messageId}`, kind: "steer", text: "", messageId, beforeStepId: null })
    return true
  }

  function acceptSteerWithdrawn(): boolean {
    const item = steerByMessageId.get(readString(isRecord(currentWire) ? currentWire.messageId : null) ?? "")
    if (!item) return false
    for (const kept of [steerByMessageId, narrationById]) for (const [id, known] of kept) if (known === item) kept.delete(id)
    pendingNarration = pendingNarration.filter((pending) => pending !== item)
    return narration.splice(narration.indexOf(item), 1).length > 0
  }

  function findNewestSteer(matches: (steer: MutableNarration) => boolean): MutableNarration | undefined {
    for (let index = narration.length - 1; index >= 0; index -= 1) {
      const item = narration[index]!
      if (item.kind === "steer" && matches(item)) return item
    }
    return undefined
  }

  // ── Codex subagents (lane D3) ───────────────────────────────────────────

  function acceptCodexSubagentItem(event: CodevalancheAgentEvent, item: Record<string, unknown>): boolean {
    const changedThreads = codexSubagents.accept({ item, atMs: readTimestampMs(event.ts) })
    let changed = false
    for (const threadId of changedThreads) {
      const subagent = codexSubagents.get(threadId)
      if (!subagent) continue
      const step = openStep(`subagent:${threadId}`, {
        kind: "subagent",
        label: describeSubagentLabel(subagent),
        startedAtMs: subagent.firstSeenAtMs,
      })
      if (!step) continue
      step.rawLabel = describeSubagentLabel(subagent)
      step.subagent = { path: subagent.path, task: subagent.task, result: subagent.result }
      if (subagent.firstSeenAtMs !== null) step.startedAtMs = subagent.firstSeenAtMs
      if (subagent.status === "running") {
        // A subagent the parent engaged again runs again -- unless the turn is over.
        if (!settled) {
          step.status = "running"
          step.endedAtMs = null
        }
      } else {
        finish(step, subagent.status, subagent.endedAtMs)
      }
      touch(step)
      changed = true
    }
    return changed
  }

  function trimSteps() {
    while (order.length > limits.steps) {
      // The oldest FINISHED row leaves first; a row still running is the one a
      // person is watching.
      const index = order.findIndex((step) => step.status !== "running")
      const [dropped] = order.splice(index >= 0 ? index : 0, 1)
      if (!dropped) return
      steps.delete(dropped.id)
      retired.add(dropped.id)
      omittedStepCount += 1
    }
  }

  function describe(step: MutableStep, patch: {
    kind?: CodevalancheAgentRunStepKind
    label?: string
    fileAction?: CodevalancheAgentRunStepFileAction | null
    toolName?: string | null
    outputHidden?: boolean
  }) {
    if (patch.kind) step.kind = patch.kind
    if (patch.label) step.rawLabel = patch.label
    if (patch.fileAction !== undefined && patch.fileAction !== null) step.fileAction = patch.fileAction
    if (patch.toolName) step.toolName = patch.toolName
    if (patch.outputHidden) step.outputHidden = true
  }

  function finish(step: MutableStep, status: Exclude<CodevalancheAgentRunStepStatus, "running">, endedAtMs: number | null) {
    step.status = status
    if (endedAtMs !== null) step.endedAtMs = endedAtMs
  }

  function relativePath(value: string): string {
    return toProjectRelativePath(value, root)
  }

  // ── kernel events ───────────────────────────────────────────────────────

  function acceptNativeTool(event: CodevalancheAgentEvent, payload: Record<string, unknown>): boolean {
    const capabilityId = readString(payload.capabilityId)
    const toolCallId = readString(payload.toolCallId)
    if (capabilityId === "external_agent.run" && (event.kind === "tool.resolved" || event.kind === "tool.failed")) return keptAnswer.accept(payload.output)
    if (!toolCallId || NON_STEP_CAPABILITIES.has(capabilityId)) return false
    const id = `tool:${toolCallId}`
    const at = readTimestampMs(event.ts)
    if (event.kind === "tool.requested") {
      const seed = describeNativeTool(capabilityId, payload.input, relativePath)
      return openStep(id, { ...seed, startedAtMs: at }) !== null
    }
    const step = steps.get(id)
    if (!step || (step.kind === "command" && step.status === "stopped")) return false
    if (event.kind === "tool.started") {
      step.startedAtMs = readTimestampMs(readString(payload.startedAt)) ?? at ?? step.startedAtMs
      touch(step)
      return true
    }
    if (event.kind === "tool.stdout" || event.kind === "tool.stderr") {
      const chunk = typeof payload.chunk === "string" ? payload.chunk : ""
      if (!chunk || step.outputHidden) return false
      step.output ??= createOutputBuffer(outputModeFor(step.kind))
      appendOutputText(step.output, chunk)
      touch(step)
      return true
    }
    if (event.kind === "tool.exited") {
      const exitCode = readInteger(payload.exitCode)
      if (exitCode === null) return false
      step.exitCode = exitCode
      touch(step)
      return true
    }
    if (event.kind === "tool.resolved") {
      finish(step, step.exitCode !== null && step.exitCode !== 0 ? "failed" : "done", at)
      touch(step)
      return true
    }
    if (event.kind === "tool.failed") {
      const error = isRecord(payload.error) ? payload.error : null
      const message = readString(error?.message) || readString(payload.error)
      if (message && !step.outputHidden) {
        step.output ??= createOutputBuffer("tail")
        appendOutputText(step.output, `${step.output.lines.length || step.output.partial ? "\n" : ""}${message}\n`)
      }
      finish(step, "failed", at)
      touch(step)
      return true
    }
    return false
  }

  function acceptDecision(kind: "approval" | "question", event: CodevalancheAgentEvent, payload: Record<string, unknown>): boolean {
    const requestId = readString(kind === "approval" ? payload.approvalId : payload.requestId)
    if (!requestId || event.kind === "user_question.resume_started") return false
    const id = `${kind}:${requestId}`
    const at = readTimestampMs(event.ts)
    if (event.kind === "approval.requested") {
      const nativeRequest = isRecord(payload.nativeRequest) ? payload.nativeRequest : null
      const computerUse = isRecord(nativeRequest?.computerUse) ? nativeRequest.computerUse : null
      const preview = readString(nativeRequest?.commandPreview)
      const label = preview
        ? describeCodevalancheShellCommand(preview)
        : readString(computerUse?.application)
      return openStep(id, { kind, label, startedAtMs: at }) !== null
    }
    if (event.kind === "user_question.requested") {
      const question = readCodevalancheAgentRunQuestion(payload.questions)
      const step = openStep(id, { kind, label: question.label, startedAtMs: at })
      if (step) step.question = question.record
      return step !== null
    }

    const step = steps.get(id)
    if (!step || step.status !== "running") return false
    const answered = event.kind === "user_question.answered"
    if (answered && step.question) step.question.answers = readCodevalancheAgentRunQuestionAnswers(payload.answers)
    const done = answered || event.kind === "approval.granted" || event.kind === "approval.batched"
    finish(step, done ? "done" : "failed", at)
    touch(step)
    return true
  }

  // ── harness evidence ────────────────────────────────────────────────────

  function acceptEvidence(event: CodevalancheAgentEvent, payload: Record<string, unknown>): boolean {
    if (payload.kind === "summary") {
      const notice = narrateCodevalancheAgentRunNotice(event.seq, payload.notice)
      if (notice) recordNarration(notice)
      return notice !== null
    }
    if (payload.kind !== "stream_json") return false
    const content = typeof payload.content === "string" ? payload.content : ""
    if (!content) return false
    if (isRecord(currentWire) && currentWire.format === "codevalanche.claude_command_tail.v1") {
      return typeof currentWire.output === "string" && acceptHarnessToolCalls([{
        phase: "progress", id: `claude:${readString(currentWire.toolUseId)}`, output: currentWire.output,
      }])
    }
    if (isCodevalancheZCodeEvidenceLine(content)) return acceptHarnessToolCalls(harnessCalls.readZCodeEvidence(content, readTimestampMs(event.ts)))
    const semantic = SEMANTIC_PREFIX_PATTERN.exec(content.slice(0, 200))
    if (semantic) {
      const [, harnessId, eventType] = semantic
      if (harnessId === CODEVALANCHE_DEEPSEEK_HARNESS_ID && eventType === CODEVALANCHE_ACP_SESSION_UPDATE_EVENT_TYPE) {
        const raw = isRecord(currentWire) ? currentWire.raw : null
        return isRecord(raw) && acceptHarnessToolCalls(harnessCalls.readAcpUpdate(raw, readTimestampMs(event.ts)))
      }
      // The app's own ACP connection journals tool calls under "acp". Only shell calls become rows.
      if (harnessId === "acp" && eventType === CODEVALANCHE_ACP_SESSION_UPDATE_EVENT_TYPE) {
        const raw = isRecord(currentWire) ? currentWire.raw : null
        return isRecord(raw) && acceptHarnessToolCalls(harnessCalls.readAcpUpdate(raw, readTimestampMs(event.ts))
          .filter((frame) => frame.phase !== "call" || frame.name === "Bash"))
      }
      if (harnessId !== "codex") {
        const raw = isRecord(currentWire) ? currentWire.raw : null
        return harnessId !== undefined && isRecord(raw) && acceptHarnessToolCalls(readNativeShellFrames(harnessId, raw, readTimestampMs(event.ts)))
      }
      if (eventType === "thread/tokenUsage/updated") { codexContext.tokens = readCodexContextTokens(content) ?? codexContext.tokens; return false }
      if (
        !CODEX_ITEM_EVENT_TYPES.has(eventType!)
        && eventType !== CODEX_OUTPUT_DELTA_EVENT_TYPE
        && eventType !== CODEX_AUTO_REVIEW_COMPLETED_EVENT_TYPE
        && !CODEX_WARNING_EVENT_TYPES.has(eventType!)
      ) return false
      const parsed = isRecord(currentWire) ? currentWire : null
      const raw = isRecord(parsed?.raw) ? parsed.raw : null
      if (!raw) return false
      if (eventType === CODEX_OUTPUT_DELTA_EVENT_TYPE) return acceptCodexOutputDelta(raw)
      if (eventType === CODEX_AUTO_REVIEW_COMPLETED_EVENT_TYPE) return acceptCodexAutoReview(event, raw)
      if (CODEX_WARNING_EVENT_TYPES.has(eventType!)) return acceptNote(event, "warning", codexWarningOnce(eventType!, readCodevalancheNativeHarnessWarning(eventType!, raw)))
      return acceptCodexItem(event, eventType!, raw)
    }
    // A Claude Code stream-json line. Cheap substring checks first: most lines
    // are text deltas, thinking and usage, and none of them is a step. Lane D3:
    // a complete assistant message's text is the turn's narration, and a turn's
    // result names its answer. F5: a compaction is a note of the turn.
    const claudeText = content.startsWith("{\"type\":\"assistant\"") && content.includes("\"text\"")
    const claudeResult = content.startsWith("{\"type\":\"result\"")
    if (!claudeText && !claudeResult && !content.includes("\"compact_boundary\"") && !content.includes("\"tool_use\"") && !content.includes("\"tool_result\"") && !content.includes("\"task_")) return false
    const parsed = isRecord(currentWire) ? currentWire : null
    if (!parsed) return false
    // A subagent's tools belong to its own row.
    if (parsed.parent_tool_use_id !== null && parsed.parent_tool_use_id !== undefined) return false
    if (parsed.type === "result") return acceptClaudeTurnResult(parsed)
    if (parsed.type === "system") return acceptClaudeBackgroundTask(parsed) || acceptNote(event, "compaction", readClaudeCompactBoundaryNote(parsed))
    const message = isRecord(parsed.message) ? parsed.message : null
    const blocks = Array.isArray(message?.content) ? message.content : []
    let changed = false
    if (parsed.type === "assistant") {
      const messageId = readString(message?.id)
      for (const block of blocks) {
        if (isRecord(block) && block.type === "tool_use") changed = acceptClaudeToolUse(event, block) || changed
        else if (isRecord(block) && block.type === "text") changed = acceptClaudeText(messageId, block.text) || changed
      }
    } else if (parsed.type === "user") {
      for (const block of blocks) {
        if (isRecord(block) && block.type === "tool_result") changed = acceptClaudeToolResult(event, block) || changed
      }
    }
    return changed
  }

  function acceptCodexOutputDelta(raw: Record<string, unknown>): boolean {
    const itemId = readString(raw.itemId)
    const delta = typeof raw.delta === "string" ? raw.delta : ""
    if (!itemId || !delta) return false
    const step = steps.get(`codex:${itemId}`)
    if (!step || step.status !== "running" || step.outputFinal || step.outputHidden) return false
    step.output ??= createOutputBuffer(outputModeFor(step.kind))
    appendOutputText(step.output, delta)
    touch(step)
    return true
  }

  /**
   * Codex's automatic reviewer's verdict, on the step it names (`targetItemId`
   * is the item's own id). A verdict other than `approved` is kept with the
   * reviewer's own reason, and a step still open is finished as failed: the
   * harness does not run what its reviewer turned down. An approval adds
   * nothing (the step's own events say the rest) and retires an earlier
   * verdict on the same step.
   */
  function acceptCodexAutoReview(event: CodevalancheAgentEvent, raw: Record<string, unknown>): boolean {
    const targetItemId = readString(raw.targetItemId)
    const review = isRecord(raw.review) ? raw.review : null
    const status = readString(review?.status)
    if (!targetItemId || !status) return false
    const id = `codex:${targetItemId}`
    const verdict = normalizeKey(status)
    if (verdict === "approved" || verdict === "inprogress") {
      const step = steps.get(id)
      if (!step?.review) return false
      step.review = null
      touch(step)
      return true
    }
    const at = readTimestampMs(event.ts)
    // The verdict can come before the item it names: the step opens from the
    // reviewed action, and the item, when it comes, describes it.
    const step = openStep(id, { ...describeCodexReviewAction(raw.action), startedAtMs: at })
    if (!step) return false
    step.review = { status, rationale: readString(review?.rationale) || null }
    if (step.status === "running") finish(step, "failed", at)
    touch(step)
    return true
  }

  /** Native words and optional guidance, or (F5) a native compaction, kept where the harness reported them. */
  function acceptNote(event: CodevalancheAgentEvent, kind: "warning" | "compaction", text: string | null, runLimit?: CodevalancheAgentRunNarration["runLimit"] | null): boolean {
    if (!text) return false
    recordNarration({ id: `${kind}:${event.seq}`, kind, text, messageId: null, beforeStepId: null, ...(runLimit ? { runLimit } : {}) })
    return true
  }

  function acceptCodexItem(event: CodevalancheAgentEvent, eventType: string, raw: Record<string, unknown>): boolean {
    const item = isRecord(raw.item) ? raw.item : null
    const itemId = readString(item?.id)
    if (!item || !itemId) return false
    const completed = eventType === "item/completed" || eventType === "item.completed"
    // Lane D3: what the turn said, and its subagents. A message is read once,
    // complete; the turn's own prompt is the first user message.
    const itemType = normalizeKey(readString(item.type))
    if (itemType === "agentmessage") return completed ? acceptCodexMessage(item) : false
    if (itemType === "contextcompaction") {
      if (!completed) { if (!codexContext.atCompaction.has(itemId)) codexContext.atCompaction.set(itemId, codexContext.tokens); return false }
      const before = codexContext.atCompaction.get(itemId) ?? null
      const after = codexContext.atCompaction.has(itemId) && codexContext.tokens !== null && codexContext.tokens !== before ? codexContext.tokens : null
      return acceptNote(event, "compaction", formatCodevalancheNativeCompactionNote({ trigger: null, tokensBefore: before, tokensAfter: after }))
    }
    if (itemType === "usermessage") return completed ? acceptCodexUserMessage(item) : false
    if (isCodevalancheCodexSubagentItemType(item.type)) return acceptCodexSubagentItem(event, item)
    const seed = describeCodexItem(item, relativePath)
    if (!seed) return false
    const startedAtMs = readFiniteNumber(raw.startedAtMs) ?? readTimestampMs(event.ts)
    const id = `codex:${itemId}`
    if (seed.kind === "command" && (settled || steps.get(id)?.status === "stopped")) return false
    const step = openStep(id, { ...seed, startedAtMs })
    if (!step) return false
    describe(step, seed)
    const status = normalizeCodevalancheCodexItemStatus(item.status)
    const exitCode = readInteger(item.exitCode) ?? readInteger(item.exit_code)
    if (exitCode !== null) step.exitCode = exitCode
    const durationMs = readFiniteNumber(item.durationMs) ?? readFiniteNumber(item.duration_ms)
    if (durationMs !== null && durationMs >= 0) step.reportedDurationMs = durationMs
    const finalOutput = readCodexItemOutput(item)
    if (finalOutput !== null && !step.outputHidden && (completed || !step.output)) {
      step.output = createOutputBuffer(outputModeFor(step.kind))
      appendOutputText(step.output, finalOutput)
      step.outputFinal = completed
    }
    if (completed || status === "failed" || (status === "done" && eventType !== "item/started")) {
      const endedAtMs = readFiniteNumber(raw.completedAtMs) ?? readTimestampMs(event.ts)
      const failed = status === "failed" || (exitCode !== null && exitCode !== 0) || item.success === false
      finish(step, item.status === "stopped" ? "stopped" : failed ? "failed" : "done", endedAtMs)
    }
    touch(step)
    return true
  }

  function acceptClaudeToolUse(event: CodevalancheAgentEvent, block: Record<string, unknown>): boolean {
    const toolUseId = readString(block.id)
    const name = readString(block.name)
    if (!toolUseId || !name) return false
    const seed = describeClaudeTool(name, block.input, relativePath)
    if (!seed) return false
    return openStep(`claude:${toolUseId}`, { ...seed, startedAtMs: readTimestampMs(event.ts) }) !== null
  }

  function acceptClaudeToolResult(event: CodevalancheAgentEvent, block: Record<string, unknown>): boolean {
    const toolUseId = readString(block.tool_use_id)
    const step = toolUseId ? steps.get(`claude:${toolUseId}`) : null
    if (!step || (step.kind === "command" && step.status === "stopped")) return false
    const text = readClaudeToolResultText(block.content)
    // Lot E — E4 (F9), #109: the rejection the model reads when the person
    // denied the action (Claude Code's own words; older journals: ours) is not
    // the command's output (a denied Codex command has none); the approval
    // step right below already reads failed.
    const deniedByPerson = block.is_error === true && isCodevalancheHarnessDeniedActionText(text)
    if (text && !step.outputHidden && !deniedByPerson) {
      step.output = createOutputBuffer(outputModeFor(step.kind))
      appendOutputText(step.output, text)
      step.outputFinal = true
    }
    // Lot E — E4 (F11): Claude Code's Write says in its result whether the file
    // was new ("File created successfully at: …") or replaced ("The file … has
    // been updated"); a new file reads "Created file", as Codex's `add` does.
    if (step.fileAction === "write" && block.is_error !== true && /^File created successfully at:/u.test(text?.trim() ?? "")) {
      step.fileAction = "create"
    }
    // 11 Oct 2026: a background command's receipt names the task its end will name.
    const backgroundTaskId = step.background ? /\bID:\s*([\w-]{1,200})/u.exec(text ?? "")?.[1] : undefined
    if (backgroundTaskId) claudeBackgroundTasks.set(backgroundTaskId, step)
    finish(step, block.is_error === true ? "failed" : "done", readTimestampMs(event.ts))
    releaseCodevalancheChatCommands(order, step)
    touch(step)
    return true
  }

  /** 11 Oct 2026: a background command's task, tied to its step, and its end as the harness reported it. */
  function acceptClaudeBackgroundTask(frame: Record<string, unknown>): boolean {
    const taskId = readString(frame.task_id)
    if (!taskId) return false
    if (frame.subtype === "task_started") {
      const step = steps.get(`claude:${readString(frame.tool_use_id)}`)
      if (step?.background) claudeBackgroundTasks.set(taskId, step)
      return frame.is_backgrounded !== true && announceCodevalancheChatCommand(order, step)
    }
    const ended = frame.subtype === "task_notification" || (frame.subtype === "task_updated" && isRecord(frame.patch) && /^(?:completed|failed|stopped|killed)$/u.test(readString(frame.patch.status)))
    const step = ended ? claudeBackgroundTasks.get(taskId) : undefined
    if (step?.background !== "running") return false
    step.background = "ended"
    touch(step)
    return true
  }

  /** 11 Oct 2026: another harness's call, described as Claude Code's; a fuller later reading of it fills what was empty. */
  function acceptHarnessToolCalls(frames: readonly CodevalancheHarnessToolCallFrame[]): boolean {
    if (settled) return false
    let changed = false
    for (const frame of frames) {
      const step = steps.get(frame.id)
      if (frame.phase === "progress") {
        if (step?.kind !== "command" || step.status !== "running" || !step.rawLabel || step.outputHidden) continue
        step.output = createOutputBuffer("tail")
        appendOutputText(step.output, frame.output)
      } else if (frame.phase === "result") {
        if (!step) continue
        if (frame.output && !step.outputHidden) {
          step.output = createOutputBuffer(outputModeFor(step.kind))
          appendOutputText(step.output, frame.output)
          step.outputFinal = true
        }
        finish(step, frame.status, frame.atMs)
      } else {
        const seed = describeClaudeTool(frame.name, frame.input, relativePath)
        if (!seed) continue
        const description = seed.description || frame.description || ""
        if (!step) {
          changed = openStep(frame.id, { ...seed, description, startedAtMs: frame.atMs }) !== null || changed
          continue
        }
        if ((step.rawLabel || !seed.label) && (step.rawDescription || !description)) continue
        if (!step.rawLabel) describe(step, seed)
        if (!step.rawDescription) step.rawDescription = description
      }
      touch(step)
      changed = true
    }
    return changed
  }

  function settle(event: CodevalancheAgentEvent): boolean {
    return settleAs(event.kind, event.ts)
  }

  function settleAs(kind: CodevalancheAgentEvent["kind"], ts: string | null): boolean {
    if (settled) {
      // Lot G — G1 (CT-01): the end of a run that was interrupted names how it ended.
      if (!settledByInterruption) return false
      settledByInterruption = false
      settledKind = kind
      return true
    }
    settled = true
    settledKind = kind
    const at = readTimestampMs(ts)
    for (const step of order) {
      if (step.status !== "running") continue
      finish(step, "stopped", at)
      touch(step)
    }
    return true
  }

  /**
   * Lot G — G1 (CT-01 🟠): AN INTERRUPTED RUN'S STEPS STOP WITH IT.
   *
   * The run owner records a restart under a run as the harness turn's
   * `tool.failed` with the interruption code, and the run state reads it as
   * `interrupted` (`kernel.rs`): the run waits for the
   * person's choice and nothing runs. Only a run's end used to stop the open
   * rows, so every step open at the restart kept "Running…" with a growing
   * timer. The fold follows the run state: the interruption settles the turn,
   * and a Continue or Repeat carried by this same run (the state is `running`
   * again) opens it for the new steps; the interrupted rows stay stopped.
   */
  function interrupt(event: CodevalancheAgentEvent, payload: Record<string, unknown>): boolean {
    if (settled) return false
    interruptedCall = typeof payload.toolCallId === "string" ? payload.toolCallId : undefined
    settle(event)
    settledByInterruption = true
    return true
  }

  /**
   * P09 P6/P7: the engine's state closes the turn. A terminal status settles it
   * (named as the engine ended it); `interrupted` stops its open rows and waits
   * for the person's choice; a Continue or Repeat carried by this same run (the
   * engine says the run works again) opens it for the new steps, and the
   * interrupted rows stay stopped (Lot G — G1, CT-01).
   */
  function followEngineState(): boolean {
    if (!engineState) return false
    const at = engineState.finishedAt ?? lastEventTs
    if (hasCodevalancheAgentRunStatusCapability(engineState.status, "terminal")) {
      return settleAs(`run.${engineState.status}` as CodevalancheAgentEvent["kind"], at)
    }
    if (hasCodevalancheAgentRunStatusCapability(engineState.status, "awaitsRecoveryChoice")) {
      if (settled) return false
      settleAs("tool.failed", at)
      settledByInterruption = true
      return true
    }
    if (settledByInterruption && hasCodevalancheAgentRunStatusCapability(engineState.status, "mayStillAct")) {
      settled = false
      settledByInterruption = false
      settledKind = null
      return true
    }
    return false
  }

  // Lot G — G1 (CT-01): only for a fold the engine never told its state.
  function resumeAfterInterruption(event: CodevalancheAgentEvent): boolean {
    if (engineState !== undefined || !settledByInterruption) return false
    const choice = readCodevalancheChatRecovery(event)
    // An older call's choice is history. Only the interrupted call can own this restart.
    if (!choice || choice.handedOff || choice.uncertainToolCallId !== interruptedCall) return false
    if (choice.decision !== "continue" && choice.decision !== "repeat") return false
    interruptedCall = undefined
    settled = false
    settledByInterruption = false
    settledKind = null
    return true
  }

  function route(event: CodevalancheAgentEvent): boolean {
    const payload = isRecord(event.payload) ? event.payload : {}
    switch (event.kind) {
      case "run.started": {
        if (!root) {
          const workspace = isRecord(payload.workspace) ? payload.workspace : null
          const rootRef = readString(workspace?.rootRef)
          if (rootRef.startsWith("local:")) {
            root = normalizeWorkspaceRoot(rootRef.slice("local:".length))
            rootPattern = buildRootPattern(root)
          }
        }
        const engine = isRecord(payload.engine) ? payload.engine : null
        harnessId = readString(isRecord(engine?.modelChoice) ? engine.modelChoice.harnessId : null) || harnessId
        return false
      }
      case "run.finished":
      case "run.failed":
      case "run.cancelled":
        return engineState !== undefined ? false : settle(event)
      case "budget.updated":
        // UPF 1.5: a run limit warning or stop is a warning line of the turn, in the kernel's words.
        return payload.severity === "warning" || payload.severity === "blocked"
          ? acceptNote(event, "warning", typeof payload.message === "string" ? payload.message.trim() || null : null, readCodevalancheAgentBudgetNote(payload))
          : false
      case "tool.stdout":
        // Lane D3: a steered message's delivery record rides on the harness
        // turn's own stdout, like the answer text; a prefix tells them apart.
        if (typeof payload.chunk === "string" && payload.chunk.startsWith(STEER_DELIVERED_PREFIX)) {
          return acceptSteerDelivered()
        }
        if (typeof payload.chunk === "string" && payload.chunk.startsWith(STEER_WITHDRAWN_PREFIX)) return acceptSteerWithdrawn()
        // Gemini CLI's stream-json is the harness turn's own stdout (a live view joined after the run's start reads it by its shape).
        if ((harnessId === "gemini-cli" || !harnessId) && payload.capabilityId === "external_agent.run" && typeof payload.chunk === "string") {
          return acceptHarnessToolCalls(harnessCalls.readGeminiStdout(payload.chunk, readTimestampMs(event.ts)))
        }
        return acceptNativeTool(event, payload)
      case "tool.failed":
        // Lot G — G1 (CT-01): the run state's `interrupted`, from the same code.
        if (isRecord(payload.error) && payload.error.code === "external_agent_interrupted_by_runtime_restart") return engineState !== undefined ? false : interrupt(event, payload)
        return acceptNativeTool(event, payload)
      case "tool.requested":
      case "tool.started":
      case "tool.stderr":
      case "tool.exited":
      case "tool.resolved":
        return acceptNativeTool(event, payload)
      case "approval.requested":
      case "approval.granted":
      case "approval.batched":
      case "approval.rejected":
        return acceptDecision("approval", event, payload)
      case "user_question.requested":
      case "user_question.answered":
      case "user_question.resume_started":
      case "user_question.cancelled":
      case "user_question.timed_out":
        return acceptDecision("question", event, payload)
      case "evidence.added":
        return acceptEvidence(event, payload)
      default:
        return resumeAfterInterruption(event)
    }
  }

  // ── the public row ──────────────────────────────────────────────────────

  function present(step: MutableStep, outputAllowed: boolean): CodevalancheAgentRunStep {
    if (step.cache && step.cache.version === step.version && (outputAllowed || step.cache.value.output === null)) {
      return step.cache.value
    }
    const startedAtMs = step.queue === "waiting" ? null : step.startedAtMs, durationMs = codevalancheChatStepDuration(step, startedAtMs)
    const value: CodevalancheAgentRunStep = {
      id: step.id,
      kind: step.kind,
      fileAction: step.fileAction,
      label: sanitizeLabel(step.rawLabel, rootPattern, limits.labelChars),
      toolName: step.toolName ? sanitizeLabel(step.toolName, null, 120) : null,
      status: step.status,
      startedAt: startedAtMs !== null ? new Date(startedAtMs).toISOString() : null,
      durationMs,
      exitCode: step.exitCode,
      output: outputAllowed && !step.outputHidden && step.output ? presentOutput(step.output, rootPattern) : null,
      outputHidden: step.outputHidden,
      ...(step.rawDescription ? { description: sanitizeLabel(step.rawDescription, rootPattern, limits.labelChars) } : {}),
      ...(step.background ? { background: step.background } : {}),
      ...(step.question ? { questions: presentCodevalancheAgentRunQuestion(step.question, (text) => sanitizeLabel(text, rootPattern, limits.labelChars)) } : {}),
      ...(step.kind === "subagent" && step.subagent
        ? {
          subagent: {
            path: step.subagent.path ? sanitizeLabel(step.subagent.path, null, limits.labelChars) : null,
            task: presentStepProse(step.subagent.task, rootPattern, limits.subagentTextChars),
            result: presentStepProse(step.subagent.result, rootPattern, limits.subagentTextChars),
          },
        }
        : {}),
      ...(step.review
        ? {
          review: {
            reviewer: "codex_auto_review" as const,
            status: sanitizeLabel(step.review.status, null, 64),
            rationale: presentStepProse(step.review.rationale, rootPattern, limits.reviewRationaleChars),
          },
        }
        : {}),
    }
    if (outputAllowed) step.cache = { version: step.version, value }
    return value
  }

  // Lane D3: one presented item per narration item, reused while its text is unchanged.
  const narrationCache = new WeakMap<MutableNarration, { text: string; beforeStepId: string | null; messageId: string | null; value: CodevalancheAgentRunNarration }>()

  function presentNarration(): { items: CodevalancheAgentRunNarration[]; omitted: number; answerMarks: CodevalancheAgentRunAnswerMark[] } {
    // A finished turn's last message IS its answer, shown by the answer entry
    // (Claude Code: the message that ended each of its turns), and so is any
    // message the answer the turn kept holds (F1/F2: for Claude Code, all).
    const finished = settledKind === "run.finished"
    const isAnswer = (item: MutableNarration) => (finished && (item.id === lastMessageId || claudeAnswerIds.has(item.id))) || (item.kind === "message" && keptAnswer.holds(item.text))
    const shown = narration.filter((item) => !isAnswer(item) && (item.kind === "steer" || item.text))
    const answerMarks = buildCodevalancheAgentRunAnswerMarks({ narration, isAnswer, present: (text) => presentNarrationText(text, Number.MAX_SAFE_INTEGER) }) // lane A: where the answer's words sat
    let budget = limits.snapshotNarrationChars
    const kept: CodevalancheAgentRunNarration[] = []
    for (let index = shown.length - 1; index >= 0; index -= 1) {
      const item = shown[index]!
      const cached = narrationCache.get(item)
      // An echo that came first learns its message's id from the delivery after it.
      const value = cached && cached.text === item.text && cached.beforeStepId === item.beforeStepId && cached.messageId === item.messageId
        ? cached.value
        : {
          id: item.id,
          kind: item.kind,
          text: presentNarrationText(item.text, limits.narrationChars),
          beforeStepId: item.beforeStepId,
          ...(item.kind === "steer" && item.messageId ? { messageId: item.messageId } : {}),
          ...(item.runLimit ? { runLimit: item.runLimit } : {}),
          ...(item.notice ? { notice: item.notice } : {}),
        }
      narrationCache.set(item, { text: item.text, beforeStepId: item.beforeStepId, messageId: item.messageId, value })
      // The newest words are kept first; the oldest leave when a long turn exceeds the budget.
      if (kept.length > 0 && budget - value.text.length < 0) break
      budget -= value.text.length
      kept.push(value)
    }
    kept.reverse()
    return { items: kept, omitted: omittedNarrationCount + (shown.length - kept.length), answerMarks }
  }

  return {
    apply(normalized: CodevalancheChatEvent) {
      const event = normalized.recordedEvent
      if (runId === null && typeof event.runId === "string") runId = event.runId
      currentWire = normalized.wire
      if (typeof event.ts === "string") lastEventTs = event.ts
      const changed = route(event)
      if (changed) version += 1
      return changed
    },
    /** P09 P7: the engine's state of this run now; the turn closes and reopens from it alone. */
    acceptRunState(state: Pick<CodevalancheAgentRunState, "status" | "finishedAt"> | null) {
      if (!state) return false
      engineState = state
      const changed = followEngineState()
      if (changed) version += 1
      return changed
    },
    snapshot() {
      if (followEngineState()) version += 1
      if (snapshotCache && snapshotCache.version === version) return snapshotCache.value
      // Newest first for the output budget: the rows a person is most likely to
      // open keep their output when a long run exceeds it.
      let budget = limits.snapshotOutputChars
      const presented: CodevalancheAgentRunStep[] = new Array(order.length)
      for (let index = order.length - 1; index >= 0; index -= 1) {
        const step = order[index]!
        const value = present(step, budget > 0)
        if (value.output) {
          budget -= value.output.lines.reduce((total, line) => total + line.length + 1, 0)
        }
        presented[index] = value
      }
      const presentedNarration = presentNarration()
      const value: CodevalancheAgentRunStepsSnapshot = {
        format: CODEVALANCHE_AGENT_RUN_STEPS_FORMAT,
        runId,
        steps: presented,
        totalStepCount: order.length + omittedStepCount,
        omittedStepCount,
        settled,
        narration: presentedNarration.items,
        omittedNarrationCount: presentedNarration.omitted,
        ...(presentedNarration.answerMarks.length > 0 ? { answerMarks: presentedNarration.answerMarks } : {}),
      }
      snapshotCache = { version, value }
      return value
    },
    get runId() {
      return runId
    },
    get stepCount() {
      return order.length + omittedStepCount
    },
    get settled() {
      if (followEngineState()) version += 1
      return settled
    },
    get version() {
      return version
    },
  }
}

