import type { RunChild } from "../generated/contracts/workspace-routes/workspace-reads.ts"
import {
  SUBAGENT_ID_UTF16, SUBAGENT_TRANSCRIPT_FORMAT, TRANSCRIPT_CHILDREN, TRANSCRIPT_LABEL_CHARS,
  TRANSCRIPT_PROMPT_CHARS, TRANSCRIPT_REPORT_CHARS, TRANSCRIPT_PROGRESS_CHARS, TRANSCRIPT_MODEL_CHARS,
} from "../generated/contracts/wire-constants/wire-constants.ts"
import { hasCodevalancheAgentRunStatusCapability } from "./codevalancheAgentRunStatusTable.ts"
import type { CodevalancheAgentEvent, CodevalancheAgentRunState } from "./codevalancheAgentPlatformKernel.ts"
import {
  createCodevalancheAgentRunStepFold,
  parseCodevalancheAgentRunStepsSnapshot,
  redactCodevalancheAgentRunStepText,
} from "./codevalancheAgentRunSteps.ts"
import type { CodevalancheAgentRunStepFold, CodevalancheAgentRunStepsSnapshot } from "./codevalancheAgentRunStepModel.ts"
import {
  createCodevalancheCodexSubagentFold,
  isCodevalancheCodexSubagentItemType,
  type CodevalancheCodexSubagent,
} from "./codevalancheAgentCodexSubagents.ts"
import {
  isCodevalancheCodexSubagentThreadEventLine,
  readCodevalancheCodexSubagentThreadEvent,
} from "./codevalancheAgentCodexSubagentThreadEvents.ts"
import {
  createCodevalancheAgentNativeSubagentReader,
  isCodevalancheAgentZCodeEvidenceLine,
  type CodevalancheAgentNativeSubagentSignal,
  type CodevalancheAgentNativeSubagentSource,
} from "./codevalancheAgentNativeSubagentSignals.ts"

/**
 * WHAT EACH SUBAGENT DID, AS ITS OWN TRANSCRIPT (owner, 11 Oct 2026).
 *
 * The Subagents panel showed a finished Claude Code agent as the text of its
 * Agent tool's result -- and when the agent handed its report back through
 * `SubagentHandback`, that result is only the delivery receipt ("This agent's
 * report was delivered…", its agentId, a `<usage>` block). Claude desktop shows
 * the agent's own work instead: what it said, its tool calls, its report.
 *
 * WHERE IT COMES FROM, per harness (nothing else is read):
 *   - Claude Code: the run's journal already keeps every frame the agent wrote
 *     (`stream_json` evidence whose `parent_tool_use_id` is the Agent/Task
 *     tool_use id). Each agent's frames go through ITS OWN steps fold (the one
 *     the turn uses), so its rows, narration and redaction are the turn's. The
 *     report is the `SubagentHandback` message when there is one, else the
 *     tool result with its receipt lines taken out, else the agent's last
 *     words. Its size, time and tool count are the harness's own numbers
 *     (`tool_use_result`, `task_progress`, `task_notification`, the result's
 *     `<usage>` block); while it works, the size of its latest request stands
 *     in, marked as an estimate.
 *   - Codex: who ran, its task and what it returned come from the root thread
 *     (`codevalancheAgentCodexSubagents.ts`). Its own thread's items, turns and
 *     size are kept as `codevalanche.codex_subagent_thread_event.v1` lines
 *     (`codevalancheAgentCodexSubagentThreadEvents.ts`, 11 Oct 2026): its items
 *     go through its own steps fold, its tokens are its thread's own total, its
 *     time its turns' own durations. A run journaled before that has no steps
 *     and no token count for it.
 *   - Every other harness that reports its agents (ZCode, Gemini CLI): read
 *     into one provider-agnostic signal (`codevalancheAgentNativeSubagentSignals.ts`)
 *     and applied here the same way. ZCode mirrors each agent's tool calls into
 *     the parent session, so they become its steps; Gemini CLI reports only the
 *     call and its result, so its agent has its task and its result and NO
 *     steps -- none are made up.
 *
 * ONE FOLD, TWO CALLERS, like the steps: the conversation folds the events it
 * streams (an active agent's transcript is live), and the steps route folds a
 * finished run's journal (`?subagent=<id>`), so nothing is downloaded that the
 * panel does not show. Bounded: `CODEVALANCHE_AGENT_SUBAGENT_TRANSCRIPT_LIMITS`.
 */

const CODEVALANCHE_AGENT_SUBAGENT_TRANSCRIPT_FORMAT = SUBAGENT_TRANSCRIPT_FORMAT

export const CODEVALANCHE_AGENT_SUBAGENT_TRANSCRIPT_LIMITS = Object.freeze({
  /** Agents one run keeps; the oldest one that ended leaves first. */
  children: TRANSCRIPT_CHILDREN,
  labelChars: TRANSCRIPT_LABEL_CHARS,
  promptChars: TRANSCRIPT_PROMPT_CHARS,
  /** A report is the agent's whole answer: kept far longer than a step's output. */
  reportChars: TRANSCRIPT_REPORT_CHARS,
  progressChars: TRANSCRIPT_PROGRESS_CHARS,
  modelChars: TRANSCRIPT_MODEL_CHARS,
})

type CodevalancheAgentSubagentStatus = "working" | "finished" | "failed" | "stopped"

export type CodevalancheAgentSubagentSource = "claude_cli" | "codex" | CodevalancheAgentNativeSubagentSource

export type CodevalancheAgentSubagentSummary = Omit<RunChild, "source" | "status"> & {
  source: CodevalancheAgentSubagentSource
  status: CodevalancheAgentSubagentStatus
}

export type CodevalancheAgentSubagentTranscript = CodevalancheAgentSubagentSummary & {
  format: typeof CODEVALANCHE_AGENT_SUBAGENT_TRANSCRIPT_FORMAT
  /** What it was asked to do. */
  prompt: string | null
  /** Its final report, Markdown as written. Never the delivery receipt. */
  report: string | null
  /** Its latest progress line, in the harness's words, while it works. */
  progress: string | null
  /** Its own steps and words (the report taken out). Null when the run kept none (a Codex run journaled before 11 Oct 2026). */
  steps: CodevalancheAgentRunStepsSnapshot | null
}

type ParentState = Pick<CodevalancheAgentRunState, "status" | "finishedAt">

export type CodevalancheAgentSubagentTranscriptFold = {
  acceptRunState(state: ParentState): boolean
  /** Folds one event of the parent run. True when an agent changed. */
  accept(event: CodevalancheAgentEvent): boolean
  get(childId: string): CodevalancheAgentSubagentTranscript | null
  summaries(): readonly CodevalancheAgentSubagentSummary[]
  has(childId: string): boolean
  canControl(childId: string): boolean
  readonly runId: string | null
  readonly version: number
}

type MutableChild = {
  childId: string
  parentChildId: string | null
  source: CodevalancheAgentSubagentSource
  label: string
  role: string | null
  model: string | null
  prompt: string | null
  status: CodevalancheAgentSubagentStatus
  background: boolean
  startedAtMs: number | null
  endedAtMs: number | null
  reportedDurationMs: number | null
  reportedTokens: number | null
  estimatedTokens: number | null
  toolUses: number | null
  handback: string | null
  toolResult: string | null
  progress: string | null
  /** Codex: the name its thread was given, and each of its turns' own duration. */
  hasLiveTurn?: boolean
  nickname: string | null
  turnDurationsMs: Map<string, number> | null
  codexWords: CodexWords
  fold: CodevalancheAgentRunStepFold | null
  version: number
  cache: { key: string; value: CodevalancheAgentSubagentTranscript } | null
}

/** Codex: which of its thread's messages belong to an earlier task than the one it has now. */
type CodexWords = {
  task: number
  /** Each message (as its narration names it) and its turn. */
  said: Map<string, string>
  endedTurns: Set<string>
  pastTurns: Set<string>
  past: Set<string>
}

const SEMANTIC_CODEX_PREFIX = /^\{"schema":"(?:codevalanche|creator)\.harness_semantic_event\.v1","harnessId":"codex","eventType":"item[/.](?:started|completed)"/u
const AGENT_TOOL_NAMES: ReadonlySet<string> = new Set(["agent", "task"])
const HANDBACK_TOOL_NAME = "subagenthandback"
/** The receipt a handed-back agent's tool result is; its report is the handback. */
const DELIVERY_RECEIPT_PATTERN = /\breport (?:was|has been) delivered\b/iu
const ASYNC_RECEIPT_PATTERN = /^async agent launched\b/iu

export function createCodevalancheAgentSubagentTranscriptFold(input: {
  workspaceRoot?: string | null
  /** Which agents keep their own steps: all of them (the live conversation), one (the route), or none (summaries). */
  steps?: "all" | "none" | { readonly only: string }
} = {}): CodevalancheAgentSubagentTranscriptFold {
  const limits = CODEVALANCHE_AGENT_SUBAGENT_TRANSCRIPT_LIMITS
  const stepsFor = input.steps ?? "all"
  const children = new Map<string, MutableChild>()
  const taskToChild = new Map<string, string>()
  const codex = createCodevalancheCodexSubagentFold()
  const native = createCodevalancheAgentNativeSubagentReader()
  let runId: string | null = null
  let lastSeq = Number.NEGATIVE_INFINITY
  let version = 0
  let terminal: ParentState | undefined
  let workspaceRoot = input.workspaceRoot ?? null
  let summariesCache: { version: number; value: readonly CodevalancheAgentSubagentSummary[] } | null = null

  function keepsSteps(childId: string): boolean {
    return stepsFor === "all" || (typeof stepsFor === "object" && stepsFor.only === childId)
  }

  function ensure(childId: string, source: MutableChild["source"], atMs: number | null): MutableChild {
    const existing = children.get(childId)
    if (existing) return existing
    const child: MutableChild = {
      childId, parentChildId: null, source, label: "", role: null, model: null, prompt: null,
      status: "working", background: false, startedAtMs: atMs, endedAtMs: null,
      reportedDurationMs: null, reportedTokens: null, estimatedTokens: null, toolUses: null,
      handback: null, toolResult: null, progress: null, nickname: null, turnDurationsMs: null,
      codexWords: { task: 0, said: new Map(), endedTurns: new Set(), pastTurns: new Set(), past: new Set() },
      fold: source === "claude_cli" && keepsSteps(childId) ? createCodevalancheAgentRunStepFold({ workspaceRoot }) : null,
      version: 0, cache: null,
    }
    children.set(childId, child)
    while (children.size > limits.children) {
      const oldest = [...children.values()].find((entry) => entry.status !== "working") ?? children.values().next().value
      if (!oldest) break
      children.delete(oldest.childId)
    }
    return child
  }

  function end(child: MutableChild, status: Exclude<CodevalancheAgentSubagentStatus, "working">, event: { ts: string | null }) {
    child.status = status
    child.endedAtMs ??= readTimestampMs(event.ts)
    // Its own open rows stop with it, as a stopped turn's do: its last words stay words.
    child.fold?.acceptRunState({ status: "cancelled", finishedAt: event.ts })
  }

  // ── Claude Code ────────────────────────────────────────────────────────

  function acceptAgentToolUses(event: CodevalancheAgentEvent, blocks: readonly unknown[], parentChildId: string | null): boolean {
    let changed = false
    for (const block of blocks) {
      if (!isRecord(block) || block.type !== "tool_use") continue
      const name = readString(block.name).toLowerCase()
      const args = isRecord(block.input) ? block.input : {}
      if (parentChildId && name === HANDBACK_TOOL_NAME) {
        const child = children.get(parentChildId)
        const message = typeof args.message === "string" ? args.message.trim() : ""
        if (child && message) {
          child.handback = message
          child.version += 1
          changed = true
        }
        continue
      }
      const childId = readString(block.id)
      if (!AGENT_TOOL_NAMES.has(name) || !childId) continue
      const child = ensure(childId, "claude_cli", readTimestampMs(event.ts))
      child.parentChildId = parentChildId
      child.label = readString(args.description) || readString(args.subagent_type) || child.label
      child.role = readString(args.subagent_type) || child.role
      child.prompt = typeof args.prompt === "string" && args.prompt.trim() ? args.prompt.trim() : child.prompt
      child.background = child.background || args.run_in_background === true
      child.version += 1
      changed = true
    }
    return changed
  }

  function acceptNestedFrame(event: CodevalancheAgentEvent, content: string, frame: Record<string, unknown>, parentId: string): boolean {
    const child = ensure(parentId, "claude_cli", readTimestampMs(event.ts))
    let changed = false
    if (child.fold) {
      // The agent's own frame, read by its own fold as if it were a main turn.
      const own = content.replace(`"parent_tool_use_id":${JSON.stringify(parentId)}`, "\"parent_tool_use_id\":null")
      const payload = isRecord(event.payload) ? event.payload : {}
      changed = child.fold.accept({ ...event, payload: { ...payload, content: own } })
    }
    const message = isRecord(frame.message) ? frame.message : null
    if (frame.type === "assistant" && message) {
      const usage = isRecord(message.usage) ? message.usage : null
      const size = usage ? sumTokens(usage) : null
      if (size !== null && size !== child.estimatedTokens) {
        child.estimatedTokens = size
        child.version += 1
        changed = true
      }
      // The model the agent's own requests ran on (Claude Code's `<synthetic>` is none).
      const model = readModelId(message.model)
      if (model && model !== child.model) {
        child.model = model
        child.version += 1
        changed = true
      }
      const blocks = Array.isArray(message.content) ? message.content : []
      changed = acceptAgentToolUses(event, blocks, parentId) || changed
    } else if (frame.type === "user") {
      // An agent it started itself reports to it, not to the turn.
      changed = acceptToolResults(event, frame, parentId) || changed
    }
    return changed
  }

  function acceptToolResults(event: CodevalancheAgentEvent, frame: Record<string, unknown>, parentId: string | null): boolean {
    const message = isRecord(frame.message) ? frame.message : null
    const blocks = (Array.isArray(message?.content) ? message.content : []).filter((block) => isRecord(block) && block.type === "tool_result")
    const meta = blocks.length === 1 && isRecord(frame.tool_use_result) ? frame.tool_use_result : null
    let changed = false
    for (const block of blocks as Record<string, unknown>[]) {
      const child = children.get(readString(block.tool_use_id))
      if (!child || (parentId && child.parentChildId !== parentId)) continue
      const text = readToolResultText(block.content)
      // The result names what ran: the model it resolved to and the agent type.
      child.model ??= readModelId(meta?.resolvedModel)
      child.role ||= readString(meta?.agentType) || null
      if (meta?.status === "async_launched" || ASYNC_RECEIPT_PATTERN.test(text.trim())) {
        child.background = true
        child.version += 1
        changed = true
        continue
      }
      const usage = readUsageBlock(text)
      child.reportedTokens = readCount(meta?.totalTokens) ?? usage.tokens ?? child.reportedTokens
      child.reportedDurationMs = readCount(meta?.totalDurationMs) ?? usage.durationMs ?? child.reportedDurationMs
      child.toolUses = readCount(meta?.totalToolUseCount) ?? usage.toolUses ?? child.toolUses
      const cleaned = stripReceiptLines(text)
      child.toolResult = cleaned && !DELIVERY_RECEIPT_PATTERN.test(cleaned) ? cleaned : null
      if (child.status === "working") end(child, block.is_error === true ? "failed" : "finished", event)
      child.version += 1
      changed = true
    }
    return changed
  }

  function acceptTaskFrame(event: CodevalancheAgentEvent, frame: Record<string, unknown>): boolean {
    const taskId = readString(frame.task_id)
    const toolUseId = readString(frame.tool_use_id)
    if (taskId && toolUseId) taskToChild.set(taskId, toolUseId)
    const child = children.get(toolUseId || taskToChild.get(taskId) || "")
    if (!child) return false
    const usage = isRecord(frame.usage) ? frame.usage : null
    child.reportedTokens = readCount(usage?.total_tokens) ?? child.reportedTokens
    child.reportedDurationMs = readCount(usage?.duration_ms) ?? child.reportedDurationMs
    child.toolUses = readCount(usage?.tool_uses) ?? child.toolUses
    if (frame.subtype === "task_started") {
      if (frame.is_backgrounded === true) child.background = true
      child.role ||= readString(frame.subagent_type) || null
    }
    // `task_progress.description` repeats the task's own label; Claude Code's schema calls
    // `summary` the row's one-line status, so only a summary is a progress line.
    if (frame.subtype === "task_progress") child.progress = readString(frame.summary) || child.progress
    if (frame.subtype === "task_notification" && child.status === "working") {
      const status = readString(frame.status)
      end(child, status === "failed" ? "failed" : status === "stopped" || status === "killed" ? "stopped" : "finished", event)
    }
    child.version += 1
    return true
  }

  function acceptClaudeLine(event: CodevalancheAgentEvent, content: string): boolean {
    // Cheap checks first: most lines are none of these.
    const nested = content.includes("\"parent_tool_use_id\":\"")
    const agentCall = content.includes("\"tool_use\"") && /"name":"(?:Agent|Task)"/u.test(content)
    const toolResult = children.size > 0 && content.includes("\"tool_result\"")
    const task = content.includes("\"subtype\":\"task_")
    if (!nested && !agentCall && !toolResult && !task) return false
    const frame = parseJsonRecord(content)
    if (!frame) return false
    const parentId = typeof frame.parent_tool_use_id === "string" ? frame.parent_tool_use_id : null
    if (parentId) return acceptNestedFrame(event, content, frame, parentId)
    if (frame.type === "system") return acceptTaskFrame(event, frame)
    const message = isRecord(frame.message) ? frame.message : null
    if (frame.type === "assistant") return acceptAgentToolUses(event, Array.isArray(message?.content) ? message.content : [], null)
    if (frame.type === "user") return acceptToolResults(event, frame, null)
    return false
  }

  // ── Codex ──────────────────────────────────────────────────────────────

  function acceptCodexLine(event: CodevalancheAgentEvent, content: string): boolean {
    if (!content.includes("\"subAgentActivity\"") && !content.includes("\"collabAgentToolCall\"")) return false
    const raw = parseJsonRecord(content)?.raw
    const item = isRecord(raw) && isRecord(raw.item) ? raw.item : null
    if (!item || !isCodevalancheCodexSubagentItemType(item.type)) return false
    const changed = codex.accept({ item, atMs: readTimestampMs(event.ts) })
    for (const threadId of changed) {
      const subagent = codex.get(threadId)
      if (subagent) applyCodex(ensure(threadId, "codex", subagent.firstSeenAtMs), subagent)
    }
    return changed.length > 0
  }

  /** One notification of the agent's own thread (never the parent turn's). */
  function acceptCodexThreadLine(event: CodevalancheAgentEvent, content: string): boolean {
    const own = readCodevalancheCodexSubagentThreadEvent(content)
    if (!own) return false
    const atMs = readTimestampMs(event.ts)
    const child = ensure(own.threadId, "codex", atMs)
    if (own.method === "item/started" || own.method === "item/completed") {
      if (!child.fold && keepsSteps(child.childId)) child.fold = createCodevalancheAgentRunStepFold({ workspaceRoot })
      if (!child.fold) return false
      noteCodexWords(child.codexWords, own.item, own.turnId ?? "")
      // Its item, read by its own fold exactly as the turn's fold reads the turn's.
      const raw = { type: own.method, threadId: own.threadId, turnId: own.turnId ?? null, item: own.item ?? null, startedAtMs: own.startedAtMs ?? null, completedAtMs: own.completedAtMs ?? null }
      const line = JSON.stringify({ schema: "codevalanche.harness_semantic_event.v1", harnessId: "codex", eventType: own.method, raw })
      const payload = isRecord(event.payload) ? event.payload : {}
      return child.fold.accept({ ...event, payload: { ...payload, kind: "stream_json", content: line } })
    }
    if (own.method === "thread/started") {
      child.nickname = readString(own.thread?.agentNickname) || child.nickname
      child.role = readString(own.thread?.agentRole) || child.role
      child.label ||= child.nickname ?? ""
      const parent = readString(own.thread?.parentThreadId)
      if (parent && parent !== child.childId && children.has(parent)) child.parentChildId = parent
    } else if (own.method === "turn/started") {
      child.startedAtMs ??= atMs
      child.hasLiveTurn = Boolean(readString(own.turn?.id))
    } else if (own.method === "turn/completed") {
      child.hasLiveTurn = false
      const turnId = readString(own.turn?.id)
      const durationMs = readCount(own.turn?.durationMs)
      if (turnId) child.codexWords.endedTurns.add(turnId)
      if (turnId && durationMs !== null) {
        child.turnDurationsMs ??= new Map()
        child.turnDurationsMs.set(turnId, durationMs)
        child.reportedDurationMs = [...child.turnDurationsMs.values()].reduce((total, part) => total + part, 0)
      }
    } else if (own.method === "thread/tokenUsage/updated") {
      const tokens = readCount(own.tokenUsage?.total.totalTokens)
      if (tokens === null || tokens === child.reportedTokens) return false
      child.reportedTokens = tokens
    }
    child.version += 1
    return true
  }

  function applyCodex(child: MutableChild, subagent: CodevalancheCodexSubagent) {
    child.label = subagent.name || child.nickname || firstLine(subagent.task) || child.label
    child.prompt = subagent.task
    beginCodexTask(child.codexWords, subagent.laterTasks, child.status !== "working")
    child.model = readModelId(subagent.model) ?? child.model
    child.toolResult = subagent.result
    child.startedAtMs = subagent.firstSeenAtMs ?? child.startedAtMs
    child.endedAtMs = subagent.endedAtMs
    child.status = subagent.status === "running" ? (terminal ? "stopped" : "working")
      : subagent.status === "done" ? "finished" : subagent.status
    child.version += 1
  }

  // ── every other harness, through one shape ─────────────────────────────

  /**
   * One signal of a harness read by `codevalancheAgentNativeSubagentSignals.ts`.
   * Never `background`: these harnesses' processes stop with the turn, so an
   * agent still working when the run ends has stopped with it.
   */
  function acceptNative(event: CodevalancheAgentEvent, signal: CodevalancheAgentNativeSubagentSignal): boolean {
    const child = ensure(signal.childId, signal.source, signal.atMs ?? readTimestampMs(event.ts))
    const at = { ...event, ts: signal.atMs !== null ? new Date(signal.atMs).toISOString() : event.ts }
    if (signal.type === "agent") {
      child.label ||= signal.label ?? ""
      child.role ??= signal.role
      child.prompt ??= signal.prompt
    } else if (signal.type === "ended") {
      if (child.status !== "working") return false
      child.toolResult = signal.report ?? child.toolResult
      child.reportedDurationMs = signal.durationMs ?? child.reportedDurationMs
      end(child, signal.status, at)
    } else {
      if (!child.fold && keepsSteps(child.childId)) child.fold = createCodevalancheAgentRunStepFold({ workspaceRoot })
      if (!child.fold) return false
      // Its tool call and its result, read by its own steps fold through the
      // fold's reader of a named call with its input and its output.
      const frame = signal.type === "step"
        ? { type: "assistant", message: { id: `${signal.source}:${signal.stepId}`, content: [{ type: "tool_use", id: signal.stepId, name: signal.toolName, input: signal.input }] }, parent_tool_use_id: null }
        : { type: "user", message: { content: [{ type: "tool_result", tool_use_id: signal.stepId, content: signal.output ?? "", is_error: signal.failed }] }, parent_tool_use_id: null }
      const payload = isRecord(event.payload) ? event.payload : {}
      return child.fold.accept({ ...at, kind: "evidence.added", payload: { ...payload, kind: "stream_json", content: JSON.stringify(frame) } })
    }
    child.version += 1
    return true
  }

  function settleRun(state: ParentState): boolean {
    let changed = false
    for (const child of children.values()) {
      // A background agent may outlive the turn (a parked CLI keeps it running).
      if (child.status !== "working" || child.background) continue
      end(child, "stopped", { ts: state.finishedAt })
      child.version += 1
      changed = true
    }
    return changed
  }

  // ── presentation ───────────────────────────────────────────────────────

  function summarize(child: MutableChild): CodevalancheAgentSubagentSummary {
    const measured = child.startedAtMs !== null && child.endedAtMs !== null && child.endedAtMs >= child.startedAtMs
      ? child.endedAtMs - child.startedAtMs : null
    const tokens = child.reportedTokens ?? child.estimatedTokens
    return {
      childId: child.childId,
      parentChildId: child.parentChildId,
      source: child.source,
      label: presentText(child.label, limits.labelChars) ?? "",
      role: presentText(child.role, limits.labelChars),
      status: child.status,
      startedAt: child.startedAtMs !== null ? new Date(child.startedAtMs).toISOString() : null,
      endedAt: child.endedAtMs !== null ? new Date(child.endedAtMs).toISOString() : null,
      durationMs: child.reportedDurationMs ?? measured,
      tokens,
      tokensEstimated: child.reportedTokens === null && tokens !== null,
      toolUses: child.toolUses,
      model: presentText(child.model, limits.modelChars),
    }
  }

  function present(child: MutableChild): CodevalancheAgentSubagentTranscript {
    const key = `${child.version}:${child.fold?.version ?? -1}`
    if (child.cache?.key === key) return child.cache.value
    const snapshot = child.fold ? child.fold.snapshot() : null
    const ended = child.status !== "working"
    // The report: the handback, else the result (its receipt lines out), else
    // -- once the agent ended -- its last words.
    const lastWords = ended && snapshot ? [...snapshot.narration].reverse().find((item) => item.kind === "message" && !child.codexWords.past.has(item.id)) ?? null : null
    const rawReport = child.handback ?? child.toolResult ?? lastWords?.text ?? null
    const report = presentText(rawReport, limits.reportChars, true)
    const shown = snapshot ? withoutHandback(snapshot, lastWords, rawReport, report) : null
    // An agent that ended before any row of its own still belongs to this run.
    const steps = shown && ended ? { ...shown, runId: shown.runId ?? runId } : shown
    const value: CodevalancheAgentSubagentTranscript = {
      format: CODEVALANCHE_AGENT_SUBAGENT_TRANSCRIPT_FORMAT,
      ...summarize(child),
      prompt: presentText(child.prompt, limits.promptChars, true),
      report,
      progress: child.status === "working" ? presentText(child.progress, limits.progressChars) : null,
      steps,
    }
    child.cache = { key, value }
    return value
  }

  return {
    acceptRunState(state) {
      if (terminal || !hasCodevalancheAgentRunStatusCapability(state.status, "terminal")) return false
      terminal = state
      const changed = settleRun(state)
      if (changed) version += 1
      return changed
    },
    accept(event) {
      if (!event || typeof event.seq !== "number" || !Number.isFinite(event.seq)) return false
      if (runId === null && typeof event.runId === "string") runId = event.runId
      else if (event.runId !== runId) return false
      if (event.seq <= lastSeq) return false
      lastSeq = event.seq
      let changed = false
      for (const signal of native.read(event)) changed = acceptNative(event, signal) || changed
      if (event.kind === "run.started" && !workspaceRoot) {
        // The project root, so an agent's paths read relative as the turn's do.
        const workspace = isRecord(event.payload) && isRecord(event.payload.workspace) ? event.payload.workspace : null
        const rootRef = readString(workspace?.rootRef)
        if (rootRef.startsWith("local:")) workspaceRoot = rootRef.slice("local:".length)
      } else if (event.kind === "evidence.added") {
        const payload = isRecord(event.payload) ? event.payload : null
        const content = payload?.kind === "stream_json" && typeof payload.content === "string" ? payload.content : ""
        if (content && !isCodevalancheAgentZCodeEvidenceLine(content)) {
          changed = isCodevalancheCodexSubagentThreadEventLine(content) ? acceptCodexThreadLine(event, content)
            : SEMANTIC_CODEX_PREFIX.test(content.slice(0, 160)) ? acceptCodexLine(event, content)
              : acceptClaudeLine(event, content)
        }
      }
      if (changed && terminal) settleRun(terminal)
      if (changed) version += 1
      return changed
    },
    get(childId) {
      const child = children.get(childId)
      return child ? present(child) : null
    },
    summaries() {
      if (summariesCache?.version === version) return summariesCache.value
      const value = [...children.values()].map(summarize)
      summariesCache = { version, value }
      return value
    },
    // Only the adapter's own forwarded child turn establishes control. A
    // spawn request or an old summary alone cannot identify a live turn.
    canControl(childId) {
      const child = children.get(childId)
      return !terminal && child?.source === "codex" && child.status === "working" && child.hasLiveTurn === true
    },
    has(childId) {
      return children.has(childId)
    },
    get runId() {
      return runId
    },
    get version() {
      return version
    },
  }
}

function noteCodexWords(words: CodexWords, item: Record<string, unknown> | undefined, turnId: string) {
  const itemId = readString(item?.id)
  if (readString(item?.type).replace(/[_\s-]/gu, "").toLowerCase() !== "agentmessage" || !itemId) return
  const id = `message:${itemId}`
  if (words.pastTurns.has(turnId)) words.past.add(id)
  else if (!words.said.has(id)) words.said.set(id, turnId)
}

/** A later task began; `idle` when the agent had ended the one before. */
function beginCodexTask(words: CodexWords, task: number, idle: boolean) {
  if (words.task === task) return
  words.task = task
  for (const turnId of words.endedTurns) words.pastTurns.add(turnId)
  words.endedTurns.clear()
  for (const [id, turnId] of words.said) {
    if (idle && turnId) words.pastTurns.add(turnId)
    if (!idle && !words.pastTurns.has(turnId)) continue
    words.past.add(id)
    words.said.delete(id)
  }
}

/**
 * The agent's own steps and words without its handback: the `SubagentHandback`
 * call is how the report travelled, not a step, and the report is not repeated
 * as words. Words that sat before a removed step move before the next step
 * kept, or to the end -- never to the top.
 */
function withoutHandback(
  snapshot: CodevalancheAgentRunStepsSnapshot,
  lastWords: CodevalancheAgentRunStepsSnapshot["narration"][number] | null,
  rawReport: string | null,
  report: string | null,
): CodevalancheAgentRunStepsSnapshot {
  const nextKept = new Map<string, string | null>()
  let following: string | null = null
  for (let index = snapshot.steps.length - 1; index >= 0; index -= 1) {
    const step = snapshot.steps[index]!
    if ((step.toolName ?? "").toLowerCase() === HANDBACK_TOOL_NAME) nextKept.set(step.id, following)
    else following = step.id
  }
  return {
    ...snapshot,
    steps: snapshot.steps.filter((step) => !nextKept.has(step.id)),
    narration: snapshot.narration
      .filter((item) => item !== lastWords || rawReport !== lastWords.text)
      .filter((item) => !report || item.kind !== "message" || item.text.trim() !== report.trim())
      .map((item) => item.beforeStepId !== null && nextKept.has(item.beforeStepId) ? { ...item, beforeStepId: nextKept.get(item.beforeStepId)! } : item),
  }
}

/** One agent's transcript from a whole run's events (the steps route, `?subagent=`). */
export function foldCodevalancheAgentSubagentTranscript(
  events: readonly CodevalancheAgentEvent[],
  childId: string,
  input: { workspaceRoot?: string | null; state?: ParentState } = {},
): CodevalancheAgentSubagentTranscript | null {
  const fold = createCodevalancheAgentSubagentTranscriptFold({ ...input, steps: { only: childId } })
  for (const event of [...events].sort((left, right) => left.seq - right.seq)) fold.accept(event)
  if (input.state) fold.acceptRunState(input.state)
  return fold.get(childId)
}

/** Every agent's name, state, time and size, without their steps (the steps route, `?subagents=summary`). */
export function foldCodevalancheAgentSubagentSummaries(
  events: readonly CodevalancheAgentEvent[],
  state?: ParentState,
): readonly CodevalancheAgentSubagentSummary[] {
  const fold = createCodevalancheAgentSubagentTranscriptFold({ steps: "none" })
  for (const event of [...events].sort((left, right) => left.seq - right.seq)) fold.accept(event)
  if (state) fold.acceptRunState(state)
  return fold.summaries()
}

// ── the wire ─────────────────────────────────────────────────────────────

const STATUSES: ReadonlySet<string> = new Set<CodevalancheAgentSubagentStatus>(["working", "finished", "failed", "stopped"])
const SOURCES: ReadonlySet<string> = new Set<CodevalancheAgentSubagentSource>(["claude_cli", "codex", "zcode", "gemini_cli"])

export function parseCodevalancheAgentSubagentSummary(value: unknown): CodevalancheAgentSubagentSummary | null {
  const limits = CODEVALANCHE_AGENT_SUBAGENT_TRANSCRIPT_LIMITS
  if (!isRecord(value)) return null
  const childId = readString(value.childId)
  const status = readString(value.status)
  if (!childId || childId.length > SUBAGENT_ID_UTF16 || !STATUSES.has(status)) return null
  return {
    childId,
    parentChildId: readString(value.parentChildId) || null,
    source: typeof value.source === "string" && SOURCES.has(value.source) ? value.source as CodevalancheAgentSubagentSource : "claude_cli",
    label: typeof value.label === "string" ? value.label.slice(0, limits.labelChars) : "",
    role: typeof value.role === "string" && value.role ? value.role.slice(0, limits.labelChars) : null,
    status: status as CodevalancheAgentSubagentStatus,
    startedAt: typeof value.startedAt === "string" ? value.startedAt : null,
    endedAt: typeof value.endedAt === "string" ? value.endedAt : null,
    durationMs: readCount(value.durationMs),
    tokens: readCount(value.tokens),
    tokensEstimated: value.tokensEstimated === true,
    toolUses: readCount(value.toolUses),
    model: typeof value.model === "string" && value.model ? value.model.slice(0, limits.modelChars) : null,
  }
}

export function parseCodevalancheAgentSubagentTranscript(value: unknown): CodevalancheAgentSubagentTranscript | null {
  const limits = CODEVALANCHE_AGENT_SUBAGENT_TRANSCRIPT_LIMITS
  if (!isRecord(value) || value.format !== CODEVALANCHE_AGENT_SUBAGENT_TRANSCRIPT_FORMAT) return null
  const summary = parseCodevalancheAgentSubagentSummary(value)
  if (!summary) return null
  const wireText = (text: unknown, limit: number) => typeof text === "string" && text ? text.slice(0, limit + 64) : null
  return {
    format: CODEVALANCHE_AGENT_SUBAGENT_TRANSCRIPT_FORMAT,
    ...summary,
    prompt: wireText(value.prompt, limits.promptChars),
    report: wireText(value.report, limits.reportChars),
    progress: wireText(value.progress, limits.progressChars),
    steps: value.steps === null || value.steps === undefined ? null : parseCodevalancheAgentRunStepsSnapshot(value.steps),
  }
}

// ── text ─────────────────────────────────────────────────────────────────

/** The `<usage>` block a Claude Code agent's result ends with. */
function readUsageBlock(text: string): { tokens: number | null; durationMs: number | null; toolUses: number | null } {
  const block = /<usage>([\s\S]*?)<\/usage>/u.exec(text)?.[1] ?? ""
  const read = (name: string) => {
    const match = new RegExp(`\\b${name}:\\s*(\\d+)`, "u").exec(block)
    return match ? Number(match[1]) : null
  }
  return { tokens: read("total_tokens"), durationMs: read("duration_ms"), toolUses: read("tool_uses") }
}

/** The result without the lines that address the parent model rather than the person. */
function stripReceiptLines(text: string): string {
  return text
    .replace(/<usage>[\s\S]*?<\/usage>/gu, "")
    .split(/\r?\n/u)
    .filter((line) => !/^\s*agentId:\s*\S+/u.test(line))
    .join("\n")
    .trim()
}

function presentText(text: string | null, limit: number, multiline = false): string | null {
  if (!text) return null
  const clean = (multiline ? text.replace(/\r\n?/gu, "\n") : text.replace(/\s+/gu, " "))
    // eslint-disable-next-line no-control-regex -- control characters are what is removed
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/gu, "")
    .trim()
  if (!clean) return null
  const redacted = redactCodevalancheAgentRunStepText(clean)
  return redacted.length > limit ? `${redacted.slice(0, limit - 1).trimEnd()}…` : redacted
}

function readToolResultText(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content.map((block) => isRecord(block) && typeof block.text === "string" ? block.text : "").filter(Boolean).join("\n")
}

/** The size of one request: everything it read and wrote, as Claude Code totals an agent. */
function sumTokens(usage: Record<string, unknown>): number | null {
  const parts = ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens"].map((key) => readCount(usage[key]))
  return parts.some((part) => part !== null) ? parts.reduce<number>((total, part) => total + (part ?? 0), 0) : null
}

function firstLine(text: string | null): string {
  return (text ?? "").split(/\r?\n/u).map((line) => line.trim()).find(Boolean) ?? ""
}

/** A model id as a harness names one; Claude Code's `<synthetic>` (no request was made) is none. */
function readModelId(value: unknown): string | null {
  const model = readString(value)
  return model && model !== "<synthetic>" && model.length <= 120 ? model : null
}

function readCount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : null
}

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

function readTimestampMs(value: unknown): number | null {
  if (typeof value !== "string" || !value) return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseJsonRecord(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}
