/**
 * THE OTHER HARNESSES' TOOL CALLS, IN CLAUDE CODE'S WORDS (owner, 11 Oct 2026:
 * the Steps group, its human descriptions and its summary line, for every
 * harness Codevalanche runs).
 *
 * The steps fold (`codevalancheAgentRunSteps.ts`) reads Claude Code's
 * stream-json `tool_use` / `tool_result` and Codex's items. The other
 * harnesses report their tool calls on their own wire; this module reads each
 * into ONE normalized frame -- a call under Claude Code's tool name and input
 * shape, then its result -- which the fold opens and settles with the same
 * describer Claude Code's calls use. One row shape, one summary line, no third
 * system. It reads only what the run's journal already keeps and never
 * invents: a name, an argument or an output the harness did not report stays
 * empty.
 *
 *   - Gemini CLI 0.63.0 (`--output-format stream-json`, the run's stdout):
 *     `tool_use {tool_name, tool_id, parameters}` and `tool_result {tool_id,
 *     status: success | error, output?, error?}`. Its built-in tools and their
 *     parameters are the CLI's own (`run_shell_command {command, description,
 *     dir_path, is_background}`, `read_file {file_path}`, `replace`,
 *     `write_file`, `glob` / `grep_search {pattern, dir_path}`,
 *     `list_directory {dir_path}`, `web_fetch {prompt}`, `google_web_search
 *     {query}`, `invoke_agent {agent_name, prompt}`); the shell call's own
 *     `description` is the row's description, as Claude Code's Bash is.
 *   - ZCode 0.16.9 (`session/event`, journaled as `{"harnessId":"zcode",...}`
 *     evidence): `tool.updated` `scheduled {toolName, input | inputOmitted}`,
 *     `started`, `result {result: {success, content}}`, `error`. Its tool
 *     names are Claude Code's (Bash, Read, Edit, Grep, Agent...). Input the
 *     model streamed is omitted there and sent whole as `model.streaming`
 *     `kind: "tool_call"`. An agent's own calls mirrored into the parent
 *     (`source: "subagent"`) belong to the agent, never to the parent's list.
 *   - DeepSeek harness (ACP `session/update`, journaled by its adapter in the
 *     harness semantic envelope, as Codex's items are): `tool_call {toolCallId,
 *     title, kind, status, rawInput, locations}` and `tool_call_update`. ACP
 *     names a `kind`, not a tool; the harness's own `title` is the row's
 *     description.
 */

export type CodevalancheHarnessToolCallFrame =
  | { readonly phase: "progress"; readonly id: string; readonly output: string }
  | {
    readonly phase: "call"
    /** Namespaced by harness, so two harnesses' ids never meet. */
    readonly id: string
    /** Claude Code's tool name for what the call does, else the harness's own name. */
    readonly name: string
    readonly input: Readonly<Record<string, unknown>>
    /** The harness's own words for the call, when it gave any. */
    readonly description: string | null
    readonly atMs: number | null
  }
  | {
    readonly phase: "result"
    readonly id: string
    readonly status: "done" | "failed" | "stopped"
    readonly output: string | null
    readonly atMs: number | null
  }

const CODEVALANCHE_HARNESS_TOOL_CALL_LIMITS = Object.freeze({
  /** One stream-json line the reader will wait for; a longer one is skipped, never guessed. */
  lineChars: 2 * 1024 * 1024,
})

const NONE: readonly CodevalancheHarnessToolCallFrame[] = Object.freeze([])
const ZCODE_LINE_PREFIX = "{\"harnessId\":\"zcode\""
export const CODEVALANCHE_DEEPSEEK_HARNESS_ID = "deepseek-harness"
/** The ACP notification the DeepSeek adapter journals for a tool call, as the semantic envelope's `eventType`. */
export const CODEVALANCHE_ACP_SESSION_UPDATE_EVENT_TYPE = "session/update"

export type CodevalancheHarnessToolCallReader = {
  /** A chunk of Gemini CLI's stream-json stdout (lines may split across chunks). */
  readGeminiStdout(chunk: string, eventAtMs: number | null): readonly CodevalancheHarnessToolCallFrame[]
  /** One journaled ZCode `session/event` line. */
  readZCodeEvidence(content: string, eventAtMs: number | null): readonly CodevalancheHarnessToolCallFrame[]
  /** The `raw` of one DeepSeek harness semantic envelope (`{ type: "session/update", sessionId, update }`). */
  readAcpUpdate(raw: Record<string, unknown>, eventAtMs: number | null): readonly CodevalancheHarnessToolCallFrame[]
}

export function isCodevalancheZCodeEvidenceLine(content: string): boolean {
  return content.startsWith(ZCODE_LINE_PREFIX)
}

export function createCodevalancheHarnessToolCallReader(): CodevalancheHarnessToolCallReader {
  const limits = CODEVALANCHE_HARNESS_TOOL_CALL_LIMITS
  let pendingLine = ""
  let skippingLine = false

  function readGeminiLine(line: string, eventAtMs: number | null): CodevalancheHarnessToolCallFrame | null {
    if (!line.includes("\"tool_use\"") && !line.includes("\"tool_result\"")) return null
    const frame = parseJsonRecord(line)
    const toolId = readString(frame?.tool_id)
    if (!frame || !toolId) return null
    const atMs = readTimestampMs(frame.timestamp) ?? eventAtMs
    const id = `gemini:${toolId}`
    if (frame.type === "tool_use") {
      const name = readString(frame.tool_name)
      if (!name) return null
      return { phase: "call", id, ...readGeminiTool(name, isRecord(frame.parameters) ? frame.parameters : {}), atMs }
    }
    if (frame.type !== "tool_result") return null
    const error = isRecord(frame.error) ? frame.error : null
    const output = typeof frame.output === "string" ? frame.output : readString(error?.message)
    return { phase: "result", id, status: frame.status === "error" ? "failed" : "done", output: output || null, atMs }
  }

  function readZCode(content: string, eventAtMs: number | null): readonly CodevalancheHarnessToolCallFrame[] {
    if (!content.includes("\"tool.updated\"") && !content.includes("\"tool_call\"")) return NONE
    const line = parseJsonRecord(content)
    const payload = isRecord(line?.payload) ? line.payload : null
    if (!line || !payload || payload.source === "subagent") return NONE
    const callId = readString(payload.toolCallId)
    if (!callId) return NONE
    const id = `zcode:${callId}`
    const atMs = readCount(line.timestamp) ?? eventAtMs
    const kind = readString(payload.kind)
    if (line.type === "model.streaming") {
      return kind === "tool_call" && readString(payload.toolName)
        ? [{ phase: "call", id, name: readString(payload.toolName), input: isRecord(payload.input) ? payload.input : {}, description: null, atMs }]
        : NONE
    }
    if (line.type !== "tool.updated") return NONE
    if (kind === "scheduled") {
      const name = readString(payload.toolName)
      return name ? [{ phase: "call", id, name, input: isRecord(payload.input) ? payload.input : {}, description: null, atMs }] : NONE
    }
    if (kind === "result") {
      const result = isRecord(payload.result) ? payload.result : null
      return [{ phase: "result", id, status: result?.success === false ? "failed" : "done", output: readResultText(result), atMs }]
    }
    if (kind === "error") {
      const error = isRecord(payload.error) ? payload.error : null
      const cancelled = /cancel/iu.test(readString(error?.type)) || readString(error?.code) === "TOOL_CANCELLED"
      return [{ phase: "result", id, status: cancelled ? "stopped" : "failed", output: readString(error?.message) || null, atMs }]
    }
    return NONE
  }

  function readAcp(raw: Record<string, unknown>, eventAtMs: number | null): readonly CodevalancheHarnessToolCallFrame[] {
    const update = isRecord(raw.update) ? raw.update : null
    const kind = readString(update?.sessionUpdate)
    const callId = readString(update?.toolCallId)
    if (!update || !callId || (kind !== "tool_call" && kind !== "tool_call_update")) return NONE
    const id = `acp:${callId}`
    const frames: CodevalancheHarnessToolCallFrame[] = []
    const title = readString(update.title)
    if (kind === "tool_call" || title || update.rawInput !== undefined) {
      frames.push({ phase: "call", id, ...readAcpTool(update), description: title || null, atMs: eventAtMs })
    }
    const status = readString(update.status)
    const output = readAcpContentText(update.content) || (typeof update.rawOutput === "string" ? update.rawOutput : "")
    if (status === "completed" || status === "failed") {
      frames.push({ phase: "result", id, status: status === "failed" ? "failed" : "done", output: output || null, atMs: eventAtMs })
    } else if (output) {
      frames.push({ phase: "progress", id, output })
    }
    return frames
  }

  return {
    readGeminiStdout(chunk, eventAtMs) {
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
      let frames: CodevalancheHarnessToolCallFrame[] | null = null
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed || trimmed.length > limits.lineChars) continue
        const frame = readGeminiLine(trimmed, eventAtMs)
        if (frame) (frames ??= []).push(frame)
      }
      return frames ?? NONE
    },
    readZCodeEvidence: readZCode,
    readAcpUpdate: readAcp,
  }
}

/** These native adapters journal full tool snapshots. Only shell calls belong in command progress. */
export function readNativeShellFrames(harness: string, raw: Record<string, unknown>, atMs: number | null): CodevalancheHarnessToolCallFrame[] {
  const frames: CodevalancheHarnessToolCallFrame[] = []
  const command = (id: string, input: unknown) => {
    if (isRecord(input) && readString(input.command)) frames.push({ phase: "call", id, name: "Bash", input, description: null, atMs })
  }
  const output = (id: string, text: unknown, status: unknown) => {
    const value = typeof text === "string" ? text : ""
    if (status === "completed" || status === "error" || status === "failed" || status === "cancelled") {
      frames.push({ phase: "result", id, status: status === "completed" ? "done" : status === "cancelled" ? "stopped" : "failed", output: value || null, atMs })
    } else if (value) frames.push({ phase: "progress", id, output: value })
  }
  if (harness === "pi" && readString(raw.toolCallId)) {
    const id = `pi:${raw.toolCallId}`
    if (raw.type === "tool_execution_start" && raw.toolName === "bash") command(id, raw.args)
    if (raw.type === "tool_execution_update" && isRecord(raw.partialResult)) output(id, readResultText(raw.partialResult), "running")
    if (raw.type === "tool_execution_end") output(id, isRecord(raw.result) ? readResultText(raw.result) : null, raw.isError === true ? "error" : "completed")
  } else if (harness === "opencode" && raw.type === "opencode.tool" && isRecord(raw.part)) {
    const { id: partId, tool, state } = raw.part
    if (tool === "bash" && readString(partId) && isRecord(state) && state.status !== "pending") {
      const id = `opencode:${partId}`
      command(id, state.input)
      output(id, state.output ?? state.error ?? (isRecord(state.metadata) ? state.metadata.output : null), state.status)
    }
  } else if (harness === "muse" && raw.kind === "toolCall" && raw.tool === "shell" && readString(raw.itemId)) {
    const id = `muse:${raw.itemId}`
    const args = typeof raw.args === "string" ? parseJsonRecord(raw.args) : raw.args
    if (isRecord(args)) command(id, { command: args.cmd ?? args.command })
    output(id, raw.output, raw.status)
  }
  return frames
}

// ── Gemini CLI's tools, by Claude Code's name ─────────────────────────────

function readGeminiTool(name: string, parameters: Record<string, unknown>): { name: string; input: Record<string, unknown>; description: string | null } {
  const filePath = readString(parameters.file_path)
  const dirPath = readString(parameters.dir_path)
  switch (name) {
    case "run_shell_command":
      return {
        name: "Bash",
        input: { command: parameters.command, run_in_background: parameters.is_background === true },
        description: readString(parameters.description) || null,
      }
    case "read_file":
      return { name: "Read", input: { file_path: filePath }, description: null }
    case "write_file":
      return { name: "Write", input: { file_path: filePath }, description: null }
    case "replace":
      return { name: "Edit", input: { file_path: filePath }, description: null }
    case "glob":
      return { name: "Glob", input: { pattern: parameters.pattern, path: dirPath }, description: null }
    case "grep_search":
      return { name: "Grep", input: { pattern: parameters.pattern, path: dirPath }, description: null }
    case "list_directory":
      return { name: "LS", input: { path: dirPath }, description: null }
    case "web_fetch": {
      // Gemini's fetch takes a prompt that names the pages; the first URL in it is what the call fetched.
      const prompt = readString(parameters.prompt)
      return { name: "WebFetch", input: { url: /\bhttps?:\/\/[^\s"'<>)]+/iu.exec(prompt)?.[0] ?? prompt.slice(0, 200) }, description: null }
    }
    case "google_web_search":
      return { name: "WebSearch", input: { query: parameters.query }, description: null }
    case "invoke_agent":
      return { name: "Agent", input: { description: parameters.agent_name }, description: null }
    case "read_many_files": {
      const include = Array.isArray(parameters.include) ? parameters.include.filter((entry): entry is string => typeof entry === "string") : []
      return { name, input: { pattern: include.join(", ") }, description: null }
    }
    default:
      // Any other tool (an MCP server's, a newer built-in): its own name and its own arguments.
      return { name, input: parameters, description: null }
  }
}

// ── ACP's tool kinds, by Claude Code's name ──────────────────────────────

function readAcpTool(update: Record<string, unknown>): { name: string; input: Record<string, unknown> } {
  const rawInput = isRecord(update.rawInput) ? update.rawInput : {}
  const location = Array.isArray(update.locations) ? update.locations.find(isRecord) : undefined
  const path = readString(location?.path) || readString(rawInput.path) || readString(rawInput.file_path)
  switch (readString(update.kind)) {
    case "execute":
      return { name: "Bash", input: { command: rawInput.command } }
    case "read":
      return { name: "Read", input: { file_path: path } }
    case "edit":
      return { name: "Edit", input: { file_path: path } }
    case "search":
      return { name: "Grep", input: { pattern: readString(rawInput.pattern) || readString(rawInput.query), path } }
    case "fetch":
      return { name: "WebFetch", input: { url: rawInput.url } }
    default:
      // delete / move / think / other: the harness's title says what it was.
      return { name: readString(update.kind) || "tool", input: { ...rawInput, ...(path ? { path } : {}) } }
  }
}

/** ACP tool content: `[{ type: "content", content: { type: "text", text } }, { type: "diff", ... }]`; text only. */
function readAcpContentText(content: unknown): string {
  if (!Array.isArray(content)) return ""
  return content.map((entry) => {
    const inner = isRecord(entry) && isRecord(entry.content) ? entry.content : null
    return inner?.type === "text" && typeof inner.text === "string" ? inner.text : ""
  }).filter(Boolean).join("\n")
}

/** A tool result's text, as ZCode reports it: a string, or text blocks. */
function readResultText(result: Record<string, unknown> | null): string | null {
  if (!result) return null
  const content = result.content ?? result.output
  if (typeof content === "string") return content || null
  if (!Array.isArray(content)) return null
  const text = content.map((block) => isRecord(block) && typeof block.text === "string" ? block.text : typeof block === "string" ? block : "").filter(Boolean).join("\n")
  return text || null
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
