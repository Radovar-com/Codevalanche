import type { CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"
import {
  CHILD_ACTIVITY_RESULT_PREVIEW_MAX,
  CODEVALANCHE_AGENT_CHILD_ACTIVITY_FORMAT,
  type CodevalancheAgentChildActivity,
} from "./codevalancheAgentChildActivityEnvelope.ts"
import { redactCodevalancheAgentStudioProjectionText } from "./codevalancheAgentStudioProjectionRedaction.ts"

/**
 * EVERY HARNESS'S SUBAGENTS, READ INTO ONE SHAPE (owner, 11 Oct 2026: "the
 * subagent UI must work for every harness that has subagents").
 *
 * Claude Code (with every vendor gateway and local engine it runs: the same
 * provider, the same stream) and Codex (the same, through its own gateways)
 * keep their own readers in `codevalancheAgentSubagentTranscripts.ts`. The
 * other harnesses Codevalanche executes report their agents in their own
 * words; this module reads those words into a small provider-agnostic signal
 * (`agent` / `step` / `step_result` / `ended`) that the transcript fold and the
 * strip apply the same way. It reads ONLY what the run's journal already
 * keeps, and it never invents: a name, a status, a time or a size the harness
 * did not report stays empty.
 *
 *   - ZCode 0.16.9 (the line `zcodeCliExternalAgentProvider.ts` accepts): its
 *     `session/event` wire is journaled as `{"harnessId":"zcode",...}` evidence.
 *     Its Agent tool is a `tool.updated` of the parent session (scheduled with
 *     `description` / `subagent_type` / `prompt`, `result` with `success`, its
 *     content and its `duration`, or `error`); when the model streamed that
 *     input, ZCode omits it there and sends it whole as `model.streaming`
 *     `kind: "tool_call"`, which the adapter journals for the Agent tool only.
 *     The agent's own tool calls are mirrored into the parent session as
 *     `tool.updated` with `source: "subagent"`, `parentToolCallId` (the Agent
 *     call), `childToolCallId`, `agentType`, `background`. Its words and its
 *     token count are not on that wire, so they stay empty.
 *   - Gemini CLI (`--output-format stream-json`, journaled as the run's stdout):
 *     an agent is a `tool_use` of `invoke_agent` (`agent_name`, `prompt`) and
 *     its `tool_result` (`status`, `output` when it is text). Nothing the agent
 *     did inside is on that stream, so it has no steps: its name, its task, its
 *     state, its time from the two timestamps, and its result when it is text.
 *
 * A signal is never a root event: nothing that reads the parent turn (its
 * answer, its steps, its usage, its end) reads this module, and the adapters
 * that produce the lines settle their turn only on the harness's own turn end.
 */

export type CodevalancheAgentNativeSubagentSource = "zcode" | "gemini_cli"

export type CodevalancheAgentNativeSubagentSignal =
  | {
    type: "agent"
    source: CodevalancheAgentNativeSubagentSource
    childId: string
    label: string | null
    role: string | null
    prompt: string | null
    atMs: number | null
  }
  | { type: "step"; source: CodevalancheAgentNativeSubagentSource; childId: string; stepId: string; toolName: string; input: unknown; atMs: number | null }
  | { type: "step_result"; source: CodevalancheAgentNativeSubagentSource; childId: string; stepId: string; output: string | null; failed: boolean; atMs: number | null }
  | {
    type: "ended"
    source: CodevalancheAgentNativeSubagentSource
    childId: string
    status: "finished" | "failed" | "stopped"
    report: string | null
    /** The harness's own duration; null when it reported none (then measured from its start to its end). */
    durationMs: number | null
    atMs: number | null
  }

const CODEVALANCHE_AGENT_NATIVE_SUBAGENT_LIMITS = Object.freeze({
  /** A task, a result or a step's output, before the fold's own presentation bound. */
  textChars: 32_000,
  /** One stream-json line the reader will wait for; a longer one is skipped, never guessed. */
  lineChars: 2 * 1024 * 1024,
  /** Agent calls one run remembers. */
  agents: 256,
})

const ZCODE_LINE_PREFIX = "{\"harnessId\":\"zcode\""
const ZCODE_AGENT_TOOL = "agent"
const GEMINI_AGENT_TOOL = "invoke_agent"
const NONE: readonly CodevalancheAgentNativeSubagentSignal[] = Object.freeze([])

/** A journal line the ZCode adapter wrote (its `session/event` wire). */
export function isCodevalancheAgentZCodeEvidenceLine(content: string): boolean {
  return content.startsWith(ZCODE_LINE_PREFIX)
}

/** ZCode's whole Agent tool call on `model.streaming` (`kind: "tool_call"`): the only streaming event the adapter journals. */
function isCodevalancheZCodeAgentToolCall(payload: unknown): boolean {
  return isRecord(payload) && payload.kind === "tool_call" && readString(payload.toolName).toLowerCase() === ZCODE_AGENT_TOOL
}

export type CodevalancheAgentNativeSubagentReader = {
  /** One event of the parent run, in journal order; the signals it carries (none for almost every event). */
  read(event: CodevalancheAgentEvent): readonly CodevalancheAgentNativeSubagentSignal[]
}

export type CodevalancheAgentNativeSubagentReaderOptions = {
  /**
   * The run's harness, when the caller already holds it (the run state's
   * `engine.modelChoice`). The reader then opens no `run.started` payload, and
   * a run of another harness has none of its payloads opened at all: the light
   * Studio core (status, attention) never walks a Claude Code or Codex journal.
   */
  readonly harnessId?: string | null
}

const NATIVE_SUBAGENT_HARNESSES: ReadonlySet<string> = new Set(["zcode", "gemini-cli"])

export function createCodevalancheAgentNativeSubagentReader(options: CodevalancheAgentNativeSubagentReaderOptions = {}): CodevalancheAgentNativeSubagentReader {
  const limits = CODEVALANCHE_AGENT_NATIVE_SUBAGENT_LIMITS
  const harnessGiven = options.harnessId !== undefined
  let harnessId: string | null = options.harnessId?.trim() || null
  /** The run's agent calls, by the id the harness gave the call; true when it was launched in the background. */
  const agents = new Map<string, boolean>()
  let pendingLine = ""
  let skippingLine = false

  function remember(callId: string, background: boolean) {
    agents.set(callId, background || agents.get(callId) === true)
    if (agents.size > limits.agents) agents.delete(agents.keys().next().value!)
  }

  // ── ZCode ──────────────────────────────────────────────────────────────

  function readZCode(event: CodevalancheAgentEvent, content: string): readonly CodevalancheAgentNativeSubagentSignal[] {
    if (!content.includes("\"tool.updated\"") && !content.includes("\"tool_call\"")) return NONE
    const line = parseJsonRecord(content)
    const payload = isRecord(line?.payload) ? line.payload : null
    if (!line || !payload) return NONE
    const atMs = readCount(line.timestamp) ?? readTimestampMs(event.ts)
    if (line.type === "model.streaming") {
      if (!isCodevalancheZCodeAgentToolCall(payload)) return NONE
      const callId = readString(payload.toolCallId)
      if (!callId) return NONE
      return [zcodeAgent(callId, payload, isRecord(payload.input) ? payload.input : {}, atMs)]
    }
    if (line.type !== "tool.updated") return NONE
    const kind = readString(payload.kind)
    const callId = readString(payload.toolCallId)
    if (payload.source === "subagent") return readZCodeMirrored(payload, kind, callId, atMs)
    if (!callId) return NONE
    if (kind === "scheduled") {
      const isAgent = readString(payload.toolName).toLowerCase() === ZCODE_AGENT_TOOL
        || Boolean(readString(payload.agentId) || readString(payload.childSessionId))
      return isAgent ? [zcodeAgent(callId, payload, isRecord(payload.input) ? payload.input : {}, atMs)] : NONE
    }
    if (!agents.has(callId)) return NONE
    if (kind === "result") {
      // A background launch answers at once; its end is not on this wire.
      if (agents.get(callId) || payload.background === true) return NONE
      const result = isRecord(payload.result) ? payload.result : null
      return [{
        type: "ended", source: "zcode", childId: callId,
        status: result?.success === false ? "failed" : "finished",
        report: readResultText(result), durationMs: readCount(payload.duration), atMs,
      }]
    }
    if (kind === "error") {
      const error = isRecord(payload.error) ? payload.error : null
      const cancelled = /cancel/iu.test(readString(error?.type)) || readString(error?.code) === "TOOL_CANCELLED"
      return [{
        type: "ended", source: "zcode", childId: callId, status: cancelled ? "stopped" : "failed",
        report: boundText(readString(error?.message)), durationMs: null, atMs,
      }]
    }
    return NONE
  }

  function zcodeAgent(callId: string, payload: Record<string, unknown>, input: Record<string, unknown>, atMs: number | null): CodevalancheAgentNativeSubagentSignal {
    remember(callId, input.run_in_background === true || payload.background === true)
    const role = readString(input.subagent_type) || readString(payload.agentType)
    return {
      type: "agent", source: "zcode", childId: callId,
      label: readString(input.description) || readString(payload.description) || role || readString(payload.toolName) || null,
      role: role || null,
      prompt: boundText(typeof input.prompt === "string" ? input.prompt.trim() : ""),
      atMs,
    }
  }

  /** One of the agent's own tool calls, as ZCode mirrors it into the parent session. */
  function readZCodeMirrored(payload: Record<string, unknown>, kind: string, callId: string, atMs: number | null): readonly CodevalancheAgentNativeSubagentSignal[] {
    const childId = readString(payload.parentToolCallId)
    const stepId = readString(payload.childToolCallId) || callId
    if (!childId || !stepId) return NONE
    const signals: CodevalancheAgentNativeSubagentSignal[] = []
    const role = readString(payload.agentType)
    if (role || readString(payload.description)) {
      signals.push({ type: "agent", source: "zcode", childId, label: readString(payload.description) || role || null, role: role || null, prompt: null, atMs })
    }
    if (kind === "scheduled") {
      signals.push({ type: "step", source: "zcode", childId, stepId, toolName: readString(payload.toolName) || "tool", input: payload.input ?? {}, atMs })
    } else if (kind === "result") {
      const result = isRecord(payload.result) ? payload.result : null
      signals.push({ type: "step_result", source: "zcode", childId, stepId, output: readResultText(result), failed: result?.success === false, atMs })
    } else if (kind === "error") {
      const error = isRecord(payload.error) ? payload.error : null
      signals.push({ type: "step_result", source: "zcode", childId, stepId, output: boundText(readString(error?.message)), failed: true, atMs })
    }
    return signals
  }

  // ── Gemini CLI ─────────────────────────────────────────────────────────

  function readGeminiChunk(event: CodevalancheAgentEvent, chunk: string): readonly CodevalancheAgentNativeSubagentSignal[] {
    let text = chunk
    if (skippingLine) {
      const end = text.indexOf("\n")
      if (end < 0) return NONE
      text = text.slice(end + 1)
      skippingLine = false
    }
    const lines = (pendingLine + text).split("\n")
    pendingLine = lines.pop() ?? ""
    if (pendingLine.length > limits.lineChars) {
      pendingLine = ""
      skippingLine = true
    }
    let signals: CodevalancheAgentNativeSubagentSignal[] | null = null
    for (const line of lines) {
      const signal = readGeminiLine(event, line.trim())
      if (signal) (signals ??= []).push(signal)
    }
    return signals ?? NONE
  }

  function readGeminiLine(event: CodevalancheAgentEvent, line: string): CodevalancheAgentNativeSubagentSignal | null {
    const call = line.includes(`"${GEMINI_AGENT_TOOL}"`)
    const result = agents.size > 0 && line.includes("\"tool_result\"")
    if ((!call && !result) || line.length > limits.lineChars) return null
    const frame = parseJsonRecord(line)
    if (!frame) return null
    const atMs = readTimestampMs(frame.timestamp) ?? readTimestampMs(event.ts)
    const callId = readString(frame.tool_id)
    if (!callId) return null
    if (frame.type === "tool_use" && frame.tool_name === GEMINI_AGENT_TOOL) {
      const parameters = isRecord(frame.parameters) ? frame.parameters : {}
      remember(callId, false)
      return {
        type: "agent", source: "gemini_cli", childId: callId,
        label: readString(parameters.agent_name) || null, role: null,
        prompt: boundText(typeof parameters.prompt === "string" ? parameters.prompt.trim() : ""), atMs,
      }
    }
    if (frame.type !== "tool_result" || !agents.has(callId)) return null
    const error = isRecord(frame.error) ? frame.error : null
    return {
      type: "ended", source: "gemini_cli", childId: callId,
      status: frame.status === "error" ? "failed" : "finished",
      report: boundText(typeof frame.output === "string" ? frame.output.trim() : readString(error?.message)),
      durationMs: null, atMs,
    }
  }

  return {
    read(event) {
      if (!event) return NONE
      if (event.kind === "run.started") {
        if (harnessGiven) return NONE
        const engine = isRecord(event.payload) && isRecord(event.payload.engine) ? event.payload.engine : null
        const choice = isRecord(engine?.modelChoice) ? engine.modelChoice : null
        harnessId = readString(choice?.harnessId) || null
        return NONE
      }
      if (event.kind !== "evidence.added" && event.kind !== "tool.stdout") return NONE
      // A known harness that reports no agents in its own words has nothing here to open.
      if (harnessId && !NATIVE_SUBAGENT_HARNESSES.has(harnessId)) return NONE
      const payload = isRecord(event.payload) ? event.payload : null
      if (event.kind === "evidence.added") {
        const content = payload?.kind === "stream_json" && typeof payload.content === "string" ? payload.content : ""
        return isCodevalancheAgentZCodeEvidenceLine(content) ? readZCode(event, content) : NONE
      }
      if (event.kind === "tool.stdout" && harnessId === "gemini-cli" && typeof payload?.chunk === "string") {
        return readGeminiChunk(event, payload.chunk)
      }
      return NONE
    },
  }
}

// ── the strip ────────────────────────────────────────────────────────────

/**
 * The run's agents of these harnesses as the strip reads an agent: name,
 * type, state, start and last change, result. One still working when the run
 * ended reads "stopped": the adapter stops the harness's process with the turn
 * (ZCode's app-server is disposed, Gemini CLI is one process per turn), so
 * none outlives it.
 */
export function createCodevalancheAgentNativeSubagentActivityState(options: CodevalancheAgentNativeSubagentReaderOptions = {}) {
  type Child = { activity: Omit<CodevalancheAgentChildActivity, "format" | "startedAt" | "updatedAt" | "resultPreview">; startedAtMs: number | null; updatedAtMs: number | null; result: string | null }
  const reader = createCodevalancheAgentNativeSubagentReader(options)
  const children = new Map<string, Child>()
  return {
    accept(event: CodevalancheAgentEvent) {
    for (const signal of reader.read(event)) {
      let child = children.get(signal.childId)
      if (!child) {
        child = {
          activity: { source: signal.source, childId: signal.childId.slice(0, 200), parentChildId: null, label: "", role: null, status: "working" },
          startedAtMs: signal.atMs, updatedAtMs: signal.atMs, result: null,
        }
        children.set(signal.childId, child)
      }
      child.updatedAtMs = signal.atMs ?? child.updatedAtMs
      if (signal.type === "agent") {
        child.activity = { ...child.activity, label: child.activity.label || bound(signal.label, 160), role: child.activity.role ?? (bound(signal.role, 80) || null) }
      } else if (signal.type === "ended" && child.activity.status === "working") {
        child.activity = { ...child.activity, status: signal.status }
        child.result = signal.report
      }
    }
    },
    snapshot(ended: boolean, finishedAt: string | null): CodevalancheAgentChildActivity[] {
  const endedAtMs = readTimestampMs(finishedAt)

  return [...children.values()].map((child) => {
    const status = child.activity.status === "working" && ended ? "stopped" : child.activity.status
    const updatedAtMs = status !== child.activity.status ? endedAtMs : child.updatedAtMs
    const label = child.activity.label || child.activity.role || child.activity.childId
    const result = bound(child.result, CHILD_ACTIVITY_RESULT_PREVIEW_MAX, true)
    return {
      format: CODEVALANCHE_AGENT_CHILD_ACTIVITY_FORMAT,
      ...child.activity,
      status,
      label: redactCodevalancheAgentStudioProjectionText(label),
      role: child.activity.role ? redactCodevalancheAgentStudioProjectionText(child.activity.role) : null,
      ...(child.startedAtMs !== null ? { startedAt: new Date(child.startedAtMs).toISOString() } : {}),
      ...(updatedAtMs !== null ? { updatedAt: new Date(updatedAtMs).toISOString() } : {}),
      ...(result ? { resultPreview: redactCodevalancheAgentStudioProjectionText(result) } : {}),
    }
  })
    },
  }
}

// ── text ─────────────────────────────────────────────────────────────────

/** A tool result's text, as ZCode reports it: a string, or text blocks. */
function readResultText(result: Record<string, unknown> | null): string | null {
  if (!result) return null
  const content = result.content ?? result.output
  if (typeof content === "string") return boundText(content.trim())
  if (!Array.isArray(content)) return null
  return boundText(content.map((block) => isRecord(block) && typeof block.text === "string" ? block.text : typeof block === "string" ? block : "").filter(Boolean).join("\n").trim())
}

function boundText(text: string): string | null {
  if (!text) return null
  const limit = CODEVALANCHE_AGENT_NATIVE_SUBAGENT_LIMITS.textChars
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

/** One line (a name), or -- `multiline` -- the text as written (a result). */
function bound(text: string | null, limit: number, multiline = false): string {
  const clean = (multiline ? text ?? "" : (text ?? "").replace(/\s+/gu, " ")).trim()
  return clean.length > limit ? `${clean.slice(0, limit - 1).trimEnd()}…` : clean
}

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

function readCount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : null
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
