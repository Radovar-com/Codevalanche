import "./_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import {
  __resetCodevalancheDesktopClaudePermissionBridgeHostForTests,
  getCodevalancheDesktopClaudePermissionBridgeHostStats,
  prepareCodevalancheDesktopClaudePermissionBridge,
} from "../lib/desktop/codevalancheDesktopClaudePermissionBridge.ts"

/**
 * BENCHMARK A — the Claude approvals bridge must be reusable, WITHOUT losing an
 * approval.
 *
 * Every run that is not `plan` or `bypassPermissions` used to pay for a fresh
 * `mkdtemp`, a written MCP server script, a new `http.Server` and a `listen()`
 * before the CLI could even be spawned. That is per-turn spawn latency on the
 * exact path the CLI-parity benchmark measures.
 *
 * The expensive parts are shared now: ONE listener and ONE script file for the
 * process. What is emphatically NOT shared is the routing. Each run still gets
 * its own bearer token and its own MCP config, and the token is what resolves
 * which run an approval belongs to.
 *
 * That distinction is the whole risk. A shared server that guessed the run
 * would either hang a run whose approval never arrived, or — far worse — grant
 * one run's approval to another. The tests below are mostly about refusing to
 * do that.
 *
 * #56 (owner GO, 11 Oct 2026): permissions left this bridge (Claude Code asks on
 * stdio, `claudeCliStdioPermissionPrompt.ts`). The same routing now carries the
 * product's tool calls (a peer call below; Computer Use, the browser, the
 * preview), and the same refusals keep one run's call from reaching another.
 */

test.beforeEach(() => __resetCodevalancheDesktopClaudePermissionBridgeHostForTests())
test.after(() => __resetCodevalancheDesktopClaudePermissionBridgeHostForTests())

const emitter = (options: { holdCalls?: boolean } = {}) => {
  const approvals: Array<Record<string, unknown>> = []
  /** The run each peer call reached, in order: the routing under test. */
  const calls: string[] = []
  return {
    approvals,
    calls,
    emit: {
      approvalRequested: (a: Record<string, unknown>) => approvals.push(a),
      stdout() {}, stderr() {}, evidence() {}, started() {}, exited() {},
    } as never,
    peerHost: {
      request(call: { runId: string }, signal?: AbortSignal) {
        calls.push(call.runId)
        if (!options.holdCalls) return Promise.resolve({ ok: true, result: { tasks: [] } })
        return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("peer_call_cancelled")), { once: true }))
      },
    } as never,
  }
}

let callSequence = 0
/** A tool call as the run's MCP server posts it. */
const peerCall = () => ({ kind: "peer", callId: `call_${++callSequence}`, tool: "codevalanche_list_tasks", arguments: {} })

async function post(url: string, token: string, body: unknown): Promise<Response> {
  return await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  })
}

function bridgeUrlAndToken(configPath: string): { url: string; token: string } {
  const config = JSON.parse(readFileSync(configPath, "utf8")) as {
    mcpServers: { codevalanche_permission: { env: Record<string, string> } }
  }
  const env = config.mcpServers.codevalanche_permission.env
  return { url: env.CODEVALANCHE_PERMISSION_URL!, token: env.CODEVALANCHE_PERMISSION_TOKEN! }
}

test("two runs share one listener but never share a token", () => {
  return (async () => {
    const a = await prepareCodevalancheDesktopClaudePermissionBridge({
      runId: "run_a", workspaceRoot: process.cwd(), emit: emitter().emit,
    })
    const b = await prepareCodevalancheDesktopClaudePermissionBridge({
      runId: "run_b", workspaceRoot: process.cwd(), emit: emitter().emit,
    })
    const ca = bridgeUrlAndToken(a.mcpConfigPath)
    const cb = bridgeUrlAndToken(b.mcpConfigPath)

    assert.equal(ca.url, cb.url, "the listener is what gets reused")
    assert.notEqual(ca.token, cb.token, "the token is what keeps the runs apart")
    assert.equal(getCodevalancheDesktopClaudePermissionBridgeHostStats().listeners, 1)
    assert.equal(getCodevalancheDesktopClaudePermissionBridgeHostStats().registeredRuns, 2)

    await a.cleanup()
    await b.cleanup()
  })()
})

test("a tool call reaches the run that owns the token, and no other", async () => {
  const a = emitter()
  const b = emitter()
  const bridgeA = await prepareCodevalancheDesktopClaudePermissionBridge({
    runId: "run_a", workspaceRoot: process.cwd(), emit: a.emit, peerHost: a.peerHost,
  })
  const bridgeB = await prepareCodevalancheDesktopClaudePermissionBridge({
    runId: "run_b", workspaceRoot: process.cwd(), emit: b.emit, peerHost: b.peerHost,
  })
  const ca = bridgeUrlAndToken(bridgeA.mcpConfigPath)

  const answered = await post(ca.url, ca.token, peerCall())
  assert.equal(answered.status, 200)
  await answered.text()

  assert.deepEqual(a.calls, ["run_a"], "run A called and must be the one to answer")
  assert.deepEqual(b.calls, [], "run B must not see another run's call")

  await bridgeA.cleanup()
  await bridgeB.cleanup()
})

test("an unknown token is refused, never routed to whichever run happens to exist", async () => {
  const a = emitter()
  const bridge = await prepareCodevalancheDesktopClaudePermissionBridge({
    runId: "run_a", workspaceRoot: process.cwd(), emit: a.emit, peerHost: a.peerHost,
  })
  const { url } = bridgeUrlAndToken(bridge.mcpConfigPath)

  const response = await post(url, "not-a-real-token", peerCall())
  assert.equal(response.status, 403)
  assert.deepEqual(a.calls, [], "a forged token must not reach a live run")

  await bridge.cleanup()
})

test("a token from a CLEANED-UP run is refused, not inherited by a live one", async () => {
  // The dangerous case a shared listener introduces. Run A ends, run B is still
  // live on the same server, and a late request arrives carrying A's token.
  // Answering it against B would grant B a permission nobody asked for.
  const a = emitter()
  const b = emitter()
  const bridgeA = await prepareCodevalancheDesktopClaudePermissionBridge({
    runId: "run_a", workspaceRoot: process.cwd(), emit: a.emit, peerHost: a.peerHost,
  })
  const bridgeB = await prepareCodevalancheDesktopClaudePermissionBridge({
    runId: "run_b", workspaceRoot: process.cwd(), emit: b.emit, peerHost: b.peerHost,
  })
  const ca = bridgeUrlAndToken(bridgeA.mcpConfigPath)
  await bridgeA.cleanup()

  const response = await post(ca.url, ca.token, peerCall())
  assert.equal(response.status, 403)
  assert.deepEqual(b.calls, [], "a dead run's token must never reach a live run")

  await bridgeB.cleanup()
})

test("cleaning up one run leaves the other run's bridge working", async () => {
  const a = emitter()
  const b = emitter()
  const bridgeA = await prepareCodevalancheDesktopClaudePermissionBridge({
    runId: "run_a", workspaceRoot: process.cwd(), emit: a.emit, peerHost: a.peerHost,
  })
  const bridgeB = await prepareCodevalancheDesktopClaudePermissionBridge({
    runId: "run_b", workspaceRoot: process.cwd(), emit: b.emit, peerHost: b.peerHost,
  })
  await bridgeA.cleanup()

  const cb = bridgeUrlAndToken(bridgeB.mcpConfigPath)
  const answered = await post(cb.url, cb.token, peerCall())
  assert.equal(answered.status, 200)
  await answered.text()

  assert.deepEqual(b.calls, ["run_b"], "run B must still be able to call — this is the no-lost-calls rule")
  await bridgeB.cleanup()
})

test("the listener is released once the last run is gone", async () => {
  const bridge = await prepareCodevalancheDesktopClaudePermissionBridge({
    runId: "run_a", workspaceRoot: process.cwd(), emit: emitter().emit,
  })
  assert.equal(getCodevalancheDesktopClaudePermissionBridgeHostStats().listeners, 1)
  await bridge.cleanup()
  assert.equal(
    getCodevalancheDesktopClaudePermissionBridgeHostStats().listeners,
    0,
    "reuse must not mean an immortal socket",
  )
  assert.equal(getCodevalancheDesktopClaudePermissionBridgeHostStats().registeredRuns, 0)
})

test("#56: a permission request is no longer this bridge's — refused with a message at once, never parked, no card", async () => {
  // AskUserQuestion and every approval are answered on stdio now
  // (tests/codevalanche-claude-stdio-permission-prompt-56.test.mts).
  const a = emitter()
  const bridge = await prepareCodevalancheDesktopClaudePermissionBridge({
    runId: "run_q", workspaceRoot: process.cwd(), emit: a.emit, peerHost: a.peerHost,
  })
  const c = bridgeUrlAndToken(bridge.mcpConfigPath)
  for (const body of [
    { tool_name: "AskUserQuestion", input: { questions: [{ question: "Red or blue?", header: "Color", options: [{ label: "Red" }, { label: "Blue" }], multiSelect: false }] } },
    { tool_name: "Bash", input: { command: "ls" } },
  ]) {
    const response = await post(c.url, c.token, body)
    assert.equal(response.status, 500)
    assert.deepEqual(await response.json(), { message: "claude_permission_bridge_tool_unknown" })
  }
  assert.equal(a.approvals.length, 0, "no card is raised from here any more")
  assert.deepEqual(a.calls, [])
  await bridge.cleanup()
})

test("F3 follow-up: a kept child's token waits while the CLI's own turn is handed over, then reaches only that turn's run", async () => {
  const parked = emitter()
  const own = emitter({ holdCalls: true })
  const parkedPlan = await prepareCodevalancheDesktopClaudePermissionBridge({ runId: "run_parked", workspaceRoot: process.cwd(), emit: parked.emit, peerHost: parked.peerHost })
  const kept = bridgeUrlAndToken(parkedPlan.mcpConfigPath)
  const lease = parkedPlan.lease!()
  await parkedPlan.cleanup()
  lease.route(null)
  const refused = await post(kept.url, kept.token, peerCall())
  assert.equal(refused.status, 500, "no run drives the child: refused, as before")
  await refused.text()

  // The CLI starts a turn by itself: its tool call waits for the run that will show it.
  lease.hold()
  let settled = false
  const waiting = post(kept.url, kept.token, peerCall()).finally(() => { settled = true })
  await new Promise((r) => setTimeout(r, 120))
  assert.equal(settled, false, "held: neither refused nor lost")
  assert.deepEqual(parked.calls, [])
  const ownPlan = await prepareCodevalancheDesktopClaudePermissionBridge({ runId: "run_own", workspaceRoot: process.cwd(), emit: own.emit, peerHost: own.peerHost })
  lease.route(ownPlan)
  await new Promise((r) => setTimeout(r, 120))
  assert.deepEqual(own.calls, ["run_own"], "the run showing the CLI's own turn carries its call")
  assert.deepEqual(parked.calls, [])
  // That run parks the child again and ends: its unfinished call is refused, never left hanging.
  lease.route(null)
  await ownPlan.cleanup()
  assert.equal((await waiting).status, 500)

  // A turn handed to no run (it never started): what waited is refused, as for a parked child.
  lease.hold()
  const unrouted = post(kept.url, kept.token, peerCall())
  await new Promise((r) => setTimeout(r, 60))
  lease.route(null)
  const answer = await unrouted
  assert.equal(answer.status, 500)
  assert.match(String(((await answer.json()) as { message?: string }).message), /claude_permission_bridge_run_ended/u)
  // The child exits mid-hand-over: what waited ends with it (the last token out closes the listener), never hangs.
  lease.hold()
  const orphaned = post(kept.url, kept.token, peerCall()).then((r) => r.status, () => "closed")
  await new Promise((r) => setTimeout(r, 60))
  await lease.release()
  assert.notEqual(await orphaned, 200)
  assert.equal(getCodevalancheDesktopClaudePermissionBridgeHostStats().listeners, 0)
  assert.deepEqual(own.calls, ["run_own"])
})

test("the two MCP launch forms agree for both runs and closing one removes only its file", async () => {
  const { captureClaudeBridgeIsolation } = await import("../scripts/fn3/claude-bridge-isolation.mts")
  assert.deepEqual(await captureClaudeBridgeIsolation(), [
    { listeners: 1, registeredRuns: 2, configs: [true, true] },
    { listeners: 1, registeredRuns: 1, configs: [false, true] },
    { listeners: 0, registeredRuns: 0, configs: [false, false] },
  ])
})
