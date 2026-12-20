// Codevalanche Super Regression — the Claude measurement lane.
//
// Mirrors the lane proven in codevalanche-cli-parity-evidence/harness/lib/claude-lane.mjs
// (same flags, same marks, same "never estimate" rule) and closes one gap that
// harness left open: it dropped `total_cost_usd` on the floor. The raw stream
// always carried it -- 54 costUSD values sit in its own recorded runs -- but
// summarizeClaudeRun never read it, so cost was never compared and never
// thresholded. It is read here.
//
// The honesty rule is inherited verbatim and is the reason these numbers are
// worth anything: every figure comes from what the CLI itself reported. A field
// the CLI does not emit is null, rendered N/A, and never inferred from a
// neighbouring number.

import { spawn } from "node:child_process"

export const CLAUDE_BIN = process.env.SUPERREG_CLAUDE_BIN || "claude"

/** What a person types in a terminal, plus the streaming flag TTFT needs to exist. */
export function buildNativeClaudeArgs({ model, permissionMode, reasoningEffort, sessionId }) {
  const args = ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages"]
  if (model) args.push("--model", model)
  if (permissionMode) args.push("--permission-mode", permissionMode)
  if (reasoningEffort) args.push("--effort", reasoningEffort)
  if (sessionId) args.push("--session-id", sessionId)
  return args
}

export async function runClaudeTurn({
  prompt, cwd, model, permissionMode = "bypassPermissions", reasoningEffort,
  sessionId, timeoutMs = 600_000, env = process.env,
}) {
  const args = buildNativeClaudeArgs({ model, permissionMode, reasoningEffort, sessionId })
  const marks = {}
  const events = []
  const t0 = performance.now()
  const at = () => Number((performance.now() - t0).toFixed(1))

  const child = spawn(CLAUDE_BIN, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], shell: false })
  marks.spawnReturned = at()

  let stderr = ""
  let pending = ""
  child.stdout.on("data", (chunk) => {
    if (marks.firstStdoutByte === undefined) marks.firstStdoutByte = at()
    pending += chunk
    let index
    while ((index = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, index).trim()
      pending = pending.slice(index + 1)
      if (!line) continue
      let parsed
      try { parsed = JSON.parse(line) } catch { continue }
      const tEvent = at()
      if (marks.firstEvent === undefined) marks.firstEvent = tEvent
      if (parsed.type === "system" && parsed.subtype === "init") marks.systemInit = tEvent
      if (parsed.type === "stream_event"
          && parsed.event?.type === "content_block_delta"
          && ["text_delta", "thinking_delta"].includes(parsed.event?.delta?.type)
          && marks.firstAssistantDelta === undefined) {
        marks.firstAssistantDelta = tEvent
        marks.firstAssistantDeltaKind = parsed.event.delta.type
      }
      if (parsed.type === "result" && marks.result === undefined) marks.result = tEvent
      events.push({ at: tEvent, event: parsed })
    }
  })
  child.stderr.on("data", (chunk) => { stderr += chunk })
  child.stdin.end(prompt ?? "")

  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL") }, timeoutMs)
  const exitCode = await new Promise((resolve) => {
    child.on("error", () => resolve(null))
    child.on("exit", (code) => resolve(code))
  })
  clearTimeout(timer)
  marks.exit = at()
  return { args, events, marks, stderr, exitCode, timedOut }
}

export function summarizeClaudeRun(run) {
  const NA = null
  const all = run.events.map((e) => e.event)
  const result = all.find((e) => e.type === "result")
  const init = all.find((e) => e.type === "system" && e.subtype === "init")
  const toolUses = []
  for (const assistant of all.filter((e) => e.type === "assistant")) {
    for (const block of assistant.message?.content ?? []) {
      if (block.type === "tool_use") toolUses.push(block.name)
    }
  }
  const u = result?.usage ?? null
  const usage = u
    ? {
        input_tokens: u.input_tokens ?? NA,
        output_tokens: u.output_tokens ?? NA,
        cache_creation_input_tokens: u.cache_creation_input_tokens ?? NA,
        cache_read_input_tokens: u.cache_read_input_tokens ?? NA,
        thinking_tokens: u.output_tokens_details?.thinking_tokens ?? NA,
        service_tier: u.service_tier ?? NA,
        total_billable_input: (u.input_tokens ?? 0)
          + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
        total_all: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
          + (u.cache_read_input_tokens ?? 0) + (u.output_tokens ?? 0),
      }
    : null

  const totalMs = run.marks.exit ?? NA
  const apiMs = result?.duration_api_ms ?? NA
  return {
    provider: "claude",
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    sessionId: result?.session_id ?? init?.session_id ?? NA,
    modelReportedByCli: init?.model ?? NA,
    eventCount: run.events.length,
    toolCallCount: toolUses.length,
    toolUses,
    slashCommandsSeenByCli: init?.slash_commands?.length ?? NA,
    toolsOfferedToModel: init?.tools ?? [],
    mcpServers: init?.mcp_servers ?? [],
    finalText: result?.result ?? NA,
    usage,
    // The field the prior harness dropped. Present in every recorded stream.
    costUsd: result?.total_cost_usd ?? NA,
    modelUsage: result?.modelUsage ?? NA,
    timings: {
      totalMs,
      spawnReturnedMs: run.marks.spawnReturned ?? NA,
      firstStdoutByteMs: run.marks.firstStdoutByte ?? NA,
      firstEventMs: run.marks.firstEvent ?? NA,
      systemInitMs: run.marks.systemInit ?? NA,
      firstTokenMs: run.marks.firstAssistantDelta ?? NA,
      firstTokenKind: run.marks.firstAssistantDeltaKind ?? NA,
      resultEventMs: run.marks.result ?? NA,
      cliReportedApiMs: apiMs,
      // The metric the Phase-1 report argued is the only readable one at low n:
      // wall time minus the model's own API time. Null unless BOTH terms exist.
      nonModelMs: totalMs !== null && apiMs !== null
        ? Number((totalMs - apiMs).toFixed(1))
        : NA,
    },
  }
}
