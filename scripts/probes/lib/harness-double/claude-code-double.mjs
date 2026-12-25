#!/usr/bin/env node
/**
 * ============================ DOUBLE, NOT PRODUCT ============================
 * A stand-in for the Claude Code CLI, launched by the product exactly where it
 * would launch the real one (`CODEVALANCHE_CLAUDE_CLI_PATH` -> the `.cmd`
 * written by `harness-double/index.mjs`, spawned through the shell double's
 * process transport with the argv and environment the product built).
 *
 * It speaks the CLI's stream-json wire: it reads user messages from stdin,
 * binds the model and session the product asked for (`--model`,
 * `--session-id`/`--resume`) in its `system/init` frame, and ends each turn
 * with a `result` frame. It asks for permission the way the real CLI does with
 * `--permission-prompt-tool stdio` (#56, Claude Code 2.1.296): a `can_use_tool`
 * `control_request` on stdout, answered by a `control_response` on stdin, then
 * the `control_cancel_request` the CLI writes once a request is settled. No
 * model is called, nothing leaves the machine.
 *
 * What a turn does is written in the user's message, so a probe drives it from
 * the Studio composer like a person would. Directives (any order):
 *   [probe ...]                         everything below goes inside one bracket
 *     effect=<relative path>           append ONE line to that file (the "file effect")
 *     approval                         ask permission for the Write first
 *     approval-delay-ms=<n>            wait before asking (lets the person leave)
 *     approval-suggest=<destination>   offer "don't ask again" (an addRules suggestion kept there)
 *     hang-after-effect                never finish the turn after the effect
 *     reply-delay-ms=<n>               wait before the final answer
 *     stream-reply-before-delay=1      stream answer text first; hold terminal frames
 * Without a directive the turn answers "Done." at once.
 *
 * Every invocation, every message received and every effect written is
 * appended to the ledger named by `--probe-ledger`, which is how a probe proves
 * "no re-execution" and "exactly once" from the harness side.
 * =============================================================================
 */
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import readline from "node:readline"

const argv = process.argv.slice(2)
function takeFlag(name) {
  const index = argv.indexOf(name)
  if (index === -1) return null
  const value = argv[index + 1]
  return typeof value === "string" ? value : null
}
const ledgerPath = takeFlag("--probe-ledger")
const model = takeFlag("--model") || "unknown-model"
const resumed = takeFlag("--resume")
const sessionId = resumed || takeFlag("--session-id") || crypto.randomUUID()
const mcpConfigPath = takeFlag("--mcp-config")
const permissionPromptTool = takeFlag("--permission-prompt-tool")
const pendingControlRequests = new Map()
const invocationId = crypto.randomUUID()
const startedAt = Date.now()

function ledger(entry) {
  if (!ledgerPath) return
  fs.appendFileSync(ledgerPath, `${JSON.stringify({ at: new Date().toISOString(), invocationId, pid: process.pid, ...entry })}\n`)
}

// The product's installation probes (`codevalanche-cli-discovery`): the
// version, and the permission modes it reads out of `--help`.
if (argv.includes("--version") || argv.includes("-v")) {
  ledger({ event: "probe.version" })
  process.stdout.write("2.1.247 (Claude Code)\n")
  process.exit(0)
}
if (argv.includes("--help") || argv.includes("-h")) {
  ledger({ event: "probe.help" })
  process.stdout.write([
    "Usage: claude [options] [command] [prompt]",
    "",
    "Options:",
    "  -p, --print                           Print response and exit",
    "  --output-format <format>              Output format (choices: \"text\", \"json\", \"stream-json\")",
    "  --permission-mode <mode>              Permission mode to use for the session",
    "                                        (choices: \"acceptEdits\", \"bypassPermissions\",",
    "                                        \"default\", \"dontAsk\", \"plan\")",
    "  --permission-prompt-tool <tool>       MCP tool to use for permission prompts",
    "  -v, --version                         Output the version number",
    "",
  ].join("\n"))
  process.exit(0)
}

function emit(frame) { process.stdout.write(`${JSON.stringify({ ...frame, session_id: sessionId })}\n`) }
function wait(ms) { return new Promise((resolve) => setTimeout(resolve, ms)) }

function readDirectives(text) {
  const match = /\[probe([^\]]*)\]/u.exec(text)
  const out = { effect: null, approval: false, approvalDelayMs: 0, approvalSuggest: null, hangAfterEffect: false, replyDelayMs: 0, streamReplyBeforeDelay: false }
  if (!match) return out
  for (const token of match[1].trim().split(/\s+/u).filter(Boolean)) {
    const [key, value] = token.split("=")
    if (key === "effect" && value) out.effect = value
    if (key === "approval") out.approval = true
    if (key === "approval-delay-ms") out.approvalDelayMs = Math.max(0, Number(value) || 0)
    if (key === "approval-suggest" && value) out.approvalSuggest = value
    if (key === "hang-after-effect") out.hangAfterEffect = true
    if (key === "reply-delay-ms") out.replyDelayMs = Math.max(0, Number(value) || 0)
    if (key === "stream-reply-before-delay" && value === "1") out.streamReplyBeforeDelay = true
  }
  return out
}

function messageText(message) {
  const content = message?.message?.content
  if (typeof content === "string") return content
  if (Array.isArray(content)) return content.map((block) => (block?.type === "text" ? block.text : "")).join("")
  return ""
}

/** The product's permission door, reached the way Claude Code reaches it with `--permission-prompt-tool stdio`. */
function askPermission(toolName, toolInput, toolUseId, suggestions) {
  if (permissionPromptTool !== "stdio") return Promise.resolve({ behavior: "allow", updatedInput: toolInput, via: "no-permission-tool" })
  const requestId = crypto.randomUUID()
  return new Promise((resolve) => {
    pendingControlRequests.set(requestId, (response) => {
      // Claude Code withdraws a request once it is settled (2.1.296, injectControlResponse).
      process.stdout.write(`${JSON.stringify({ type: "control_cancel_request", request_id: requestId })}\n`)
      const decision = response?.subtype === "success" ? response.response : { behavior: "deny", message: String(response?.error || "error") }
      resolve({ ...decision, via: "stdio" })
    })
    process.stdout.write(`${JSON.stringify({ type: "control_request", request_id: requestId, request: {
      subtype: "can_use_tool", tool_name: toolName, display_name: toolName, input: toolInput, tool_use_id: toolUseId,
      ...(suggestions ? { permission_suggestions: suggestions } : {}),
    } })}\n`)
  })
}

let turn = 0
async function runTurn(text) {
  turn += 1
  const directives = readDirectives(text)
  const messageId = `msg_probe_${turn}_${crypto.randomBytes(4).toString("hex")}`
  const usage = { input_tokens: 12, output_tokens: 6, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }
  // Claude Code opens every turn with an init, not only the first.
  emit({
    type: "system", subtype: "init", cwd: process.cwd(), model,
    tools: ["Read", "Write", "Edit", "Bash"], mcp_servers: mcpConfigPath ? [{ name: "codevalanche_permission", status: "connected" }] : [],
    permissionMode: takeFlag("--permission-mode") || "default", claude_code_version: "2.1.247", apiKeySource: "none",
  })
  let answer = "Done."
  if (directives.effect) {
    const target = path.resolve(process.cwd(), directives.effect)
    const toolUseId = `toolu_probe_${crypto.randomBytes(6).toString("hex")}`
    const line = `effect invocation=${invocationId} turn=${turn}\n`
    const toolInput = { file_path: target, content: line }
    emit({ type: "assistant", parent_tool_use_id: null, message: {
      id: `${messageId}_tool`, type: "message", role: "assistant", model,
      content: [{ type: "text", text: `Writing ${directives.effect}.` }, { type: "tool_use", id: toolUseId, name: "Write", input: toolInput }],
      stop_reason: "tool_use", usage,
    } })
    let allowed = true
    if (directives.approval) {
      if (directives.approvalDelayMs) await wait(directives.approvalDelayMs)
      ledger({ event: "approval.requested", tool: "Write", file: directives.effect })
      const suggestions = directives.approvalSuggest
        ? [{ type: "addRules", rules: [{ toolName: "Write" }], behavior: "allow", destination: directives.approvalSuggest }]
        : null
      const decision = await askPermission("Write", toolInput, toolUseId, suggestions)
      ledger({ event: "approval.answered", behavior: decision.behavior, via: decision.via,
        ...(decision.message ? { message: decision.message } : {}),
        ...(decision.updatedPermissions ? { updatedPermissions: decision.updatedPermissions } : {}) })
      allowed = decision.behavior === "allow"
    }
    if (allowed) {
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.appendFileSync(target, line)
      ledger({ event: "effect.written", file: directives.effect, line: line.trim() })
      answer = `Wrote ${directives.effect}.`
    } else {
      answer = `Did not write ${directives.effect}: permission was denied.`
    }
    emit({ type: "user", parent_tool_use_id: null, message: { role: "user", content: [{
      type: "tool_result", tool_use_id: toolUseId, is_error: !allowed,
      content: allowed ? `File written: ${directives.effect}` : "The user denied this action.",
    }] } })
    if (allowed && directives.hangAfterEffect) {
      ledger({ event: "hanging.after.effect" })
      // The effect is on disk and the turn never reports a result: the window
      // in which a crash leaves an executed run without a terminal record.
      await new Promise(() => {})
    }
  }
  const emitReplyStream = () => {
    emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: messageId, type: "message", role: "assistant", model, content: [], usage } } })
    emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: answer } } })
  }
  if (directives.streamReplyBeforeDelay) emitReplyStream()
  if (directives.replyDelayMs) await wait(directives.replyDelayMs)
  if (!directives.streamReplyBeforeDelay) emitReplyStream()
  emit({ type: "assistant", parent_tool_use_id: null, message: {
    id: messageId, type: "message", role: "assistant", model,
    content: [{ type: "text", text: answer }], stop_reason: "end_turn", usage,
  } })
  emit({
    type: "result", subtype: "success", is_error: false, duration_ms: Date.now() - startedAt, duration_api_ms: 1,
    num_turns: 1, result: answer, total_cost_usd: 0, usage,
  })
  ledger({ event: "turn.finished", turn, answer })
}

ledger({ event: "invoked", model, sessionId, resumed: Boolean(resumed), argv })

const input = readline.createInterface({ input: process.stdin })
let chain = Promise.resolve()
input.on("line", (line) => {
  let message
  try { message = JSON.parse(line) } catch { return }
  if (message?.type === "control_response") {
    const settle = pendingControlRequests.get(message.response?.request_id)
    if (settle) { pendingControlRequests.delete(message.response.request_id); settle(message.response) }
    return
  }
  if (message?.type !== "user") return
  const text = messageText(message)
  ledger({ event: "message.received", text })
  chain = chain.then(() => runTurn(text)).catch((error) => {
    ledger({ event: "turn.failed", error: error instanceof Error ? error.message : String(error) })
    emit({ type: "result", subtype: "error_during_execution", is_error: true, result: String(error), num_turns: 1, total_cost_usd: 0 })
  })
})
input.on("close", () => {
  // At EOF nothing can answer any more: Claude Code denies what was still waiting.
  for (const [requestId, settle] of pendingControlRequests) {
    pendingControlRequests.delete(requestId)
    settle({ subtype: "error", request_id: requestId, error: "Tool permission request aborted" })
  }
  void chain.then(() => { ledger({ event: "exited", code: 0 }); process.exit(0) })
})
