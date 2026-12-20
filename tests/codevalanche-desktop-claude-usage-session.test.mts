import "./_helpers/codevalancheTestSandboxIsolate.mts"

import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { EventEmitter } from "node:events"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  bindCodevalancheDesktopUsageSnapshotToCredentials,
  fingerprintCodevalancheDesktopUsageCredential,
  readCodevalancheDesktopUsageSnapshot,
  writeCodevalancheDesktopProviderUsage,
} from "../lib/desktop/codevalancheDesktopUsageStore.ts"
import { readCodevalancheDesktopClaudeCliUsageCredentialFingerprint } from "../compat/motor-node/retained-claude/lib/desktop/codevalancheDesktopClaudeCliAuthVerification.ts"
import { readCodevalancheDesktopUsageSnapshotForCurrentCredentials } from "../lib/desktop/codevalancheDesktopUsageCredentialBinding.ts"
import { readCodevalancheDesktopCodexRateLimitWindows } from "../lib/desktop/limits/codevalancheDesktopCodexCliQuota.ts"
import {
  buildClaudeCliArgs,
  createClaudeCliStreamCollector,
  createDefaultClaudeCliSpawn,
  runClaudeCliChild,
} from "../compat/motor-node/retained-claude/lib/desktop/claudeCliRunHelpers.ts"
import {
  readCodevalancheHarnessGenerationSpeed,
  readCodevalancheHarnessTransportError,
} from "../lib/agent/codevalancheAgentHarnessTelemetry.ts"
import { CODEVALANCHE_DESKTOP_CLAUDE_CLI_MODELS } from "../lib/desktop/codevalancheDesktopClaudeCliModels.ts"
import {
  getChatModelAvailableIntelligence,
  getChatModelDefaultIntelligence,
  getChatModelHasReasoningControls,
  getChatModelIntelligenceLabel,
} from "../app/studio/_components/codevalancheChatModelPolicy.ts"
import {
  classifyCodevalancheDesktopRateLimitFreshness,
  describeCodevalancheDesktopRateLimitReset,
} from "../lib/desktop/limits/codevalancheDesktopRateLimitFreshness.ts"

type TrackedTimeout = { readonly callback: () => void; readonly delayMs: number; cleared: boolean }

function installTrackedTimeouts(): { readonly timers: TrackedTimeout[]; restore(): void } {
  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout
  const timers: TrackedTimeout[] = []
  globalThis.setTimeout = ((callback: () => void, delayMs?: number) => {
    const timer: TrackedTimeout = { callback, delayMs: delayMs ?? 0, cleared: false }
    timers.push(timer)
    return timer as unknown as ReturnType<typeof setTimeout>
  }) as typeof setTimeout
  globalThis.clearTimeout = ((handle: ReturnType<typeof setTimeout>) => {
    ;(handle as unknown as TrackedTimeout).cleared = true
  }) as typeof clearTimeout
  return {
    timers,
    restore() {
      globalThis.setTimeout = originalSetTimeout
      globalThis.clearTimeout = originalClearTimeout
    },
  }
}

test("claude spawn passes ONLY the caller-provided safe env, never leaking process.env secrets", async () => {
  process.env.CLAUDE_LEAK_TEST_SECRET = "leak-me-9f3a2b"
  try {
    const safeEnv: Record<string, string> = {}
    for (const key of ["PATH", "Path", "SystemRoot", "windir", "WINDIR", "PATHEXT", "ComSpec", "TEMP", "TMP"]) {
      const value = process.env[key]
      if (typeof value === "string") safeEnv[key] = value
    }
    const child = createDefaultClaudeCliSpawn()(
      process.execPath,
      ["-e", "process.stdout.write(JSON.stringify(process.env))"],
      { cwd: process.cwd(), env: safeEnv },
    )
    let out = ""
    await new Promise<void>((resolve) => {
      child.stdout?.on("data", (chunk) => { out += String(chunk) })
      child.on("exit", () => resolve())
      child.on("error", () => resolve())
    })
    assert.doesNotMatch(out, /leak-me-9f3a2b/, "a process.env secret value leaked into the spawned Claude CLI env")
    assert.doesNotMatch(out, /CLAUDE_LEAK_TEST_SECRET/, "a process.env secret key leaked into the spawned Claude CLI env")
  } finally {
    delete process.env.CLAUDE_LEAK_TEST_SECRET
  }
})

test("claude args keep the prompt off argv so Windows shell shims do not parse it", () => {
  const prompt = "line one\nline two with \"quotes\" and & shell chars"
  const args = buildClaudeCliArgs({
    model: "claude-sonnet-5",
    reasoningEffort: "high",
    sessionId: "7a530610-d5ad-435a-a903-2cf0f63c78a9",
    resume: false,
  })

  assert.equal(args.includes(prompt), false)
  assert.deepEqual(args.slice(0, 5), [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
  ])
  assert.equal(args.includes("--permission-mode"), false)
  assert.equal(args.includes("bypassPermissions"), false)
  assert.deepEqual(args.slice(-6), [
    "--model",
    "claude-sonnet-5",
    "--effort",
    "high",
    "--session-id",
    "7a530610-d5ad-435a-a903-2cf0f63c78a9",
  ])
})

test("Claude non-Full args omit both direct permission bypass flags", () => {
  const args = buildClaudeCliArgs({
    model: "claude-opus-4-8",
    reasoningEffort: "high",
    sessionId: undefined,
    resume: false,
    fullAccess: false,
  })

  assert.equal(args.includes("--allow-dangerously-skip-permissions"), false)
  assert.equal(args.includes("--permission-mode"), false)
})

test("claude strict MCP args load only the Codevalanche-scoped config when requested", () => {
  const args = buildClaudeCliArgs({
    mcpConfigPath: "C:/workspace/.codex-run/external-agent/run/.creator-mcp/codevalanche-preview-mcp.json",
    mcpConfigMode: "strict",
    model: "claude-opus-4-8",
    reasoningEffort: "high",
    sessionId: undefined,
    resume: false,
  })

  assert.ok(args.includes("--strict-mcp-config"))
  assert.deepEqual(
    args.slice(args.indexOf("--strict-mcp-config"), args.indexOf("--strict-mcp-config") + 3),
    [
      "--strict-mcp-config",
      "--mcp-config",
      "C:/workspace/.codex-run/external-agent/run/.creator-mcp/codevalanche-preview-mcp.json",
    ],
  )
})

test("Claude stream collector records the executed model from authoritative CLI events", () => {
  const collector = createClaudeCliStreamCollector({
    started() {},
    stdout() {},
    stderr() {},
    evidence() {},
    exited() {},
  })
  collector.ingestStdout(`${JSON.stringify({
    type: "system",
    subtype: "init",
    session_id: "7a530610-d5ad-435a-a903-2cf0f63c78a9",
    model: "claude-sonnet-5",
  })}\n`)
  collector.ingestStdout(`${JSON.stringify({
    type: "assistant",
    message: { id: "msg_1", model: "claude-sonnet-5", content: [] },
  })}\n`)

  assert.equal(collector.getExecutedModelId(), "claude-sonnet-5")
})

test("Claude synthetic API errors preserve the facade failure instead of becoming a model mismatch", () => {
  const sessionId = "7a530610-d5ad-435a-a903-2cf0f63c78a9"
  let aborts = 0
  const collector = createClaudeCliStreamCollector({
    started() {},
    stdout() {},
    stderr() {},
    evidence() {},
    exited() {},
  }, {
    expectedIdentity: {
      modelId: "qwen3.8:27b",
      sessionId,
      abort: () => { aborts += 1 },
    },
  })
  collector.ingestStdout(`${JSON.stringify({
    type: "system",
    subtype: "init",
    session_id: sessionId,
    model: "qwen3.8:27b",
  })}\n`)
  collector.ingestStdout(`${JSON.stringify({
    type: "assistant",
    message: {
      id: "synthetic-api-error",
      model: "<synthetic>",
      content: [{
        type: "text",
        text: "API Error: 503 codevalanche_llama_server_executable_missing",
      }],
    },
    session_id: sessionId,
    error: "server_error",
    is_api_error_message: true,
  })}\n`)
  collector.ingestStdout(`${JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: true,
    terminal_reason: "api_error",
    api_error_status: 503,
    session_id: sessionId,
    result: "API Error: 503 codevalanche_llama_server_executable_missing",
  })}\n`)

  assert.equal(collector.getStreamIdentityFailure(), null)
  assert.equal(aborts, 0)
  assert.equal(collector.getExecutedModelId(), "qwen3.8:27b")
  assert.match(collector.getFailure() || "", /codevalanche_llama_server_executable_missing/)
})

test("Claude identity boundary accepts a matching-session control prelude without publishing content", () => {
  const sessionId = "7a530610-d5ad-435a-a903-2cf0f63c78a9"
  const stdout: string[] = []
  let aborts = 0
  const collector = createClaudeCliStreamCollector({
    started() {},
    stdout(chunk) { stdout.push(chunk) },
    stderr() {},
    evidence() {},
    exited() {},
  }, {
    expectedIdentity: {
      modelId: "claude-sonnet-5",
      sessionId,
      abort: () => { aborts += 1 },
    },
  })

  collector.ingestStdout(`${JSON.stringify({
    type: "system",
    subtype: "status",
    status: "requesting",
    session_id: sessionId,
  })}\n`)

  assert.equal(collector.getStreamIdentityFailure(), null)
  assert.equal(aborts, 0)
  assert.deepEqual(stdout, [], "a pre-init control event must not publish assistant text")

  collector.ingestStdout(`${JSON.stringify({
    type: "system",
    subtype: "init",
    session_id: sessionId,
    model: "claude-sonnet-5",
  })}\n`)
  collector.ingestStdout(`${JSON.stringify({
    type: "stream_event",
    event: { type: "content_block_delta", delta: { type: "text_delta", text: "identity now bound" } },
  })}\n`)

  assert.equal(collector.getStreamIdentityFailure(), null)
  assert.equal(aborts, 0)
  assert.equal(stdout.some((chunk) => chunk.includes("identity now bound")), true)
})

test("Claude stream collector separates resumable session identity from usage telemetry", () => {
  const rawSessionId = "7a530610-d5ad-435a-a903-2cf0f63c78a9"
  const evidence: string[] = []
  const collector = createClaudeCliStreamCollector({
    started() {},
    stdout() {},
    stderr() {},
    evidence(item) { evidence.push(item.content) },
    exited() {},
  })
  collector.ingestStdout(`${JSON.stringify({
    type: "result",
    is_error: false,
    result: "ok",
    session_id: rawSessionId,
    usage: {
      input_tokens: 11,
      output_tokens: 7,
      cache_creation_input_tokens: 13,
      cache_read_input_tokens: 17,
      reasoning_output_tokens: 19,
    },
    duration_ms: 1_234,
    duration_api_ms: 1_111,
    ttft_ms: 222,
    ttft_stream_ms: 333,
    time_to_request_ms: 44,
    time_to_request_from_spawn_ms: 55,
    num_turns: 2,
    stop_reason: rawSessionId,
    warm_spare_claimed: false,
  })}\n`)

  assert.equal(collector.getSessionId(), rawSessionId)
  assert.deepEqual(collector.getUsageTelemetry(), {
    provenance: "worker_reported",
    inputTokens: 11,
    outputTokens: 7,
    totalTokens: null,
    cacheCreationInputTokens: 13,
    cacheReadInputTokens: 17,
    reasoningOutputTokens: 19,
    providerRequestId: null,
    durationMs: 1_234,
    durationApiMs: 1_111,
    ttftMs: 222,
    ttftStreamMs: 333,
    timeToRequestMs: 44,
    timeToRequestFromSpawnMs: 55,
    numTurns: 2,
    stopReason: "[codevalanche-provider-session-redacted]",
    warmSpareClaimed: false,
  })
  assert.doesNotMatch(JSON.stringify(collector.getUsageTelemetry()), new RegExp(rawSessionId))
  assert.doesNotMatch(JSON.stringify(evidence), new RegExp(rawSessionId))
  assert.equal(evidence.some((content) => {
    const parsed = JSON.parse(content) as { sessionPresent?: boolean }
    return parsed.sessionPresent === true
  }), true)
  const telemetryEvidence = evidence
    .map((content) => JSON.parse(content) as Record<string, unknown>)
    .find((parsed) => parsed.format === "codevalanche.claude_cli.run_telemetry.v1")
  assert.deepEqual(telemetryEvidence?.providerTiming, {
    durationMs: 1_234,
    durationApiMs: 1_111,
    ttftMs: 222,
    ttftStreamMs: 333,
    timeToRequestMs: 44,
    timeToRequestFromSpawnMs: 55,
  })
  assert.deepEqual(telemetryEvidence?.providerRun, {
    numTurns: 2,
    stopReason: "[codevalanche-provider-session-redacted]",
    warmSpareClaimed: false,
  })
})

// Lot fidelitate F1 (9 Oct 2026): this test pinned the defect. The durable
// answer WAS the terminal `result`, which Claude Code fills with the last text
// block only, so the commentary the person had watched stream was dropped. The
// answer is every text block the turn wrote, and a `result` the turn never
// streamed is still the CLI's own words, kept after them.
test("Claude stream collector keeps every streamed text block and the terminal result it never streamed", () => {
  const emittedStdout: string[] = []
  const collector = createClaudeCliStreamCollector({
    started() {},
    stdout(chunk) { emittedStdout.push(chunk) },
    stderr() {},
    evidence() {},
    exited() {},
  })
  collector.ingestStdout([
    JSON.stringify({
      type: "stream_event",
      event: {
        type: "content_block_delta",
        delta: { type: "text_delta", text: "Intermediate tool-loop commentary." },
      },
    }),
    JSON.stringify({
      type: "result",
      is_error: false,
      result: "Final canonical answer.",
      session_id: "7a530610-d5ad-435a-a903-2cf0f63c78a9",
    }),
    "",
  ].join("\n"))

  assert.equal(collector.getAssistantMessage(), "Intermediate tool-loop commentary.\n\nFinal canonical answer.")
  assert.equal(emittedStdout.some((chunk) => chunk.includes("Intermediate tool-loop commentary.")), true)
})

test("Claude stream collector rejects inconsistent executed-model identities", () => {
  const collector = createClaudeCliStreamCollector({
    started() {},
    stdout() {},
    stderr() {},
    evidence() {},
    exited() {},
  })
  collector.ingestStdout(`${JSON.stringify({ type: "system", subtype: "init", model: "claude-sonnet-5" })}\n`)
  collector.ingestStdout(`${JSON.stringify({
    type: "assistant",
    message: { id: "msg_1", model: "claude-haiku-4-5", content: [] },
  })}\n`)

  assert.match(collector.getFailure() || "", /inconsistent model identities/)
})

test("claude spawn forwards the bounded prompt through stdin", async () => {
  const prompt = "hello from stdin\nwith quotes \"and\" ampersand &"
  const safeEnv: Record<string, string> = {}
  for (const key of ["PATH", "Path", "SystemRoot", "windir", "WINDIR", "PATHEXT", "ComSpec", "TEMP", "TMP"]) {
    const value = process.env[key]
    if (typeof value === "string") safeEnv[key] = value
  }
  const child = createDefaultClaudeCliSpawn()(
    process.execPath,
    ["-e", "let data='';process.stdin.setEncoding('utf8');process.stdin.on('data',c=>data+=c);process.stdin.on('end',()=>process.stdout.write(data));"],
    { cwd: process.cwd(), env: safeEnv, stdin: prompt },
  )
  let out = ""
  await new Promise<void>((resolve) => {
    child.stdout?.on("data", (chunk) => { out += String(chunk) })
    child.on("exit", () => resolve())
    child.on("error", () => resolve())
  })
  assert.equal(out, prompt)
})

test("claude child-process errors preserve cause diagnostics", async () => {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter
    stderr: EventEmitter
    kill: () => boolean
  }
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = () => true
  const collector = createClaudeCliStreamCollector({
    started() {},
    stdout() {},
    stderr() {},
    evidence() {},
    exited() {},
  })
  const resultPromise = runClaudeCliChild(child, collector, {
    controller: new AbortController(),
    timeoutMs: 1_000,
  })
  const error = new Error("spawn claude failed") as Error & { cause?: unknown }
  error.cause = new Error("ENOENT claude.cmd")
  child.emit("error", error)

  const result = await resultPromise
  assert.equal(result.ok, false)
  assert.match(result.ok ? "" : result.error, /spawn claude failed/)
  assert.match(result.ok ? "" : result.error, /ENOENT claude\.cmd/)
})

test("claude cancel awaits exact process-tree termination and ignores a concurrent child exit", async () => {
  let resolveTermination: ((value: boolean) => void) | null = null
  const terminationCalls: Array<{
    env: Readonly<Record<string, string>>
    pid: number
    platform: NodeJS.Platform
  }> = []
  const directKillSignals: Array<NodeJS.Signals | number | string | undefined> = []
  const child = new EventEmitter() as EventEmitter & {
    pid: number
    stdout: EventEmitter
    stderr: EventEmitter
    kill: (signal?: NodeJS.Signals | number | string) => boolean
  }
  child.pid = 43_210
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = (signal) => {
    directKillSignals.push(signal)
    return true
  }
  const collector = createClaudeCliStreamCollector({
    started() {},
    stdout() {},
    stderr() {},
    evidence() {},
    exited() {},
  })
  const controller = new AbortController()
  const resultPromise = runClaudeCliChild(child, collector, {
    controller,
    timeoutMs: null,
    platform: "win32",
    terminateProcessTree(input) {
      terminationCalls.push(input)
      return new Promise<boolean>((resolve) => {
        resolveTermination = resolve
      })
    },
  })

  controller.abort()
  await Promise.resolve()
  assert.deepEqual(terminationCalls, [{
    env: {},
    pid: 43_210,
    platform: "win32",
  }])

  let settled = false
  void resultPromise.then(() => { settled = true })
  child.emit("exit", 0)
  assert.doesNotThrow(() => child.emit("error", new Error("late forced-termination error")))
  await Promise.resolve()
  assert.equal(settled, false)

  assert.ok(resolveTermination)
  resolveTermination(true)
  assert.deepEqual(await resultPromise, { ok: false, error: "claude_cli_aborted" })
  assert.deepEqual(directKillSignals, [])
})

test("claude cancel falls back to one direct kill when process-tree termination fails", async () => {
  let terminationCalls = 0
  const directKillSignals: Array<NodeJS.Signals | number | string | undefined> = []
  const child = new EventEmitter() as EventEmitter & {
    pid: number
    stdout: EventEmitter
    stderr: EventEmitter
    kill: (signal?: NodeJS.Signals | number | string) => boolean
  }
  child.pid = 43_211
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = (signal) => {
    directKillSignals.push(signal)
    return true
  }
  const collector = createClaudeCliStreamCollector({
    started() {},
    stdout() {},
    stderr() {},
    evidence() {},
    exited() {},
  })
  const controller = new AbortController()
  const resultPromise = runClaudeCliChild(child, collector, {
    controller,
    timeoutMs: null,
    platform: "win32",
    terminateProcessTree() {
      terminationCalls += 1
      return false
    },
  })

  controller.abort()

  assert.deepEqual(await resultPromise, { ok: false, error: "claude_cli_process_tree_termination_failed" })
  assert.equal(terminationCalls, 1)
  assert.deepEqual(directKillSignals, ["SIGKILL"])
})

test("claude cancel preserves the prior SIGTERM fallback outside Windows", async () => {
  const directKillSignals: Array<NodeJS.Signals | number | string | undefined> = []
  const child = new EventEmitter() as EventEmitter & {
    pid: number
    stdout: EventEmitter
    stderr: EventEmitter
    kill: (signal?: NodeJS.Signals | number | string) => boolean
  }
  child.pid = 43_214
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = (signal) => {
    directKillSignals.push(signal)
    return true
  }
  const collector = createClaudeCliStreamCollector({
    started() {},
    stdout() {},
    stderr() {},
    evidence() {},
    exited() {},
  })
  const controller = new AbortController()
  const resultPromise = runClaudeCliChild(child, collector, {
    controller,
    timeoutMs: null,
    platform: "linux",
    terminateProcessTree() {
      return false
    },
  })

  controller.abort()

  assert.deepEqual(await resultPromise, { ok: false, error: "claude_cli_aborted" })
  assert.deepEqual(directKillSignals, ["SIGTERM"])
})

test("claude timeout terminates the exact process tree before reporting the timeout", async () => {
  const terminatedPids: number[] = []
  const child = new EventEmitter() as EventEmitter & {
    pid: number
    stdout: EventEmitter
    stderr: EventEmitter
    kill: () => boolean
  }
  child.pid = 43_212
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = () => {
    assert.fail("direct child kill must not run when process-tree termination succeeds")
  }
  const collector = createClaudeCliStreamCollector({
    started() {},
    stdout() {},
    stderr() {},
    evidence() {},
    exited() {},
  })
  const result = await runClaudeCliChild(child, collector, {
    controller: new AbortController(),
    timeoutMs: 10,
    platform: "win32",
    terminateProcessTree(input) {
      terminatedPids.push(input.pid)
      return true
    },
  })

  assert.deepEqual(result, { ok: false, error: "claude_cli_timeout_after_10ms" })
  assert.deepEqual(terminatedPids, [43_212])
})

test("a normal Claude child exit clears its deadline before any late termination can run", async () => {
  let treeCalls = 0
  const directKillSignals: Array<NodeJS.Signals | number | string | undefined> = []
  const child = new EventEmitter() as EventEmitter & {
    pid: number
    stdout: EventEmitter
    stderr: EventEmitter
    kill: (signal?: NodeJS.Signals | number | string) => boolean
  }
  child.pid = 43_218
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = (signal) => {
    directKillSignals.push(signal)
    return true
  }
  const collector = createClaudeCliStreamCollector({
    started() {}, stdout() {}, stderr() {}, evidence() {}, exited() {},
  })
  const resultPromise = runClaudeCliChild(child, collector, {
    controller: new AbortController(),
    timeoutMs: 10,
    platform: "win32",
    terminateProcessTree() {
      treeCalls += 1
      return true
    },
  })
  child.emit("exit", 0)
  assert.deepEqual(await resultPromise, { ok: true, exitCode: 0 })
  await new Promise((resolve) => setTimeout(resolve, 30))
  child.emit("exit", 1)
  assert.equal(treeCalls, 0)
  assert.deepEqual(directKillSignals, [])
})

test("a Claude child error clears its deadline before any late termination can run", async () => {
  let treeCalls = 0
  const directKillSignals: Array<NodeJS.Signals | number | string | undefined> = []
  const child = new EventEmitter() as EventEmitter & {
    pid: number
    stdout: EventEmitter
    stderr: EventEmitter
    kill: (signal?: NodeJS.Signals | number | string) => boolean
  }
  child.pid = 43_219
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = (signal) => {
    directKillSignals.push(signal)
    return true
  }
  const collector = createClaudeCliStreamCollector({
    started() {}, stdout() {}, stderr() {}, evidence() {}, exited() {},
  })
  const resultPromise = runClaudeCliChild(child, collector, {
    controller: new AbortController(),
    timeoutMs: 10,
    platform: "win32",
    terminateProcessTree() {
      treeCalls += 1
      return true
    },
  })
  child.emit("error", new Error("synthetic child error"))
  assert.deepEqual(await resultPromise, { ok: false, error: "synthetic child error" })
  await new Promise((resolve) => setTimeout(resolve, 30))
  child.emit("exit", 0)
  assert.equal(treeCalls, 0)
  assert.deepEqual(directKillSignals, [])
})

test("normal Claude exit clears the tracked former deadline before it can fire", async () => {
  const tracked = installTrackedTimeouts()
  try {
    let treeCalls = 0
    const child = new EventEmitter() as EventEmitter & {
      pid: number; stdout: EventEmitter; stderr: EventEmitter; kill: () => boolean
    }
    child.pid = 43_220
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = () => true
    const result = runClaudeCliChild(child, createClaudeCliStreamCollector({
      started() {}, stdout() {}, stderr() {}, evidence() {}, exited() {},
    }), {
      controller: new AbortController(), timeoutMs: 10, platform: "win32",
      terminateProcessTree() { treeCalls += 1; return true },
    })
    child.emit("exit", 0)
    assert.deepEqual(await result, { ok: true, exitCode: 0 })
    const deadline = tracked.timers.find((timer) => timer.delayMs === 10)
    assert.equal(deadline?.cleared, true)
    for (const timer of tracked.timers) if (!timer.cleared) timer.callback()
    assert.equal(treeCalls, 0)
  } finally {
    tracked.restore()
  }
})

test("Claude child error clears the tracked former deadline before it can fire", async () => {
  const tracked = installTrackedTimeouts()
  try {
    let treeCalls = 0
    const child = new EventEmitter() as EventEmitter & {
      pid: number; stdout: EventEmitter; stderr: EventEmitter; kill: () => boolean
    }
    child.pid = 43_221
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = () => true
    const result = runClaudeCliChild(child, createClaudeCliStreamCollector({
      started() {}, stdout() {}, stderr() {}, evidence() {}, exited() {},
    }), {
      controller: new AbortController(), timeoutMs: 10, platform: "win32",
      terminateProcessTree() { treeCalls += 1; return true },
    })
    child.emit("error", new Error("synthetic child error"))
    assert.deepEqual(await result, { ok: false, error: "synthetic child error" })
    const deadline = tracked.timers.find((timer) => timer.delayMs === 10)
    assert.equal(deadline?.cleared, true)
    for (const timer of tracked.timers) if (!timer.cleared) timer.callback()
    assert.equal(treeCalls, 0)
  } finally {
    tracked.restore()
  }
})

test("claude terminal result fails closed when process-tree cleanup cannot be confirmed", async () => {
  const directKillSignals: Array<NodeJS.Signals | number | string | undefined> = []
  const child = new EventEmitter() as EventEmitter & {
    pid: number
    stdout: EventEmitter
    stderr: EventEmitter
    kill: (signal?: NodeJS.Signals | number | string) => boolean
  }
  child.pid = 43_215
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = (signal) => {
    directKillSignals.push(signal)
    return false
  }
  const collector = createClaudeCliStreamCollector({
    started() {},
    stdout() {},
    stderr() {},
    evidence() {},
    exited() {},
  })
  const resultPromise = runClaudeCliChild(child, collector, {
    controller: new AbortController(),
    timeoutMs: 1_000,
    platform: "win32",
    terminateProcessTree() {
      return false
    },
  })

  child.stdout.emit("data", `${JSON.stringify({
    type: "result",
    session_id: "e737a995-69cc-4d51-b437-8b2b479c3b45",
    result: "provider returned a terminal result",
    is_error: false,
  })}\n`)

  assert.deepEqual(await resultPromise, {
    ok: false,
    error: "claude_cli_process_tree_termination_failed",
  })
  assert.deepEqual(directKillSignals, ["SIGKILL"])
})

test("Claude cancellation reports process-tree cleanup refusal after awaiting cleanup", async () => {
  const controller = new AbortController()
  const directKillSignals: Array<NodeJS.Signals | number | string | undefined> = []
  const child = Object.assign(new EventEmitter(), {
    pid: 43_219, stdout: new EventEmitter(), stderr: new EventEmitter(),
    kill(signal?: NodeJS.Signals | number | string) { directKillSignals.push(signal); return false },
  })
  let finishCleanup: (terminated: boolean) => void = () => { throw new Error("cleanup was not started") }
  const collector = createClaudeCliStreamCollector({
    started() {}, stdout() {}, stderr() {}, evidence() {}, exited() {},
  })
  let settled = false
  const resultPromise = runClaudeCliChild(child, collector, {
    controller, platform: "win32", timeoutMs: null,
    terminateProcessTree: () => new Promise<boolean>((resolve) => { finishCleanup = resolve }),
  }).then((result) => { settled = true; return result })
  controller.abort()
  await Promise.resolve()
  assert.equal(settled, false, "cancellation must wait for process-tree cleanup")
  child.emit("exit", 0)
  finishCleanup(false)
  assert.deepEqual(await resultPromise, { ok: false, error: "claude_cli_process_tree_termination_failed" })
  assert.deepEqual(directKillSignals, ["SIGKILL"])
  assert.equal(child.stdout.listenerCount("data"), 0)
  assert.equal(child.listenerCount("exit"), 0)
})

test("claude terminal result lets the official Windows child finish its natural exit", async () => {
  let terminationCalls = 0
  const directKillSignals: Array<NodeJS.Signals | number | string | undefined> = []
  const emittedStdout: string[] = []
  const emittedStderr: string[] = []
  const emittedEvidence: string[] = []
  const child = new EventEmitter() as EventEmitter & {
    pid: number
    stdout: EventEmitter
    stderr: EventEmitter
    kill: (signal?: NodeJS.Signals | number | string) => boolean
  }
  child.pid = 43_217
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = (signal) => {
    directKillSignals.push(signal)
    return false
  }
  const collector = createClaudeCliStreamCollector({
    started() {},
    stdout(chunk) { emittedStdout.push(chunk) },
    stderr(chunk) { emittedStderr.push(chunk) },
    evidence(item) { emittedEvidence.push(item.content) },
    exited() {},
  })
  const resultPromise = runClaudeCliChild(child, collector, {
    controller: new AbortController(),
    timeoutMs: 2_000,
    platform: "win32",
    async terminateProcessTree() {
      terminationCalls += 1
      await new Promise((resolve) => setTimeout(resolve, 200))
      return false
    },
  })

  child.stdout.emit("data", [
    JSON.stringify({
      type: "result",
      session_id: "b2e61f08-93d3-4965-a4e9-750d808559e6",
      result: "provider returned a terminal result",
      is_error: false,
    }),
    JSON.stringify({
      type: "stream_event",
      event: {
        type: "content_block_delta",
        delta: { type: "text_delta", text: "late output must be ignored" },
      },
    }),
    "",
  ].join("\n"))
  child.stderr.emit("data", "late stderr must be ignored")
  setTimeout(() => child.emit("exit", 0), 350)

  assert.deepEqual(await resultPromise, { ok: true, exitCode: 0 })
  assert.equal(terminationCalls, 0)
  assert.deepEqual(directKillSignals, [])
  assert.equal(collector.getAssistantMessage(), "provider returned a terminal result")
  assert.deepEqual(emittedStdout, [])
  assert.deepEqual(emittedStderr, [])
  assert.equal(collector.getStderrTail(), "")
  assert.equal(emittedEvidence.length, 2)
  assert.doesNotMatch(JSON.stringify(emittedEvidence), /late output must be ignored/)
})

test("claude terminal result preserves successful SIGTERM grace settlement outside Windows", async () => {
  const directKillSignals: Array<NodeJS.Signals | number | string | undefined> = []
  const child = new EventEmitter() as EventEmitter & {
    pid: number
    stdout: EventEmitter
    stderr: EventEmitter
    kill: (signal?: NodeJS.Signals | number | string) => boolean
  }
  child.pid = 43_216
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = (signal) => {
    directKillSignals.push(signal)
    return true
  }
  const collector = createClaudeCliStreamCollector({
    started() {},
    stdout() {},
    stderr() {},
    evidence() {},
    exited() {},
  })
  const resultPromise = runClaudeCliChild(child, collector, {
    controller: new AbortController(),
    timeoutMs: 1_000,
    platform: "linux",
    terminateProcessTree() {
      return false
    },
  })

  child.stdout.emit("data", `${JSON.stringify({
    type: "result",
    session_id: "3b10781b-33cf-4a28-96c6-f237d405bdd6",
    result: "provider returned a terminal result",
    is_error: false,
  })}\n`)

  assert.deepEqual(await resultPromise, { ok: true, exitCode: 0 })
  assert.deepEqual(directKillSignals, ["SIGTERM"])
})

test("claude terminal result preserves the optional pid-less child contract", async () => {
  let terminationCalls = 0
  const directKillSignals: Array<NodeJS.Signals | number | string | undefined> = []
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter
    stderr: EventEmitter
    kill: (signal?: NodeJS.Signals | number | string) => boolean
  }
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = (signal) => {
    directKillSignals.push(signal)
    return true
  }
  const collector = createClaudeCliStreamCollector({
    started() {},
    stdout() {},
    stderr() {},
    evidence() {},
    exited() {},
  })
  const resultPromise = runClaudeCliChild(child, collector, {
    controller: new AbortController(),
    timeoutMs: 1_000,
    platform: "win32",
    terminateProcessTree() {
      terminationCalls += 1
      return false
    },
  })

  child.stdout.emit("data", `${JSON.stringify({
    type: "result",
    session_id: "89907026-b266-4576-ab94-37b46076299a",
    result: "provider returned a terminal result",
    is_error: false,
  })}\n`)

  assert.deepEqual(await resultPromise, { ok: true, exitCode: 0 })
  assert.equal(terminationCalls, 0)
  assert.deepEqual(directKillSignals, ["SIGKILL"])
})

test("claude runner treats stream-json result as terminal when the shim keeps the process open", async () => {
  const terminatedPids: number[] = []
  const child = new EventEmitter() as EventEmitter & {
    pid: number
    stdout: EventEmitter
    stderr: EventEmitter
    kill: () => boolean
  }
  child.pid = 43_213
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = () => {
    assert.fail("direct child kill must not run when process-tree termination succeeds")
  }
  const collector = createClaudeCliStreamCollector({
    started() {},
    stdout() {},
    stderr() {},
    evidence() {},
    exited() {},
  })
  const resultPromise = runClaudeCliChild(child, collector, {
    controller: new AbortController(),
    timeoutMs: 1_000,
    platform: "win32",
    terminateProcessTree(input) {
      terminatedPids.push(input.pid)
      return true
    },
  })

  child.stdout.emit("data", `${JSON.stringify({
    type: "result",
    session_id: "7a530610-d5ad-435a-a903-2cf0f63c78a9",
    result: "MCP-only preview observation completed.",
    is_error: false,
  })}\n`)

  const result = await resultPromise
  collector.finalize()

  assert.deepEqual(result, { ok: true, exitCode: 0 })
  assert.deepEqual(terminatedPids, [43_213])
  assert.equal(collector.getAssistantMessage(), "MCP-only preview observation completed.")
})

test("usage store round-trips per-provider usage and merges patches", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "codevalanche-usage-store-"))
  const env = { CODEVALANCHE_DESKTOP_USAGE_STORE_PATH: path.join(dir, "usage.json") }

  assert.deepEqual(readCodevalancheDesktopUsageSnapshot(env), {})

  writeCodevalancheDesktopProviderUsage("anthropic-cli", {
    fiveHourStatus: "allowed",
    fiveHourResetsAt: 1781472000,
    rateLimitType: "five_hour",
    rateLimitObservedAt: 1781470000000,
    lastTurnInputTokens: 10,
    lastTurnOutputTokens: 146,
    lastTurnCostUsd: 0.013,
  }, env)
  const afterFirst = readCodevalancheDesktopUsageSnapshot(env)
  assert.equal(afterFirst["anthropic-cli"]?.fiveHourStatus, "allowed")
  assert.equal(afterFirst["anthropic-cli"]?.rateLimitType, "five_hour")
  assert.equal(afterFirst["anthropic-cli"]?.rateLimitObservedAt, 1781470000000)
  assert.equal(afterFirst["anthropic-cli"]?.lastTurnOutputTokens, 146)

  // A later turn updates tokens but keeps the last known limit when not re-sent.
  writeCodevalancheDesktopProviderUsage("anthropic-cli", { lastTurnOutputTokens: 5 }, env)
  const afterSecond = readCodevalancheDesktopUsageSnapshot(env)
  assert.equal(afterSecond["anthropic-cli"]?.lastTurnOutputTokens, 5)
  assert.equal(afterSecond["anthropic-cli"]?.fiveHourStatus, "allowed")
  assert.equal(afterSecond["anthropic-cli"]?.rateLimitType, "five_hour")
  // A turn that reports no limit keeps the ORIGINAL observation time, so the
  // carried-forward status stays dated by the turn that really observed it
  // rather than being refreshed by an unrelated token write.
  assert.equal(afterSecond["anthropic-cli"]?.rateLimitObservedAt, 1781470000000)

  writeCodevalancheDesktopProviderUsage("codex", { lastTurnInputTokens: 1, lastTurnOutputTokens: 2 }, env)
  const both = readCodevalancheDesktopUsageSnapshot(env)
  assert.ok(both["anthropic-cli"])
  assert.ok(both["codex"])
  assert.equal(both["codex"]?.rateLimitType, null)
  assert.equal(both["codex"]?.rateLimitObservedAt, null)
})

test("Claude stream collector persists the observed rate-limit window type instead of dropping it", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "codevalanche-usage-store-limit-type-"))
  const env = { CODEVALANCHE_DESKTOP_USAGE_STORE_PATH: path.join(dir, "usage.json") }
  const previousStorePath = process.env.CODEVALANCHE_DESKTOP_USAGE_STORE_PATH
  process.env.CODEVALANCHE_DESKTOP_USAGE_STORE_PATH = env.CODEVALANCHE_DESKTOP_USAGE_STORE_PATH
  try {
    const collector = createClaudeCliStreamCollector({
      started() {},
      stdout() {},
      stderr() {},
      evidence() {},
      exited() {},
    })
    // A non-rejected status ("allowed_warning") must not be discarded just
    // because it never throws: the store should still learn about it.
    collector.ingestStdout(`${JSON.stringify({
      type: "rate_limit_event",
      rate_limit_info: { status: "allowed_warning", resetsAt: 1_787_356_800, rateLimitType: "weekly" },
    })}\n`)
    collector.ingestStdout(`${JSON.stringify({
      type: "result",
      is_error: false,
      result: "ok",
      session_id: "7a530610-d5ad-435a-a903-2cf0f63c78a9",
      usage: { input_tokens: 5, output_tokens: 9 },
    })}\n`)

    const snapshot = readCodevalancheDesktopUsageSnapshot(env)
    assert.equal(snapshot["anthropic-cli"]?.fiveHourStatus, "allowed_warning")
    assert.equal(snapshot["anthropic-cli"]?.rateLimitType, "weekly")
    assert.equal(snapshot["anthropic-cli"]?.fiveHourResetsAt, 1_787_356_800)
    // The limit must carry its own observation time. Without it a status the
    // store keeps carrying forward is undatable, and a days-old warning is
    // indistinguishable from one raised a minute ago.
    const observedAt = snapshot["anthropic-cli"]?.rateLimitObservedAt
    assert.equal(typeof observedAt, "number")
    assert.ok(observedAt !== null && observedAt !== undefined && Math.abs(Date.now() - observedAt) < 60_000)
  } finally {
    if (previousStorePath === undefined) delete process.env.CODEVALANCHE_DESKTOP_USAGE_STORE_PATH
    else process.env.CODEVALANCHE_DESKTOP_USAGE_STORE_PATH = previousStorePath
  }
})

/**
 * The honesty invariant of the observation stamp, driven end to end: REAL
 * collector -> REAL usage store on disk -> REAL panel parser and formatters.
 *
 * `updatedAt` is bumped by every token write, which is exactly why
 * `rateLimitObservedAt` exists: it dates the LIMIT, not the row. The whole
 * value of the field is that it is stamped only on a turn that really read a
 * `rate_limit_event`. Stamping it on every write re-dates a carried-forward
 * status, and once the provider named no reset moment the stamp is the only
 * anchor there is -- so a lapsed warning would classify "current" forever and
 * the panel would state a limit report time that never happened.
 *
 * Nothing here reads the collector's source. The assertions are on the bytes
 * the collector actually wrote and on the copy the live panel actually
 * produces from them, so any spelling of "stamp unconditionally" fails.
 */
test("HONESTY: a turn that observed no rate_limit_event never re-dates the carried-forward limit", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "codevalanche-usage-store-observation-"))
  const storePath = path.join(dir, "usage.json")
  const env = { CODEVALANCHE_DESKTOP_USAGE_STORE_PATH: storePath }
  const previousStorePath = process.env.CODEVALANCHE_DESKTOP_USAGE_STORE_PATH
  const realDateNow = Date.now
  process.env.CODEVALANCHE_DESKTOP_USAGE_STORE_PATH = storePath

  // Built from local components so the rendered datetime below is TZ independent.
  const OBSERVED_AT_MS = new Date(2026, 7, 5, 6, 0, 0, 0).getTime()
  const SIX_HOURS_LATER_MS = OBSERVED_AT_MS + 6 * 60 * 60 * 1_000

  // One CLI run = one collector. Each turn runs at a controlled wall clock so
  // "six hours of quiet work later" is a fact of the run, not of the test host.
  function runTurn(atMs: number, events: Array<Record<string, unknown>>) {
    Date.now = () => atMs
    try {
      const collector = createClaudeCliStreamCollector({
        started() {}, stdout() {}, stderr() {}, evidence() {}, exited() {},
      })
      collector.ingestStdout(`${events.map((event) => JSON.stringify(event)).join("\n")}\n`)
    } finally {
      Date.now = realDateNow
    }
  }

  try {
    // Turn 1 really observes a warning, and the CLI names no reset moment --
    // the shape in which the observation stamp is the ONLY freshness anchor.
    runTurn(OBSERVED_AT_MS, [
      { type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", rateLimitType: "weekly" } },
      { type: "result", is_error: false, result: "ok", usage: { input_tokens: 10, output_tokens: 5 } },
    ])
    const afterObservation = readCodevalancheDesktopUsageSnapshot(env)["anthropic-cli"]
    assert.equal(afterObservation?.fiveHourStatus, "allowed_warning")
    assert.equal(afterObservation?.fiveHourResetsAt, null, "the CLI named no reset moment; none may be invented")
    assert.equal(afterObservation?.rateLimitObservedAt, OBSERVED_AT_MS, "the observing turn must date what it observed")

    // Six hours of quiet work later. This turn reports tokens and nothing else.
    runTurn(SIX_HOURS_LATER_MS, [
      { type: "result", is_error: false, result: "ok", usage: { input_tokens: 3, output_tokens: 2 } },
    ])
    const afterQuietTurn = readCodevalancheDesktopUsageSnapshot(env)["anthropic-cli"]
    assert.equal(afterQuietTurn?.lastTurnInputTokens, 3, "the quiet turn really did write this row")
    assert.equal(afterQuietTurn?.fiveHourStatus, "allowed_warning", "and really did carry the status forward")
    assert.equal(
      afterQuietTurn?.rateLimitObservedAt,
      OBSERVED_AT_MS,
      "a turn that observed no limit must not re-date the limit it did not observe",
    )

    const nowMs = SIX_HOURS_LATER_MS + 60_000
    const freshness = classifyCodevalancheDesktopRateLimitFreshness({
      resetsAtUnixSeconds: afterQuietTurn?.fiveHourResetsAt ?? null,
      observedAtMs: afterQuietTurn?.rateLimitObservedAt ?? null,
      nowMs,
    })
    assert.equal(freshness, "expired", "a six-hour-old unanchored warning cannot be claimed to describe now")
  } finally {
    Date.now = realDateNow
    if (previousStorePath === undefined) delete process.env.CODEVALANCHE_DESKTOP_USAGE_STORE_PATH
    else process.env.CODEVALANCHE_DESKTOP_USAGE_STORE_PATH = previousStorePath
  }
})

test("HONESTY: a limit whose age cannot be established renders as unknown, never as current", () => {
  // The migration shape: a row written before the observation stamp existed,
  // by a provider that named no reset moment either. Nothing dates it, so the
  // only honest answers are "unknown now" and "last reported: unknown".
  const undatable = {
    providerId: "anthropic-cli",
    fiveHourStatus: "allowed_warning",
    fiveHourResetsAt: null,
    rateLimitType: "weekly",
    rateLimitObservedAt: null,
    lastTurnInputTokens: 4,
    lastTurnOutputTokens: 2,
    updatedAt: new Date().toISOString(),
  }
  const freshness = classifyCodevalancheDesktopRateLimitFreshness({
    resetsAtUnixSeconds: undatable.fiveHourResetsAt,
    observedAtMs: undatable.rateLimitObservedAt,
    nowMs: Date.now(),
  })
  assert.equal(freshness, "unknown")
  assert.equal(describeCodevalancheDesktopRateLimitReset({ resetsAtUnixSeconds: undatable.fiveHourResetsAt, nowMs: Date.now() }).kind, "unknown")
})

// ---------------------------------------------------------------------------
// Codex windows, the absent-is-not-zero law, and credential binding.
//
// Program-5 measured the accounting spine as sound and the truth at the edges
// as not. These four pin the edges: the windows Codex reports must survive to
// disk, a field the provider never sent must never arrive as 0, and a cached
// row must not outlive the account it describes.
// ---------------------------------------------------------------------------

test("Codex rate-limit windows survive a store round trip", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "codevalanche-usage-windows-"))
  const env = { CODEVALANCHE_DESKTOP_USAGE_STORE_PATH: path.join(dir, "usage.json") }

  const windows = readCodevalancheDesktopCodexRateLimitWindows({
    rateLimits: {
      primary: { limitName: "five_hour", usedPercent: 42.5, resetsAt: 1_784_067_600 },
      secondary: { limitName: "weekly", usedPercent: 7, resetsInSeconds: 3_600 },
    },
  }, 1_784_000_000_000)

  assert.equal(windows.length, 2)
  assert.equal(windows[0]?.windowName, "five_hour")
  assert.equal(windows[0]?.usedPercent, 42.5)
  assert.equal(windows[0]?.resetsAt, 1_784_067_600)
  // A relative reset is anchored to the observation moment, not left relative.
  assert.equal(windows[1]?.windowName, "weekly")
  assert.equal(windows[1]?.resetsAt, 1_784_000_000 + 3_600)

  writeCodevalancheDesktopProviderUsage("codex", {
    lastTurnInputTokens: 11,
    lastTurnOutputTokens: 22,
    rateLimitWindows: windows,
    planTier: "pro",
    credentialFingerprint: "fingerprint-a",
  }, env)

  const stored = readCodevalancheDesktopUsageSnapshot(env)["codex"]
  assert.deepEqual(stored?.rateLimitWindows, windows)
  assert.equal(stored?.planTier, "pro")

  // A later token-only turn must not wipe the windows it did not re-report.
  writeCodevalancheDesktopProviderUsage("codex", { lastTurnOutputTokens: 33 }, env)
  const carried = readCodevalancheDesktopUsageSnapshot(env)["codex"]
  assert.equal(carried?.lastTurnOutputTokens, 33)
  assert.deepEqual(carried?.rateLimitWindows, windows)
})

test("a window the provider never measured stays unavailable and never becomes 0", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "codevalanche-usage-unavailable-"))
  const env = { CODEVALANCHE_DESKTOP_USAGE_STORE_PATH: path.join(dir, "usage.json") }

  // Codex sent a window with NO percentage and NO reset. Both must read null.
  const windows = readCodevalancheDesktopCodexRateLimitWindows({
    rateLimits: { primary: { limitName: "five_hour" } },
  }, 1_784_000_000_000)
  assert.equal(windows.length, 1)
  assert.equal(windows[0]?.usedPercent, null)
  assert.equal(windows[0]?.resetsAt, null)

  writeCodevalancheDesktopProviderUsage("codex", { rateLimitWindows: windows }, env)
  const stored = readCodevalancheDesktopUsageSnapshot(env)["codex"]
  assert.equal(stored?.rateLimitWindows[0]?.usedPercent, null)
  assert.equal(stored?.rateLimitWindows[0]?.resetsAt, null)
  assert.notEqual(stored?.rateLimitWindows[0]?.usedPercent, 0)
  // Absent token counts are absent too, not zero turns.
  assert.equal(stored?.lastTurnInputTokens, null)
  assert.equal(stored?.planTier, null)

  // A payload with no rateLimits at all reports NO windows rather than one
  // empty window that would render as a measured-at-zero bar.
  assert.deepEqual(readCodevalancheDesktopCodexRateLimitWindows({ turn: { id: "t" } }, 1), [])
  assert.deepEqual(readCodevalancheDesktopCodexRateLimitWindows(null, 1), [])
})

test("a cached usage row does not survive an account switch", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "codevalanche-usage-credential-"))
  const env = { CODEVALANCHE_DESKTOP_USAGE_STORE_PATH: path.join(dir, "usage.json") }

  writeCodevalancheDesktopProviderUsage("codex", {
    fiveHourStatus: "rejected",
    fiveHourResetsAt: 1_784_067_600,
    rateLimitType: "five_hour",
    rateLimitObservedAt: 1_784_000_000_000,
    lastTurnInputTokens: 500,
    planTier: "plus",
    credentialFingerprint: "account-one",
  }, env)
  assert.equal(readCodevalancheDesktopUsageSnapshot(env)["codex"]?.fiveHourStatus, "rejected")

  // The user signs in as somebody else and runs a turn. The old account's
  // "rate limited" must NOT be merged forward onto the new credential.
  writeCodevalancheDesktopProviderUsage("codex", {
    lastTurnInputTokens: 3,
    credentialFingerprint: "account-two",
  }, env)
  const afterSwitch = readCodevalancheDesktopUsageSnapshot(env)["codex"]
  assert.equal(afterSwitch?.credentialFingerprint, "account-two")
  assert.equal(afterSwitch?.fiveHourStatus, null)
  assert.equal(afterSwitch?.fiveHourResetsAt, null)
  assert.equal(afterSwitch?.rateLimitType, null)
  assert.equal(afterSwitch?.planTier, null)
  assert.equal(afterSwitch?.lastTurnInputTokens, 3)

  // And a reader holding the credential in force drops a row that names a
  // different one, even when no run has happened since the switch.
  assert.deepEqual(
    readCodevalancheDesktopUsageSnapshot(env, { credentialFingerprints: { codex: "account-three" } }),
    {},
  )
  // Same credential, or no expectation at all, keeps the row.
  assert.ok(readCodevalancheDesktopUsageSnapshot(env, { credentialFingerprints: { codex: "account-two" } })["codex"])
  assert.ok(readCodevalancheDesktopUsageSnapshot(env, { credentialFingerprints: {} })["codex"])
})

test("credential binding never invents a mismatch it cannot prove", () => {
  const unstamped = {
    "anthropic-cli": {
      providerId: "anthropic-cli",
      fiveHourStatus: "allowed",
      fiveHourResetsAt: null,
      rateLimitType: null,
      rateLimitObservedAt: null,
      rateLimitWindows: [],
      planTier: null,
      credentialFingerprint: null,
      lastTurnInputTokens: null,
      lastTurnOutputTokens: null,
      lastTurnCostUsd: null,
      updatedAt: new Date(0).toISOString(),
    },
  }
  // A row written before the binding existed is not evidence of a switch, so
  // deleting it would destroy a real reading on no evidence.
  assert.ok(bindCodevalancheDesktopUsageSnapshotToCredentials(unstamped, { "anthropic-cli": "x" })["anthropic-cli"])
  assert.ok(bindCodevalancheDesktopUsageSnapshotToCredentials(unstamped, {})["anthropic-cli"])
})

// ---------------------------------------------------------------------------
// THE ANTHROPIC HALF OF THE ACCOUNT-SWITCH DOOR.
//
// The write-time door already refuses to merge one credential's limit status
// onto another's - but only for a writer that NAMES its credential. Codex named
// one; the Claude CLI path named none, so every Anthropic row was written with
// a null fingerprint, the mismatch could never be proven, and the merge carried
// a signed-out account's "Rate limited" onto the account the user just signed
// in as. This drives the REAL collector against two REAL credential files.
// ---------------------------------------------------------------------------

test("ACCOUNT SWITCH: an Anthropic limit status does not survive onto a different credential", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "codevalanche-usage-anthropic-switch-"))
  const storePath = path.join(dir, "usage.json")
  const firstConfigDir = path.join(dir, "claude-account-one")
  const secondConfigDir = path.join(dir, "claude-account-two")
  mkdirSync(firstConfigDir, { recursive: true })
  mkdirSync(secondConfigDir, { recursive: true })
  // Contents are never read by Codevalanche; only the file's identity is observed.
  // Different lengths keep the two identities distinct on every filesystem.
  writeFileSync(path.join(firstConfigDir, ".credentials.json"), "{\"account\":\"one\"}\n", "utf8")
  writeFileSync(path.join(secondConfigDir, ".credentials.json"), "{\"account\":\"number-two\"}\n", "utf8")

  const previousStorePath = process.env.CODEVALANCHE_DESKTOP_USAGE_STORE_PATH
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  process.env.CODEVALANCHE_DESKTOP_USAGE_STORE_PATH = storePath
  const env = { CODEVALANCHE_DESKTOP_USAGE_STORE_PATH: storePath }

  function runTurn(events: Array<Record<string, unknown>>) {
    const collector = createClaudeCliStreamCollector({
      started() {}, stdout() {}, stderr() {}, evidence() {}, exited() {},
    })
    collector.ingestStdout(`${events.map((event) => JSON.stringify(event)).join("\n")}\n`)
  }

  try {
    // Account one hits its weekly limit.
    process.env.CLAUDE_CONFIG_DIR = firstConfigDir
    runTurn([
      { type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "weekly" } },
      { type: "result", is_error: false, result: "ok", usage: { input_tokens: 11, output_tokens: 4 } },
    ])
    const accountOne = readCodevalancheDesktopUsageSnapshot(env)["anthropic-cli"]
    assert.equal(accountOne?.fiveHourStatus, "rejected", "the run really did record account one's limit")
    assert.equal(
      typeof accountOne?.credentialFingerprint,
      "string",
      "an Anthropic row must name the credential that produced it",
    )

    // The user signs out and signs in as somebody else. The next turn reports
    // tokens and no limit at all - exactly the turn the merge carries forward.
    process.env.CLAUDE_CONFIG_DIR = secondConfigDir
    runTurn([
      { type: "result", is_error: false, result: "ok", usage: { input_tokens: 2, output_tokens: 1 } },
    ])
    const accountTwo = readCodevalancheDesktopUsageSnapshot(env)["anthropic-cli"]
    assert.equal(accountTwo?.lastTurnInputTokens, 2, "the second account's turn really did write this row")
    assert.notEqual(
      accountTwo?.credentialFingerprint,
      accountOne?.credentialFingerprint,
      "a different credential file must produce a different fingerprint",
    )
    assert.equal(
      accountTwo?.fiveHourStatus,
      null,
      "one account's rate-limited status must not be shown as the new account's",
    )
    assert.equal(accountTwo?.rateLimitType, null, "nor the window that status named")
  } finally {
    if (previousStorePath === undefined) delete process.env.CODEVALANCHE_DESKTOP_USAGE_STORE_PATH
    else process.env.CODEVALANCHE_DESKTOP_USAGE_STORE_PATH = previousStorePath
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
  }
})

// ---------------------------------------------------------------------------
// THE READ HALF OF THE DOOR, and Law A4 on the value that makes it work.
// ---------------------------------------------------------------------------

test("READ PATH: a usage row belonging to another credential is dropped, not shown", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "codevalanche-usage-read-binding-"))
  const storePath = path.join(dir, "usage.json")
  const configDir = path.join(dir, "claude")
  mkdirSync(configDir, { recursive: true })
  const credentialsPath = path.join(configDir, ".credentials.json")
  writeFileSync(credentialsPath, "{\"account\":\"signed-in-now\"}\n", "utf8")

  const env = {
    CODEVALANCHE_DESKTOP_USAGE_STORE_PATH: storePath,
    CLAUDE_CONFIG_DIR: configDir,
  }
  const inForce = readCodevalancheDesktopClaudeCliUsageCredentialFingerprint(credentialsPath)
  assert.equal(typeof inForce, "string", "the credential in force must be nameable")

  // A row left on disk by the account the user was signed in as BEFORE. No
  // further Claude turn ever runs, so the write-time door never gets a chance.
  writeCodevalancheDesktopProviderUsage("anthropic-cli", {
    fiveHourStatus: "rejected",
    rateLimitType: "weekly",
    credentialFingerprint: "fingerprint-of-the-previous-account",
  }, env)
  assert.equal(
    readCodevalancheDesktopUsageSnapshot(env)["anthropic-cli"]?.fiveHourStatus,
    "rejected",
    "the stale row really is on disk - the drop below is not a vacuous pass",
  )

  // The door every surface reads through.
  const bound = readCodevalancheDesktopUsageSnapshotForCurrentCredentials(env)
  assert.equal(
    bound["anthropic-cli"],
    undefined,
    "a row proven to describe another account must be dropped rather than displayed",
  )

  // And a row that DOES belong to the credential in force still reaches the UI:
  // the door drops foreign rows, it does not empty the panel.
  writeCodevalancheDesktopProviderUsage("anthropic-cli", {
    fiveHourStatus: "allowed",
    credentialFingerprint: inForce,
  }, env)
  assert.equal(
    readCodevalancheDesktopUsageSnapshotForCurrentCredentials(env)["anthropic-cli"]?.fiveHourStatus,
    "allowed",
  )
})

test("A4: a usage credential fingerprint is not a prefix of the credential and is not reversible to it", () => {
  const secret = "sk-ant-oat01-THIS-IS-THE-WHOLE-SECRET-abcdef0123456789"
  const fingerprint = fingerprintCodevalancheDesktopUsageCredential(secret)
  assert.equal(typeof fingerprint, "string")
  const value = fingerprint as string

  // 1. Not a prefix, not a suffix, not a slice, in either direction.
  assert.ok(!secret.startsWith(value), "the fingerprint must not be a prefix of the credential")
  assert.ok(!secret.endsWith(value), "nor a suffix")
  assert.ok(!secret.includes(value), "nor any substring of it")
  assert.ok(!value.includes(secret), "and the credential must not be embedded in the fingerprint")

  // 2. No run of the credential survives. A fingerprint that leaked even a
  //    short window of the secret would narrow an offline search.
  for (let start = 0; start + 6 <= secret.length; start += 1) {
    assert.ok(
      !value.includes(secret.slice(start, start + 6)),
      `no 6-character window of the credential may appear in the fingerprint (offset ${start})`,
    )
  }

  // 3. Opaque and fixed width: the digest cannot carry the credential's
  //    length, its alphabet, or any other structure back out.
  assert.match(value, /^[0-9a-f]{32}$/, "the fingerprint is a fixed-width hex digest")
  assert.equal(
    fingerprintCodevalancheDesktopUsageCredential("a"),
    fingerprintCodevalancheDesktopUsageCredential("a"),
  )
  assert.notEqual(
    fingerprintCodevalancheDesktopUsageCredential("a"),
    fingerprintCodevalancheDesktopUsageCredential("b"),
  )

  // 4. Domain separated: the same material fingerprinted under another domain
  //    is a different value, so rows cannot be correlated with any other log.
  const undomained = createHash("sha256").update(secret, "utf8").digest("hex").slice(0, 32)
  assert.notEqual(value, undomained, "the fingerprint must be domain separated")

  // 5. Nothing to fingerprint is null - which the binder reads as unproven,
  //    never as agreement.
  assert.equal(fingerprintCodevalancheDesktopUsageCredential(null), null)
  assert.equal(fingerprintCodevalancheDesktopUsageCredential("   "), null)
})

test("Claude identity boundary admits the hook frames Claude Code 2.1.247 prints before init", () => {
  // Measured 2026-09-02 on the reference system: with hooks configured the CLI
  // prints system/hook_started (with session_id) and system/hook_response
  // (without one) BEFORE system/init. Every run was refused with
  // claude_cli_stream_identity_required until these were admitted.
  const sessionId = "7a530610-d5ad-435a-a903-2cf0f63c78a9"
  const stdout: string[] = []
  let aborts = 0
  const collector = createClaudeCliStreamCollector({
    started() {},
    stdout(chunk) { stdout.push(chunk) },
    stderr() {},
    evidence() {},
    exited() {},
  }, {
    expectedIdentity: {
      modelId: "claude-fable-5-1",
      sessionId,
      abort: () => { aborts += 1 },
    },
  })

  collector.ingestStdout(`${JSON.stringify({
    type: "system",
    subtype: "hook_started",
    hook_id: "h1",
    hook_name: "SessionStart",
    hook_event: "SessionStart",
    session_id: sessionId,
  })}\n`)
  collector.ingestStdout(`${JSON.stringify({
    type: "system",
    subtype: "hook_response",
    hook_id: "h1",
    hook_name: "SessionStart",
    hook_event: "SessionStart",
    output: "",
    exit_code: 0,
    outcome: "success",
  })}\n`)
  assert.equal(collector.getStreamIdentityFailure(), null)
  assert.equal(aborts, 0)
  assert.deepEqual(stdout, [], "hook frames must not publish assistant text")

  collector.ingestStdout(`${JSON.stringify({
    type: "system",
    subtype: "init",
    session_id: sessionId,
    model: "claude-fable-5-1",
  })}\n`)
  collector.ingestStdout(`${JSON.stringify({
    type: "stream_event",
    event: { type: "content_block_delta", delta: { type: "text_delta", text: "bound after hooks" } },
  })}\n`)
  assert.equal(collector.getStreamIdentityFailure(), null)
  assert.equal(stdout.some((chunk) => chunk.includes("bound after hooks")), true)
})

test("Claude identity boundary still refuses a hook frame that names a foreign session", () => {
  let aborts = 0
  const collector = createClaudeCliStreamCollector({
    started() {},
    stdout() {},
    stderr() {},
    evidence() {},
    exited() {},
  }, {
    expectedIdentity: {
      modelId: "claude-fable-5-1",
      sessionId: "7a530610-d5ad-435a-a903-2cf0f63c78a9",
      abort: () => { aborts += 1 },
    },
  })
  collector.ingestStdout(`${JSON.stringify({
    type: "system",
    subtype: "hook_started",
    session_id: "00000000-0000-4000-8000-000000000000",
  })}\n`)
  assert.equal(collector.getStreamIdentityFailure()?.code, "claude_cli_session_id_mismatch")
  assert.equal(aborts, 1)
})

test("Claude stream collector treats a result as a turn boundary while a follow-up is queued, and as the end otherwise", () => {
  const sessionId = "7a530610-d5ad-435a-a903-2cf0f63c78a9"
  const stdout: string[] = []
  let queued = 1
  const collector = createClaudeCliStreamCollector({
    started() {},
    stdout(chunk) { stdout.push(chunk) },
    stderr() {},
    evidence() {},
    exited() {},
  }, {
    onTurnResult: () => (queued-- > 0 ? "continue" : "finish"),
    expectedIdentity: { modelId: "claude-sonnet-5", sessionId, abort() {} },
  })
  collector.ingestStdout(`${JSON.stringify({ type: "system", subtype: "init", session_id: sessionId, model: "claude-sonnet-5" })}\n`)
  collector.ingestStdout(`${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "first answer", session_id: sessionId, usage: { input_tokens: 10, output_tokens: 5 } })}\n`)
  assert.equal(collector.hasTerminalResult(), false, "a turn boundary with a queued follow-up is not the end of the run")
  collector.ingestStdout(`${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "second answer", session_id: sessionId, usage: { input_tokens: 12, output_tokens: 6 } })}\n`)
  assert.equal(collector.hasTerminalResult(), true, "the turn that ends with nothing queued ends the run")
  const assistantMessage = collector.getAssistantMessage()
  assert.equal(assistantMessage.includes("first answer") && assistantMessage.includes("second answer"), true, "both turns' answers survive as the durable assistant message")
})

// ---------------------------------------------------------------------------
// RC-4 / RC-5 through the REAL collector, not through the envelope module.
//
// The unit tests in codevalanche-studio-harness-telemetry-truth prove the
// envelope contract. These prove the COLLECTOR emits it from the frames Claude
// Code actually prints — the step that was missing when a deterministic 503 was
// retried ten times behind "Running desktop agent".
// ---------------------------------------------------------------------------

test("the collector surfaces every api_retry frame with the typed facade reason", () => {
  const sessionId = "7a530610-d5ad-435a-a903-2cf0f63c78a9"
  const stdout: string[] = []
  const collector = createClaudeCliStreamCollector({
    started() {},
    stdout(chunk) { stdout.push(chunk) },
    stderr() {},
    evidence() {},
    exited() {},
  }, {
    expectedIdentity: {
      modelId: "qwen3.8:27b",
      sessionId,
      abort: () => {},
    },
  })
  collector.ingestStdout(`${JSON.stringify({
    type: "system", subtype: "init", session_id: sessionId, model: "qwen3.8:27b",
  })}\n`)
  // The exact frame shape the installed EXE produced ten times on 2026-09-02.
  collector.ingestStdout(`${JSON.stringify({
    type: "system",
    subtype: "api_retry",
    session_id: sessionId,
    attempt: 1,
    status: 503,
    message: "codevalanche_llama_server_executable_missing: The managed llama-server "
      + "executable is not configured (CODEVALANCHE_MANAGED_LLAMA_SERVER_EXECUTABLE).",
  })}\n`)

  const emitted = stdout
    .flatMap((chunk) => chunk.split(/\r?\n/u))
    .flatMap((line) => {
      const parsed = readCodevalancheHarnessTransportError(line)
      return parsed ? [parsed] : []
    })
  assert.equal(emitted.length, 1, "one retry frame must produce exactly one surfaced error")
  const [error] = emitted
  assert.equal(error?.source, "claude_cli")
  assert.equal(error?.retryable, true, "the harness said it will try again")
  assert.equal(error?.attempt, 1)
  assert.equal(error?.status, 503)
  assert.equal(
    error?.code,
    "codevalanche_llama_server_executable_missing",
    "the typed code embedded in the message text is the reason a user can act on",
  )
  assert.match(error?.reason ?? "", /HTTP 503/u)
})

test("a terminal Claude error is surfaced as NON-retryable with its reason", () => {
  const sessionId = "7a530610-d5ad-435a-a903-2cf0f63c78a9"
  const stdout: string[] = []
  const collector = createClaudeCliStreamCollector({
    started() {},
    stdout(chunk) { stdout.push(chunk) },
    stderr() {},
    evidence() {},
    exited() {},
  })
  collector.ingestStdout(`${JSON.stringify({
    type: "system", subtype: "init", session_id: sessionId, model: "qwen3.8:27b",
  })}\n`)
  // What `x-should-retry: false` produces: no retries at all, one terminal error.
  collector.ingestStdout(`${JSON.stringify({
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    session_id: sessionId,
    status: 503,
    result: "codevalanche_llama_server_executable_missing: runtime executable missing",
  })}\n`)

  const errors = stdout
    .flatMap((chunk) => chunk.split(/\r?\n/u))
    .flatMap((line) => {
      const parsed = readCodevalancheHarnessTransportError(line)
      return parsed ? [parsed] : []
    })
  assert.equal(errors.length, 1)
  assert.equal(errors[0]?.retryable, false, "a terminal error must not read as progress")
  assert.equal(errors[0]?.code, "codevalanche_llama_server_executable_missing")
})

test("the collector publishes a generation rate only when the engine measured one", () => {
  const sessionId = "7a530610-d5ad-435a-a903-2cf0f63c78a9"
  const run = (usage: Record<string, unknown>) => {
    const stdout: string[] = []
    const collector = createClaudeCliStreamCollector({
      started() {},
      stdout(chunk) { stdout.push(chunk) },
      stderr() {},
      evidence() {},
      exited() {},
    })
    collector.ingestStdout(`${JSON.stringify({
      type: "system", subtype: "init", session_id: sessionId, model: "qwen3.8:27b",
    })}\n`)
    collector.ingestStdout(`${JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      session_id: sessionId,
      result: "done",
      usage,
    })}\n`)
    return stdout
      .flatMap((chunk) => chunk.split(/\r?\n/u))
      .flatMap((line) => {
        const parsed = readCodevalancheHarnessGenerationSpeed(line)
        return parsed ? [parsed] : []
      })
  }

  const measured = run({
    input_tokens: 1_204,
    output_tokens: 96,
    codevalanche: { promptTokens: 1_204, promptMs: 3_010, predictedTokens: 96, predictedMs: 4_800 },
  })
  assert.equal(measured.length, 1)
  assert.equal(measured[0]?.predictedTokens, 96)
  assert.equal(measured[0]?.predictedMs, 4_800)

  // Ordinary usage with no engine extension publishes NOTHING — no estimate is
  // derived from token counts and a wall-clock duration.
  assert.deepEqual(run({ input_tokens: 1_204, output_tokens: 96 }), [])
})

// ── Lot fidelitate F-A (9 Oct 2026): the answer is what the model wrote ─────

function createFidelityCollector(options: Parameters<typeof createClaudeCliStreamCollector>[1] = {}) {
  const stdout: string[] = []
  const collector = createClaudeCliStreamCollector({
    started() {},
    stdout(chunk) { stdout.push(chunk) },
    stderr() {},
    evidence() {},
    exited() {},
  }, options)
  const frame = (value: Record<string, unknown>) => collector.ingestStdout(`${JSON.stringify(value)}\n`)
  /** One message as Claude Code writes it: streamed as deltas, then confirmed whole. */
  const message = (id: string, text: string, confirmed = true) => {
    frame({ type: "stream_event", event: { type: "message_start", message: { id } } })
    frame({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } })
    if (confirmed) frame({ type: "assistant", message: { id, model: "claude-sonnet-5", content: [{ type: "text", text }] } })
  }
  const toolCall = (id: string, toolUseId: string) => {
    frame({ type: "assistant", message: { id, model: "claude-sonnet-5", content: [{ type: "tool_use", id: toolUseId, name: "Read", input: { file_path: "a.ts" } }] } })
    frame({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content: "ok" }] } })
  }
  const liveDeltas = () => {
    collector.flushHeldAssistantText()
    return stdout.flatMap((chunk) => chunk.split("\n")).filter(Boolean)
      .map((line) => JSON.parse(line) as { format?: string; itemId?: string; text?: string })
      .filter((line) => line.format === "codevalanche.assistant_delta.v1" && line.text)
  }
  const transportErrors = () => stdout.flatMap((chunk) => chunk.split(/\r?\n/u)).flatMap((line) => {
    const parsed = readCodevalancheHarnessTransportError(line)
    return parsed ? [parsed] : []
  })
  return { collector, frame, message, toolCall, liveDeltas, transportErrors, stdout }
}

const FIDELITY_SESSION = "7a530610-d5ad-435a-a903-2cf0f63c78a9"

test("F1: the durable answer is every text block the turn wrote, in order; its result only checks it", () => {
  const h = createFidelityCollector()
  h.message("msg_1", "I'll read the config, then fix the port.")
  h.toolCall("msg_1", "toolu_1")
  h.message("msg_2", "Found it:\n\n```ts\nconst port = 3000\n```")
  h.message("msg_3", "Gata.")
  // Claude Code's `result` is the last text block of the last message only.
  h.frame({ type: "result", subtype: "success", is_error: false, result: "Gata.", session_id: FIDELITY_SESSION })
  assert.equal(h.collector.getAssistantMessage(), "I'll read the config, then fix the port.\n\nFound it:\n\n```ts\nconst port = 3000\n```\n\nGata.")
  h.collector.finalize({ emitDone: false })
})

test("F1: a message the CLI wrote only whole is shown live and kept, once", () => {
  const h = createFidelityCollector()
  h.frame({ type: "assistant", message: { id: "msg_whole", model: "claude-sonnet-5", content: [{ type: "text", text: "Writing fixture.txt." }, { type: "tool_use", id: "toolu_w", name: "Write", input: {} }] } })
  h.message("msg_end", "Wrote fixture.txt.")
  h.frame({ type: "result", subtype: "success", is_error: false, result: "Wrote fixture.txt.", session_id: FIDELITY_SESSION })
  assert.equal(h.collector.getAssistantMessage(), "Writing fixture.txt.\n\nWrote fixture.txt.")
  assert.deepEqual(h.liveDeltas().map((delta) => [delta.itemId, delta.text]), [
    ["msg_whole", "Writing fixture.txt."],
    ["msg_end", "Wrote fixture.txt."],
  ])
  h.collector.finalize({ emitDone: false })
})

test("F9: a turn continued by a steer keeps every turn's words, the one still open at Stop included", () => {
  const h = createFidelityCollector({ onTurnResult: () => "continue" })
  h.message("msg_t1a", "First I checked the tests.")
  h.message("msg_t1b", "They pass.")
  h.frame({ type: "result", subtype: "success", is_error: false, result: "They pass.", session_id: FIDELITY_SESSION })
  // The steered turn is stopped mid-sentence: no complete frame, no result.
  h.message("msg_t2", "Now adding the second test, which covers", false)
  h.collector.finalize({ emitDone: false })
  assert.equal(h.collector.getAssistantMessage(), "First I checked the tests.\n\nThey pass.\n\nNow adding the second test, which covers")
})

test("F2/F3: an error result is the failure, never the answer; the words before it are the answer", () => {
  const h = createFidelityCollector()
  h.message("msg_1", "Looking at the build output.")
  h.frame({ type: "result", subtype: "success", is_error: true, result: "API Error: 500 {\"type\":\"error\",\"error\":{\"type\":\"api_error\",\"message\":\"Internal server error\"}}", session_id: FIDELITY_SESSION })
  assert.equal(h.collector.getAssistantMessage(), "Looking at the build output.")
  assert.equal(h.collector.getFailure(), "API Error: 500 {\"type\":\"error\",\"error\":{\"type\":\"api_error\",\"message\":\"Internal server error\"}}")
  assert.equal(h.collector.isFailureInCliWords(), true)
  h.collector.finalize({ emitDone: false })
})

test("F3/F4: errors[], api_error_status and api_error_code are the failure's words, verbatim", () => {
  const h = createFidelityCollector()
  h.frame({
    type: "result", subtype: "error_during_execution", is_error: true, session_id: FIDELITY_SESSION,
    errors: ["Stream idle timeout - partial response received", "Retry budget exhausted"],
    api_error_status: 529, api_error_code: "overloaded_error",
  })
  assert.equal(h.collector.getFailure(), "Stream idle timeout - partial response received\nRetry budget exhausted · HTTP 529 · overloaded_error")
  assert.equal(h.collector.isFailureInCliWords(), true)
  // The request failed, so the row says so -- with the CLI's status and words.
  const [terminal, ...rest] = h.transportErrors()
  assert.equal(rest.length, 0)
  assert.equal(terminal?.retryable, false)
  assert.equal(terminal?.status, 529)
  assert.match(terminal?.reason ?? "", /Stream idle timeout - partial response received/u)
  h.collector.finalize({ emitDone: false })
})

test("F4: a turn that ended on its own limit publishes no transport error, and no invented sentence", () => {
  for (const subtype of ["error_max_turns", "error_max_budget_usd"] as const) {
    const h = createFidelityCollector()
    h.message("msg_1", "Working through the list.")
    h.frame({ type: "result", subtype, is_error: true, num_turns: 30, session_id: FIDELITY_SESSION })
    assert.deepEqual(h.transportErrors(), [], subtype)
    assert.equal(h.stdout.some((chunk) => chunk.includes("transport error with no detail")), false, subtype)
    // The CLI's own name for how the turn ended is the failure's text.
    assert.equal(h.collector.getFailure(), subtype)
    assert.equal(h.collector.getAssistantMessage(), "Working through the list.")
    h.collector.finalize({ emitDone: false })
  }
})
