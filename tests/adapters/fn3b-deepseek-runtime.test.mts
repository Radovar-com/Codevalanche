import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import test from "node:test"

const ROOT = path.resolve(import.meta.dirname, "../..")
const TARGET = process.env.CARGO_TARGET_DIR
assert.ok(TARGET && path.isAbsolute(TARGET), "Set an absolute CARGO_TARGET_DIR before running the DeepSeek transport tests.")
const RUNNER = process.env.FN3B_DEEPSEEK_RUN || path.join(TARGET, "debug", "examples", process.platform === "win32" ? "deepseek_run.exe" : "deepseek_run")
const HELPER = process.env.FN3B_PROCESS_HELPER || path.join(TARGET, "debug", process.platform === "win32" ? "codevalanche-agent-process-host.exe" : "codevalanche-agent-process-host")
const NODE = process.env.FN3B_NODE
assert.ok(NODE && path.isAbsolute(NODE), "Set FN3B_NODE to the pinned Node executable before running the DeepSeek transport tests.")
const AGENT = path.join(ROOT, "tests/fixtures/fn3b-deepseek/runtime-agent.mjs")
const PROMPT = "Citește ANSWER.txt — fără reformulare; ș ț 🦀\nsecond line"
type Json = any
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

function alive(pid: number) { try { process.kill(pid, 0); return true } catch { return false } }
async function assertClosedPids(receipt: Json) {
  assert.equal(typeof receipt.pid, "number", "fixture root PID must be recorded")
  assert.equal(typeof receipt.descendantPid, "number", "fixture descendant PID must be recorded")
  const owned = [receipt.pid, receipt.descendantPid] as number[]
  const deadline = Date.now() + 4_000
  while (owned.some(alive) && Date.now() < deadline) await wait(25)
  const survivors = owned.filter(alive)
  // A failed test still removes only the PIDs recorded by its own disposable
  // fixture. It never kills a name, user process, real harness or model server.
  for (const pid of survivors) { try { process.kill(pid) } catch { /* already gone */ } }
  assert.deepEqual(survivors, [], "owned supervisor left fixture processes alive")
}

async function run(scenario: string, options: Json = {}, changeLaunch?: (launch: Json) => void) {
  assert.ok(existsSync(RUNNER), `Runtime example must be built by parent before testing: ${RUNNER}`)
  assert.ok(existsSync(HELPER), `FN-3a process helper missing: ${HELPER}`)
  assert.ok(existsSync(NODE), `Exact owned Node missing: ${NODE}`)
  const directory = mkdtempSync(path.join(tmpdir(), "fn3b-deepseek-runtime-"))
  const workspace = path.join(directory, "workspace"), sessions = path.join(directory, "sessions"), harness = path.join(directory, "harness")
  const home = path.join(directory, "home"), appdata = path.join(directory, "appdata"), localappdata = path.join(directory, "localappdata")
  const receiptPath = path.join(directory, "receipt.json"), loader = path.join(harness, "noop-loader.mjs"), composition = path.join(harness, "cordis.yml")
  for (const item of [workspace, sessions, harness, home, appdata, localappdata]) mkdirSync(item)
  writeFileSync(loader, "// Deliberate transport-test no-op import.\n")
  writeFileSync(composition, "# Deliberate transport-test placeholder; never upstream configuration.\n")
  writeFileSync(path.join(workspace, "ANSWER.txt"), "FN3B_FIXTURE_SENTINEL\n")
  const launch: Json = {
    node_executable: NODE, process_helper: HELPER,
    entry: { harness_root: harness, acp_bin_path: AGENT, loader_path: loader, composition_path: composition },
    workspace_root: workspace, sessions_root: sessions, selected_model_id: "creator-local:fn3b-runtime-model", engine_base_url: "http://127.0.0.1:18763/v1",
    engine_token: "fn3b-runtime-fixture-token", permission_mode: "edit", credential_custody: {}, additional_directories: [],
    parent_env: { PATH: path.dirname(NODE), SystemRoot: process.env.SystemRoot || "C:/Windows", HOME: home, APPDATA: appdata, LOCALAPPDATA: localappdata,
      FN3B_SCENARIO: scenario, FN3B_RECEIPT: receiptPath, NODE_ENV: "fixture-development", PORT: "45678",
      CODEVALANCHE_SESSION_SECRET: "fixture-app-only", OPENAI_API_KEY: "fixture-app-only",
      CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA: JSON.stringify({ v: 1, added: ["OPENAI_API_KEY"], original: {} }),
    },
  }
  changeLaunch?.(launch)
  const started = Date.now()
  try {
    const raw = execFileSync(RUNNER, [], {
      input: `${JSON.stringify({ launch, runId: "runtime-run-ș", prompt: PROMPT, handshakeTimeoutMs: 2_000, ...options })}\n`,
      encoding: "utf8", windowsHide: true, timeout: 20_000, maxBuffer: 8 * 1024 ** 2,
      env: { PATH: path.dirname(NODE), SystemRoot: process.env.SystemRoot || "C:/Windows", HOME: home, APPDATA: appdata, LOCALAPPDATA: localappdata },
    })
    const output = JSON.parse(raw.trim())
    const receipt = existsSync(receiptPath) ? JSON.parse(readFileSync(receiptPath, "utf8")) : null
    if (receipt) await assertClosedPids(receipt)
    return { output, receipt, elapsedMs: Date.now() - started, launch, loader, composition, workspace, sessions, harness, home, appdata, localappdata }
  } finally {
    if (existsSync(receiptPath)) {
      const receipt = JSON.parse(readFileSync(receiptPath, "utf8"))
      for (const pid of [receipt.pid, receipt.descendantPid]) if (typeof pid === "number" && alive(pid)) { try { process.kill(pid) } catch { /* only exact fixture PID */ } }
    }
    assert.ok(path.resolve(directory).startsWith(path.resolve(tmpdir()) + path.sep), "fixture cleanup escaped temporary parent")
    rmSync(directory, { recursive: true, force: true })
  }
}

function assertClosed(output: Json) { assert.equal(output.closed, true, JSON.stringify(output)); assert.ok(Array.isArray(output.events)) }
function streamed(output: Json) { return output.events.filter((event: Json) => event.kind === "stdout").map((event: Json) => event.value.text).join("") }
function assertFailed(output: Json, pattern: RegExp) { assertClosed(output); assert.equal(output.ok, false); assert.match(`${output.error?.code} ${output.error?.message}`, pattern) }

test("FN-3b real owned Node stdin/stdout preserves UTF-8, exact launch contract and TS-shaped result", async () => {
  const value = await run("success"), { output, receipt, launch } = value
  assertClosed(output); assert.equal(output.ok, true)
  assert.equal(output.output.assistantMessage, "Răspuns ș ț 🦀 — exact.")
  assert.equal(streamed(output), "Răspuns ș ț 🦀 — exact.")
  assert.equal(output.output.worktreePath, value.workspace)
  assert.equal(output.output.exitCode, 0)
  assert.deepEqual(output.output.diffArtifact, { artifactId: "deepseek-harness:runtime-run-ș", format: "unified_diff", content: "" })
  assert.deepEqual(output.output.capabilityManifest, { format: "codevalanche.external_agent.capability_manifest.v1", providerId: "deepseek-harness", modelId: "fn3b-runtime-model", selectedModelId: launch.selected_model_id, executedModelId: "fn3b-runtime-model" })
  assert.equal(output.output.evidenceCount, 0)
  assert.equal(receipt.cwd, value.harness)
  assert.deepEqual(receipt.execArgv, ["--import", pathToFileURL(value.loader).href])
  assert.deepEqual(receipt.argv, [AGENT, "--config", value.composition])
  assert.deepEqual(receipt.frames.filter((frame: Json) => frame.method).map((frame: Json) => ({ method: frame.method, params: frame.params })), [
    { method: "initialize", params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } } } },
    { method: "session/new", params: { cwd: value.workspace, mcpServers: [] } },
    { method: "session/prompt", params: { sessionId: "runtime-session-ș", prompt: [{ type: "text", text: PROMPT }] } },
  ])
  assert.deepEqual(receipt.env, { FN3B_SCENARIO: "success", HOME: value.home, APPDATA: value.appdata, LOCALAPPDATA: value.localappdata,
    DSH_MODEL_API_KEY: launch.engine_token, DSH_MODEL_BASE_URL: launch.engine_base_url, DSH_MODEL_ID: "fn3b-runtime-model",
    DSH_WORKSPACE_ROOT: value.workspace, DSH_SESSIONS_ROOT: value.sessions, DSH_PERMISSION_MODE: "workspace-write" })
  assert.equal(output.events.filter((event: Json) => event.kind === "started").length, 1)
  assert.equal(output.events.filter((event: Json) => event.kind === "exited").length, 1)
  assert.ok(output.events.some((event: Json) => event.kind === "evidence" && event.value.kind === "stream_json"))
})

test("FN-3b a pending permission keeps stdout draining and sends exact explicit decision", async () => {
  const { output, receipt } = await run("approval-stream", { decisions: ["allow_session"] })
  assertClosed(output); assert.equal(output.ok, true)
  assert.equal(output.output.assistantMessage, "Still streaming ș while approval is pending. Decision received.")
  assert.equal(output.output.evidenceCount, 1)
  const permission = output.events.find((event: Json) => event.kind === "permission")
  assert.equal(permission.id, "permission/opaque-ș")
  assert.equal(permission.question.scope, "remote.execute")
  assert.deepEqual(receipt.replies[0].result, { outcome: { outcome: "selected", optionId: "allow_once" } })
})

test("FN-3b unanswered initialize reaches owned timeout and closes descendants", async () => {
  const { output, elapsedMs, receipt } = await run("never-handshake", { handshakeTimeoutMs: 350 })
  assert.ok(receipt)
  assertFailed(output, /timeout|timed out/i)
  assert.ok(elapsedMs < 10_000)
})

test("FN-3b EOF during initialize settles the run and closes remaining own descendant", async () => {
  const { output, receipt } = await run("exit-handshake")
  assert.ok(receipt)
  assertFailed(output, /child_exited|child_failed/i)
})

for (const scenario of ["prompt-hang", "approval-hang"]) {
  test(`FN-3b Stop during ${scenario} cancels without waiting for a response`, async () => {
    const { output, elapsedMs, receipt } = await run(scenario, { cancelAfterMs: 500, decisions: [] })
    assert.ok(receipt)
    assertFailed(output, /cancel/i)
    assert.ok(elapsedMs < 10_000)
    if (scenario === "approval-hang") {
      assert.ok(output.events.some((event: Json) => event.kind === "permission"))
      assert.match(streamed(output), /Still streaming ș/)
      assert.deepEqual(receipt.replies, [])
    }
  })
}

test("FN-3b Stop after completed answer retains successful exact output", async () => {
  const { output } = await run("success", { cancelAfterAnswer: true })
  assertClosed(output); assert.equal(output.ok, true)
  assert.equal(output.output.assistantMessage, "Răspuns ș ț 🦀 — exact.")
})

for (const scenario of ["parserfatal", "duplicatepermission"]) {
  test(`FN-3b fatal ${scenario} closes ownership before caller cleanup`, async () => {
    const { output, receipt } = await run(scenario, { decisions: [] })
    assert.ok(receipt)
    assertClosed(output); assert.equal(output.ok, false)
    assert.equal(output.closedBeforeCleanup, true, "fatal poll returned while process ownership was still live")
  })
}

test("FN-3b empty completion is refused after running the actual transport", async () => {
  const { output } = await run("empty")
  assertFailed(output, /empty_result/)
})

for (const [name, mutate, code] of [
  ["nonexistent explicit Node", (launch: Json) => { launch.node_executable += ".missing" }, "deepseek_harness_node_unavailable"],
  ["foreign model", (launch: Json) => { launch.selected_model_id = "lmstudio:fixture-model" }, "local_harness_engine_only"],
] as const) {
  test(`FN-3b ${name} refuses before creating a process`, async () => {
    const { output, receipt } = await run("success", {}, mutate)
    assert.equal(output.ok, false); assert.equal(output.closed, false)
    assert.equal(output.error.code, code); assert.equal(receipt, null)
  })
}
