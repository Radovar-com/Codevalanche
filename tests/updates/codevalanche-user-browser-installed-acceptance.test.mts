import assert from "node:assert/strict"
import { ChildProcess, spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { createServer, type Server } from "node:http"
import path from "node:path"
import test from "node:test"
import { tmpdir } from "node:os"

import {
  evaluateCodevalancheProtectedProcessInterval,
  terminateVerifiedCodevalancheFixtureProcesses,
  withCodevalancheUserBrowserInstalledLifecycle,
} from "../_helpers/codevalanche-user-browser-installed-lifecycle.mjs"
import {
  CODEVALANCHE_PROTECTED_PROCESS_MONITOR_SOURCE,
  finalizeCodevalancheProtectedProcessMonitor,
  startCodevalancheProtectedProcessMonitor,
  withCodevalancheProtectedProcessMonitor,
} from "../_helpers/codevalanche-protected-process-monitor.mjs"
import {
  verifyCodevalancheUserBrowserInstalledAcceptance,
} from "../../scripts/release/user-browser-installed-acceptance-evidence.mjs"
import {
  buildCodevalancheWindowsInstallerInvocation,
  buildCodevalancheWindowsInstallerMatrixPlan,
  createCodevalancheWindowsInstallerProcessAdapter,
} from "../../scripts/codevalanche-windows-installer-matrix.mjs"
import {
  CODEVALANCHE_DESKTOP_WINDOWS_INSTALL_IDENTITY,
  CODEVALANCHE_DESKTOP_WINDOWS_REHEARSAL_IDENTITY,
} from "../../scripts/generate-codevalanche-desktop-tauri-nsis-template.mjs"

const REPO_ROOT = path.resolve(".")
const RUN_LIVE = process.env.CODEVALANCHE_RUN_USER_BROWSER_INSTALLED_ACCEPTANCE === "1"
const INSTALLER_PATH = process.env.CODEVALANCHE_USER_BROWSER_INSTALLER?.trim() ?? ""
const BUILD_RECEIPT_PATH = process.env.CODEVALANCHE_USER_BROWSER_BUILD_RECEIPT?.trim() ?? ""
const EVIDENCE_PATH = process.env.CODEVALANCHE_USER_BROWSER_EVIDENCE_PATH?.trim() ?? ""
const SOURCE_HEAD = process.env.CODEVALANCHE_USER_BROWSER_SOURCE_HEAD?.trim() ?? ""

type ProcessRow = {
  ProcessId: number
  ParentProcessId: number
  Name: string | null
  ExecutablePath: string | null
  CommandLine: string | null
}

type FixtureReport = Record<string, unknown> & { kind?: string }

test("WebView2 runtime state is resolved below the configured profile's EBWebView directory", () => {
  const configuredProfile = path.join("C:\\owned-profile", "webview2", "main-studio")

  assert.equal(
    webView2RuntimeDirectory(configuredProfile),
    path.join(configuredProfile, "EBWebView"),
  )
})

test("installed lifecycle preserves the primary failure and collects cleanup failures", async () => {
  const cleanupOrder: string[] = []
  let caught: any = null
  try {
    await withCodevalancheUserBrowserInstalledLifecycle({
      prefix: "cv-ub-failure",
      stateCount: 1,
      env: {},
      afterCleanup: () => { throw new Error("containment-audit") },
    }, async ({ onCleanup }: { onCleanup: (cleanup: () => unknown) => void }) => {
      onCleanup(() => { cleanupOrder.push("first") })
      onCleanup(() => {
        cleanupOrder.push("second")
        throw new Error("cleanup-second")
      })
      throw new Error("runtime-primary")
    })
  } catch (error) {
    caught = error
  }

  assert.equal(caught?.primaryError?.message, "runtime-primary")
  assert.deepEqual(
    caught?.cleanupErrors?.map((error: Error) => error.message),
    ["cleanup-second", "containment-audit"],
  )
  assert.deepEqual(cleanupOrder, ["second", "first"])
})

test("installed lifecycle removes its owned root after an early primary failure", async () => {
  let ownerRoot = ""
  await assert.rejects(
    () => withCodevalancheUserBrowserInstalledLifecycle({
      prefix: "cv-ub-contain",
      stateCount: 1,
      env: {},
    }, async (lifecycle: { ownerRoot: string }) => {
      ownerRoot = lifecycle.ownerRoot
      throw new Error("early-primary")
    }),
    /early-primary/u,
  )
  assert.equal(existsSync(ownerRoot), false)
})

test("protected process-start monitor invalidates an otherwise clean interval", () => {
  const result = evaluateCodevalancheProtectedProcessInterval({
    readyAt: "2026-08-31T17:00:01.000Z",
    stoppedAt: "2026-08-31T17:00:05.000Z",
    events: [{
      observedAt: "2026-08-31T17:00:03.000Z",
      processId: 7001,
      processName: "Codevalanche.exe",
      executablePath: "C:\\Protected\\Codevalanche.exe",
      commandLine: "Codevalanche.exe",
    }],
  })

  assert.equal(result.ok, false)
  assert.deepEqual(result.errors, ["protected_codevalanche_started_during_acceptance"])
})

test("PID reuse is never killed and remains a cleanup error beside the primary failure", async () => {
  const killed: number[] = []
  let caught: any = null
  try {
    await withCodevalancheUserBrowserInstalledLifecycle({
      prefix: "cv-ub-pid-reuse",
      stateCount: 1,
      env: {},
    }, async ({ onCleanup }: { onCleanup: (cleanup: () => unknown) => void }) => {
      onCleanup(async () => {
        const cleanup = await terminateVerifiedCodevalancheFixtureProcesses({
          expectedProcesses: [{
            pid: 8123,
            executablePath: "C:\\owned\\Codevalanche.exe",
            commandLine: "C:\\owned\\Codevalanche.exe",
          }],
          readCurrent: async () => ({
            pid: 8123,
            executablePath: "C:\\Windows\\System32\\notepad.exe",
            commandLine: "notepad.exe",
          }),
          kill: async (pid: number) => { killed.push(pid) },
          installRoot: "C:\\owned",
          profileRoot: "C:\\owned-profile",
        })
        if (cleanup.errors.length > 0) throw new Error(cleanup.errors.join(","))
      })
      throw new Error("runtime-primary")
    })
  } catch (error) {
    caught = error
  }

  assert.deepEqual(killed, [])
  assert.equal(caught?.primaryError?.message, "runtime-primary")
  assert.deepEqual(caught?.cleanupErrors?.map((error: Error) => error.message), ["pid_reused_or_foreign:8123"])
})

test("protected watcher emits an explicit unavailable observation instead of dropping an inaccessible match", () => {
  assert.match(CODEVALANCHE_PROTECTED_PROCESS_MONITOR_SOURCE, /inspectionStatus = 'unavailable'/u)
  assert.match(CODEVALANCHE_PROTECTED_PROCESS_MONITOR_SOURCE, /inspectionError = \[string\]\$_\.Exception\.Message/u)
  assert.match(CODEVALANCHE_PROTECTED_PROCESS_MONITOR_SOURCE, /\[void\]\$seen\.Add\(\$key\)[\s\S]*Get-CimInstance/u)
  assert.doesNotMatch(
    CODEVALANCHE_PROTECTED_PROCESS_MONITOR_SOURCE,
    /IsNullOrWhiteSpace\([^\n]+\)\) \{ continue \}/u,
  )
})

test("monitor finalization removes its root for every pre-cleanup failure and normal success", async (t) => {
  const failures = [
    "protected_process_monitor_stop_timeout",
    "protected_process_monitor_failed:exit-9",
    "protected_process_monitor_stats_missing",
    "protected_process_monitor_stats_malformed",
    "protected_process_monitor_events_malformed",
    "protected_process_monitor_evaluator_failed",
  ]
  for (const message of failures) {
    await t.test(message, async () => {
      let cleaned = false
      let caught: any = null
      try {
        await finalizeCodevalancheProtectedProcessMonitor({
          collect: async () => { throw new Error(message) },
          cleanup: async () => { cleaned = true },
        })
      } catch (error) {
        caught = error
      }
      assert.equal(cleaned, true)
      assert.equal(caught?.primaryError?.message, message)
      assert.deepEqual(caught?.cleanupErrors, [])
    })
  }

  let successCleaned = false
  const evidence = await finalizeCodevalancheProtectedProcessMonitor({
    collect: async () => ({ ok: true }),
    cleanup: async () => { successCleaned = true },
  })
  assert.deepEqual(evidence, { ok: true })
  assert.equal(successCleaned, true)
})

test("monitor finalization preserves primary and independent root-removal failures", async () => {
  let caught: any = null
  try {
    await finalizeCodevalancheProtectedProcessMonitor({
      collect: async () => { throw new Error("monitor-primary") },
      cleanup: async () => { throw new Error("monitor-root-removal") },
    })
  } catch (error) {
    caught = error
  }
  assert.equal(caught?.primaryError?.message, "monitor-primary")
  assert.deepEqual(caught?.cleanupErrors?.map((error: Error) => error.message), ["monitor-root-removal"])
})

test("monitor startup removes its owned root when process spawn throws", async () => {
  const before = new Set(readdirSync(tmpdir()).filter((name) => name.startsWith("cv-ub-monitor-")))
  await assert.rejects(
    () => startCodevalancheProtectedProcessMonitor({
      spawn: () => { throw new Error("monitor-spawn-injected") },
    }),
    /monitor-spawn-injected/u,
  )
  const leaked = readdirSync(tmpdir())
    .filter((name) => name.startsWith("cv-ub-monitor-") && !before.has(name))
  for (const name of leaked) rmSync(path.join(tmpdir(), name), { recursive: true, force: true })
  assert.deepEqual(leaked, [])
})

test("monitor startup finalizes an asynchronous ENOENT and removes its exact owned root", async () => {
  let ownedRoot = ""
  let caught: any = null
  try {
    await startCodevalancheProtectedProcessMonitor({
      spawn: (_command: string, _args: string[], options: any) => {
        ownedRoot = path.dirname(options.env.CODEVALANCHE_MONITOR_READY)
        return spawn("codevalanche-monitor-executable-does-not-exist.exe", [], {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        })
      },
    })
  } catch (error) {
    caught = error
  }

  try {
    assert.equal(caught?.primaryError?.code, "ENOENT")
    assert.deepEqual(caught?.cleanupErrors, [])
    assert.ok(ownedRoot)
    assert.equal(existsSync(ownedRoot), false)
  } finally {
    if (ownedRoot && existsSync(ownedRoot)) rmSync(ownedRoot, { recursive: true, force: true })
  }
})

test("monitor stop finalizes an asynchronous EACCES after readiness without masking the interval failure", async () => {
  let ownedRoot = ""
  let killAttempts = 0
  let caught: any = null
  try {
    await withCodevalancheProtectedProcessMonitor({
      spawn: (_command: string, _args: string[], options: any) => {
        ownedRoot = path.dirname(options.env.CODEVALANCHE_MONITOR_READY)
        writeFileSync(options.env.CODEVALANCHE_MONITOR_READY, new Date().toISOString(), "utf8")
        const child = new ChildProcess()
        Object.defineProperty(child, "kill", {
          value: () => {
            killAttempts += 1
            throw new Error("monitor-kill-failed")
          },
        })
        setImmediate(() => {
          child.emit("error", Object.assign(new Error("spawn powershell.exe EACCES"), { code: "EACCES" }))
        })
        return child
      },
    }, async () => {
      await new Promise((resolve) => setImmediate(resolve))
      throw new Error("runtime-primary")
    })
  } catch (error) {
    caught = error
  }

  try {
    assert.equal(caught?.primaryError?.message, "runtime-primary")
    assert.equal(caught?.cleanupErrors?.length, 1)
    assert.equal(caught?.cleanupErrors?.[0]?.primaryError?.code, "EACCES")
    assert.deepEqual(
      caught?.cleanupErrors?.[0]?.cleanupErrors?.map((error: Error) => error.message),
      ["monitor-kill-failed"],
    )
    assert.equal(killAttempts, 1)
    assert.ok(ownedRoot)
    assert.equal(existsSync(ownedRoot), false)
  } finally {
    if (ownedRoot && existsSync(ownedRoot)) rmSync(ownedRoot, { recursive: true, force: true })
  }
})

test("installed Windows UserBrowser proves native lifecycle, isolation, denials, IPC absence, and cleanup", {
  skip: process.platform !== "win32"
    ? "Windows installed acceptance"
    : !RUN_LIVE ? "set CODEVALANCHE_RUN_USER_BROWSER_INSTALLED_ACCEPTANCE=1" : false,
  timeout: 30 * 60_000,
}, async (t) => {
  assert.ok(INSTALLER_PATH, "qualified rehearsal installer path required")
  assert.ok(BUILD_RECEIPT_PATH, "qualified rehearsal build receipt path required")
  assert.ok(EVIDENCE_PATH, "installed acceptance evidence path required")
  const expectedSourceHead = gitHead()
  if (SOURCE_HEAD) assert.equal(SOURCE_HEAD, expectedSourceHead, "caller source HEAD disagrees with current HEAD")

  const evidencePath = assertEvidencePath(EVIDENCE_PATH)
  assert.equal(existsSync(evidencePath), false, "acceptance evidence must not pre-exist")
  const realInstallRoot = path.join(requiredEnv("LOCALAPPDATA"), "Programs", "Codevalanche")
  const realUserDataRoot = path.join(requiredEnv("APPDATA"), "creator-desktop")
  const processAdapter = createCodevalancheWindowsInstallerProcessAdapter()
  const observationStartedAt = new Date().toISOString()
  const initialCensus = captureProcessEndpoint(realInstallRoot)
  if (initialCensus.codevalancheProcesses.length > 0) {
    t.skip("protected production Codevalanche process is active; exact profile comparison is unavailable")
    return
  }
  const monitored = await withCodevalancheProtectedProcessMonitor({}, async ({ readyAt }) => {
    const censusBefore = captureMachineCensus(processAdapter, realInstallRoot, realUserDataRoot)
    assert.equal(censusBefore.rehearsalUninstallEntry, null, "an existing rehearsal install is caller-owned")
    assert.deepEqual(censusBefore.codevalancheProcesses, [], "protected Codevalanche started before install")
    assert.equal(censusBefore.productionInstallSnapshot.truncated, false)
    assert.equal(censusBefore.productionProfileSnapshot.truncated, false)

    const observations = await withCodevalancheUserBrowserInstalledLifecycle({
    // Full payload installs have a measured 79-character install-root ceiling.
    // Keep the owned temp prefix short enough that `<state>\\s1\\i` stays below it.
    prefix: "cv-ub",
    stateCount: 1,
    env: process.env,
    afterCleanup: ({ ownerRoot }: { ownerRoot: string }) => {
      assert.equal(existsSync(ownerRoot), false, "owned acceptance root survived cleanup")
      assert.equal(
        processAdapter.readUninstallEntry(CODEVALANCHE_DESKTOP_WINDOWS_REHEARSAL_IDENTITY.uninstallKeyGuid),
        null,
        "rehearsal uninstall entry survived cleanup",
      )
      const residual = readProcesses().filter((row) => (
        executableInside(row, ownerRoot) || commandLineContains(row, ownerRoot)
      ))
      assert.deepEqual(residual, [], "owned acceptance process survived cleanup")
    },
  }, async ({ ownerRoot, stateRoots, onCleanup }) => {
    const stateRoot = stateRoots[0]
    const plan = buildCodevalancheWindowsInstallerMatrixPlan({
      installerPath: path.resolve(INSTALLER_PATH),
      buildReceiptPath: path.resolve(BUILD_RECEIPT_PATH),
      root: stateRoot,
      allowInstall: true,
      realInstallRoot,
      realUserDataRoot,
    })
    assert.equal(plan.artifact.installIdentity, "rehearsal")
    const buildReceiptPath = path.resolve(BUILD_RECEIPT_PATH)
    const artifactReceiptPath = path.join(path.dirname(buildReceiptPath), "codevalanche-desktop-tauri-artifact-receipt.json")
    const buildReceipt = JSON.parse(readFileSync(buildReceiptPath, "utf8"))
    const artifactReceipt = JSON.parse(readFileSync(artifactReceiptPath, "utf8"))
    assert.deepEqual(Object.keys(buildReceipt).sort(), [
      "buildLabel", "channel", "commit", "generatedAt", "installIdentity", "installer",
      "installerHooks", "installerSources", "nsisExtraction", "nsisTemplate", "omittedPayload", "payloadProfile",
      "productionIdentityInRehearsal", "rehearsal", "releaseBindable", "schema", "shell",
      "tauriCli", "tools", "unpackedBytes", "unpackedFileCount", "unpackedRoot", "version",
    ].sort())
    assert.equal(buildReceipt.schema, "codevalanche.desktop.tauri-build-receipt@1")
    assert.equal(buildReceipt.shell, "tauri")
    assert.equal(buildReceipt.payloadProfile, "full", "installed acceptance requires the full payload")
    assert.deepEqual(buildReceipt.omittedPayload, [])
    assert.equal(buildReceipt.rehearsal, true)
    assert.equal(buildReceipt.releaseBindable, false)
    assert.equal(buildReceipt.installIdentity, "rehearsal")
    assert.equal(buildReceipt.productionIdentityInRehearsal, false)
    assert.equal(buildReceipt.commit, null)
    assert.equal(artifactReceipt.schema, "codevalanche.desktop.tauri-artifact-receipt@1")
    assert.equal(artifactReceipt.ok, true)
    assert.equal(artifactReceipt.mode, "verify")
    assert.equal(artifactReceipt.payloadProfile, "full")
    assert.deepEqual(artifactReceipt.omittedPayload, [])
    assert.equal(artifactReceipt.releaseBindable, false)
    assert.equal(artifactReceipt.size?.installer?.sha256, sha256File(path.resolve(INSTALLER_PATH)))
    assert.equal(artifactReceipt.size?.installer?.sha512, sha512File(path.resolve(INSTALLER_PATH)))

    const scenario = plan.scenarios.find((candidate: { id: string }) => candidate.id === "fresh_install")
    assert.ok(scenario)
    const invocation = buildCodevalancheWindowsInstallerInvocation({
      installerPath: plan.artifact.path,
      installDir: scenario.installDir,
      scenarioRoot: scenario.root,
    })
    for (const directory of [
      invocation.profileRoot,
      invocation.env.APPDATA,
      invocation.env.LOCALAPPDATA,
      invocation.env.TEMP,
    ]) mkdirSync(directory, { recursive: true })

    const install = processAdapter.run(invocation.command, invocation.args, {
      env: { ...invocation.env },
      timeoutMs: 15 * 60_000,
    })
    assert.equal(install.status, 0, String(install.stderr || install.error || "installer failed"))
    const mainExe = path.join(scenario.installDir, "Codevalanche.exe")
    const uninstaller = path.join(scenario.installDir, "uninstall.exe")
    assert.equal(existsSync(mainExe), true, "installed main executable missing")
    assert.equal(existsSync(uninstaller), true, "installed uninstaller missing")
    assert.notEqual(
      processAdapter.readUninstallEntry(CODEVALANCHE_DESKTOP_WINDOWS_REHEARSAL_IDENTITY.uninstallKeyGuid),
      null,
      "rehearsal uninstall entry missing",
    )
    const installedBuildInfoPath = path.join(
      scenario.installDir,
      "resources",
      "build-info",
      "creator-desktop-build-info.json",
    )
    const installedBuildInfoBytes = readFileSync(installedBuildInfoPath)
    const installedBuildInfo = JSON.parse(installedBuildInfoBytes.toString("utf8"))
    assert.equal(
      installedBuildInfo.commit,
      expectedSourceHead,
      "installed artifact build-info is not bound to the current source HEAD",
    )
    assert.equal(installedBuildInfo.version, buildReceipt.version)
    assert.equal(installedBuildInfo.buildLabel, buildReceipt.buildLabel)
    assert.equal(installedBuildInfo.channel, buildReceipt.channel)
    const installedMainStat = statSync(mainExe)
    const installedMainEvidence = {
      relativePath: "Codevalanche.exe",
      sizeBytes: installedMainStat.size,
      sha256: sha256File(mainExe),
    }
    const installedBuildInfoEvidence = {
      relativePath: "resources/build-info/creator-desktop-build-info.json",
      sha256: createHash("sha256").update(installedBuildInfoBytes).digest("hex"),
      commit: installedBuildInfo.commit,
      version: installedBuildInfo.version,
      buildLabel: installedBuildInfo.buildLabel,
      artifactVersion: installedBuildInfo.artifactVersion,
      channel: installedBuildInfo.channel,
      source: installedBuildInfo.source,
    }

    let uninstallNeeded = true
    onCleanup(async () => {
      if (!uninstallNeeded || !existsSync(uninstaller)) return
      const cleanupUninstall = processAdapter.run(uninstaller, ["/S"], {
        env: { ...invocation.env },
        timeoutMs: 10 * 60_000,
      })
      assert.equal(
        cleanupUninstall.status,
        0,
        String(cleanupUninstall.stderr || cleanupUninstall.error || "cleanup uninstall failed"),
      )
      await settleOwnedExecutables(stateRoot)
      await waitFor(
        () => processAdapter.readUninstallEntry(
          CODEVALANCHE_DESKTOP_WINDOWS_REHEARSAL_IDENTITY.uninstallKeyGuid,
        ) === null,
        60_000,
        "cleanup_rehearsal_registry_entry_not_removed",
      )
    })

    const fixtureServer = await startFixtureServer()
    onCleanup(() => closeServer(fixtureServer.server))
    const isolatedAppData = invocation.env.APPDATA
    const expectedUserData = path.join(isolatedAppData, "creator-desktop")
    const launchEnv = isolatedLaunchEnvironment(invocation.env.APPDATA)
    const stdoutPath = path.join(scenario.root, "installed-stdout.log")
    const stderrPath = path.join(scenario.root, "installed-stderr.log")
    const stdoutFd = openSync(stdoutPath, "w")
    const stderrFd = openSync(stderrPath, "w")
    const app = spawn(mainExe, [], {
      cwd: scenario.installDir,
      env: launchEnv,
      stdio: ["ignore", stdoutFd, stderrFd],
      windowsHide: true,
    })
    closeSync(stdoutFd)
    closeSync(stderrFd)
    assert.ok(Number.isSafeInteger(app.pid), "installed executable did not expose a PID")
    const appPid = Number(app.pid)
    let appTerminated = false
    onCleanup(async () => {
      if (appTerminated) return
      await cleanupFixtureProcesses(appPid, scenario.installDir, expectedUserData)
    })

    const mainDevToolsPath = path.join(
      webView2RuntimeDirectory(path.join(expectedUserData, "webview2", "main-studio")),
      "DevToolsActivePort",
    )
    try {
      await waitForMainStudioDevTools({
        app,
        appPid,
        expectedUserData,
        expectedPath: mainDevToolsPath,
        stdoutPath,
        stderrPath,
        timeoutMs: 60_000,
      })
    } catch (error) {
      const diagnostics = {
        cause: String(error instanceof Error ? error.message : error),
        appAlive: processExists(appPid),
        processTree: fixtureProcesses(appPid, expectedUserData),
        expectedUserData,
        profileEntries: listTreeEntries(expectedUserData, 80),
        stdout: existsSync(stdoutPath) ? readFileSync(stdoutPath, "utf8").slice(-4_000) : "",
        stderr: existsSync(stderrPath) ? readFileSync(stderrPath, "utf8").slice(-4_000) : "",
      }
      throw new Error(`main_studio_devtools_missing:${JSON.stringify(diagnostics)}`)
    }
    const activePort = readDevToolsPort(mainDevToolsPath)
    const { chromium } = await import("@playwright/test")
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${activePort}`)
    onCleanup(() => browser.close())
    const studio = await waitForStudioPage(browser, 60_000)
    const bridgeShape = await studio.evaluate(() => {
      const bridge = (window as typeof window & {
        codevalancheDesktop?: { userBrowser?: Record<string, unknown> }
        __task5UserBrowserEvents?: unknown[]
        __task5UserBrowserUnsubscribe?: () => void
      }).codevalancheDesktop?.userBrowser
      const expected = [
        "createTab",
        "navigateTab",
        "setTabBounds",
        "setTabVisibility",
        "closeTab",
        "onUserBrowserEvent",
      ]
      if (!bridge || expected.some((name) => typeof bridge[name] !== "function")) {
        return { ready: false, methods: bridge ? Object.keys(bridge) : [] }
      }
      const owner = window as typeof window & {
        __task5UserBrowserEvents?: unknown[]
        __task5UserBrowserUnsubscribe?: () => void
      }
      owner.__task5UserBrowserEvents = []
      owner.__task5UserBrowserUnsubscribe = (bridge.onUserBrowserEvent as (
        listener: (event: unknown) => void,
      ) => () => void)((event) => owner.__task5UserBrowserEvents?.push({
        observedAt: new Date().toISOString(),
        event,
      }))
      return { ready: true, methods: expected }
    })
    assert.equal(bridgeShape.ready, true, JSON.stringify(bridgeShape))
    await delay(500)

    const workspaceA = "task5-workspace-a"
    const workspaceB = "task5-workspace-b"
    const tabA = "task5-tab-a"
    const tabB = "task5-tab-b"
    const digestA = workspaceDigest(workspaceA)
    const digestB = workspaceDigest(workspaceB)
    const profileA = webView2RuntimeDirectory(
      path.join(expectedUserData, "webview2", `user-browser-${digestA}`),
    )
    const profileB = webView2RuntimeDirectory(
      path.join(expectedUserData, "webview2", `user-browser-${digestB}`),
    )
    const firstUrl = `${fixtureServer.origin}/child?workspace=a`
    const navigatedUrl = `${fixtureServer.origin}/navigated?workspace=a`
    const popupUrl = `${fixtureServer.origin}/popup`
    const unsafeUrl = "mailto:task5-denied@example.invalid"

    const createA = await invokeUserBrowser(studio, "createTab", [
      workspaceA,
      tabA,
      firstUrl,
      { x: 20, y: 60, width: 720, height: 480 },
      false,
    ])
    assert.deepEqual(createA, { ok: true })
    await waitForUserBrowserEvent(studio, (event) => (
      event?.type === "created" && event?.tabId === tabA && event?.workspaceDigest === digestA
    ), 30_000, "created_event_missing")
    await waitFor(() => existsSync(profileA), 30_000, "workspace_a_profile_missing")
    const childProcessesA = await waitForValue(() => {
      const rows = readProcesses().filter((row) => commandLineContains(row, profileA))
      return rows.length > 0 ? rows : null
    }, 30_000, "workspace_a_webview2_process_missing")
    const childProcessesAObservedAt = new Date().toISOString()

    await waitFor(() => fixtureServer.reports.some((report) => report.kind === "child-security"), 30_000, "child_security_report_missing")
    await waitForUserBrowserEvent(studio, (event) => (
      event?.type === "permissionDenied" && event?.tabId === tabA
    ), 30_000, "permission_denial_missing")
    await waitForUserBrowserEvent(studio, (event) => (
      event?.type === "popupDenied" && event?.tabId === tabA && event?.url === popupUrl
    ), 30_000, "popup_denial_missing")
    await waitForUserBrowserEvent(studio, (event) => (
      event?.type === "openUrlRequested" && event?.tabId === tabA && event?.url === popupUrl
    ), 30_000, "popup_route_missing")
    await waitForUserBrowserEvent(studio, (event) => (
      event?.type === "navigationDenied" && event?.tabId === tabA && event?.url === unsafeUrl
    ), 30_000, "unsafe_navigation_denial_missing")
    assert.equal(fixtureServer.popupHits, 0, "denied popup unexpectedly loaded")

    const firstSecurity = fixtureServer.reports.find((report) => report.kind === "child-security")
    assert.deepEqual(firstSecurity?.top, {
      codevalancheDesktop: "undefined",
      tauri: "undefined",
      tauriInternals: "undefined",
      opener: false,
    })
    assert.deepEqual(firstSecurity?.iframe, {
      codevalancheDesktop: "undefined",
      tauri: "undefined",
      tauriInternals: "undefined",
      opener: false,
    })
    assert.equal(firstSecurity?.unsafeNavigationAttempted, true)
    assert.equal(firstSecurity?.permissionOutcome, "denied")

    const navigateA = await invokeUserBrowser(studio, "navigateTab", [tabA, navigatedUrl])
    assert.deepEqual(navigateA, { ok: true })
    await waitForUserBrowserEvent(studio, (event) => (
      event?.type === "loadFinished" && event?.tabId === tabA && event?.url === navigatedUrl
    ), 30_000, "real_navigation_finish_missing")
    await waitFor(() => fixtureServer.reports.some((report) => report.kind === "navigated-security"), 30_000, "navigated_security_report_missing")
    const navigatedSecurity = fixtureServer.reports.find((report) => report.kind === "navigated-security")
    assert.deepEqual(navigatedSecurity?.context, {
      codevalancheDesktop: "undefined",
      tauri: "undefined",
      tauriInternals: "undefined",
      opener: false,
    })

    const closeA = await invokeUserBrowser(studio, "closeTab", [tabA])
    assert.deepEqual(closeA, { ok: true })
    await waitForUserBrowserEvent(studio, (event) => (
      event?.type === "closed" && event?.tabId === tabA
    ), 30_000, "closed_event_missing")
    const closeAAgain = await invokeUserBrowser(studio, "closeTab", [tabA])
    assert.deepEqual(closeAAgain, { ok: false, error: "user_browser_tab_not_found" })

    const createB = await invokeUserBrowser(studio, "createTab", [
      workspaceB,
      tabB,
      `${fixtureServer.origin}/force-close?workspace=b`,
      { x: 30, y: 70, width: 640, height: 420 },
      false,
    ])
    assert.deepEqual(createB, { ok: true })
    await waitForUserBrowserEvent(studio, (event) => (
      event?.type === "created" && event?.tabId === tabB && event?.workspaceDigest === digestB
    ), 30_000, "force_close_child_created_event_missing")
    await waitFor(
      () => fixtureServer.requestPaths.some((requestPath) => requestPath.startsWith("/force-close?")),
      30_000,
      "force_close_child_request_missing",
    )
    await waitFor(() => existsSync(profileB), 30_000, "workspace_b_profile_missing")
    const childProcessesB = await waitForValue(() => {
      const rows = readProcesses().filter((row) => commandLineContains(row, profileB))
      return rows.length > 0 ? rows : null
    }, 30_000, "workspace_b_webview2_process_missing")
    const childProcessesBObservedAt = new Date().toISOString()
    assert.notEqual(path.resolve(profileA), path.resolve(profileB))
    assert.equal(isStrictlyInside(expectedUserData, profileA), true)
    assert.equal(isStrictlyInside(expectedUserData, profileB), true)

    const events = await readUserBrowserEvents(studio)
    const attributableBeforeForce = fixtureProcesses(appPid, expectedUserData)
    const beforeForceCloseCapturedAt = new Date().toISOString()
    const attributablePids = attributableBeforeForce.map((row) => row.ProcessId)
    assert.ok(attributablePids.includes(appPid), "fixture root process missing before force-close")
    forceCloseRoot(appPid, mainExe)
    await waitFor(() => attributablePids.every((pid) => !processExists(pid)), 30_000, "attributable_process_orphaned")
    appTerminated = true
    const orphansBeforeCleanup = readProcesses().filter((row) => (
      commandLineContains(row, expectedUserData) || executableInside(row, scenario.installDir)
    ))
    const afterForceCloseCapturedAt = new Date().toISOString()
    assert.deepEqual(orphansBeforeCleanup, [], "fixture left attributable browser or sidecar processes")
    await browser.close()

    const uninstall = processAdapter.run(uninstaller, ["/S"], {
      env: { ...invocation.env },
      timeoutMs: 10 * 60_000,
    })
    assert.equal(uninstall.status, 0, String(uninstall.stderr || uninstall.error || "uninstall failed"))
    await waitFor(
      () => !existsSync(mainExe)
        && processAdapter.readUninstallEntry(
          CODEVALANCHE_DESKTOP_WINDOWS_REHEARSAL_IDENTITY.uninstallKeyGuid,
        ) === null,
      60_000,
      "installed_files_or_rehearsal_registry_entry_not_removed",
    )
    const resourcesRemoved = !existsSync(path.join(scenario.installDir, "resources"))
    assert.equal(resourcesRemoved, true, "installed resources were not removed")
    uninstallNeeded = false

    return {
      artifact: {
        path: path.resolve(INSTALLER_PATH),
        fileName: path.basename(INSTALLER_PATH),
        sizeBytes: statSync(path.resolve(INSTALLER_PATH)).size,
        sha256: sha256File(path.resolve(INSTALLER_PATH)),
        sha512: sha512File(path.resolve(INSTALLER_PATH)),
        buildReceipt: { path: buildReceiptPath, sha256: sha256File(buildReceiptPath) },
        artifactReceipt: { path: artifactReceiptPath, sha256: sha256File(artifactReceiptPath) },
        installedBuildInfo: installedBuildInfoEvidence,
        installedMain: installedMainEvidence,
      },
      containment: {
        ownerRoot,
        scenarioRoot: scenario.root,
        installRoot: scenario.installDir,
        profileRoot: invocation.profileRoot,
        appDataRoot: isolatedAppData,
        userDataRoot: expectedUserData,
      },
      controller: {
        bridgeMethods: bridgeShape.methods,
        createResult: createA,
        navigateResult: navigateA,
        closeResult: closeA,
        duplicateCloseResult: closeAAgain,
        tabA,
        tabB,
      },
      navigation: { initialUrl: firstUrl, navigatedUrl, popupUrl, unsafeUrl },
      isolation: {
        distinct: path.resolve(profileA) !== path.resolve(profileB),
        workspaces: [
          {
            workspaceId: workspaceA,
            tabId: tabA,
            hostPid: appPid,
            digest: digestA,
            dataDirectory: profileA,
            processes: childProcessesA.map((row) => normalizeProcessEvidence(row, appPid, childProcessesAObservedAt)),
          },
          {
            workspaceId: workspaceB,
            tabId: tabB,
            hostPid: appPid,
            digest: digestB,
            dataDirectory: profileB,
            processes: childProcessesB.map((row) => normalizeProcessEvidence(row, appPid, childProcessesBObservedAt)),
          },
        ],
      },
      beforeForceClose: {
        capturedAt: beforeForceCloseCapturedAt,
        rootPid: appPid,
        attributable: attributableBeforeForce.map((row) => normalizeProcessEvidence(row, appPid, beforeForceCloseCapturedAt)),
      },
      afterForceClose: {
        capturedAt: afterForceCloseCapturedAt,
        attributable: orphansBeforeCleanup.map((row) => normalizeProcessEvidence(row, appPid, afterForceCloseCapturedAt)),
      },
      lifecycleEvents: events,
      server: {
        origin: fixtureServer.origin,
        permissionOutcome: firstSecurity?.permissionOutcome,
        popupRequestCount: fixtureServer.popupHits,
        unsafeNavigationAttempted: firstSecurity?.unsafeNavigationAttempted,
        requestPaths: [...fixtureServer.requestPaths],
        reports: {
          top: firstSecurity?.top,
          iframe: firstSecurity?.iframe,
          navigated: navigatedSecurity?.context,
        },
      },
      cleanup: {
        forceClose: { rootPid: appPid, targetedPids: attributablePids, remainingPids: [] },
        uninstall: {
          exitCode: uninstall.status,
          mainRemoved: !existsSync(mainExe),
          resourcesRemoved,
          rehearsalEntryRemoved: processAdapter.readUninstallEntry(
            CODEVALANCHE_DESKTOP_WINDOWS_REHEARSAL_IDENTITY.uninstallKeyGuid,
          ) === null,
        },
        cleanupErrors: [],
      },
      runtimeCompletedAt: new Date().toISOString(),
    }
  })

    const censusAfter = captureMachineCensus(processAdapter, realInstallRoot, realUserDataRoot)
    return { censusBefore, censusAfter, observations, monitorReadyAt: readyAt }
  })
  const { censusBefore, censusAfter, observations, monitorReadyAt } = monitored.value
  const protectedProcessMonitor = monitored.evidence
  const monitorVerdict = evaluateCodevalancheProtectedProcessInterval(protectedProcessMonitor, {
    installRoot: observations.containment.installRoot,
    rootPid: observations.beforeForceClose.rootPid,
  })
  assert.deepEqual(monitorVerdict.errors, [], `protected process monitor failed: ${monitorVerdict.errors.join(",")}`)
  assert.equal(
    canonicalJson(censusAfter.productionUninstallEntry),
    canonicalJson(censusBefore.productionUninstallEntry),
    "production uninstall entry changed",
  )
  assert.equal(censusAfter.rehearsalUninstallEntry, null)
  assert.deepEqual(censusAfter.codevalancheProcesses, [], "protected Codevalanche started during acceptance")
  assert.deepEqual(
    censusAfter.productionInstallSnapshot,
    censusBefore.productionInstallSnapshot,
    "bounded production install metadata changed",
  )
  assert.deepEqual(
    censusAfter.productionProfileSnapshot,
    censusBefore.productionProfileSnapshot,
    "bounded production profile metadata changed",
  )
  const cleanupCompletedAt = new Date().toISOString()
  const evidenceWrittenAt = new Date().toISOString()
  const productionUninstallDigestBefore = digestJson(censusBefore.productionUninstallEntry)
  const productionUninstallDigestAfter = digestJson(censusAfter.productionUninstallEntry)
  const fixtureProcessText = JSON.stringify(observations.beforeForceClose.attributable).toLowerCase()
  const fixtureReferencesRealRoots = [realInstallRoot, realUserDataRoot]
    .some((root) => fixtureProcessText.includes(root.toLowerCase()))
  assert.equal(fixtureReferencesRealRoots, false)
  const receipt = {
    schema: "codevalanche.desktop.user-browser-installed-acceptance@2",
    generatedAt: evidenceWrittenAt,
    sourceCommit: expectedSourceHead,
    platform: "win32",
    ok: true,
    integrity: {
      schema: "codevalanche.desktop.user-browser-installed-integrity@1",
      producer: "tests/updates/codevalanche-user-browser-installed-acceptance.test.mts",
      observationStartedAt,
      runtimeCompletedAt: observations.runtimeCompletedAt,
      cleanupCompletedAt,
      evidenceWrittenAt,
      artifactSha256: observations.artifact.sha256,
      buildReceiptSha256: observations.artifact.buildReceipt.sha256,
      artifactReceiptSha256: observations.artifact.artifactReceipt.sha256,
      installedBuildInfoSha256: observations.artifact.installedBuildInfo.sha256,
    },
    artifact: observations.artifact,
    containment: {
      ...observations.containment,
      realInstallRoot,
      realUserDataRoot,
      productionUninstallDigestBefore,
      productionUninstallDigestAfter,
      productionInstallSnapshotBefore: censusBefore.productionInstallSnapshot,
      productionInstallSnapshotAfter: censusAfter.productionInstallSnapshot,
      productionProfileSnapshotBefore: censusBefore.productionProfileSnapshot,
      productionProfileSnapshotAfter: censusAfter.productionProfileSnapshot,
      rehearsalEntryAbsentBefore: censusBefore.rehearsalUninstallEntry === null,
      rehearsalEntryAbsentAfter: censusAfter.rehearsalUninstallEntry === null,
      ownerRootRemoved: !existsSync(observations.containment.ownerRoot),
      installRootRemoved: !existsSync(observations.containment.installRoot),
      profileRootRemoved: !existsSync(observations.containment.profileRoot),
      fixtureReferencesRealRoots,
    },
    controller: observations.controller,
    navigation: observations.navigation,
    isolation: observations.isolation,
    processCensus: {
      initial: {
        capturedAt: initialCensus.capturedAt,
        protectedCodevalanchePids: initialCensus.codevalancheProcesses.map((row) => row.ProcessId),
        globalWebView2Pids: initialCensus.webView2Processes,
      },
      preInstall: {
        capturedAt: censusBefore.capturedAt,
        protectedCodevalanchePids: censusBefore.codevalancheProcesses.map((row) => row.ProcessId),
        globalWebView2Pids: censusBefore.webView2Processes,
      },
      beforeForceClose: observations.beforeForceClose,
      afterForceClose: observations.afterForceClose,
      after: {
        capturedAt: censusAfter.capturedAt,
        protectedCodevalanchePids: censusAfter.codevalancheProcesses.map((row) => row.ProcessId),
        globalWebView2Pids: censusAfter.webView2Processes,
      },
    },
    protectedProcessMonitor: {
      ...protectedProcessMonitor,
      readyAt: monitorReadyAt,
    },
    lifecycleEvents: observations.lifecycleEvents,
    server: observations.server,
    cleanup: observations.cleanup,
  }
  const verified = verifyCodevalancheUserBrowserInstalledAcceptance(receipt, {
    repoRoot: REPO_ROOT,
    expectedSourceCommit: expectedSourceHead,
  })
  assert.deepEqual(
    verified.errors,
    [],
    `self-verification failed: ${verified.errors.join(",")}; monitor=${JSON.stringify(protectedProcessMonitor)}`,
  )
  assert.equal(verified.available, true)
  mkdirSync(path.dirname(evidencePath), { recursive: true })
  writeFileSync(evidencePath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8")
  assert.equal(existsSync(evidencePath), true)
})

function requiredEnv(name: string) {
  const value = process.env[name]?.trim()
  assert.ok(value, `${name} is required`)
  return path.resolve(value)
}

function gitHead() {
  const result = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    windowsHide: true,
  })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

function assertEvidencePath(value: string) {
  const candidate = path.resolve(value)
  const scratch = path.join(REPO_ROOT, "scratchpad")
  assert.equal(isStrictlyInside(scratch, candidate), true, "evidence path must be under scratchpad")
  return candidate
}

function isolatedLaunchEnvironment(appData: string) {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === "APPDATA") delete env[key]
    if (key === "CODEVALANCHE_DESKTOP_TAURI_USER_DATA_DIR") delete env[key]
  }
  env.APPDATA = appData
  env.AppData = appData
  // Port 0 gives every independently isolated WebView2 environment its own
  // endpoint. A fixed port would be captured by the splash environment before
  // the distinct main-studio environment exists.
  env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=0"
  return env
}

async function startFixtureServer() {
  const reports: FixtureReport[] = []
  const requestPaths: string[] = []
  let popupHits = 0
  let origin = ""
  const server = createServer((request, response) => {
    const url = new URL(request.url || "/", origin || "http://127.0.0.1")
    requestPaths.push(`${url.pathname}${url.search}`)
    if (request.method === "POST" && url.pathname === "/report") {
      const chunks: Buffer[] = []
      request.on("data", (chunk) => chunks.push(Buffer.from(chunk)))
      request.on("end", () => {
        try {
          reports.push(JSON.parse(Buffer.concat(chunks).toString("utf8")))
          response.writeHead(204).end()
        } catch {
          response.writeHead(400).end()
        }
      })
      return
    }
    if (url.pathname === "/popup") {
      popupHits += 1
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      response.end("<!doctype html><title>popup-loaded</title>")
      return
    }
    if (url.pathname === "/navigated") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" })
      response.end(`<!doctype html><title>navigated</title><script>
        fetch('/report', { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify({
          kind: 'navigated-security',
          context: {
            codevalancheDesktop: typeof window.codevalancheDesktop,
            tauri: typeof window.__TAURI__,
            tauriInternals: typeof window.__TAURI_INTERNALS__,
            opener: window.opener !== null,
          },
        }) });
      </script>`)
      return
    }
    if (url.pathname === "/child") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" })
      response.end(childFixtureHtml(origin))
      return
    }
    if (url.pathname === "/force-close") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" })
      response.end("<!doctype html><title>force-close-child</title>")
      return
    }
    response.writeHead(404).end()
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolve())
  })
  const address = server.address()
  assert.ok(address && typeof address === "object")
  origin = `http://127.0.0.1:${address.port}`
  return {
    server,
    origin,
    reports,
    requestPaths,
    get popupHits() { return popupHits },
  }
}

function childFixtureHtml(origin: string) {
  const popupUrl = `${origin}/popup`
  const unsafeUrl = "mailto:task5-denied@example.invalid"
  return `<!doctype html><title>user-browser-child</title><iframe id="probe" src="about:blank"></iframe><script>
    (async () => {
      const send = (value) => fetch('/report', {
        method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify(value),
      });
      let permissionOutcome = 'unavailable';
      if ('geolocation' in navigator) {
        permissionOutcome = await new Promise((resolve) => navigator.geolocation.getCurrentPosition(
          () => resolve('granted'), () => resolve('denied'), { timeout: 5000 },
        ));
      }
      window.open(${JSON.stringify(popupUrl)}, '_blank');
      const iframe = document.getElementById('probe');
      await send({
        kind: 'child-security',
        top: {
          codevalancheDesktop: typeof window.codevalancheDesktop,
          tauri: typeof window.__TAURI__,
          tauriInternals: typeof window.__TAURI_INTERNALS__,
          opener: window.opener !== null,
        },
        iframe: {
          codevalancheDesktop: typeof iframe.contentWindow.codevalancheDesktop,
          tauri: typeof iframe.contentWindow.__TAURI__,
          tauriInternals: typeof iframe.contentWindow.__TAURI_INTERNALS__,
          opener: iframe.contentWindow.opener !== null,
        },
        permissionOutcome,
        unsafeNavigationAttempted: true,
      });
      location.href = ${JSON.stringify(unsafeUrl)};
    })();
  </script>`
}

async function invokeUserBrowser(studio: any, method: string, args: unknown[]) {
  return studio.evaluate(async ({ method: methodName, args: values }: { method: string, args: unknown[] }) => {
    const bridge = (window as typeof window & {
      codevalancheDesktop?: { userBrowser?: Record<string, (...input: unknown[]) => Promise<unknown>> }
    }).codevalancheDesktop?.userBrowser
    if (!bridge || typeof bridge[methodName] !== "function") throw new Error(`bridge_method_missing:${methodName}`)
    return bridge[methodName](...values)
  }, { method, args })
}

async function readUserBrowserEvents(studio: any) {
  return studio.evaluate(() => ([...((window as typeof window & {
    __task5UserBrowserEvents?: unknown[]
  }).__task5UserBrowserEvents || [])]))
}

async function waitForUserBrowserEvent(
  studio: any,
  predicate: (event: any) => boolean,
  timeoutMs: number,
  label: string,
) {
  return waitForValue(async () => {
    const events = await readUserBrowserEvents(studio)
    return events.find((entry: any) => predicate(entry.event)) ?? null
  }, timeoutMs, label)
}

async function waitForStudioPage(browser: any, timeoutMs: number) {
  return waitForValue(() => {
    for (const context of browser.contexts()) {
      for (const page of context.pages()) {
        if (new URL(page.url()).pathname.startsWith("/studio")) return page
      }
    }
    return null
  }, timeoutMs, "studio_cdp_target_missing")
}

function readDevToolsPort(filePath: string) {
  const port = Number(readFileSync(filePath, "utf8").split(/\r?\n/u)[0])
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65_535, "DevToolsActivePort is invalid")
  return port
}

function captureMachineCensus(processAdapter: ReturnType<typeof createCodevalancheWindowsInstallerProcessAdapter>, realInstallRoot: string, realUserDataRoot: string) {
  return {
    capturedAt: new Date().toISOString(),
    productionUninstallEntry: processAdapter.readUninstallEntry(
      CODEVALANCHE_DESKTOP_WINDOWS_INSTALL_IDENTITY.uninstallKeyGuid,
    ),
    rehearsalUninstallEntry: processAdapter.readUninstallEntry(
      CODEVALANCHE_DESKTOP_WINDOWS_REHEARSAL_IDENTITY.uninstallKeyGuid,
    ),
    realInstallRoot: { path: realInstallRoot, present: existsSync(realInstallRoot) },
    realUserDataRoot: { path: realUserDataRoot, present: existsSync(realUserDataRoot) },
    productionInstallSnapshot: snapshotTreeMetadata(realInstallRoot, { excludeVolatile: false }),
    productionProfileSnapshot: snapshotTreeMetadata(realUserDataRoot, { excludeVolatile: true }),
    codevalancheProcesses: readProtectedCodevalancheProcesses(realInstallRoot),
    webView2Processes: readProcesses()
      .filter((row) => row.Name?.toLowerCase() === "msedgewebview2.exe")
      .map((row) => row.ProcessId),
  }
}

function readProcesses(): ProcessRow[] {
  const result = spawnSync("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress -Depth 4",
  ], { encoding: "utf8", windowsHide: true, timeout: 30_000 })
  assert.equal(result.status, 0, result.stderr)
  const text = result.stdout.trim()
  if (!text) return []
  const value = JSON.parse(text)
  return (Array.isArray(value) ? value : [value]).map((row) => ({
    ProcessId: Number(row.ProcessId),
    ParentProcessId: Number(row.ParentProcessId),
    Name: typeof row.Name === "string" ? row.Name : null,
    ExecutablePath: typeof row.ExecutablePath === "string" ? row.ExecutablePath : null,
    CommandLine: typeof row.CommandLine === "string" ? row.CommandLine : null,
  }))
}

function fixtureProcesses(rootPid: number, expectedUserData: string) {
  const rows = readProcesses()
  const wanted = new Set([rootPid])
  for (let pass = 0; pass < 8; pass += 1) {
    for (const row of rows) if (wanted.has(row.ParentProcessId)) wanted.add(row.ProcessId)
  }
  return rows.filter((row) => wanted.has(row.ProcessId) || commandLineContains(row, expectedUserData))
}

function forceCloseRoot(pid: number, expectedExe: string) {
  const row = readProcesses().find((candidate) => candidate.ProcessId === pid)
  assert.ok(row, "force-close root PID disappeared before the force-close observation")
  assert.equal(normalizePath(row.ExecutablePath), normalizePath(expectedExe), "force-close PID path mismatch")
  assert.equal(commandLineContains(row, expectedExe), true, "force-close PID command line left the owned executable")
  const result = spawnSync("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    "Stop-Process -Id ([int]$env:CODEVALANCHE_FIXTURE_PID) -Force -ErrorAction Stop",
  ], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 30_000,
    env: { ...process.env, CODEVALANCHE_FIXTURE_PID: String(pid) },
  })
  assert.equal(result.status, 0, result.stderr)
}

async function cleanupFixtureProcesses(rootPid: number, installDir: string, expectedUserData: string) {
  const candidates = fixtureProcesses(rootPid, expectedUserData)
  const verified = candidates.filter((row) => (
    executableInside(row, installDir)
    || (row.Name?.toLowerCase() === "msedgewebview2.exe" && commandLineContains(row, expectedUserData))
  ))
  const pids = [...new Set(verified.map((row) => row.ProcessId))].sort((left, right) => right - left)
  if (pids.length === 0) return
  const terminated = await terminateVerifiedCodevalancheFixtureProcesses({
    expectedProcesses: verified.map((row) => ({
      pid: row.ProcessId,
      executablePath: row.ExecutablePath,
      commandLine: row.CommandLine,
    })),
    readCurrent: async (pid: number) => {
      const row = readProcesses().find((candidate) => candidate.ProcessId === pid)
      return row ? { pid, executablePath: row.ExecutablePath, commandLine: row.CommandLine } : null
    },
    kill: async (pid: number) => { process.kill(pid, "SIGKILL") },
    installRoot: installDir,
    profileRoot: expectedUserData,
  })
  if (terminated.errors.length > 0) {
    throw new Error(terminated.errors.join(","))
  }
  await waitFor(
    () => terminated.killedPids.every((pid) => !processExists(pid)),
    15_000,
    "fixture_cleanup_process_timeout",
  )
}

function captureProcessEndpoint(realInstallRoot: string) {
  return {
    capturedAt: new Date().toISOString(),
    codevalancheProcesses: readProtectedCodevalancheProcesses(realInstallRoot),
    webView2Processes: readProcesses()
      .filter((row) => row.Name?.toLowerCase() === "msedgewebview2.exe")
      .map((row) => row.ProcessId),
  }
}

function readProtectedCodevalancheProcesses(realInstallRoot: string) {
  return readProcesses().filter((row) => (
    row.Name?.toLowerCase() === "codevalanche desktop.exe"
    || executableInside(row, realInstallRoot)
  ))
}

const VOLATILE_PROFILE_SEGMENTS = new Set([
  "logs", "cache", "code cache", "gpucache", "dawngraphitecache", "dawnwebgpucache",
  "chromium-cache", "network", "session storage", "shared dictionary", "service worker",
  "blob_storage", "indexeddb", "local storage", "webstorage", "partitions", "dips",
  "sharedstorage", "devtoolsactiveport", "lockfile", "agent-events", "agent-events-v2",
  "dev-agent-events",
])

function snapshotTreeMetadata(root: string, options: { excludeVolatile: boolean; maxEntries?: number }) {
  const maxEntries = options.maxEntries ?? 200_000
  if (!existsSync(root)) return { present: false, entries: 0, truncated: false, digest: null }
  const rows: string[] = []
  const pending = [root]
  let scanned = 0
  while (pending.length > 0 && scanned < maxEntries) {
    const current = pending.pop()!
    const relative = path.relative(root, current).replace(/\\/gu, "/")
    if (
      options.excludeVolatile
      && relative
      && relative.split("/").some((segment) => VOLATILE_PROFILE_SEGMENTS.has(segment.toLowerCase()))
    ) continue
    let stat
    try { stat = statSync(current) } catch { continue }
    scanned += 1
    if (relative) rows.push(`${relative}:${stat.isDirectory() ? "d" : "f"}:${stat.size}:${stat.mtimeMs}`)
    if (stat.isDirectory()) {
      let children: string[] = []
      try { children = readdirSync(current) } catch { continue }
      for (const child of children.sort().reverse()) pending.push(path.join(current, child))
    }
  }
  rows.sort()
  return {
    present: true,
    entries: rows.length,
    truncated: pending.length > 0,
    digest: createHash("sha256").update(rows.join("\n"), "utf8").digest("hex"),
  }
}

async function waitForMainStudioDevTools(input: {
  app: ReturnType<typeof spawn>
  appPid: number
  expectedUserData: string
  expectedPath: string
  stdoutPath: string
  stderrPath: string
  timeoutMs: number
}) {
  const deadline = Date.now() + input.timeoutMs
  let lastBootMilestone = "none"
  let candidates: string[] = []
  while (Date.now() < deadline) {
    if (existsSync(input.expectedPath)) return input.expectedPath
    if (input.app.exitCode !== null || input.app.signalCode !== null || !processExists(input.appPid)) {
      throw new Error(`installed_app_exited_before_studio_debug_endpoint:exit=${input.app.exitCode}:signal=${input.app.signalCode}`)
    }
    const logs = [input.stdoutPath, input.stderrPath]
      .filter((filePath) => existsSync(filePath))
      .map((filePath) => readFileSync(filePath, "utf8"))
      .join("\n")
    const milestones = [...logs.matchAll(/boot\.([a-z.-]+)\s/gu)].map((match) => match[1])
    if (milestones.length > 0) lastBootMilestone = milestones.at(-1)!
    candidates = candidateDevToolsActivePorts(input.expectedUserData)
    if (candidates.includes(input.expectedPath)) return input.expectedPath
    await delay(500)
  }
  throw new Error(
    `main_studio_devtools_timeout:lastBootMilestone=${lastBootMilestone}`
    + `:candidates=${JSON.stringify(candidates)}`,
  )
}

function candidateDevToolsActivePorts(userDataRoot: string) {
  const webviewRoot = path.join(userDataRoot, "webview2")
  if (!existsSync(webviewRoot)) return []
  return readdirSync(webviewRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(webviewRoot, entry.name, "EBWebView", "DevToolsActivePort"))
    .filter((candidate) => existsSync(candidate))
}

function webView2RuntimeDirectory(configuredProfile: string) {
  return path.join(configuredProfile, "EBWebView")
}

async function settleOwnedExecutables(ownedRoot: string) {
  try {
    await waitFor(
      () => readProcesses().every((row) => !executableInside(row, ownedRoot)),
      30_000,
      "owned_uninstaller_did_not_exit",
    )
  } catch {
    const verified = readProcesses().filter((row) => executableInside(row, ownedRoot))
    for (const row of verified) {
      try { process.kill(row.ProcessId, "SIGKILL") } catch { /* already exited */ }
    }
    await waitFor(
      () => verified.every((row) => !processExists(row.ProcessId)),
      15_000,
      "owned_uninstaller_cleanup_timeout",
    )
  }
}

function processExists(pid: number) {
  return readProcesses().some((row) => row.ProcessId === pid)
}

function commandLineContains(row: ProcessRow, candidate: string) {
  return row.CommandLine?.toLowerCase().includes(path.resolve(candidate).toLowerCase()) === true
}

function executableInside(row: ProcessRow, root: string) {
  return row.ExecutablePath ? isInsideOrEqual(root, row.ExecutablePath) : false
}

function workspaceDigest(workspaceId: string) {
  return createHash("sha256").update(workspaceId, "utf8").digest("hex").slice(0, 16)
}

function sha256File(filePath: string) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex")
}

function sha512File(filePath: string) {
  return createHash("sha512").update(readFileSync(filePath)).digest("base64")
}

function digestJson(value: unknown) {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex")
}

function normalizeProcessEvidence(row: ProcessRow, rootPid: number, observedAt: string) {
  const name = row.Name || "unknown"
  const lower = name.toLowerCase()
  const role = row.ProcessId === rootPid
    ? "app"
    : lower === "node.exe"
      ? "sidecar"
      : lower === "msedgewebview2.exe"
        ? "webview2"
        : lower === "conhost.exe" ? "console" : "native"
  return {
    pid: row.ProcessId,
    parentPid: row.ParentProcessId,
    name,
    executablePath: row.ExecutablePath,
    commandLine: row.CommandLine,
    role,
    observedAt,
  }
}

function listTreeEntries(root: string, maximum: number) {
  if (!existsSync(root)) return []
  const entries: string[] = []
  const pending = [root]
  while (pending.length > 0 && entries.length < maximum) {
    const directory = pending.pop()!
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name)
      entries.push(path.relative(root, absolute).replace(/\\/gu, "/"))
      if (entry.isDirectory()) pending.push(absolute)
      if (entries.length >= maximum) break
    }
  }
  return entries
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => (
      `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`
    )).join(",")}}`
  }
  return JSON.stringify(value)
}

function normalizePath(value: string | null) {
  return value ? path.resolve(value).toLowerCase() : null
}

function isStrictlyInside(parent: string, candidate: string) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate))
  return relative !== "" && !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative)
}

function isInsideOrEqual(parent: string, candidate: string) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate))
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
}

async function closeServer(server: Server) {
  server.closeAllConnections?.()
  await new Promise<void>((resolve) => {
    try { server.close(() => resolve()) } catch { resolve() }
  })
}

function delay(milliseconds: number) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs: number, label: string) {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error(label)
    await delay(100)
  }
}

async function waitForValue<T>(predicate: () => T | null | Promise<T | null>, timeoutMs: number, label: string) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value !== null) return value
    await delay(100)
  }
  throw new Error(label)
}
