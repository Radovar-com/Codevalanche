import assert from "node:assert/strict"
import { PassThrough } from "node:stream";
import test from "node:test"
import { CODEVALANCHE_DESKTOP_SECRET_PROVIDERS } from "../../lib/desktop/codevalancheDesktopSecretsClient.ts";
import { CODEVALANCHE_DESKTOP_CHILD_ENV_SECRET_DENYLIST } from "../../lib/desktop/codevalancheDesktopSafeExecutionEnv.ts";

import { CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION, parseCodevalancheComputerUseResponse, projectDurableCodevalancheComputerUseObservation, type CodevalancheComputerUseObservation, type CodevalancheComputerUseResponseEnvelope } from "../../lib/desktop/codevalancheDesktopComputerUseProtocol.ts";
import { createCodevalancheDesktopComputerUseRuntime } from "../../lib/desktop/codevalancheDesktopComputerUseRuntime.ts";

import { readCodevalancheWorkspaceComputerUseSession } from "../../lib/codevalanche/workspace/workspaceComputerUseSessionRegistry.ts";
import { __resetCodevalancheDesktopComputerUseHostForTests, createCodevalancheDesktopComputerUseHostClient, getOrCreateCodevalancheDesktopComputerUseHostClient, type CodevalancheDesktopComputerUseChild } from "../../lib/desktop/codevalancheDesktopComputerUseHost.ts";

test("CU host spawn uses only native prerequisites and explicit state root, excluding all credential spellings", async () => {
  const mixed = (name: string) => [...name].map((letter, index) => index % 2 ? letter.toLowerCase() : letter.toUpperCase()).join("")
  const poisoned = Object.fromEntries([
    ...CODEVALANCHE_DESKTOP_SECRET_PROVIDERS.map(provider => provider.envVar),
    ...CODEVALANCHE_DESKTOP_CHILD_ENV_SECRET_DENYLIST,
    "CLAUDE_CODE_OAUTH_TOKEN", "NODE_OPTIONS", "ARBITRARY_PARENT_SECRET",
  ].flatMap(name => [name, name.toLowerCase(), mixed(name)].map(key => [key, `synthetic-cu-${key}-sentinel`])))
  const source = { ...poisoned, sYsTeMrOoT: "C:/Windows", Temp: "C:/Temp", PATH: "C:/bin", HOME: "/fixture/home", TMPDIR: "/fixture/tmp", LANG: "en_US.UTF-8", CODEX_HOME: "C:/fixture/personal-home", CODEVALANCHE_COMPUTER_USE_STATE_DIR: "untrusted-parent-root" }
  const before = JSON.stringify(source)
  let observed: NodeJS.ProcessEnv | null = null
  const child = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true, once: () => child } satisfies CodevalancheDesktopComputerUseChild
  const client = createCodevalancheDesktopComputerUseHostClient({
    executablePath: "C:/fixture/host.exe", stateDir: "C:/fixture/validated-state", env: source,
    spawnImpl: (executable, args, options) => {
      assert.equal(executable, "C:/fixture/host.exe")
      assert.deepEqual(args, [])
      assert.equal(options.windowsHide, true)
      observed = options.env
      return child
    },
  })
  try {
    assert.ok(observed)
    const actual: NodeJS.ProcessEnv = observed
    const serialized = JSON.stringify(actual)
    for (const sentinel of Object.values(poisoned)) assert.equal(serialized.includes(sentinel), false, "a parent credential reached the CU helper")
    assert.equal(actual.CODEVALANCHE_COMPUTER_USE_STATE_DIR, "C:/fixture/validated-state")
    assert.equal(actual.PATH, undefined)
    assert.equal(actual.CODEX_HOME, undefined)
    if (process.platform === "win32") {
      assert.equal(actual.sYsTeMrOoT, "C:/Windows")
      assert.equal(actual.Temp, "C:/Temp")
    } else {
      assert.equal(actual.HOME, "/fixture/home")
      assert.equal(actual.TMPDIR, "/fixture/tmp")
      assert.equal(actual.LANG, "en_US.UTF-8")
    }
    assert.equal(JSON.stringify(source), before)
  } finally { await client.stop() }
})

function observation(id: string): CodevalancheComputerUseObservation {
  return {
    id,
    targetId: "target-1",
    capturedAtMs: 1_788_048_000_000,
    screenshot: {
      id: `shot-${id}`,
      mimeType: "image/png",
      dataBase64: "iVBORw0KGgoAAAANSUhEUg==",
      width: 1440,
      height: 900,
      originX: 0,
      originY: 0,
      scaleFactor: 1,
    },
    accessibility: {
      tree: "button Calculate [index=1]",
      focusedElement: null,
      selectedText: null,
    },
  }
}

test("response parser rejects an unknown native protocol version", () => {
  assert.throws(
    () => parseCodevalancheComputerUseResponse({
      protocolVersion: "codevalanche.computer-use@2",
      requestId: "request-1",
      response: { type: "shutdown" },
    }),
    /computer_use_protocol_mismatch/,
  )
})

test("response parser refuses incomplete Computer Use objects before the runtime dereferences them", () => {
  const envelope = (response: unknown) => ({
    protocolVersion: CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION,
    requestId: "request-malformed",
    response,
  })
  for (const response of [
    { type: "hello", capabilities: {} },
    { type: "apps", apps: [42] },
    { type: "windows", windows: [42] },
    { type: "rules", rules: [42] },
    { type: "rule_updated", rule: {}, invalidatedSessionIds: [], activeSessionIds: [] },
    { type: "error", error: { code: "future_or_typo", message: "invalid enum", retryable: false } },
    { type: "session_started", session: {} },
    { type: "session_started", session: { id: "session-1", runId: "run-1", turnId: "turn-1", target: {}, startedAtMs: 1 } },
    { type: "session_started", session: { id: "session-1", runId: "run-1", turnId: "turn-1",
      target: { id: "window-1", appId: "app-1", title: null, bounds: {}, scaleFactor: 1, controlTier: "full" }, startedAtMs: 1 } },
    { type: "apps", apps: [{ id: "app-1", identity: {}, displayName: "App", isRunning: true, windows: [] }] },
  ]) {
    assert.throws(() => parseCodevalancheComputerUseResponse(envelope(response)), /computer_use_response_invalid/u,
      JSON.stringify(response))
  }
  const target = { id: "window-1", appId: "app-1", title: null,
    bounds: { x: 0, y: 0, width: 800, height: 600 }, scaleFactor: 1, controlTier: "full", futureField: true }
  const valid = parseCodevalancheComputerUseResponse(envelope({ type: "session_started", session: {
    id: "session-1", runId: "run-1", turnId: "turn-1", target, startedAtMs: 1, futureField: true,
  } }))
  assert.equal(valid.response.type, "session_started")
  if (valid.response.type === "session_started") assert.equal(valid.response.session.target.appId, "app-1")
  assert.equal(parseCodevalancheComputerUseResponse(envelope({ type: "hello", capabilities: {
    platform: "windows", capture: true, accessibility: true, input: true, globalEscape: true,
    screenRecordingPermission: "not_required", accessibilityPermission: "granted", futureField: "ignored",
  } })).response.type, "hello")
  const apps = parseCodevalancheComputerUseResponse(envelope({ type: "apps", apps: [{
    id: "app-1", identity: { canonicalId: "app.example", digest: "digest-1" },
    displayName: "App", isRunning: true, windows: [target], futureField: "ignored",
  }] }))
  assert.equal(apps.response.type, "apps")
  if (apps.response.type === "apps") assert.equal(apps.response.apps[0]?.windows[0]?.appId, "app-1")
  assert.equal(parseCodevalancheComputerUseResponse(envelope({ type: "apps", apps: [] })).response.type, "apps")
  assert.equal(parseCodevalancheComputerUseResponse(envelope({ type: "windows", windows: [target] })).response.type, "windows")
  const rule = { grantId: "grant-1", identity: { canonicalId: "app.example", digest: "digest-1" },
    displayName: "App", controlTier: "full", decision: "allow", scope: "session",
    sessionId: null, approvedAtMs: 1, revokedAtMs: null, futureField: "ignored" }
  assert.equal(parseCodevalancheComputerUseResponse(envelope({ type: "rules", rules: [rule] })).response.type, "rules")
  assert.equal(parseCodevalancheComputerUseResponse(envelope({ type: "rule_updated", rule,
    invalidatedSessionIds: [], activeSessionIds: [] })).response.type, "rule_updated")
  assert.equal(parseCodevalancheComputerUseResponse(envelope({ type: "error", error: {
    code: "unavailable", message: "Host unavailable", retryable: true, futureField: "ignored",
  } })).response.type, "error")
})

test("durable observation projection never contains screenshot or accessibility bytes", () => {
  const durable = projectDurableCodevalancheComputerUseObservation(observation("observation-1"))
  const serialized = JSON.stringify(durable)

  assert.equal(serialized.includes("iVBOR"), false)
  assert.equal(serialized.includes("button Calculate"), false)
  assert.deepEqual(durable, {
    id: "observation-1",
    targetId: "target-1",
    capturedAtMs: 1_788_048_000_000,
    screenshot: {
      id: "shot-observation-1",
      mimeType: "image/png",
      width: 1440,
      height: 900,
      originX: 0,
      originY: 0,
      scaleFactor: 1,
    },
    accessibilityAvailable: true,
  })
})

test("live runtime parks app approval without input and releases it on Stop", async () => {
  const runId = "run-live-approval"
  const workspaceId = "workspace-live-approval"
  const grantId = "grant-missing"
  const nativeRequests: string[] = []
  const runtime = createCodevalancheDesktopComputerUseRuntime({
    env: {},
    readSettingsEnabled: async () => true,
    host: {
      async request(envelope): Promise<CodevalancheComputerUseResponseEnvelope> {
        nativeRequests.push(envelope.request.type)
        if (envelope.request.type === "list_apps") return { protocolVersion: CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION, requestId: envelope.requestId, response: { type: "apps", apps: [{ id: "app-1", displayName: "Fixture", identity: { canonicalId: "fixture", digest: "a".repeat(64) }, isRunning: true,
            windows: [{ id: "window-1", appId: "app-1", title: "Fixture", bounds: { x: 0, y: 0, width: 100, height: 100 }, scaleFactor: 1, controlTier: "full" }] }] } }
        return {
          protocolVersion: CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION,
          requestId: envelope.requestId,
          response: {
            type: "error",
            error: {
              code: "app_approval_required",
              message: "Computer Use requires approval for this application.",
              retryable: true,
            },
          },
        }
      },
      stop: async () => undefined,
    },
  })
  runtime.bindRunWorkspace(runId, workspaceId)
  const pending = runtime.host.request({
    protocolVersion: CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION,
    requestId: "request-1",
    runId,
    turnId: "turn-1",
    request: { type: "begin_session", appId: "app-1", windowId: "window-1", grantId },
  })
  for (let tick = 0; tick < 50 && !readCodevalancheWorkspaceComputerUseSession(workspaceId)?.pendingDecision; tick++) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  const decision = readCodevalancheWorkspaceComputerUseSession(workspaceId)?.pendingDecision
  assert.ok(decision?.nonce)
  assert.notEqual(decision.nonce, grantId)
  assert.deepEqual(nativeRequests, ["begin_session", "list_apps"], "approval cannot issue an input action")
  assert.equal(runtime.readSnapshot().activeSession, null)
  await runtime.endRun(runId, "run_cancelled")
  const settled = await pending
  assert.equal(settled.response.type, "error")
  if (settled.response.type === "error") assert.equal(settled.response.error.code, "interrupted")
})

test("host client correlates one response and terminates its owned child", async () => {
  const childStdin = new PassThrough()
  const childStdout = new PassThrough()
  const childStderr = new PassThrough()
  let killed = false
  const child: CodevalancheDesktopComputerUseChild = {
    stdin: childStdin,
    stdout: childStdout,
    stderr: childStderr,
    kill() {
      killed = true
      return true
    },
    once() {
      return child
    },
  }
  childStdin.once("data", (chunk) => {
    const request = JSON.parse(String(chunk).trim()) as { requestId: string }
    childStdout.write(`${JSON.stringify({
      protocolVersion: CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION,
      requestId: request.requestId,
      response: {
        type: "hello",
        capabilities: {
          platform: "windows",
          capture: true,
          accessibility: true,
          input: true,
          globalEscape: true,
          screenRecordingPermission: "not_required",
          accessibilityPermission: "granted",
        },
      },
    })}\n`)
  })
  const client = createCodevalancheDesktopComputerUseHostClient({
    executablePath: "C:\\Codevalanche\\codevalanche-computer-use-host.exe",
    stateDir: "C:\\Codevalanche\\state",
    spawnImpl: () => child,
  })

  const response = await client.request({
    protocolVersion: CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION,
    requestId: "request-hello",
    runId: "run-1",
    turnId: "turn-1",
    request: { type: "hello" },
  })
  assert.equal(response.requestId, "request-hello")
  assert.equal(response.response.type, "hello")

  await client.stop()
  assert.equal(killed, true)
})

test("process-wide host client is reused for identical authority paths", async () => {
  await __resetCodevalancheDesktopComputerUseHostForTests()
  let spawnCount = 0
  const spawnImpl = () => {
    spawnCount += 1
    const child = {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: () => true,
      once: () => child,
    } satisfies CodevalancheDesktopComputerUseChild
    return child
  }

  const first = getOrCreateCodevalancheDesktopComputerUseHostClient({
    executablePath: "C:\\Codevalanche\\host.exe",
    stateDir: "C:\\Codevalanche\\state",
    spawnImpl,
  })
  const second = getOrCreateCodevalancheDesktopComputerUseHostClient({
    executablePath: "C:\\Codevalanche\\host.exe",
    stateDir: "C:\\Codevalanche\\state",
    spawnImpl,
  })

  assert.equal(first, second)
  assert.equal(spawnCount, 1)
  await __resetCodevalancheDesktopComputerUseHostForTests()
})
