import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { PassThrough, Writable } from "node:stream"
import test from "node:test"

import "./helpers/codevalancheLocalizationTestBundles.mts"

import {
  CODEVALANCHE_COMPUTER_USE_HOST_EVENT_REQUEST_ID,
  CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION as version,
  type CodevalancheComputerUseApplication,
  type CodevalancheComputerUseRequestEnvelope,
  type CodevalancheComputerUseResponseEnvelope,
} from "../lib/desktop/codevalancheDesktopComputerUseProtocol.ts"
import type {
  CodevalancheDesktopComputerUseHostEvent,
  CodevalancheDesktopComputerUseHostPort,
} from "../lib/desktop/codevalancheDesktopComputerUseAuthority.ts"
import {
  createCodevalancheDesktopComputerUseHostClient,
  type CodevalancheDesktopComputerUseChild,
} from "../lib/desktop/codevalancheDesktopComputerUseHost.ts"
import {
  createCodevalancheDesktopComputerUseRuntime,
  createLazyCodevalancheDesktopComputerUseHostPort,
  type CodevalancheComputerUseAppApprovalDecision,
} from "../lib/desktop/codevalancheDesktopComputerUseRuntime.ts"
import {
  codevalancheComputerUseModelSeesImages,
  executeCodevalancheComputerUseTool,
  listCodevalancheComputerUseClaudeAllowedToolNames,
  listCodevalancheComputerUseMcpTools,
  readCodevalancheComputerUseSwitch,
  resolveCodevalancheComputerUseToolOffer,
} from "../lib/desktop/codevalancheDesktopComputerUseTools.ts"
import {
  CODEVALANCHE_COMPUTER_USE_APPROVAL_METHOD,
  createCodevalancheComputerUseConversationApprover,
} from "../lib/desktop/codevalancheDesktopComputerUseConversationApproval.ts"
import {
  clearCodevalancheDesktopNativeApprovalsForTest,
  resolveCodevalancheDesktopNativeApproval,
} from "../lib/desktop/codevalancheDesktopNativeApprovalBridge.ts"
import { buildClaudeCliArgs } from "../compat/motor-node/retained-claude/lib/desktop/claudeCliRunHelpers.ts"
import {
  clearCodevalancheWorkspaceComputerUseSession,
  readCodevalancheWorkspaceComputerUseSession,
} from "../lib/codevalanche/workspace/workspaceComputerUseSessionRegistry.ts"
import {
  createEmptyCodevalancheAgentRunState,
  reduceCodevalancheAgentRunState,
} from "../lib/agent/codevalancheAgentRunStateReducer.ts"
import { buildCodevalancheAgentStudioProjection } from "../lib/agent/codevalancheAgentStudioProjection.ts"
import type { CodevalancheAgentEvent } from "../lib/agent/codevalancheAgentPlatformKernel.ts"
import { buildCodevalancheResponseTimelineParts } from "../app/studio/_components/codevalancheResponseTimelineModel.ts"

/**
 * Computer Use, 1:1 with Claude Code's own (owner decision 23 Sep 2026):
 * asked per application at first use, IN THE CONVERSATION; tiers per app
 * category; the grant lasts for the task, and Stop or Esc withdraws it with
 * the UI told; "Always allow" is keyed by the app; no pause per action once an
 * app is approved. And the tools reach only runs that can use them.
 */

// ---------------------------------------------------------------------------
// CU-1: who is offered the tools
// ---------------------------------------------------------------------------

test("CU-1: the tools are offered only when switched on AND the model can see screenshots", () => {
  const offered = resolveCodevalancheComputerUseToolOffer({ hostAvailable: true, featureEnabled: true, modelSeesImages: true })
  assert.equal(offered.registerCodevalancheTools, true)
  assert.equal(offered.reason, "offered")

  const off = resolveCodevalancheComputerUseToolOffer({ hostAvailable: true, featureEnabled: false, modelSeesImages: true })
  assert.deepEqual(off, { implementation: "unavailable", registerCodevalancheTools: false, reason: "switched_off" })

  const blind = resolveCodevalancheComputerUseToolOffer({ hostAvailable: true, featureEnabled: true, modelSeesImages: false })
  assert.deepEqual(blind, { implementation: "unavailable", registerCodevalancheTools: false, reason: "model_cannot_see_images" })

  const noHost = resolveCodevalancheComputerUseToolOffer({ hostAvailable: false, featureEnabled: true, modelSeesImages: true })
  assert.equal(noHost.registerCodevalancheTools, false)
  assert.equal(noHost.reason, "host_unavailable")
})

test("CU-1: text-only models behind Claude Code or Codex are not handed screenshots", () => {
  const sees = (driverId: string, modelId: string) => codevalancheComputerUseModelSeesImages({ driverId, modelId })
  // Models that read images.
  assert.equal(sees("anthropic-cli", "claude-opus-4-7"), true)
  assert.equal(sees("anthropic", "claude-sonnet-4-6"), true)
  assert.equal(sees("codex", "gpt-5.6-sol"), true)
  assert.equal(sees("openai", "gpt-5.2"), true)
  assert.equal(sees("zai", "glm-4.5v"), true)
  assert.equal(sees("lmstudio", "qwen2.5-vl-7b-instruct"), true)
  // Text-only: DeepSeek and GLM gateways, a local text GGUF, unknown drivers.
  assert.equal(sees("deepseek", "deepseek-chat"), false)
  assert.equal(sees("deepseek", "deepseek-reasoner"), false)
  assert.equal(sees("zai", "glm-4.6"), false)
  assert.equal(sees("zai-plan", "glm-4.6"), false)
  assert.equal(sees("creator-local", "qwen3-coder-30b-a3b-q4_k_m"), false)
  // CU-W08 / M-CU::F07: a vision-named model behind the managed engine's
  // text-only facades is a visual alias, not vision.
  assert.equal(sees("creator-local", "qwen2.5-vl-7b-instruct"), false)
  assert.equal(sees("creator-local", "gemma-3-27b-vision"), false)
  assert.equal(sees("lmstudio", "llama-3.1-8b-instruct"), false)
  assert.equal(sees("openai", "o3-mini"), false)
  assert.equal(sees("some-new-driver", "anything"), false)
  assert.equal(sees(null as unknown as string, ""), false)
})

test("CU-1: the switch is read from the port; no port means no Computer Use", async () => {
  assert.equal(await readCodevalancheComputerUseSwitch(undefined), false)
  const port = (readEnabled?: () => Promise<boolean>) => ({
    request: async () => { throw new Error("unused") },
    stop: async () => {},
    ...(readEnabled ? { readEnabled } : {}),
  }) as CodevalancheDesktopComputerUseHostPort
  assert.equal(await readCodevalancheComputerUseSwitch(port(async () => false)), false)
  assert.equal(await readCodevalancheComputerUseSwitch(port(async () => true)), true)
  assert.equal(await readCodevalancheComputerUseSwitch(port(async () => { throw new Error("unreadable") })), false)
  assert.equal(await readCodevalancheComputerUseSwitch(port()), true, "a port that cannot say is taken at its word")
})

test("no pause per action: the Computer Use tools are pre-allowed on Claude Code's command line", () => {
  const names = listCodevalancheComputerUseClaudeAllowedToolNames()
  assert.equal(names.length, listCodevalancheComputerUseMcpTools().length)
  assert.ok(names.includes("mcp__codevalanche_permission__computer_click"))
  assert.ok(names.every((name) => name.startsWith("mcp__codevalanche_permission__computer_")))
  // #56: permissions are asked on stdio; the Computer Use tools are the only pre-allowed ones.
  const args = buildClaudeCliArgs({
    sessionId: "session-1",
    resume: false,
    permissionPromptTool: "stdio",
    preAllowedTools: names,
  })
  const at = args.indexOf("--allowedTools")
  assert.deepEqual(args.slice(at + 1, at + 1 + names.length), names)
  assert.deepEqual(args.slice(at + 1 + names.length, at + 3 + names.length), ["--permission-prompt-tool", "stdio"])
  // Without Computer Use nothing is pre-allowed.
  const plain = buildClaudeCliArgs({ sessionId: "s", resume: false, permissionPromptTool: "stdio" })
  assert.equal(plain.includes("--allowedTools"), false)
  assert.deepEqual(plain.slice(plain.indexOf("--permission-prompt-tool"), plain.indexOf("--permission-prompt-tool") + 2), ["--permission-prompt-tool", "stdio"])
})

// ---------------------------------------------------------------------------
// The model-facing tools
// ---------------------------------------------------------------------------

function recordingPort() {
  const requests: Array<Record<string, unknown>> = []
  const port: CodevalancheDesktopComputerUseHostPort = {
    async request(envelope) {
      requests.push(envelope.request as Record<string, unknown>)
      return {
        protocolVersion: version,
        requestId: envelope.requestId,
        response: envelope.request.type === "observe"
          ? {
              type: "observation",
              observation: {
                id: "observation-1",
                targetId: "window-1",
                capturedAtMs: 1,
                screenshot: { id: "shot", mimeType: "image/png", dataBase64: "cG5n", width: 10, height: 10, originX: 0, originY: 0, scaleFactor: 1 },
                accessibility: { tree: "control=50000 name=\"OK\" [index=1]", focusedElement: null, selectedText: null },
              },
            }
          : { type: "app_opened", name: "Notepad" },
      } as CodevalancheComputerUseResponseEnvelope
    },
    stop: async () => {},
  }
  return { port, requests }
}

test("CU-5/CU-16: begin_session never uses an id the model made up", async () => {
  const { port, requests } = recordingPort()
  await executeCodevalancheComputerUseTool({
    host: port, runId: "run-1", turnId: "turn-1", tool: "computer_begin_session",
    arguments: { appId: "app-1", windowId: "window-1", grantId: "np check 1" },
  }).catch(() => undefined)
  const grantId = String(requests[0]?.grantId)
  assert.notEqual(grantId, "np check 1")
  assert.match(grantId, /^computer-use-grant-[0-9a-f-]{36}$/u, "a minted id Settings can always remove")
})

test("CU-4: the agent's own computer_stop can never pose as the user's Stop", async () => {
  const { port, requests } = recordingPort()
  await executeCodevalancheComputerUseTool({
    host: port, runId: "run-1", turnId: "turn-1", tool: "computer_stop",
    arguments: { sessionId: "session-1", reason: "user_requested" },
  }).catch(() => undefined)
  assert.deepEqual(requests[0], { type: "stop_session", sessionId: "session-1", reason: "agent_requested" })
})

test("CU-12 and CU-13: the element index is usable and an app can be opened by name", async () => {
  const { port, requests } = recordingPort()
  const call = (tool: Parameters<typeof executeCodevalancheComputerUseTool>[0]["tool"], args: Record<string, unknown>) =>
    executeCodevalancheComputerUseTool({ host: port, runId: "run-1", turnId: "turn-1", tool, arguments: args }).catch(() => undefined)
  await call("computer_invoke", { sessionId: "s", targetId: "t", observationId: "o", elementIndex: 3 })
  await call("computer_set_value", { sessionId: "s", targetId: "t", observationId: "o", elementIndex: 4, value: "hello" })
  await call("computer_launch_app", { name: "Notepad" })
  await call("computer_launch_app", { appId: "app-1" })
  assert.deepEqual(requests, [
    { type: "act", sessionId: "s", targetId: "t", observationId: "o", actions: [{ type: "invoke", elementIndex: 3 }] },
    { type: "act", sessionId: "s", targetId: "t", observationId: "o", actions: [{ type: "set_value", elementIndex: 4, value: "hello" }] },
    { type: "open_app", name: "Notepad" },
    { type: "launch_app", appId: "app-1" },
  ])
  await assert.rejects(
    executeCodevalancheComputerUseTool({ host: port, runId: "r", turnId: "t", tool: "computer_invoke", arguments: { sessionId: "s", targetId: "t", observationId: "o", elementIndex: 0 } }),
    /computer_use_elementIndex_invalid/u,
  )
})

test("CU-12: observe honours includeScreenshot and includeAccessibility", async () => {
  const { port } = recordingPort()
  const withoutScreenshot = await executeCodevalancheComputerUseTool({
    host: port, runId: "r", turnId: "t", tool: "computer_observe",
    arguments: { sessionId: "s", includeScreenshot: false },
  })
  assert.equal(withoutScreenshot.response.type, "observation")
  if (withoutScreenshot.response.type !== "observation") return
  assert.equal(withoutScreenshot.response.observation.screenshot, null)
  assert.ok(withoutScreenshot.response.observation.accessibility)
  const withoutTree = await executeCodevalancheComputerUseTool({
    host: port, runId: "r", turnId: "t", tool: "computer_observe",
    arguments: { sessionId: "s", includeAccessibility: false },
  })
  if (withoutTree.response.type !== "observation") throw new Error("observation expected")
  assert.equal(withoutTree.response.observation.accessibility, null)
  assert.ok(withoutTree.response.observation.screenshot)
})

// ---------------------------------------------------------------------------
// The runtime: approvals in the conversation, Stop, Esc, logs, laziness
// ---------------------------------------------------------------------------

let serial = 0

function runtimeFixture(options: {
  enabled?: () => boolean
  alwaysAllowed?: boolean
} = {}) {
  const id = ++serial
  const runId = `one-to-one-run-${id}`
  const workspaceId = `one-to-one-workspace-${id}`
  clearCodevalancheWorkspaceComputerUseSession(workspaceId)
  const app: CodevalancheComputerUseApplication = {
    id: "app-notepad",
    identity: { canonicalId: "windows-exe:notepad.exe", digest: "d".repeat(64) },
    displayName: "Notepad.exe",
    isRunning: true,
    windows: [{ id: "window-1", appId: "app-notepad", title: "Untitled - Notepad", bounds: { x: 0, y: 0, width: 800, height: 600 }, scaleFactor: 1, controlTier: "full" }],
  }
  const rules: Array<Record<string, unknown>> = []
  const hostRequests: Array<Record<string, unknown>> = []
  const logs: Array<{ event: string; fields: Record<string, unknown> }> = []
  const listeners = new Set<(event: CodevalancheDesktopComputerUseHostEvent) => void>()
  let sessionCount = 0
  const allowed = () => options.alwaysAllowed === true || rules.some((rule) => rule.decision === "allow")
  const host: CodevalancheDesktopComputerUseHostPort = {
    async request(envelope) {
      const request = envelope.request
      hostRequests.push({ ...request as Record<string, unknown>, runId: envelope.runId })
      const reply = (response: CodevalancheComputerUseResponseEnvelope["response"]) =>
        ({ protocolVersion: version, requestId: envelope.requestId, response })
      switch (request.type) {
        case "hello":
          return reply({ type: "hello", capabilities: { platform: "windows", capture: true, accessibility: true, input: true, globalEscape: true, screenRecordingPermission: "not_required", accessibilityPermission: "granted" } })
        case "list_apps":
          return reply({ type: "apps", apps: [app] })
        case "list_rules":
          return reply({ type: "rules", rules: rules as never })
        case "upsert_rule":
          rules.push(request.rule as Record<string, unknown>)
          return reply({ type: "rule_updated", rule: request.rule as never, invalidatedSessionIds: [], activeSessionIds: [] })
        case "begin_session":
          if (!allowed()) return reply({ type: "error", error: { code: "app_approval_required", message: "approval", retryable: true } })
          sessionCount += 1
          return reply({ type: "session_started", session: { id: `session-${id}-${sessionCount}`, runId: envelope.runId, turnId: envelope.turnId, target: app.windows[0]!, startedAtMs: 1 } })
        case "observe":
        case "act":
          return reply({
            type: request.type === "observe" ? "observation" : "action_completed",
            observation: { id: `observation-${hostRequests.length}`, targetId: "window-1", capturedAtMs: 1, screenshot: null, accessibility: null },
          })
        case "stop_session":
          return reply({ type: "session_stopped", sessionId: String(request.sessionId), reason: String(request.reason) })
        default:
          return reply({ type: "error", error: { code: "request_invalid", message: `unexpected ${request.type}`, retryable: false } })
      }
    },
    stop: async () => {},
    onEvent(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  const runtime = createCodevalancheDesktopComputerUseRuntime({
    env: {},
    host,
    readSettingsEnabled: async () => options.enabled?.() ?? true,
    approvalTimeoutMs: 10,
    now: () => 1_000,
    log: (event, fields) => { logs.push({ event, fields: { ...fields } }) },
  })
  runtime.bindRunWorkspace(runId, workspaceId)
  let requestSerial = 0
  const request = (body: Record<string, unknown> & { type: string }) => runtime.host.request({
    protocolVersion: version,
    requestId: `one-to-one-${id}-${++requestSerial}`,
    runId,
    turnId: "turn-1",
    request: body,
  } satisfies CodevalancheComputerUseRequestEnvelope)
  const begin = () => request({ type: "begin_session", appId: app.id, windowId: "window-1", grantId: `grant-${id}-${requestSerial + 1}` })
  const asked: Array<{ appDisplayName: string; controlTier: string }> = []
  let answer: (decision: CodevalancheComputerUseAppApprovalDecision) => void = () => {}
  const approver = (question: { appDisplayName: string; controlTier: string }) => {
    asked.push(question)
    return new Promise<CodevalancheComputerUseAppApprovalDecision>((resolve) => { answer = resolve })
  }
  return {
    runtime, runId, workspaceId, rules, hostRequests, logs, asked, request, begin,
    attachConversation: () => runtime.attachRunApprover(runId, approver),
    answer: (decision: CodevalancheComputerUseAppApprovalDecision) => answer(decision),
    emit: (event: CodevalancheDesktopComputerUseHostEvent) => { for (const listener of listeners) listener(event) },
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

test("CU-2: the app question is asked in the conversation, waits without a clock, and Allow resumes the call", async () => {
  const f = runtimeFixture()
  f.attachConversation()
  await f.request({ type: "list_apps" })
  const pending = f.begin()
  await tick()
  assert.deepEqual(f.asked, [{ appDisplayName: "Notepad.exe", controlTier: "full" }])
  const mirrored = readCodevalancheWorkspaceComputerUseSession(f.workspaceId)
  assert.equal(mirrored?.status, "waiting_app_approval")
  assert.equal(mirrored && "pendingDecision" in mirrored ? mirrored.pendingDecision?.answerIn : null, "conversation",
    "the Activity panel only mirrors a question asked in the conversation")

  // The Activity-only timeout (10 ms here) does not apply to a question asked
  // in the conversation: it waits as long as the person takes.
  let settled = false
  void pending.then(() => { settled = true })
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(settled, false, "no clock on a question the person has in front of them")

  f.answer("allow_once")
  const resumed = await pending
  assert.equal(resumed.response.type, "session_started")
  assert.equal(f.rules.length, 1)
  assert.equal(f.rules[0]!.scope, "once", "Allow for this task is scoped to the run")
  assert.equal(f.rules[0]!.sessionId, f.runId)
})

test("CU-5: Always allow writes one rule for the application itself", async () => {
  const f = runtimeFixture()
  f.attachConversation()
  await f.request({ type: "list_apps" })
  const pending = f.begin()
  await tick()
  f.answer("allow_always")
  assert.equal((await pending).response.type, "session_started")
  assert.equal(f.rules[0]!.scope, "always")
  assert.equal(f.rules[0]!.sessionId, null)
  assert.deepEqual(f.rules[0]!.identity, { canonicalId: "windows-exe:notepad.exe", digest: "d".repeat(64) })
})

test("Deny refuses this request and writes no rule (the Deny button used to fail)", async () => {
  const f = runtimeFixture()
  f.attachConversation()
  await f.request({ type: "list_apps" })
  const pending = f.begin()
  await tick()
  f.answer("deny")
  const refused = await pending
  assert.equal(refused.response.type === "error" && refused.response.error.code, "target_denied")
  assert.equal(f.rules.length, 0, "a lasting refusal is the Settings Denied apps list, not a hidden rule")
})

test("a run without a conversation keeps the Activity card and its timeout", async () => {
  const f = runtimeFixture()
  await f.request({ type: "list_apps" })
  const refused = await f.begin()
  assert.equal(refused.response.type === "error" && refused.response.error.code, "interrupted")
  assert.equal(f.asked.length, 0)
})

test("CU-4: after Stop the task must ask again, even for an app that is always allowed", async () => {
  const f = runtimeFixture({ alwaysAllowed: true })
  f.attachConversation()
  await f.request({ type: "list_apps" })
  const first = await f.begin()
  assert.equal(first.response.type, "session_started")
  await f.runtime.stopActiveSession()
  const beginsBefore = f.hostRequests.filter((request) => request.type === "begin_session").length
  const again = f.begin()
  await tick()
  assert.equal(f.asked.length, 1, "Stop withdrew the approval: the person is asked again")
  assert.equal(
    f.hostRequests.filter((request) => request.type === "begin_session").length,
    beginsBefore,
    "nothing reaches the host until the person answers",
  )
  f.answer("allow_once")
  assert.equal((await again).response.type, "session_started")
  // Once answered, the task works without asking again.
  await f.runtime.readSnapshot()
  const stopped = f.hostRequests.find((request) => request.type === "stop_session")
  assert.equal(stopped?.reason, "user_requested", "the host withdraws the task's grant on a user stop")
})

test("CU-8: Esc reaches the desktop: the session ends in the UI and the task asks again", async () => {
  const f = runtimeFixture({ alwaysAllowed: true })
  f.attachConversation()
  await f.request({ type: "list_apps" })
  const started = await f.begin()
  if (started.response.type !== "session_started") throw new Error("session expected")
  assert.equal(readCodevalancheWorkspaceComputerUseSession(f.workspaceId)?.status, "observing")

  f.emit({ type: "session_stopped", sessionId: started.response.session.id, reason: "escape_pressed" })
  assert.equal(f.runtime.readSnapshot().activeSession, null, "Settings stops showing Computer Use as active")
  assert.equal(readCodevalancheWorkspaceComputerUseSession(f.workspaceId)?.status, "stopped", "Activity says Stopped")
  const refused = await f.request({ type: "observe", sessionId: started.response.session.id })
  assert.equal(refused.response.type === "error" && refused.response.error.code, "session_not_found")

  const again = f.begin()
  await tick()
  assert.equal(f.asked.length, 1, "Esc withdrew the approval")
  f.answer("deny")
  await again
})

test("a host that dies takes its session off the screen", async () => {
  const f = runtimeFixture({ alwaysAllowed: true })
  await f.request({ type: "list_apps" })
  assert.equal((await f.begin()).response.type, "session_started")
  f.emit({ type: "host_exited" })
  assert.equal(f.runtime.readSnapshot().activeSession, null)
  assert.equal(readCodevalancheWorkspaceComputerUseSession(f.workspaceId)?.status, "stopped")
})

test("CU-9: the log is bounded and secret-free: sessions, approvals, refusals and counts", async () => {
  const f = runtimeFixture()
  f.attachConversation()
  await f.request({ type: "list_apps" })
  const pending = f.begin()
  await tick()
  f.answer("allow_once")
  const started = await pending
  if (started.response.type !== "session_started") throw new Error("session expected")
  const sessionId = started.response.session.id
  await f.request({ type: "observe", sessionId })
  await f.request({ type: "act", sessionId, targetId: "window-1", observationId: "observation-x", actions: [{ type: "type", text: "my secret password 1234" }] })
  await f.request({ type: "act", sessionId, targetId: "window-1", observationId: "observation-y", actions: [{ type: "click", x: 321, y: 654, button: "left", count: 1 }] })
  for (let index = 0; index < 30; index += 1) await f.request({ type: "nonsense" })
  await f.request({ type: "stop_session", sessionId, reason: "agent_requested" })

  const events = f.logs.map((entry) => entry.event)
  for (const expected of ["computer_use.approval_requested", "computer_use.approval_decided", "computer_use.session_started", "computer_use.refused", "computer_use.session_stopped"]) {
    assert.ok(events.includes(expected), `missing ${expected}: ${events.join(", ")}`)
  }
  assert.equal(events.filter((event) => event === "computer_use.refused").length, 20, "refusals are capped per run")
  const stopped = f.logs.find((entry) => entry.event === "computer_use.session_stopped")!.fields
  assert.equal(stopped.count_type, 1)
  assert.equal(stopped.count_click, 1)
  assert.equal(stopped.refusalsNotLogged, 10)
  const serialized = JSON.stringify(f.logs)
  assert.doesNotMatch(serialized, /secret|password|1234|321|654|Untitled/u, "no typed text, coordinates or window titles")
})

test("CU-14: switched off, a Settings status read answers without starting the host", async () => {
  let created = 0
  const lazy = createLazyCodevalancheDesktopComputerUseHostPort(() => {
    created += 1
    return { request: async () => { throw new Error("unused") }, stop: async () => {} }
  })
  const runtime = createCodevalancheDesktopComputerUseRuntime({ env: {}, host: lazy, readSettingsEnabled: async () => false, log: () => {} })
  runtime.bindRunWorkspace("run-lazy", "workspace-lazy")
  const status = await runtime.status()
  assert.equal(status.enabled, false)
  assert.deepEqual(status.apps, [])
  assert.equal(created, 0, "the host process was not started")
  assert.equal(lazy.isRunning?.(), false)
  const refused = await runtime.host.request({
    protocolVersion: version, requestId: "r1", runId: "run-lazy", turnId: "t", request: { type: "list_apps" },
  })
  assert.equal(refused.response.type === "error" && refused.response.error.code, "unavailable")
  assert.equal(created, 0, "an agent request while off does not start it either")
})

test("CU-14: switched on, the first request starts the host once", async () => {
  let created = 0
  const lazy = createLazyCodevalancheDesktopComputerUseHostPort(() => {
    created += 1
    return {
      request: async (envelope) => ({ protocolVersion: version, requestId: envelope.requestId, response: { type: "apps", apps: [] } }),
      stop: async () => {},
      isRunning: () => true,
    }
  })
  const runtime = createCodevalancheDesktopComputerUseRuntime({ env: {}, host: lazy, readSettingsEnabled: async () => true, log: () => {} })
  runtime.bindRunWorkspace("run-on", "workspace-on")
  assert.equal(created, 0)
  for (let index = 0; index < 3; index += 1) {
    await runtime.host.request({ protocolVersion: version, requestId: `r${index}`, runId: "run-on", turnId: "t", request: { type: "list_apps" } })
  }
  assert.equal(created, 1)
  assert.equal(lazy.isRunning?.(), true)
  assert.equal(await runtime.host.readEnabled?.(), true)
})

// ---------------------------------------------------------------------------
// The host client: events, and a restart budget that recovers
// ---------------------------------------------------------------------------

function fakeChild() {
  const events = new EventEmitter()
  const stdout = new PassThrough()
  const written: string[] = []
  const child = {
    stdin: new Writable({ write(chunk, _encoding, callback) { written.push(String(chunk)); callback() } }),
    stdout,
    stderr: new PassThrough(),
    kill: () => true,
    once: (event: string, listener: (...args: unknown[]) => void) => events.once(event, listener),
  } satisfies CodevalancheDesktopComputerUseChild
  return {
    child,
    written,
    line: (value: unknown) => stdout.write(`${JSON.stringify(value)}\n`),
    exit: () => { events.emit("exit"); setImmediate(() => events.emit("close")) },
  }
}

test("CU-8: an Esc line from the host reaches the listeners and never a waiting request", async () => {
  const children: ReturnType<typeof fakeChild>[] = []
  const client = createCodevalancheDesktopComputerUseHostClient({
    executablePath: "C:/fake/host.exe", stateDir: "C:/fake/state", env: {},
    spawnImpl: () => { const next = fakeChild(); children.push(next); return next.child },
  })
  const seen: CodevalancheDesktopComputerUseHostEvent[] = []
  client.onEvent((event) => seen.push(event))
  const waiting = client.request({ protocolVersion: version, requestId: "req-1", runId: "run", turnId: "turn", request: { type: "hello" } })
  children[0]!.line({
    protocolVersion: version,
    requestId: CODEVALANCHE_COMPUTER_USE_HOST_EVENT_REQUEST_ID,
    response: { type: "session_stopped", sessionId: "session-9", reason: "escape_pressed" },
  })
  children[0]!.line({ protocolVersion: version, requestId: "req-1", response: { type: "apps", apps: [] } })
  assert.equal((await waiting).response.type, "apps", "the reply still reaches its request")
  assert.deepEqual(seen, [{ type: "session_stopped", sessionId: "session-9", reason: "escape_pressed" }])

  children[0]!.exit()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(seen.at(-1), { type: "host_exited" })
  assert.equal(client.isRunning(), false)
  await client.stop()
})

test("CU-14: the restart budget is per window, so a host killed over a long day comes back", async () => {
  let clock = 0
  const children: ReturnType<typeof fakeChild>[] = []
  const client = createCodevalancheDesktopComputerUseHostClient({
    executablePath: "C:/fake/host.exe", stateDir: "C:/fake/state", env: {},
    spawnImpl: () => { const next = fakeChild(); children.push(next); return next.child },
    maxRestarts: 2,
    restartWindowMs: 1_000,
    now: () => clock,
  })
  const hello = (id: string) => client.request({ protocolVersion: version, requestId: id, runId: "run", turnId: "turn", request: { type: "hello" } })
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const refused = assert.rejects(hello(`crash-${attempt}`))
    await new Promise((resolve) => setImmediate(resolve))
    children.at(-1)!.exit()
    await refused
  }
  await assert.rejects(hello("exhausted"), /computer_use_host_unavailable/u, "a crash loop is still stopped")
  clock = 2_000
  const back = hello("next-day")
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(children.length, 4, "after the window the host is started again")
  children.at(-1)!.line({ protocolVersion: version, requestId: "next-day", response: { type: "apps", apps: [] } })
  assert.equal((await back).response.type, "apps")
  await client.stop()
})

// ---------------------------------------------------------------------------
// CU-2: the question in the conversation, end to end through the journal
// ---------------------------------------------------------------------------

test("CU-2: the conversation question is an approval row with the app and its tier", async () => {
  clearCodevalancheDesktopNativeApprovalsForTest()
  const emitted: Array<Record<string, unknown>> = []
  const controller = new AbortController()
  const approver = createCodevalancheComputerUseConversationApprover({
    runId: "run_7",
    harnessId: "claude-code",
    emit: { approvalRequested: (input) => { emitted.push(input as unknown as Record<string, unknown>) } },
    signal: controller.signal,
    newId: () => "fixed",
  })
  const answer = approver({ appDisplayName: "Notepad.exe", controlTier: "full" })
  await tick()
  assert.deepEqual(emitted, [{
    approvalId: "native_computer_use_run_7_fixed",
    scope: "remote.execute",
    nativeRequest: {
      harnessId: "claude-code",
      method: CODEVALANCHE_COMPUTER_USE_APPROVAL_METHOD,
      title: "Use Notepad.exe",
      computerUse: { application: "Notepad.exe", controlTier: "full" },
    },
  }])
  // "Always allow" on the row is the approval route's "batch" grant.
  assert.equal(resolveCodevalancheDesktopNativeApproval({
    runId: "run_7", approvalId: "native_computer_use_run_7_fixed", scope: "remote.execute", decision: "allow_session",
  }), true)
  assert.equal(await answer, "allow_always")

  // The run ending withdraws an unanswered question.
  const unanswered = approver({ appDisplayName: "Paint", controlTier: "full" })
  controller.abort()
  await assert.rejects(unanswered, /native_approval_cancelled/u)
  // A blocked app is never put to the person.
  assert.equal(await approver({ appDisplayName: "Settings", controlTier: "denied" as never }), "deny")

  // The same event, replayed through the journal, becomes the approval row.
  const event = (seq: number, kind: string, payload: unknown) => ({
    v: 1, runId: "run_7", seq, ts: new Date(Date.UTC(2026, 8, 23, 10, 0, seq)).toISOString(), kind, payloadV: 1, payload,
  }) as unknown as CodevalancheAgentEvent
  const events = [
    event(1, "run.started", { actor: { id: "local-user", kind: "local_user" }, permissionSnapshot: [], workspace: { id: "cws", rootRef: "local:C:\\w" } }),
    event(2, "tool.requested", { toolCallId: "external_run_7", capabilityId: "external_agent.run", providerId: "external-agent", input: {} }),
    event(3, "tool.started", { toolCallId: "external_run_7", capabilityId: "external_agent.run", providerId: "external-agent" }),
    event(4, "approval.requested", { ...emitted[0], grant: "ask", boundary: "provider", toolCallId: "external_run_7" }),
  ]
  let state = createEmptyCodevalancheAgentRunState()
  for (const next of events) state = reduceCodevalancheAgentRunState(state, next)
  const projection = buildCodevalancheAgentStudioProjection({ state, events })
  assert.deepEqual(projection.pendingApproval?.computerUse, { application: "Notepad.exe", controlTier: "full" })
  const parts = buildCodevalancheResponseTimelineParts({
    projection,
    runningElapsedMs: 1_000,
    showLiveStatus: true,
    runningReviewCompare: null,
    workspaceRevisionNotice: null,
  } as never)
  const row = parts.find((part) => part.kind === "approval")
  assert.ok(row && row.kind === "approval")
  assert.deepEqual(row.computerUse, { application: "Notepad.exe", controlTier: "full" })
  assert.equal(row.approvalId, "native_computer_use_run_7_fixed")
})
