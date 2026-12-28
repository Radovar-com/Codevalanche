import { createHash } from "node:crypto"
import { spawn } from "node:child_process"
import { closeSync, openSync, readFileSync } from "node:fs"
import { isatty } from "node:tty"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createConversation, type Conversation } from "./conversations.mts"
import { DEFAULT_BANK, prepareEngine, readBank, writeBank } from "./replay-bank.mts"

const ALLOWED_KEYS = new Set(`type subtype method params id itemId item_id threadId thread_id turnId turn_id session_id sessionId tool_use_id parent_tool_use_id message content role model modelId name input text delta result output is_error stop_reason stop_sequence usage input_tokens output_tokens cache_creation_input_tokens cache_read_input_tokens event content_block index partial_json tool_calls function arguments item command status exitCode exit_code aggregatedOutput stdout stderr error code retryable messageId format schema harnessId eventType raw done rate_limit_info rateLimits primary secondary usedPercent windowDurationMins resetsAt resets_at rateLimitType isUsingOverage utilization unifiedWindows five_hour seven_day duration_ms duration_api_ms num_turns total_cost_usd permission_denials tools assistantMessage chunk capabilityId providerId toolCallId payload kind v seq ts payloadV runId actor workspace permissionSnapshot engine source selectedModelId modelChoice connectionId driverId harnessConnectionId workspaceId conversationId rootRef createdAt startedAt reason stdoutLine checkpointId`.split(/\s+/u))
const NUMERIC_KEYS = new Set("seq v payloadV input_tokens output_tokens cache_creation_input_tokens cache_read_input_tokens index code exitCode exit_code usedPercent windowDurationMins resetsAt resets_at utilization duration_ms duration_api_ms num_turns total_cost_usd".split(" "))
const BOOLEAN_KEYS = new Set(["is_error", "done", "retryable", "isUsingOverage", "stdoutLine"])
const PRIVATE_VALUES = new Set(["input", "arguments", "partial_json", "output", "result", "stdout", "stderr", "chunk", "command"])
const IDS = /^(?:id|.*Id|.*_id)$/u
const SAFE_STRINGS = new Set(`assistant user system result stream_event rate_limit_event init success error text text_delta input_json_delta tool_use tool_result message_start message_delta message_stop content_block_start content_block_delta content_block_stop end_turn tool_use stop_sequence max_tokens commandExecution command_execution agentMessage agent_message userMessage fileChange mcpToolCall webSearch inProgress completed failed interrupted cancelled allowed allowed_warning rejected five_hour seven_day codex claude-code local local_user manual default unknown external-agent external_agent.run running requested codevalanche.assistant_delta.v1 codevalanche.harness_semantic_event.v1 codevalanche.agent_plan.v1 creator.harness_semantic_event.v1 run.started tool.requested tool.started tool.stdout tool.stderr evidence.added tool.resolved tool.failed tool.exited run.finished run.failed run.cancelled run.cancel.requested stream_json thread.started turn.started turn.completed turn.failed item.started item.updated item.completed`.split(/\s+/u))
const METHODS = new Set(`thread/started thread/tokenUsage/updated thread/status/changed turn/started turn/completed turn/failed item/started item/completed item/agentMessage/delta item/reasoning/textDelta item/reasoning/summaryTextDelta item/commandExecution/outputDelta item/fileChange/outputDelta item/tool/call item/commandExecution/requestApproval item/fileChange/requestApproval item/tool/requestUserInput item/permissions/requestApproval item/autoApprovalReview/completed account/rateLimits/updated error`.split(/\s+/u))
const TOOL_NAMES = new Set(["Read", "Write", "Edit", "Bash", "Glob", "Grep", "Task", "TodoWrite", "WebFetch", "WebSearch", "NotebookEdit"])
function alias(value: string): string { return `anon-${createHash("sha256").update(value).digest("hex").slice(0, 20)}` }
/** Retains protocol structure only. All prose, commands, paths and unknown keys are discarded. */
export function anonymizeRecording(frames: unknown[]): Record<string, unknown>[] {
  const clean = (value: unknown, key = ""): unknown => {
    if (PRIVATE_VALUES.has(key)) return "[anonymized]"
    if (Array.isArray(value)) return value.map(item => clean(item, key))
    if (value && typeof value === "object") {
      if (key === "content") {
        const block = value as Record<string, unknown>
        if (block.type === "text") return { type: "text", text: typeof block.text === "string" ? `[anonymized:${Buffer.byteLength(block.text)} bytes]` : "[anonymized]" }
        if (block.type === "tool_use") return { type: "tool_use", ...(typeof block.id === "string" ? { id: alias(block.id) } : {}), name: typeof block.name === "string" && TOOL_NAMES.has(block.name) ? block.name : "anonymized", input: "[anonymized]" }
        if (block.type !== "tool_result") return "[anonymized]"
      }
      if ((value as { type?: unknown }).type === "tool_result") {
        const record = value as Record<string, unknown>
        return { type: "tool_result", ...(typeof record.tool_use_id === "string" ? { tool_use_id: alias(record.tool_use_id) } : {}), content: "[anonymized]", ...(typeof record.is_error === "boolean" ? { is_error: record.is_error } : {}) }
      }
      const output: Record<string, unknown> = {}
      for (const [field, item] of Object.entries(value)) if (ALLOWED_KEYS.has(field)) output[field] = clean(item, field)
      return output
    }
    if (typeof value === "number") return NUMERIC_KEYS.has(key) && Number.isFinite(value) ? value : "[anonymized]"
    if (typeof value === "boolean") return BOOLEAN_KEYS.has(key) ? value : "[anonymized]"
    if (value === null) return null
    if (typeof value !== "string") return null
    if (IDS.test(key)) return alias(value)
    if (key === "method" || key === "eventType") return METHODS.has(value) || SAFE_STRINGS.has(value) ? value : "anonymized_event"
    if (["type", "subtype", "role", "status", "stop_reason", "format", "schema", "harnessId", "kind", "capabilityId", "providerId", "source"].includes(key)) return SAFE_STRINGS.has(value) ? value : "anonymized"
    if (key === "name" && TOOL_NAMES.has(value)) return value
    return `[anonymized:${Buffer.byteLength(value, "utf8")} bytes]`
  }
  return frames.map(frame => {
    const value = clean(frame)
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("recording_frame_must_be_object")
    return value as Record<string, unknown>
  })
}
export async function recordConversation(input: {
  bank?: string; provider: Conversation["provider"]; frames: unknown[]; officialCliVersion: string; attestation: "official-cli-human-login"; exitCode?: number
}): Promise<Conversation> {
  if (input.attestation !== "official-cli-human-login") throw new Error("recording_attestation_required")
  if (!["claude", "codex", "local"].includes(input.provider)) throw new Error("recording_provider")
  if (!/^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?$/u.test(input.officialCliVersion)) throw new Error("official_cli_version_required")
  if (!input.frames.length) throw new Error("recording_empty")
  const frames = anonymizeRecording(input.frames)
  const digest = createHash("sha256").update(JSON.stringify(frames)).digest("hex")
  const bank = input.bank ?? DEFAULT_BANK
  if (readBank(bank).some(entry => entry.recording?.sourceSha256 === digest)) throw new Error("duplicate_recording")
  const conversation = createConversation(`recorded-${digest.slice(0, 24)}`, input.provider, frames, ["recorded-anonymized", ...recordingScenarios(input.frames, input.exitCode)])
  conversation.provenance = "recorded-anonymized"
  conversation.recording = { officialCliVersion: input.officialCliVersion, attestation: input.attestation, anonymization: "structural-allowlist-v1", sourceSha256: digest }
  await writeBank(bank, [conversation], { captureReferences: true })
  return conversation
}
function recordingScenarios(frames: unknown[], exitCode?: number): string[] {
  const records = frames.filter(value => value && typeof value === "object") as Record<string, unknown>[]
  const scenarios: string[] = []
  if (records.some(frame => frame.type === "rate_limit_event" || frame.method === "account/rateLimits/updated")) scenarios.push("limit")
  if (exitCode === 130 || exitCode === 143) return [...scenarios, "stop"]
  const terminal = records.findLast(frame => frame.type === "result" || frame.type === "turn.failed" || frame.type === "turn.completed" || frame.method === "turn/completed" || frame.method === "turn/failed")
  const params = terminal?.params && typeof terminal.params === "object" ? terminal.params as Record<string, unknown> : null
  const turn = params?.turn && typeof params.turn === "object" ? params.turn as Record<string, unknown> : null
  const status = String(turn?.status ?? terminal?.status ?? terminal?.terminal_reason ?? "")
  if (/interrupt|cancel|stop/u.test(status)) return [...scenarios, "stop"]
  if (exitCode !== undefined && exitCode !== 0 || terminal?.is_error === true || terminal?.type === "turn.failed" || terminal?.method === "turn/failed" || /failed|error/u.test(status) || typeof terminal?.subtype === "string" && terminal.subtype.startsWith("error")) return [...scenarios, "error"]
  return terminal ? scenarios : [...scenarios, "incomplete"]
}
function hasControllingTerminal(): boolean {
  if (process.stdin.isTTY || process.stdout.isTTY || process.stderr.isTTY) return true
  let descriptor: number | undefined
  try {
    // Query only; do not read input, move process groups, or change terminal modes.
    descriptor = openSync(process.platform === "win32" ? "CONIN$" : "/dev/tty", "r")
    return isatty(descriptor)
  } catch { return false }
  finally { if (descriptor !== undefined) closeSync(descriptor) }
}
type CaptureResult = { stdout: string; exitCode: number; interrupted: boolean; releaseSignalHandling: () => void }
async function capture(command: string, args: string[], inheritInput = false): Promise<CaptureResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { shell: false, stdio: [inheritInput ? "inherit" : "ignore", "pipe", "pipe"] })
    const terminalAttached = inheritInput && hasControllingTerminal()
    const result: CaptureResult = { stdout: "", exitCode: 1, interrupted: false, releaseSignalHandling: () => {} }
    const onInterrupt = () => {
      if (result.interrupted) return
      result.interrupted = true
      result.exitCode = 130
      // An interactive terminal already signals the unchanged foreground group,
      // including the CLI. Forward only a non-terminal parent interruption.
      if (!terminalAttached && child.exitCode === null && child.signalCode === null) child.kill("SIGINT")
    }
    if (inheritInput) process.on("SIGINT", onInterrupt)
    result.releaseSignalHandling = () => { process.removeListener("SIGINT", onInterrupt) }
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", data => { result.stdout += data })
    // Diagnostics can contain secrets. Keep stderr out of saved captures and logs.
    child.stderr.resume()
    child.once("error", error => { result.releaseSignalHandling(); reject(error) })
    child.once("close", (code, signal) => {
      result.interrupted ||= signal === "SIGINT" || code === 130 || code === 143
      result.exitCode = result.interrupted ? 130 : code ?? (signal === "SIGTERM" ? 143 : 1)
      // Keep the parent alive while the anonymized bank entry is being flushed.
      resolve(result)
    })
  })
}
function parseCapture(text: string, interrupted: boolean): unknown[] {
  const lines = text.split(/\r?\n/u)
  let tail: unknown[] = []
  if (interrupted && !text.endsWith("\n")) {
    const fragment = lines.pop() ?? ""
    if (fragment.trim()) {
      try { tail = [JSON.parse(fragment)] }
      catch { /* A signal can interrupt the final JSON frame before its newline. */ }
    }
  }
  try { return [...lines.filter(line => line.trim()).map(line => JSON.parse(line)), ...tail] }
  catch { throw new Error("recording_invalid_json") }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const arg = (flag: string) => { const index = args.indexOf(flag); return index < 0 ? undefined : args[index + 1] }
  const provider = arg("--provider") as Conversation["provider"]
  if (!["claude", "codex", "local"].includes(provider)) throw new Error("usage: chat:replay:record -- --provider claude|codex|local --prompt TEXT [--bank DIR] | --input CAPTURE.jsonl --cli-version VERSION --attest-human-login")
  let captured: CaptureResult | undefined
  try {
    let text: string
    let version: string
    const inputFile = arg("--input")
    if (inputFile) {
      if (!args.includes("--attest-human-login")) throw new Error("recording_attestation_required")
      text = readFileSync(inputFile, "utf8")
      version = arg("--cli-version") ?? ""
    } else {
      const prompt = arg("--prompt")
      if (!prompt) throw new Error("prompt_required")
      const command = provider === "claude" ? "claude" : "codex"
      const reported = await capture(command, ["--version"])
      if (reported.exitCode !== 0) throw new Error("official_cli_version_probe_failed")
      version = reported.stdout.match(/\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?/u)?.[0] ?? ""
      const commandArgs = provider === "claude" ? ["--print", "--verbose", "--output-format", "stream-json", prompt] : ["exec", "--json", ...(provider === "local" ? ["--oss"] : []), prompt]
      prepareEngine()
      captured = await capture(command, commandArgs, true)
      text = captured.stdout
    }
    const frames = parseCapture(text, captured?.interrupted ?? false)
    const conversation = await recordConversation({ bank: arg("--bank"), provider, frames, officialCliVersion: version, attestation: "official-cli-human-login", exitCode: captured?.exitCode })
    console.log(JSON.stringify({ id: conversation.id, provenance: conversation.provenance, events: conversation.events.length, recording: conversation.recording }))
  } finally { captured?.releaseSignalHandling() }
}
