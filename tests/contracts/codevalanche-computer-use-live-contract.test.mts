import { getEnvironment } from "../../lib/config/environment.ts"
import { waitFor as probeUntil } from "../_helpers/localEngineRepair/engineControlHarness.mts"
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import readline from "node:readline"
import test from "node:test"

const fixtureRoot = path.resolve("tests/fixtures/computer-use-test-app")
const liveAcceptanceEnabled = getEnvironment().CODEVALANCHE_RUN_COMPUTER_USE_LIVE === "1"
const cargoTarget = getEnvironment().CARGO_TARGET_DIR
const nativeTarget = path.resolve(cargoTarget || "desktop/native/rust/target")

test("native fixture declares stable controls, capture colors and accessibility identifiers", () => {
  const windows = readFileSync(path.join(fixtureRoot, "src/main.rs"), "utf8")
  const macos = readFileSync(path.join(fixtureRoot, "macos/ComputerUseFixture.swift"), "utf8")
  for (const marker of ["Primary action", "Open modal", "fixture-input", "Scroll region"]) {
    assert.match(windows, new RegExp(marker, "u"))
  }
  for (const marker of [
    "fixture-primary-action",
    "fixture-open-modal",
    "fixture-input",
    "fixture-scroll-region",
  ]) {
    assert.match(macos, new RegExp(marker, "u"))
  }
  assert.match(windows, /0x00204ED8/u)
  assert.match(macos, /systemRed/u)
})

test("Windows native host completes observe, AX actions, coordinates and Stop against the fixture", {
  skip: process.platform !== "win32"
    ? "Windows installed acceptance"
    : !liveAcceptanceEnabled ? "set CODEVALANCHE_RUN_COMPUTER_USE_LIVE=1" : false,
  timeout: 120_000,
}, async () => {
  const fixtureBuild = spawnSync("cargo", ["build", "--manifest-path", path.join(fixtureRoot, "Cargo.toml")], {
    cwd: process.cwd(), encoding: "utf8", windowsHide: true,
  })
  assert.equal(fixtureBuild.status, 0, fixtureBuild.stderr)
  const hostBuild = spawnSync("cargo", [
    "build", "--manifest-path", "desktop/native/rust/Cargo.toml",
    "-p", "codevalanche-computer-use-host",
  ], { cwd: process.cwd(), encoding: "utf8", windowsHide: true })
  assert.equal(hostBuild.status, 0, hostBuild.stderr)

  const scratch = mkdtempSync(path.join(os.tmpdir(), "codevalanche-computer-use-live-"))
  const readyPath = path.join(scratch, "ready.txt")
  const logPath = path.join(scratch, "fixture.jsonl")
  const fixtureExe = path.resolve(cargoTarget || path.join(fixtureRoot, "target"), "debug/cu-native-fixture.exe")
  const hostExe = path.join(nativeTarget, "debug/codevalanche-computer-use-host.exe")
  const fixture = spawn(fixtureExe, [], {
    env: {
      ...getEnvironment(),
      CODEVALANCHE_COMPUTER_USE_FIXTURE_READY: readyPath,
      CODEVALANCHE_COMPUTER_USE_FIXTURE_LOG: logPath,
    },
    stdio: "ignore",
    windowsHide: true,
  })
  let host: ReturnType<typeof spawn> | null = null
  try {
    await waitFor(() => existsSync(readyPath), 10_000)
    host = spawn(hostExe, [], {
      env: { ...getEnvironment(), CODEVALANCHE_COMPUTER_USE_STATE_DIR: path.join(scratch, "state") },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    })
    const request = createNdjsonClient(host)
    const hello = await request("hello", {})
    assert.equal(hello.response.capabilities.globalEscape, true)
    const apps = await request("list-apps", { type: "list_apps" })
    const app = apps.response.apps.find((candidate: any) =>
      candidate.windows.some((window: any) => window.title === "Codevalanche Computer Use Fixture")
    )
    assert.ok(app, JSON.stringify(apps.response))
    const target = app.windows.find((window: any) => window.title === "Codevalanche Computer Use Fixture")
    const rule = {
      grantId: "live-grant-1",
      identity: app.identity,
      displayName: app.displayName,
      controlTier: target.controlTier,
      decision: "allow",
      scope: "always",
      sessionId: null,
      approvedAtMs: Date.now(),
      revokedAtMs: null,
    }
    const updatedRule = await request("rule", { type: "upsert_rule", rule })
    assert.equal(updatedRule.response.type, "rule_updated", JSON.stringify(updatedRule.response))
    const storedRules = await request("rules-after", { type: "list_rules" })
    assert.equal(storedRules.response.rules[0]?.grantId, rule.grantId, JSON.stringify(storedRules.response))
    const started = await request("begin", {
      type: "begin_session", appId: app.id, windowId: target.id, grantId: rule.grantId,
    }, "live-run", "live-turn")
    assert.equal(started.response.type, "session_started", JSON.stringify(started.response))
    const session = started.response.session
    let observed = await request("observe", {
      type: "observe", sessionId: session.id, includeScreenshot: true, includeAccessibility: true,
    }, "live-run", "live-turn")
    assert.equal(observed.response.type, "observation")
    assert.equal(observed.response.observation.screenshot.mimeType, "image/png")
    assert.ok(observed.response.observation.screenshot.dataBase64.length > 1_000)
    const tree = observed.response.observation.accessibility.tree as string
    assert.match(tree, /Primary action/u)
    assert.match(tree, /control=50004/u)

    const primary = Number(tree.match(/name="Primary action"[^\n]*\[index=(\d+)\]/u)?.[1])
    assert.ok(Number.isSafeInteger(primary), tree)
    observed = await request("invoke", {
      type: "act", sessionId: session.id, targetId: target.id,
      observationId: observed.response.observation.id,
      actions: [{ type: "invoke", elementIndex: primary }],
    }, "live-run", "live-turn")
    assert.equal(observed.response.type, "action_completed")

    const inputIndex = Number(observed.response.observation.accessibility.tree
      .match(/control=50004[^\n]*\[index=(\d+)\]/u)?.[1])
    assert.ok(Number.isSafeInteger(inputIndex))
    observed = await request("set-value", {
      type: "act", sessionId: session.id, targetId: target.id,
      observationId: observed.response.observation.id,
      actions: [{ type: "set_value", elementIndex: inputIndex, value: "typed-by-codevalanche" }],
    }, "live-run", "live-turn")

    observed = await request("scroll-drag", {
      type: "act", sessionId: session.id, targetId: target.id,
      observationId: observed.response.observation.id,
      actions: [
        { type: "scroll", x: 180, y: 260, deltaX: 0, deltaY: -120 },
        { type: "drag", fromX: 500, fromY: 210, toX: 610, toY: 260 },
      ],
    }, "live-run", "live-turn")
    assert.equal(observed.response.type, "action_completed")
    const stopped = await request("stop", {
      type: "stop_session", sessionId: session.id, reason: "user_requested",
    }, "live-run", "live-turn")
    assert.equal(stopped.response.type, "session_stopped")
    await waitFor(() => existsSync(logPath) && readFileSync(logPath, "utf8").includes("primary_clicked"), 5_000)
  } finally {
    host?.kill()
    fixture.kill()
    rmSync(scratch, { recursive: true, force: true })
  }
})

test("macOS native host completes ScreenCaptureKit, AX actions and Stop against the signed-app-shaped fixture", {
  skip: process.platform !== "darwin"
    ? "macOS signed installed acceptance"
    : !liveAcceptanceEnabled ? "set CODEVALANCHE_RUN_COMPUTER_USE_LIVE=1" : false,
  timeout: 120_000,
}, async () => {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "codevalanche-computer-use-macos-live-"))
  const appRoot = path.join(scratch, "CUFixture.app", "Contents")
  const executableDir = path.join(appRoot, "MacOS")
  const fixtureExe = path.join(executableDir, "CUFixture")
  const logPath = path.join(scratch, "fixture.jsonl")
  mkdirSync(executableDir, { recursive: true })
  writeFileSync(path.join(appRoot, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>CUFixture</string>
<key>CFBundleIdentifier</key><string>dev.codevalanche.computer-use-fixture</string>
<key>CFBundleName</key><string>CU Native Fixture</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>\n`)
  const swift = spawnSync("/usr/bin/swiftc", [
    path.join(fixtureRoot, "macos/ComputerUseFixture.swift"),
    "-o", fixtureExe,
    "-framework", "AppKit",
  ], { encoding: "utf8" })
  assert.equal(swift.status, 0, swift.stderr)
  const hostBuild = spawnSync("cargo", [
    "build", "--manifest-path", "desktop/native/rust/Cargo.toml",
    "-p", "codevalanche-computer-use-host",
  ], { cwd: process.cwd(), encoding: "utf8" })
  assert.equal(hostBuild.status, 0, hostBuild.stderr)
  const fixture = spawn(fixtureExe, [], {
    env: { ...getEnvironment(), CODEVALANCHE_COMPUTER_USE_FIXTURE_LOG: logPath },
    stdio: "ignore",
  })
  let host: ReturnType<typeof spawn> | null = null
  try {
    await waitFor(() => existsSync(logPath) && readFileSync(logPath, "utf8").includes("ready"), 10_000)
    host = spawn(path.join(nativeTarget, "debug/codevalanche-computer-use-host"), [], {
      env: { ...getEnvironment(), CODEVALANCHE_COMPUTER_USE_STATE_DIR: path.join(scratch, "state") },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const request = createNdjsonClient(host)
    const hello = await request("hello-macos", { type: "hello" })
    assert.equal(hello.response.type, "hello", JSON.stringify(hello.response))
    assert.equal(hello.response.capabilities.platform, "macos")
    assert.equal(hello.response.capabilities.capture, true, "Grant Screen Recording to the test host")
    assert.equal(hello.response.capabilities.accessibility, true, "Grant Accessibility to the test host")
    assert.equal(hello.response.capabilities.input, true, "Grant input posting to the test host")
    assert.equal(hello.response.capabilities.globalEscape, true)

    const apps = await request("apps-macos", { type: "list_apps" })
    const app = apps.response.apps.find((candidate: any) => candidate.identity.canonicalId === "dev.codevalanche.computer-use-fixture")
    assert.ok(app, JSON.stringify(apps.response))
    const target = app.windows.find((window: any) => window.title === "Codevalanche Computer Use Fixture")
    assert.ok(target)
    const rule = {
      grantId: "mac-live-grant-1", identity: app.identity, displayName: app.displayName,
      controlTier: target.controlTier, decision: "allow", scope: "always",
      sessionId: null, approvedAtMs: Date.now(), revokedAtMs: null,
    }
    const updated = await request("rule-macos", { type: "upsert_rule", rule })
    assert.equal(updated.response.type, "rule_updated", JSON.stringify(updated.response))
    const started = await request("begin-macos", {
      type: "begin_session", appId: app.id, windowId: target.id, grantId: rule.grantId,
    }, "mac-live-run", "mac-live-turn")
    assert.equal(started.response.type, "session_started", JSON.stringify(started.response))
    const session = started.response.session
    let observed = await request("observe-macos", {
      type: "observe", sessionId: session.id, includeScreenshot: true, includeAccessibility: true,
    }, "mac-live-run", "mac-live-turn")
    assert.equal(observed.response.type, "observation", JSON.stringify(observed.response))
    assert.equal(observed.response.observation.screenshot.mimeType, "image/png")
    assert.ok(observed.response.observation.screenshot.dataBase64.length > 1_000)
    const tree = observed.response.observation.accessibility.tree as string
    const primary = Number(tree.match(/AXButton Primary action \[index=(\d+)\]/u)?.[1])
    assert.ok(Number.isSafeInteger(primary), tree)
    observed = await request("invoke-macos", {
      type: "act", sessionId: session.id, targetId: target.id,
      observationId: observed.response.observation.id,
      actions: [{ type: "invoke", elementIndex: primary }],
    }, "mac-live-run", "mac-live-turn")
    assert.equal(observed.response.type, "action_completed", JSON.stringify(observed.response))
    const stopped = await request("stop-macos", {
      type: "stop_session", sessionId: session.id, reason: "user_requested",
    }, "mac-live-run", "mac-live-turn")
    assert.equal(stopped.response.type, "session_stopped")
  } finally {
    host?.kill()
    fixture.kill()
    rmSync(scratch, { recursive: true, force: true })
  }
})

function createNdjsonClient(child: ReturnType<typeof spawn>) {
  const pending = new Map<string, (value: any) => void>()
  readline.createInterface({ input: child.stdout! }).on("line", (line) => {
    const value = JSON.parse(line)
    pending.get(value.requestId)?.(value)
    pending.delete(value.requestId)
  })
  return (
    requestId: string,
    request: Record<string, unknown>,
    runId = "live-settings",
    turnId = "live-settings",
  ) => new Promise<any>((resolve, reject) => {
    const timeout = setTimeout(() => {
      pending.delete(requestId)
      reject(new Error(`native_request_timeout:${requestId}`))
    }, 20_000)
    pending.set(requestId, (value) => {
      clearTimeout(timeout)
      resolve(value)
    })
    child.stdin!.write(`${JSON.stringify({
      protocolVersion: "codevalanche.computer-use@1", requestId, runId, turnId,
      request: requestId === "hello" ? { type: "hello" } : request,
    })}\n`)
  })
}

async function waitFor(predicate: () => boolean, timeoutMs: number) {
  if (!await probeUntil(predicate, timeoutMs, 25)) throw new Error("condition_timeout")
}
