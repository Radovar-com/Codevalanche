import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { spawn } from "node:child_process"
import { PassThrough } from "node:stream"
import { setTimeout as delay } from "node:timers/promises"
import test from "node:test"
import { executeCodevalancheComputerUseTool } from "../../lib/desktop/codevalancheDesktopComputerUseTools.ts"
import { createCodevalancheDesktopComputerUseRuntime, describeComputerUseTransportFailure } from "../../lib/desktop/codevalancheDesktopComputerUseRuntime.ts"
import { createCodevalancheDesktopComputerUseHostClient } from "../../lib/desktop/codevalancheDesktopComputerUseHost.ts"
import { prepareCodevalancheDesktopClaudePermissionBridge, __resetCodevalancheDesktopClaudePermissionBridgeHostForTests } from "../../lib/desktop/codevalancheDesktopClaudePermissionBridge.ts"
import { CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION as version } from "../../lib/desktop/codevalancheDesktopComputerUseProtocol.ts"
import { fixture as controlFixture, admission as controlAdmission, envelope as controlEnvelope, checkpoint as controlCheckpoint } from "../_helpers/computerUseControlHostFixture.mts"

test("an already cancelled tool cannot dispatch native launch", async () => {
  let effects = 0
  const controller = new AbortController()
  controller.abort()
  const result = await executeCodevalancheComputerUseTool({ runId: "run", turnId: "turn", tool: "computer_launch_app", arguments: { appId: "app" }, signal: controller.signal,
    host: { async request(envelope) { effects++; return { protocolVersion: version, requestId: envelope.requestId, response: { type: "app_launched", appId: "app" } } }, async stop() {} },
  })
  assert.equal(result.response.type, "error")
  assert.equal(effects, 0)
})

test("request cancellation while settings is suspended refuses before native dispatch", async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<boolean>()
  let effects = 0
  const runtime = createCodevalancheDesktopComputerUseRuntime({ env: {}, log() {},
    readSettingsEnabled: async () => { entered.resolve(); return release.promise },
    host: { async request(envelope) { effects++; return { protocolVersion: version, requestId: envelope.requestId, response: { type: "app_launched", appId: "app" } } }, async stop() {} },
  })
  runtime.bindRunWorkspace("run", "workspace")
  const controller = new AbortController()
  const pending = runtime.host.request({ protocolVersion: version, requestId: "request", runId: "run", turnId: "turn", request: { type: "launch_app", appId: "app" } }, controller.signal)
  await entered.promise
  controller.abort()
  release.resolve(true)
  assert.equal((await pending).response.type, "error")
  assert.equal(effects, 0)
})

// CU-W02/C02 + EOF contract: kill/exit is never cleanup proof, so a worker that
// was sent an effect keeps its owner and pipes until native cleanup. The
// cancellation itself still settles at once and never labels the effect absent.
test("the host client settles an uncooperative cancelled worker at once, never labels its sent effect absent and keeps its owner", async () => {
  const f = controlFixture()
  f.state.blocked = true
  const controller = new AbortController()
  const pending = f.client.request(controlEnvelope("cancel-me", "launch_app"), controller.signal, controlAdmission)
    .then(() => "unexpected success", error => error)
  try {
    await controlCheckpoint()
    assert.deepEqual(f.state.effectWrites, ["cancel-me"], "the effect reached the worker before cancellation")
    controller.abort()
    const outcome = await Promise.race([pending, delay(100).then(() => "still waiting")])
    assert.ok(outcome instanceof Error, "AbortSignal must not wait for the normal host deadline")
    const described = describeComputerUseTransportFailure(outcome)
    assert.equal(described.code, "interrupted")
    assert.match(described.message, /may.*(?:applied|effect)|unknown/iu)
    assert.equal(f.state.kills, 0, "kill is not owned-input cleanup")
    assert.equal(f.child.stdin.writableEnded, false, "the owner keeps its pipes until cleanup")
  } finally { f.state.blocked = false; await f.client.stop(); await pending }
  assert.equal(f.state.held, false)
  assert.equal(f.state.kills, 0)
})

test("a worker without priority control is refused before any effect and terminated at stop", async () => {
  const events = new EventEmitter()
  const writes: string[] = []
  let killed = false
  const stdin = new PassThrough()
  stdin.on("data", chunk => writes.push(String(chunk)))
  const child = { stdin, stdout: new PassThrough(), stderr: new PassThrough(),
    kill() { killed = true; return true }, once: (event: string, listener: (...args: unknown[]) => void) => events.once(event, listener) }
  const client = createCodevalancheDesktopComputerUseHostClient({ executablePath: "fixture-host", stateDir: "fixture-state", spawnImpl: () => child, requestTimeoutMs: 5000 })
  const controller = new AbortController()
  const outcome = await client.request({ protocolVersion: version, requestId: "cancel-me", runId: "run", turnId: "turn", request: { type: "launch_app", appId: "app" } }, controller.signal)
    .then(() => "unexpected success", error => error)
  assert.ok(outcome instanceof Error)
  assert.match(outcome.message, /computer_use_priority_control_required/u)
  assert.equal(writes.length, 0, "no launch reached a worker without independent control")
  await client.stop()
  assert.equal(killed, true, "a worker that never admitted input is terminated")
})

test("the real Claude MCP cancellation notification reaches the exact Computer Use request", async () => {
  const entered = Promise.withResolvers<void>()
  const cancelled = Promise.withResolvers<void>()
  const bridge = await prepareCodevalancheDesktopClaudePermissionBridge({ runId: "mcp-run", workspaceRoot: process.cwd(), emit: {} as never,
    computerUseHost: {
      request(_envelope, signal) {
        entered.resolve()
        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => { cancelled.resolve(); reject(new Error("fixture_cancelled")) }, { once: true })
        })
      }, async stop() {},
    },
  })
  const server = bridge.mcpServer!
  const child = spawn(server.command, [...server.args], { env: { ...process.env, ...server.env }, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] })
  child.stdout.resume(); child.stderr.resume()
  try {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 17, method: "tools/call", params: { name: "computer_launch_app", arguments: { appId: "app" } } }) + "\n")
    assert.equal(await Promise.race([entered.promise.then(() => true), delay(2000).then(() => false)]), true)
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 17 } }) + "\n")
    assert.equal(await Promise.race([cancelled.promise.then(() => true), delay(1000).then(() => false)]), true, "the notification must abort the native request, not only discard its reply")
  } finally {
    child.kill()
    await bridge.cleanup()
    await __resetCodevalancheDesktopClaudePermissionBridgeHostForTests()
  }
})
