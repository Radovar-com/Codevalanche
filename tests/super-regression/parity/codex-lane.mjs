// Codevalanche Super Regression — the Codex measurement lane.
//
// The existing evidence tree (codevalanche-cli-parity-evidence) measures Claude
// thoroughly and knows nothing about Codex beyond an `initialize` handshake:
// no lane, no runner, no summarizer, and its own report closes with "Faza 2 --
// Codex: Nedemarata". This is that lane, and it is written from a live probe of
// codex-cli 0.149.0 rather than by analogy with Claude, because the two do not
// share a transport, an event vocabulary, or a usage shape.
//
// What Codex actually emits from `codex exec --json` (measured, not assumed):
//   {"type":"thread.started","thread_id":...}
//   {"type":"turn.started"}
//   {"type":"item.completed","item":{"type":"agent_message","text":...}}
//   {"type":"turn.completed","usage":{input_tokens, cached_input_tokens,
//                                     cache_write_input_tokens, output_tokens,
//                                     reasoning_output_tokens}}
//
// Two consequences the report must carry rather than paper over:
//   - Codex reports NO api/model-time field, so "non-model overhead" cannot be
//     computed the way it is for Claude (total - duration_api_ms). It is null.
//   - Codex reports NO cost. It is null. Neither is ever estimated; see the
//     honesty rule this harness inherits -- a number the tool did not say is
//     N/A, not a guess.
//
// Also measured and worth knowing: `codex exec` reads stdin even when the
// prompt is an argument, and hangs forever if stdin stays open. stdin is closed
// explicitly below; without that the lane deadlocks instead of failing.

import { spawn } from "node:child_process"

export const CODEX_BIN = process.env.SUPERREG_CODEX_BIN || "codex"

/** The plain-terminal invocation: what a person types, plus JSONL so it can be measured. */
export function buildNativeCodexArgs({ model, sandbox = "read-only", cwd }) {
  const args = ["exec", "--json", "--skip-git-repo-check", "-s", sandbox]
  if (cwd) args.push("-C", cwd)
  if (model) args.push("-m", model)
  return args
}

export async function runCodexTurn({
  prompt, cwd, model, sandbox = "read-only", timeoutMs = 300_000, env = process.env,
}) {
  const args = buildNativeCodexArgs({ model, sandbox, cwd })
  const marks = {}
  const events = []
  const t0 = performance.now()
  const at = () => Number((performance.now() - t0).toFixed(1))

  const child = spawn(CODEX_BIN, [...args, prompt], {
    cwd, env, stdio: ["ignore", "pipe", "pipe"], shell: false,
  })
  marks.spawnReturned = at()

  let stdout = ""
  let stderr = ""
  let pending = ""
  child.stdout.on("data", (chunk) => {
    if (marks.firstStdoutByte === undefined) marks.firstStdoutByte = at()
    stdout += chunk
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
      if (parsed.type === "thread.started") marks.threadStarted = tEvent
      if (parsed.type === "turn.started") marks.turnStarted = tEvent
      // Closest honest analogue of TTFT: `codex exec --json` does not stream
      // token deltas, so the first completed assistant item is the earliest
      // moment model output is observable. Named for what it is, not for TTFT.
      if (parsed.type === "item.completed" && parsed.item?.type === "agent_message"
          && marks.firstAgentMessage === undefined) {
        marks.firstAgentMessage = tEvent
      }
      if (parsed.type === "turn.completed" && marks.turnCompleted === undefined) {
        marks.turnCompleted = tEvent
      }
      events.push({ at: tEvent, event: parsed })
    }
  })
  child.stderr.on("data", (chunk) => { stderr += chunk })

  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL") }, timeoutMs)
  const exitCode = await new Promise((resolve) => {
    child.on("error", () => resolve(null))
    child.on("exit", (code) => resolve(code))
  })
  clearTimeout(timer)
  marks.exit = at()

  return { args, events, marks, stdout, stderr, exitCode, timedOut, timings: { totalMs: marks.exit } }
}

/** Pulls only the numbers Codex reports itself. Never estimates a missing one. */
export function summarizeCodexRun(run) {
  const NA = null
  const byType = (type) => run.events.map((e) => e.event).filter((e) => e.type === type)
  const turnCompleted = byType("turn.completed")[0] ?? null
  const threadStarted = byType("thread.started")[0] ?? null
  const messages = run.events
    .map((e) => e.event)
    .filter((e) => e.type === "item.completed" && e.item?.type === "agent_message")
  const toolItems = run.events
    .map((e) => e.event)
    .filter((e) => e.type === "item.completed" && e.item?.type && e.item.type !== "agent_message")

  const u = turnCompleted?.usage ?? null
  const usage = u
    ? {
        input_tokens: u.input_tokens ?? NA,
        output_tokens: u.output_tokens ?? NA,
        cached_input_tokens: u.cached_input_tokens ?? NA,
        cache_write_input_tokens: u.cache_write_input_tokens ?? NA,
        reasoning_output_tokens: u.reasoning_output_tokens ?? NA,
        total_billable_input: (u.input_tokens ?? 0) + (u.cache_write_input_tokens ?? 0),
        total_all: (u.input_tokens ?? 0) + (u.output_tokens ?? 0),
      }
    : null

  return {
    provider: "codex",
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    threadId: threadStarted?.thread_id ?? NA,
    eventCount: run.events.length,
    toolCallCount: toolItems.length,
    toolItemTypes: [...new Set(toolItems.map((item) => item.item.type))],
    finalText: messages.at(-1)?.item?.text ?? null,
    usage,
    timings: {
      totalMs: run.marks.exit ?? NA,
      spawnReturnedMs: run.marks.spawnReturned ?? NA,
      firstStdoutByteMs: run.marks.firstStdoutByte ?? NA,
      firstEventMs: run.marks.firstEvent ?? NA,
      threadStartedMs: run.marks.threadStarted ?? NA,
      firstAgentMessageMs: run.marks.firstAgentMessage ?? NA,
      turnCompletedMs: run.marks.turnCompleted ?? NA,
      // Codex exposes neither of these. Null is the answer, not zero.
      cliReportedApiMs: NA,
      nonModelMs: NA,
    },
    // Same: Codex reports no cost on this transport.
    costUsd: NA,
  }
}

// A hidden system prompt would make every parity number meaningless. This used
// to inspect the argv THIS MODULE had just built, which of course never carries
// a --system-prompt flag, so `ok: true` was true by construction -- the same
// shape of tautology as a test asserting on its own fixture.
//
// It now checks the only thing it can actually see: whether the prompt that was
// sent appears verbatim in the transcript the CLI emitted. That is a real
// check, and it is still not a proof of absence -- a prompt injected by
// CLAUDE.md, AGENTS.md, ~/.codex/config.toml or a PATH wrapper never reaches
// this transcript at all. So the verdict is deliberately three-valued, and
// `null` is reported as UNKNOWN rather than quietly rendered as a pass.
export function detectHiddenPrompt({ promptSent, argv, events = [] }) {
  const suspiciousArgs = (argv ?? []).filter((arg) =>
    /^--(system-prompt|append-system-prompt|instructions)/u.test(String(arg)))
  if (suspiciousArgs.length > 0) {
    return { ok: false, verdict: "flag-present", suspiciousArgs, promptLength: promptSent.length }
  }
  const transcript = JSON.stringify(events ?? [])
  if (transcript.length <= 2) {
    return {
      ok: null, verdict: "unknown",
      why: "no transcript was captured, so nothing can be said about a hidden prompt",
      suspiciousArgs, promptLength: promptSent.length,
    }
  }
  const verbatim = transcript.includes(JSON.stringify(promptSent).slice(1, -1))
  return {
    ok: verbatim ? true : null,
    verdict: verbatim ? "prompt-verbatim-in-transcript" : "prompt-not-visible-in-transcript",
    why: verbatim
      ? "the prompt appears verbatim in the CLI's own event stream and no prompt flag was passed"
      : "the CLI did not echo the prompt, so this transcript cannot confirm or deny a wrapper",
    // Stated every time, because the limit is the honest part of the answer.
    doesNotCover: ["CLAUDE.md", "AGENTS.md", "~/.codex/config.toml", "a wrapper on PATH"],
    suspiciousArgs,
    promptLength: promptSent.length,
  }
}
