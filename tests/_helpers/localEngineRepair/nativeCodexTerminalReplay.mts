import assert from "node:assert/strict"
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs"
import { rm } from "node:fs/promises"
import http from "node:http"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { CODEVALANCHE_DESKTOP_CODEX_CLI_CLI_VERSION, CODEVALANCHE_DESKTOP_CODEX_CLI_TRUSTED_CLI_SHA256_BY_TARGET } from "../../../lib/desktop/codevalancheDesktopCodexCliIdentity.ts"
import { buildCodevalancheDesktopCodexCliAppServerArgs } from "../../../lib/desktop/codevalancheDesktopCodexCliAppServerContract.ts"
import { createCodevalancheCodexLocalEngineHome } from "../../../lib/desktop/local-models/codexCliLocalEngineHome.ts"
import { qualifyCodexLocalTerminalRuntime } from "../../../lib/desktop/codexCliLocalTerminalContract.ts"
import { CODEVALANCHE_TEST_SANDBOX_PARENT, isCodevalancheSandboxPathConfined } from "../codevalancheTestSandboxProbe.mts"

/**
 * Drives the BUNDLED Codex app-server against an in-process fake of the
 * engine-control facade's Responses wire, with the production argv and the
 * production-written managed-local home (config + immutable catalog).
 *
 * Fidelity to the real facade (`facade_responses.rs`, `facade_terminal.rs`,
 * `runtime.rs`), where it is cheap:
 *   - `response.created` / `response.in_progress`, then `: keep-alive` comments;
 *   - a cut text or reasoning item is CLOSED (`*.done`, `output_item.done`)
 *     before the terminal event; a cut tool call is HELD (no done events);
 *   - a prompt refused before streaming is the typed HTTP 400 JSON
 *     (`context_window_exceeded`); one refused after the heartbeat started is
 *     a `response.failed` renamed to `context_length_exceeded`;
 *   - a cut the loaded window bound keeps `context_length_exceeded` (D8);
 *   - an upstream failure mid-stream is `response.failed` / `server_error`.
 *
 * Containment: everything is written under ONE disposable directory inside the
 * test sandbox parent in `os.tmpdir()`, removed afterwards; the codex child's
 * whole process tree is killed by PID on every exit path; every wait has a
 * deadline.
 */
export type ReplayScenario =
  | "natural" | "tool" | "text-limit" | "reasoning-limit" | "tool-limit"
  | "prompt-too-big" | "prompt-too-big-late" | "limit-and-capacity" | "engine-crash" | "cancel"

const REPLAY_DEADLINE_MS = 30_000
const TEARDOWN_DEADLINE_MS = 10_000
/** Codex's own isolation from the network and the reference profile; NOT product config. */
const REPLAY_ISOLATION_OVERRIDES = ["web_search=\"disabled\"", "check_for_update_on_startup=false", "analytics.enabled=false", "feedback.enabled=false"]

type Notification = { method: string; id?: unknown; params: any }

function withDeadline<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([work, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`native replay: ${label} exceeded ${ms} ms`)), ms) })])
    .finally(() => clearTimeout(timer))
}

/** The whole tree, by the PID this replay started; never by image name. */
function killChildTree(child: ChildProcessWithoutNullStreams): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: TEARDOWN_DEADLINE_MS })
  }
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
}

export async function replayNativeCodex(scenario: ReplayScenario, mode: "baseline" | "honest" = "honest") {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..")
  const binary = path.join(repo, "node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe")
  const trustedSha256 = CODEVALANCHE_DESKTOP_CODEX_CLI_TRUSTED_CLI_SHA256_BY_TARGET["win32:x64"]
  assert.equal(createHash("sha256").update(readFileSync(binary)).digest("hex"), trustedSha256)
  mkdirSync(CODEVALANCHE_TEST_SANDBOX_PARENT, { recursive: true })
  const root = mkdtempSync(path.join(CODEVALANCHE_TEST_SANDBOX_PARENT, "nr-"))
  assert.ok(isCodevalancheSandboxPathConfined(root), `replay root escaped the sandbox parent: ${root}`)
  const workspace = path.join(root, "workspace")
  mkdirSync(workspace)
  let requests = 0, toolCalls = 0, sequence = 0
  const binding = { engineGeneration: 1, modelGeneration: 1, planVersion: "a".repeat(64), contextWindowTokens: 32768 }
  const runId = "b".repeat(64)
  const notifications: Notification[] = []
  const wireEvents: string[] = []
  const headerProblems: string[] = []
  const stderr: string[] = []
  let firstRequest!: () => void
  const requested = new Promise<void>(resolve => { firstRequest = resolve })
  const server = http.createServer((req, res) => {
    req.resume()
    req.on("end", () => {
      if (req.method !== "POST" || !req.url?.endsWith("/responses")) { res.writeHead(404); res.end(); return }
      requests++; firstRequest()
      if (mode === "honest") {
        // Recorded, not asserted here: a throw in a server callback would kill the test process.
        const expect = (name: string, actual: unknown, wanted: unknown) => { if (actual !== wanted) headerProblems.push(`${name}=${String(actual)}`) }
        expect("x-codevalanche-terminal-contract", req.headers["x-codevalanche-terminal-contract"], "v1")
        expect("x-codevalanche-codex-version", req.headers["x-codevalanche-codex-version"], CODEVALANCHE_DESKTOP_CODEX_CLI_CLI_VERSION)
        expect("x-codevalanche-codex-sha256", req.headers["x-codevalanche-codex-sha256"], trustedSha256)
        expect("x-codevalanche-instance-binding", req.headers["x-codevalanche-instance-binding"], JSON.stringify(binding))
        expect("x-codevalanche-run-id", req.headers["x-codevalanche-run-id"], runId)
      }
      if (scenario === "prompt-too-big") {
        // `refuse_upstream`: the typed, permanent 400, before any stream byte.
        const body = JSON.stringify({ error: { message: "The prompt is 40000 tokens, which does not fit this model's effective context window of 32768 tokens. Shorten the prompt or load the model with a larger context.",
          type: "invalid_request_error", code: "context_window_exceeded", effectiveContextTokens: 32768, requestedTokens: 40000 } })
        wireEvents.push("http.400")
        res.writeHead(400, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }); res.end(body); return
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "close" })
      const emit = (type: string, rest: object) => { wireEvents.push(type); res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...rest })}\n\n`) }
      const response = { id: "resp_replay", object: "response", created_at: 1, model: "replay-model", status: "in_progress", output: [] as any[], usage: { input_tokens: 8, output_tokens: 4, total_tokens: 12 } }
      emit("response.created", { response })
      emit("response.in_progress", { response })
      wireEvents.push(": keep-alive"); res.write(": keep-alive\n\n")
      if (scenario === "prompt-too-big-late") {
        // `facade_late_stream_error`, renamed for Codex's typed reader.
        emit("response.failed", { response: { ...response, status: "failed", error: { type: "invalid_request_error", code: "context_length_exceeded", source_code: "context_window_exceeded",
          message: "The prompt is 40000 tokens, which does not fit this model's effective context window of 32768 tokens. Shorten the prompt or load the model with a larger context.", effectiveContextTokens: 32768, requestedTokens: 40000 } } })
        res.end(); return
      }
      const isTool = (scenario === "tool" || scenario === "tool-limit") && requests === 1
      const reasoning = scenario === "reasoning-limit"
      const item: any = isTool ? { id: "fc_replay", type: "function_call", call_id: "call_replay", name: "replay_probe", arguments: "", status: "in_progress" }
        : reasoning ? { id: "rs_replay", type: "reasoning", summary: [], status: "in_progress" }
          : { id: "msg_replay", type: "message", role: "assistant", content: [], status: "in_progress" }
      emit("response.output_item.added", { output_index: 0, item })
      const text = isTool ? (scenario === "tool-limit" ? '{"value":' : '{"value":"complete"}') : "partial replay text"
      if (isTool) { emit("response.function_call_arguments.delta", { item_id: item.id, output_index: 0, delta: text }); item.arguments = text }
      else if (reasoning) { emit("response.reasoning_summary_part.added", { item_id: item.id, output_index: 0, summary_index: 0, part: { type: "summary_text", text: "" } }); emit("response.reasoning_summary_text.delta", { item_id: item.id, output_index: 0, summary_index: 0, delta: text }); item.summary = [{ type: "summary_text", text }] }
      else { emit("response.content_part.added", { item_id: item.id, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } }); emit("response.output_text.delta", { item_id: item.id, output_index: 0, content_index: 0, delta: text }); item.content = [{ type: "output_text", text, annotations: [] }] }
      wireEvents.push(": keep-alive"); res.write(": keep-alive\n\n")
      if (scenario === "cancel") return
      if (scenario === "engine-crash") {
        // The upstream died mid-answer: the facade's `server_error` terminal, nothing closed.
        emit("response.failed", { response: { id: response.id, object: "response", created_at: 1, model: "replay-model", status: "failed", output: [],
          error: { message: "upstream stream ended without [DONE]", type: "server_error", code: "server_error", source_code: null, retryable: false, retryAfterMs: null } } })
        res.end(); return
      }
      const limit = scenario.includes("limit")
      // `close_open_item`: text and reasoning close even on a cut; a managed
      // cut tool call is held (`release_tools(cut = true)`).
      const holdTool = isTool && limit && mode === "honest"
      if (!holdTool) {
        if (isTool) emit("response.function_call_arguments.done", { item_id: item.id, output_index: 0, arguments: text })
        else if (reasoning) {
          emit("response.reasoning_summary_text.done", { item_id: item.id, output_index: 0, summary_index: 0, text })
          emit("response.reasoning_summary_part.done", { item_id: item.id, output_index: 0, summary_index: 0, part: { type: "summary_text", text } })
        } else {
          emit("response.output_text.done", { item_id: item.id, output_index: 0, content_index: 0, text })
          emit("response.content_part.done", { item_id: item.id, output_index: 0, content_index: 0, part: { type: "output_text", text, annotations: [] } })
        }
        item.status = "completed"; emit("response.output_item.done", { output_index: 0, item })
      }
      response.output = [{ ...item, status: limit && mode === "honest" ? "incomplete" : item.status }]
      if (limit && mode === "honest") {
        const filled = scenario === "limit-and-capacity"
        const error = filled
          ? { type: "invalid_request_error", code: "context_length_exceeded", source_code: "context_window_exceeded",
            message: "context_window_exceeded: the model filled its 32768-token context window while answering (30025 prompt + 2743 generated tokens).",
            effectiveContextTokens: 32768, promptTokens: 30025, completionTokens: 2743 }
          : { type: "invalid_request_error", code: "codevalanche_local_answer_incomplete", message: "codevalanche_local_answer_incomplete" }
        emit("response.failed", { response: { ...response, status: "failed", error,
          incomplete_details: { reason: holdTool ? "incomplete_tool_arguments" : "max_output_tokens", capacity_reached: filled, requested_cap_reached: !filled } } })
      } else emit("response.completed", { response: { ...response, status: "completed", ...(limit ? { incomplete_details: { reason: "max_output_tokens" } } : {}) } })
      res.end()
    })
  })
  let child: ChildProcessWithoutNullStreams | null = null
  let localHome: Awaited<ReturnType<typeof createCodevalancheCodexLocalEngineHome>> | null = null
  try {
    await withDeadline(new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve)), TEARDOWN_DEADLINE_MS, "fake facade listen")
    const port = (server.address() as import("node:net").AddressInfo).port
    // The production home writer: the same config, catalog and child env keys a managed-local run gets.
    localHome = await createCodevalancheCodexLocalEngineHome({ baseUrl: `http://127.0.0.1:${port}`, token: "isolated-fake-facade", modelTag: "replay-model",
      rootDir: root, modelContextWindow: binding.contextWindowTokens,
      ...(mode === "honest" ? { instanceBinding: binding, managedRunId: runId, managedTerminalContract: qualifyCodexLocalTerminalRuntime({ version: CODEVALANCHE_DESKTOP_CODEX_CLI_CLI_VERSION, sha256: trustedSha256 }) } : {}) })
    const configToml = readFileSync(path.join(localHome.home, "config.toml"), "utf8")
    // Allowlist: neither credentials nor the owner's user/config directories reach the native child.
    const env: NodeJS.ProcessEnv = { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, CODEX_HOME: localHome.home, USERPROFILE: root, HOME: root, APPDATA: root, LOCALAPPDATA: root, TEMP: root, TMP: root,
      HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1", ALL_PROXY: "http://127.0.0.1:1", NO_PROXY: "127.0.0.1,localhost", DISABLE_AUTOUPDATER: "1", ...localHome.env }
    const argv = [...buildCodevalancheDesktopCodexCliAppServerArgs(), ...REPLAY_ISOLATION_OVERRIDES.flatMap(override => ["-c", override])]
    const spawned = spawn(binary, argv, { cwd: workspace, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true })
    child = spawned
    spawned.stderr.on("data", data => { if (stderr.length < 200) stderr.push(String(data)) })
    let nextId = 1, buffer = ""
    const pending = new Map<number, { resolve: (x: any) => void; reject: (e: Error) => void }>()
    let endTurn!: (x: any) => void
    const ended = new Promise<any>(resolve => { endTurn = resolve })
    const exited = new Promise<void>(resolve => spawned.once("exit", () => resolve()))
    const failed = (error: Error) => { for (const waiter of pending.values()) waiter.reject(error); pending.clear(); endTurn({ status: "replay_child_failed", error: error.message }) }
    spawned.on("error", failed)
    spawned.once("exit", () => failed(new Error("Native replay child exited before a pending RPC completed")))
    const write = (value: object) => { if (spawned.stdin.writable) spawned.stdin.write(`${JSON.stringify(value)}\n`) }
    spawned.stdout.on("data", data => {
      buffer += data.toString()
      while (buffer.includes("\n")) {
        const index = buffer.indexOf("\n"), line = buffer.slice(0, index); buffer = buffer.slice(index + 1)
        let value: any
        try { value = JSON.parse(line) } catch { stderr.push(`non-JSON stdout: ${line.slice(0, 200)}`); continue }
        if (value.method) {
          notifications.push(value)
          if (value.method === "item/tool/call") { toolCalls++; write({ id: value.id, result: { contentItems: [{ type: "inputText", text: "probe complete" }], success: true } }) }
          else if (value.id !== undefined) write({ id: value.id, error: { code: -32601, message: "No executable tools in replay" } })
          if (value.method === "turn/completed") endTurn(value.params.turn)
        } else if (pending.has(value.id)) { const entry = pending.get(value.id)!; pending.delete(value.id); value.error ? entry.reject(new Error(JSON.stringify(value.error))) : entry.resolve(value.result) }
      }
    })
    const deadline = Date.now() + REPLAY_DEADLINE_MS
    const remaining = () => Math.max(1, deadline - Date.now())
    const rpc = (method: string, params: object): Promise<any> => withDeadline(new Promise((resolve, reject) => { const id = nextId++; pending.set(id, { resolve, reject }); write({ id, method, params }) }), remaining(), method)
    await rpc("initialize", { clientInfo: { name: "local_terminal_replay", version: "1" }, capabilities: { experimentalApi: true } })
    write({ method: "initialized", params: {} })
    const started = await rpc("thread/start", { model: "replay-model", cwd: workspace, approvalPolicy: "never", sandbox: "read-only", ephemeral: true, dynamicTools: [{ name: "replay_probe", description: "In-memory replay probe", inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] } }] })
    const turn = await rpc("turn/start", { threadId: started.thread.id, input: [{ type: "text", text: "Replay fixture.", text_elements: [] }] })
    if (scenario === "cancel") {
      await withDeadline(Promise.race([requested, ended]), remaining(), "first facade request")
      await rpc("turn/interrupt", { threadId: started.thread.id, turnId: turn.turn.id })
    }
    const terminal = await withDeadline(ended, remaining(), "turn/completed")
    // Codex may still be writing; the turn's verdict is in, so the child goes now.
    killChildTree(spawned)
    await withDeadline(exited, TEARDOWN_DEADLINE_MS, "codex child exit").catch(() => undefined)
    return { terminal, requests, toolCalls, notifications, wireEvents, headerProblems, argv, configToml, childEnvNames: Object.keys(localHome.env).sort(), stderr }
  } finally {
    if (child) {
      killChildTree(child)
      const current = child
      await withDeadline(new Promise<void>(resolve => { if (current.exitCode !== null || current.signalCode !== null) resolve(); else current.once("exit", () => resolve()) }), TEARDOWN_DEADLINE_MS, "codex child exit").catch(() => undefined)
    }
    server.closeAllConnections()
    await withDeadline(new Promise<void>(resolve => server.close(() => resolve())), TEARDOWN_DEADLINE_MS, "fake facade close").catch(() => undefined)
    await localHome?.dispose().catch(() => undefined)
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
}
