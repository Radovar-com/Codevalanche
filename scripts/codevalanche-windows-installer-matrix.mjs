// Windows installer matrix for a deliberately isolated Tauri rehearsal identity.
//
// This lane never accepts a production-identity artifact. Every scenario is
// rooted below one caller-supplied scratch directory, the installer is always
// given an explicit /D path, and APPDATA/LOCALAPPDATA are redirected for child
// processes. The production uninstall key and product paths are controls only.

import crypto from "node:crypto"
import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import {
  CODEVALANCHE_DESKTOP_WINDOWS_INSTALL_IDENTITY,
  CODEVALANCHE_DESKTOP_WINDOWS_REHEARSAL_IDENTITY,
} from "./generate-codevalanche-desktop-tauri-nsis-template.mjs"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const payloadPathBudgetPath = path.join(repoRoot, "desktop", "src-tauri", "payload-path-budget.generated.nsh")
const evidenceFileName = "codevalanche-windows-installer-matrix-evidence.json"
const evidenceDigestFileName = "codevalanche-windows-installer-matrix-evidence.sha256.json"
const planFileName = "codevalanche-windows-installer-matrix-plan.json"

export const CODEVALANCHE_WINDOWS_INSTALLER_MATRIX_SCENARIOS = Object.freeze([
  Object.freeze({ id: "fresh_install" }),
  Object.freeze({ id: "electron_to_tauri_upgrade" }),
  Object.freeze({ id: "tauri_to_tauri_upgrade" }),
  Object.freeze({ id: "custom_path" }),
  Object.freeze({ id: "long_path_refusal" }),
  Object.freeze({ id: "locked_files_refusal" }),
  Object.freeze({ id: "uninstall_preserves_user_data" }),
  Object.freeze({ id: "isolated_rehearsal_identity" }),
])

export function buildCodevalancheWindowsInstallerInvocation(input = {}) {
  const installerPath = path.resolve(requireText(input.installerPath, "installer"))
  const installDir = requireAbsolutePath(input.installDir, "install_dir")
  const scenarioRoot = requireAbsolutePath(input.scenarioRoot, "scenario_root")
  if (!isWithin(path.relative(scenarioRoot, installDir))) {
    throw new Error("codevalanche_windows_installer_matrix_install_dir_outside_scenario")
  }
  const extraArgs = Array.isArray(input.extraArgs) ? input.extraArgs.map(String) : []
  if (extraArgs.some((arg) => arg === "/S" || /^\/D=/iu.test(arg))) {
    throw new Error("codevalanche_windows_installer_matrix_reserved_installer_arg")
  }
  const profileRoot = path.join(scenarioRoot, "profile")
  const appData = path.join(profileRoot, "AppData", "Roaming")
  const localAppData = path.join(profileRoot, "AppData", "Local")
  const tempRoot = path.join(profileRoot, "Temp")
  const env = {
    ...(input.baseEnv || process.env),
    APPDATA: appData,
    AppData: appData,
    LOCALAPPDATA: localAppData,
    LocalAppData: localAppData,
    USERPROFILE: profileRoot,
    HOME: profileRoot,
    TEMP: tempRoot,
    TMP: tempRoot,
    CODEVALANCHE_DESKTOP_USER_DATA_DIR: path.join(appData, "creator-desktop"),
    CODEVALANCHE_DESKTOP_TAURI_USER_DATA_DIR: path.join(appData, "creator-desktop"),
  }
  return Object.freeze({
    command: installerPath,
    args: Object.freeze(["/S", ...extraArgs, `/D=${installDir}`]),
    env: Object.freeze(env),
    installDir,
    profileRoot,
  })
}

export function createCodevalancheWindowsInstallerProcessAdapter() {
  return Object.freeze({
    run(command, args, options = {}) {
      return spawnSync(command, args, {
        encoding: "utf8",
        env: options.env || process.env,
        timeout: options.timeoutMs || 15 * 60_000,
        windowsHide: true,
      })
    },
    readUninstallEntry(guid) {
      if (!/^[A-Za-z0-9-]{8,80}$/u.test(String(guid || ""))) {
        throw new Error("codevalanche_windows_installer_matrix_uninstall_guid_invalid")
      }
      const result = spawnSync("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$k='HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\'+$env:CODEVALANCHE_MATRIX_GUID;"
          + "if(Test-Path -LiteralPath $k){$rk=Get-Item -LiteralPath $k;"
          + "$v=@($rk.GetValueNames()|Sort-Object|ForEach-Object{[PSCustomObject]@{name=$_;"
          + "kind=[string]$rk.GetValueKind($_);value=$rk.GetValue($_,$null,"
          + "[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)}});"
          + "[PSCustomObject]@{values=$v}|ConvertTo-Json -Compress -Depth 20}",
      ], {
        encoding: "utf8",
        env: { ...process.env, CODEVALANCHE_MATRIX_GUID: String(guid) },
        timeout: 15_000,
        windowsHide: true,
      })
      if (result.status !== 0) {
        throw new Error(`codevalanche_windows_installer_matrix_registry_read_failed:${
          String(result.stderr || "").trim().slice(0, 300)}`)
      }
      const stdout = String(result.stdout || "").trim()
      if (!stdout) return null
      try {
        return JSON.parse(stdout)
      } catch {
        throw new Error("codevalanche_windows_installer_matrix_registry_read_invalid_json")
      }
    },
    async acquireExclusiveLock(filePath) {
      const resolved = requireFile(filePath, "lock_target")
      const token = crypto.randomUUID()
      const readyPath = path.join(path.dirname(resolved), `.matrix-lock-${token}.ready`)
      const releasePath = path.join(path.dirname(resolved), `.matrix-lock-${token}.release`)
      const child = spawn("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$f=[IO.File]::Open($env:CODEVALANCHE_MATRIX_LOCK_FILE,[IO.FileMode]::Open,"
          + "[IO.FileAccess]::ReadWrite,[IO.FileShare]::None);"
          + "[IO.File]::WriteAllText($env:CODEVALANCHE_MATRIX_LOCK_READY,'ready');"
          + "while(-not (Test-Path -LiteralPath $env:CODEVALANCHE_MATRIX_LOCK_RELEASE)){"
          + "Start-Sleep -Milliseconds 50};$f.Dispose()",
      ], {
        env: {
          ...process.env,
          CODEVALANCHE_MATRIX_LOCK_FILE: resolved,
          CODEVALANCHE_MATRIX_LOCK_READY: readyPath,
          CODEVALANCHE_MATRIX_LOCK_RELEASE: releasePath,
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      })
      let stderr = ""
      child.stderr?.on("data", (chunk) => { stderr += String(chunk) })
      const ready = await waitFor(() => fs.existsSync(readyPath) || child.exitCode != null, 15_000)
      if (!ready || !fs.existsSync(readyPath)) {
        if (child.exitCode == null) child.kill()
        throw new Error(`codevalanche_windows_installer_matrix_lock_failed:${stderr.trim().slice(0, 300)}`)
      }
      let released = false
      return Object.freeze({
        async release() {
          if (released) return
          released = true
          fs.writeFileSync(releasePath, "release", "utf8")
          await waitFor(() => child.exitCode != null, 10_000)
          if (child.exitCode == null) child.kill()
          fs.rmSync(readyPath, { force: true })
          fs.rmSync(releasePath, { force: true })
        },
      })
    },
  })
}

export function buildCodevalancheWindowsInstallerMatrixPlan(input = {}) {
  if (input.allowInstall !== true) {
    throw new Error("codevalanche_windows_installer_matrix_install_not_authorized")
  }
  const installerPath = requireFile(input.installerPath, "installer")
  const buildReceiptPath = requireFile(input.buildReceiptPath, "build_receipt")
  const buildReceipt = readJsonObject(buildReceiptPath, "build_receipt")
  if (buildReceipt.schema !== "codevalanche.desktop.tauri-build-receipt@1") {
    throw new Error("codevalanche_windows_installer_matrix_build_receipt_schema_invalid")
  }
  if (buildReceipt.installIdentity !== "rehearsal") {
    throw new Error("codevalanche_windows_installer_matrix_production_identity_refused")
  }
  if (buildReceipt.releaseBindable !== false || buildReceipt.rehearsal !== true) {
    throw new Error("codevalanche_windows_installer_matrix_release_bindable_artifact_refused")
  }

  const installerBytes = fs.readFileSync(installerPath)
  const installerSha512 = crypto.createHash("sha512").update(installerBytes).digest("base64")
  const installer = buildReceipt.installer
  if (path.resolve(String(installer?.path || "")) !== installerPath) {
    throw new Error("codevalanche_windows_installer_matrix_receipt_installer_path_mismatch")
  }
  if (installer?.fileName !== path.basename(installerPath)) {
    throw new Error("codevalanche_windows_installer_matrix_receipt_installer_name_mismatch")
  }
  if (installer?.sizeBytes !== installerBytes.length) {
    throw new Error("codevalanche_windows_installer_matrix_receipt_installer_size_mismatch")
  }
  if (installer?.sha512 !== installerSha512) {
    throw new Error("codevalanche_windows_installer_matrix_receipt_installer_sha512_mismatch")
  }

  const root = resolvePhysicalPath(input.root, "root", { rejectReparse: true })
  const allowedSandboxRoots = [path.join(repoRoot, "scratchpad"), tmpdir()]
    .map((candidate) => resolvePhysicalPath(candidate, "allowed_sandbox_root"))
  if (!allowedSandboxRoots.some((allowedRoot) => isStrictlyWithin(allowedRoot, root))) {
    throw new Error("codevalanche_windows_installer_matrix_root_outside_allowed_sandbox")
  }
  const realInstallRoot = optionalAbsolutePath(input.realInstallRoot)
  const realUserDataRoot = optionalAbsolutePath(input.realUserDataRoot)
  for (const [label, protectedRoot] of [
    ["real_install", realInstallRoot],
    ["real_user_data", realUserDataRoot],
  ]) {
    const physicalProtectedRoot = protectedRoot
      ? resolvePhysicalPath(protectedRoot, `${label}_control`)
      : null
    if (physicalProtectedRoot && pathsOverlap(root, physicalProtectedRoot)) {
      throw new Error(`codevalanche_windows_installer_matrix_root_overlaps_${label}`)
    }
  }
  if (fs.existsSync(root) && fs.readdirSync(root).length > 0) {
    throw new Error("codevalanche_windows_installer_matrix_root_not_empty")
  }

  const pathBudget = readPayloadPathBudget()
  const scenarios = buildScenarioPlans(root, pathBudget.maxInstallRootLength)
  const stagedPath = path.join(root, "a", "i.exe")
  const staged = stageVerifiedArtifact({
    sourcePath: installerPath,
    stagedPath,
    expectedSizeBytes: installerBytes.length,
    expectedSha512: installerSha512,
  })

  return Object.freeze({
    format: "codevalanche-windows-installer-matrix-plan/v1",
    generatedAt: new Date().toISOString(),
    executionClass: "rehearsal_identity_windows_installer",
    root,
    evidenceRoot: path.join(root, "evidence"),
    pathBudget,
    protectedControls: {
      realInstallRoot,
      realUserDataRoot,
      productionUninstallGuid: CODEVALANCHE_DESKTOP_WINDOWS_INSTALL_IDENTITY.uninstallKeyGuid,
    },
    artifact: Object.freeze({
      path: stagedPath,
      sourcePath: installerPath,
      sourceRealPath: staged.sourceRealPath,
      sourceSha512: installerSha512,
      stagedPath,
      stagedSha512: staged.sha512,
      fileName: path.basename(installerPath),
      sizeBytes: installerBytes.length,
      sha512: installerSha512,
      buildReceiptPath,
      installIdentity: buildReceipt.installIdentity,
      releaseBindable: buildReceipt.releaseBindable,
      uninstallGuid: CODEVALANCHE_DESKTOP_WINDOWS_REHEARSAL_IDENTITY.uninstallKeyGuid,
    }),
    scenarios,
  })
}

export async function executeCodevalancheWindowsInstallerScenario(input = {}) {
  const scenario = input.scenario
  const artifact = input.artifact
  const plan = input.plan
  const processAdapter = input.processAdapter
  if (!scenario || !CODEVALANCHE_WINDOWS_INSTALLER_MATRIX_SCENARIOS.some((item) => item.id === scenario.id)) {
    throw new Error("codevalanche_windows_installer_matrix_scenario_invalid")
  }
  if (!processAdapter || typeof processAdapter.run !== "function") {
    throw new Error("codevalanche_windows_installer_matrix_process_adapter_missing")
  }
  const artifactCheck = verifyArtifactBinding(artifact)
  if (!artifactCheck.ok) return artifactCheck
  const occupiedRehearsalEntry = readUninstallEntry({ processAdapter }, artifact.uninstallGuid)
  if (occupiedRehearsalEntry) {
    return {
      ok: false,
      reason: "rehearsal_uninstall_entry_already_exists",
      rehearsalEntry: occupiedRehearsalEntry,
    }
  }
  fs.mkdirSync(scenario.root, { recursive: true })
  const context = { scenario, artifact, plan, processAdapter }

  switch (scenario.id) {
    case "fresh_install":
      return executeFreshInstall(context)
    case "electron_to_tauri_upgrade":
      return executeElectronToTauriUpgrade(context)
    case "tauri_to_tauri_upgrade":
      return executeTauriToTauriUpgrade(context)
    case "custom_path":
      return executeCustomPath(context)
    case "long_path_refusal":
      return executeLongPathRefusal(context)
    case "locked_files_refusal":
      return executeLockedFilesRefusal(context)
    case "uninstall_preserves_user_data":
      return executeUninstallPreservation(context)
    case "isolated_rehearsal_identity":
      return executeIsolatedIdentity(context)
    default:
      throw new Error(`codevalanche_windows_installer_matrix_scenario_unimplemented:${scenario.id}`)
  }
}

async function executeFreshInstall(context) {
  const installDir = context.scenario.installDir
  const install = runCandidate(context, installDir)
  const uninstall = await runUninstaller(context, installDir, install.invocation.env)
  return {
    ok: install.process.status === 0 && install.layout.ok && uninstall.ok,
    install,
    uninstall,
  }
}

async function executeElectronToTauriUpgrade(context) {
  const installDir = context.scenario.installDir
  const baseline = runCandidate(context, installDir)
  if (baseline.process.status !== 0 || !baseline.layout.ok) {
    return { ok: false, reason: "baseline_install_failed", baseline }
  }
  const sentinel = writeUserDataSentinel(context.scenario.root, "electron-to-tauri")
  const currentApp = path.join(installDir, "resources", "app")
  const legacyApp = path.join(installDir, "resources", "app.asar.unpacked")
  fs.renameSync(currentApp, legacyApp)
  fs.writeFileSync(path.join(legacyApp, "electron-layout-sentinel.txt"), "legacy", "utf8")
  fs.renameSync(
    path.join(installDir, "Codevalanche.exe"),
    path.join(installDir, "Creator Desktop.exe"),
  )
  const upgrade = runCandidate(context, installDir)
  const checks = {
    currentLayoutPresent: upgrade.layout.ok,
    legacyLayoutRemoved: !fs.existsSync(legacyApp),
    legacyExecutableRemoved: !fs.existsSync(path.join(installDir, "Creator Desktop.exe")),
    userDataPreserved: fs.existsSync(sentinel),
  }
  const uninstall = await runUninstaller(context, installDir, upgrade.invocation.env)
  return {
    ok: upgrade.process.status === 0 && Object.values(checks).every(Boolean) && uninstall.ok,
    baseline,
    upgrade,
    checks,
    uninstall,
  }
}

async function executeTauriToTauriUpgrade(context) {
  const installDir = context.scenario.installDir
  const baseline = runCandidate(context, installDir)
  if (baseline.process.status !== 0 || !baseline.layout.ok) {
    return { ok: false, reason: "baseline_install_failed", baseline }
  }
  const sentinel = writeUserDataSentinel(context.scenario.root, "tauri-to-tauri")
  const stalePayload = path.join(installDir, "resources", "app", "stale-payload-sentinel.txt")
  fs.writeFileSync(stalePayload, "must disappear", "utf8")
  const upgrade = runCandidate(context, installDir)
  const checks = {
    currentLayoutPresent: upgrade.layout.ok,
    stalePayloadRemoved: !fs.existsSync(stalePayload),
    userDataPreserved: fs.existsSync(sentinel),
  }
  const uninstall = await runUninstaller(context, installDir, upgrade.invocation.env)
  return {
    ok: upgrade.process.status === 0 && Object.values(checks).every(Boolean) && uninstall.ok,
    baseline,
    upgrade,
    checks,
    uninstall,
  }
}

async function executeCustomPath(context) {
  const installDir = context.scenario.installDir
  const install = runCandidate(context, installDir)
  const entry = readUninstallEntry(context, context.artifact.uninstallGuid)
  const checks = {
    layoutPresent: install.layout.ok,
    registryLocationMatches: pathsEqual(entry?.InstallLocation, installDir),
  }
  const uninstall = await runUninstaller(context, installDir, install.invocation.env)
  return {
    ok: install.process.status === 0 && Object.values(checks).every(Boolean) && uninstall.ok,
    install,
    uninstallEntry: entry,
    checks,
    uninstall,
  }
}

async function executeLongPathRefusal(context) {
  const installDir = context.scenario.installDir
  const attempt = runCandidate(context, installDir)
  const entries = fs.existsSync(installDir)
    ? fs.readdirSync(installDir).filter((name) => name !== ".codevalanche-install-trace.log")
    : []
  return {
    ok: attempt.process.status !== 0 && entries.length === 0 && !attempt.layout.mainExePresent,
    attempt,
    checks: { rootLength: installDir.length, payloadEntriesWritten: entries },
  }
}

async function executeLockedFilesRefusal(context) {
  const installDir = context.scenario.installDir
  const baseline = runCandidate(context, installDir)
  if (baseline.process.status !== 0 || !baseline.layout.ok) {
    return { ok: false, reason: "baseline_install_failed", baseline }
  }
  const mainExe = path.join(installDir, "Codevalanche.exe")
  const before = buildPayloadTreeManifest(installDir)
  const lock = await context.processAdapter.acquireExclusiveLock?.(mainExe)
  if (!lock || typeof lock.release !== "function") {
    const uninstall = await runUninstaller(context, installDir, baseline.invocation.env)
    return { ok: false, reason: "exclusive_lock_unavailable", baseline, uninstall }
  }
  let attempt
  try {
    attempt = runCandidate(context, installDir)
  } finally {
    await lock.release()
  }
  const after = buildPayloadTreeManifest(installDir)
  const checks = {
    refused: attempt.process.status !== 0,
    payloadTreePreserved: after.payloadTreeSha256 === before.payloadTreeSha256,
  }
  const uninstall = await runUninstaller(context, installDir, baseline.invocation.env)
  return {
    ok: Object.values(checks).every(Boolean) && uninstall.ok,
    baseline,
    attempt,
    before,
    after,
    checks,
    uninstall,
  }
}

async function executeUninstallPreservation(context) {
  const installDir = context.scenario.installDir
  const install = runCandidate(context, installDir)
  if (install.process.status !== 0 || !install.layout.ok) {
    return { ok: false, reason: "install_failed", install }
  }
  const sentinel = writeUserDataSentinel(context.scenario.root, "uninstall-preservation")
  const uninstall = await runUninstaller(context, installDir, install.invocation.env)
  const checks = {
    applicationRemoved: !fs.existsSync(path.join(installDir, "Codevalanche.exe")),
    userDataPreserved: fs.existsSync(sentinel),
  }
  return {
    ok: uninstall.ok && Object.values(checks).every(Boolean),
    install,
    uninstall,
    checks,
  }
}

async function executeIsolatedIdentity(context) {
  const installDir = context.scenario.installDir
  const productionBefore = readUninstallEntry(
    context,
    context.plan.protectedControls.productionUninstallGuid,
  )
  const rehearsalBefore = readUninstallEntry(context, context.artifact.uninstallGuid)
  if (rehearsalBefore) {
    return { ok: false, reason: "rehearsal_uninstall_entry_already_exists", rehearsalBefore }
  }
  const install = runCandidate(context, installDir)
  const rehearsalDuring = readUninstallEntry(context, context.artifact.uninstallGuid)
  const productionDuring = readUninstallEntry(
    context,
    context.plan.protectedControls.productionUninstallGuid,
  )
  const uninstall = await runUninstaller(context, installDir, install.invocation.env)
  const rehearsalAfter = readUninstallEntry(context, context.artifact.uninstallGuid)
  const productionAfter = readUninstallEntry(
    context,
    context.plan.protectedControls.productionUninstallGuid,
  )
  const checks = {
    rehearsalEntryCreated: pathsEqual(rehearsalDuring?.InstallLocation, installDir),
    rehearsalEntryRemoved: rehearsalAfter == null,
    productionEntryUnchangedDuring: canonicalJson(productionDuring) === canonicalJson(productionBefore),
    productionEntryUnchangedAfter: canonicalJson(productionAfter) === canonicalJson(productionBefore),
  }
  return {
    ok: install.process.status === 0 && uninstall.ok && Object.values(checks).every(Boolean),
    install,
    uninstall,
    checks,
    productionBefore,
    productionDuring,
    productionAfter,
    rehearsalDuring,
    rehearsalAfter,
  }
}

function runCandidate(context, installDir, extraArgs = []) {
  const artifactCheck = verifyArtifactBinding(context.artifact)
  if (!artifactCheck.ok) {
    throw new Error(`codevalanche_windows_installer_matrix_${artifactCheck.reason}`)
  }
  const invocation = buildCodevalancheWindowsInstallerInvocation({
    installerPath: context.artifact.path,
    installDir,
    scenarioRoot: context.scenario.root,
    extraArgs,
  })
  for (const directory of [invocation.profileRoot, invocation.env.APPDATA, invocation.env.LOCALAPPDATA,
    invocation.env.TEMP]) {
    fs.mkdirSync(directory, { recursive: true })
  }
  const startedAt = Date.now()
  const process = normalizeProcessResult(context.processAdapter.run(
    invocation.command,
    [...invocation.args],
    { env: { ...invocation.env }, timeoutMs: 15 * 60_000 },
  ))
  return {
    invocation: { command: invocation.command, args: [...invocation.args], profileRoot: invocation.profileRoot },
    process: { ...process, durationMs: Date.now() - startedAt },
    layout: inspectInstalledLayout(installDir),
  }
}

async function runUninstaller(context, installDir, env) {
  const uninstallerPath = path.join(installDir, "uninstall.exe")
  if (!fs.existsSync(uninstallerPath)) return { ok: false, reason: "uninstaller_missing" }
  const process = normalizeProcessResult(context.processAdapter.run(
    uninstallerPath,
    ["/S"],
    { env: { ...env }, timeoutMs: 10 * 60_000 },
  ))
  const deadline = Date.now() + 60_000
  const mainExe = path.join(installDir, "Codevalanche.exe")
  while (process.status === 0 && fs.existsSync(mainExe) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  const rehearsalEntryAfter = readUninstallEntry(context, context.artifact.uninstallGuid)
  return {
    ok: process.status === 0 && !fs.existsSync(mainExe) && rehearsalEntryAfter == null,
    process,
    mainExeRemoved: !fs.existsSync(mainExe),
    resourcesRemoved: !fs.existsSync(path.join(installDir, "resources")),
    rehearsalEntryRemoved: rehearsalEntryAfter == null,
  }
}

function inspectInstalledLayout(installDir) {
  const mainExePresent = fs.existsSync(path.join(installDir, "Codevalanche.exe"))
  const uninstallerPresent = fs.existsSync(path.join(installDir, "uninstall.exe"))
  const serverPresent = fs.existsSync(
    path.join(installDir, "resources", "app", ".next", "standalone", "server.js"),
  )
  return {
    ok: mainExePresent && uninstallerPresent && serverPresent,
    mainExePresent,
    uninstallerPresent,
    serverPresent,
  }
}

function writeUserDataSentinel(scenarioRoot, label) {
  const sentinel = path.join(
    scenarioRoot,
    "profile",
    "AppData",
    "Roaming",
    "creator-desktop",
    `${label}-sentinel.json`,
  )
  fs.mkdirSync(path.dirname(sentinel), { recursive: true })
  fs.writeFileSync(sentinel, `${JSON.stringify({ label, preserved: true })}\n`, "utf8")
  return sentinel
}

function readUninstallEntry(context, guid) {
  return typeof context.processAdapter.readUninstallEntry === "function"
    ? context.processAdapter.readUninstallEntry(guid)
    : null
}

function normalizeProcessResult(value) {
  return {
    status: Number.isInteger(value?.status) ? value.status : null,
    signal: value?.signal || null,
    error: value?.error ? String(value.error.message || value.error).slice(0, 500) : null,
    stdout: String(value?.stdout || "").slice(0, 2_000),
    stderr: String(value?.stderr || "").slice(0, 2_000),
  }
}

function hashFile(filePath) {
  return fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()
    ? sha256(fs.readFileSync(filePath))
    : null
}

function buildPayloadTreeManifest(root) {
  const entries = []
  const visit = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name, "en"))) {
      if (/^\.matrix-lock-.*\.(ready|release)$/u.test(entry.name)) continue
      const absolute = path.join(directory, entry.name)
      const relative = path.relative(root, absolute).split(path.sep).join("/")
      if (entry.isDirectory()) {
        entries.push({ path: relative, type: "directory" })
        visit(absolute)
      } else if (entry.isFile()) {
        const bytes = fs.readFileSync(absolute)
        entries.push({ path: relative, type: "file", sizeBytes: bytes.length, sha256: sha256(bytes) })
      } else {
        entries.push({ path: relative, type: "unsupported" })
      }
    }
  }
  if (fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) visit(root)
  return {
    entries,
    payloadTreeSha256: sha256(Buffer.from(canonicalJson(entries), "utf8")),
  }
}

function artifactEvidence(artifact) {
  return {
    fileName: artifact.fileName,
    sizeBytes: artifact.sizeBytes,
    sha512: artifact.sha512,
    sourcePath: artifact.sourcePath,
    sourceSha512: artifact.sourceSha512,
    stagedPath: artifact.stagedPath,
    stagedSha512: artifact.stagedSha512,
    installIdentity: artifact.installIdentity,
    uninstallGuid: artifact.uninstallGuid,
  }
}

function snapshotRegistryEntry(value) {
  return value == null ? null : JSON.parse(canonicalJson(value))
}

function pathsEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false
  return path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase()
}

export async function runCodevalancheWindowsInstallerMatrix(input = {}) {
  const plan = buildCodevalancheWindowsInstallerMatrixPlan(input)
  const processAdapter = input.processAdapter || createCodevalancheWindowsInstallerProcessAdapter()
  const executeScenario = typeof input.executeScenario === "function"
    ? input.executeScenario
    : (context) => executeCodevalancheWindowsInstallerScenario({ ...context, processAdapter })
  const productionGuid = plan.protectedControls.productionUninstallGuid
  const productionUninstallEntryBefore = typeof processAdapter.readUninstallEntry === "function"
    ? snapshotRegistryEntry(processAdapter.readUninstallEntry(productionGuid))
    : null
  const receiptsRoot = path.join(plan.evidenceRoot, "receipts")
  fs.mkdirSync(receiptsRoot, { recursive: true })
  const planSha256 = sha256(Buffer.from(canonicalJson(plan), "utf8"))
  const planPath = path.join(plan.evidenceRoot, planFileName)
  writeJson(planPath, plan)
  const scenarioReceipts = []
  const productionUninstallEntryChecks = []

  for (const scenario of plan.scenarios) {
    const startedAt = new Date().toISOString()
    let result
    try {
      result = await executeScenario({ scenario, artifact: plan.artifact, plan })
    } catch (error) {
      result = { ok: false, reason: "executor_threw", error: sanitizeError(error) }
    }
    const productionUninstallEntryAfterScenario = typeof processAdapter.readUninstallEntry === "function"
      ? snapshotRegistryEntry(processAdapter.readUninstallEntry(productionGuid))
      : null
    const productionUninstallEntryUnchanged = canonicalJson(productionUninstallEntryAfterScenario)
      === canonicalJson(productionUninstallEntryBefore)
    const productionControl = {
      id: scenario.id,
      entry: productionUninstallEntryAfterScenario,
      unchanged: productionUninstallEntryUnchanged,
    }
    productionUninstallEntryChecks.push(productionControl)
    result = {
      ...(result && typeof result === "object" ? result : { reason: "executor_result_invalid" }),
      ok: result?.ok === true && productionUninstallEntryUnchanged,
      productionUninstallControl: productionControl,
    }
    const status = result?.ok === true ? "PASS" : "FAIL"
    const receipt = {
      format: "codevalanche-windows-installer-matrix-scenario/v1",
      id: scenario.id,
      status,
      planSha256,
      startedAt,
      finishedAt: new Date().toISOString(),
      scenarioRoot: scenario.root,
      artifact: artifactEvidence(plan.artifact),
      result,
    }
    const receiptPath = `receipts/${scenario.id}.json`
    const absoluteReceiptPath = path.join(plan.evidenceRoot, ...receiptPath.split("/"))
    writeJson(absoluteReceiptPath, receipt)
    scenarioReceipts.push({
      id: scenario.id,
      status,
      receiptPath,
      receiptSha256: sha256(fs.readFileSync(absoluteReceiptPath)),
    })
  }

  const productionUninstallEntryAfter = typeof processAdapter.readUninstallEntry === "function"
    ? snapshotRegistryEntry(processAdapter.readUninstallEntry(productionGuid))
    : null
  const controls = {
    productionUninstallEntryBefore,
    productionUninstallEntryChecks,
    productionUninstallEntryAfter,
    productionUninstallEntryUnchanged:
      productionUninstallEntryChecks.every((check) => check.unchanged)
      && canonicalJson(productionUninstallEntryAfter) === canonicalJson(productionUninstallEntryBefore),
  }
  const evidence = {
    format: "codevalanche-windows-installer-matrix-evidence/v1",
    generatedAt: new Date().toISOString(),
    executionClass: plan.executionClass,
    ok: scenarioReceipts.every((receipt) => receipt.status === "PASS")
      && controls.productionUninstallEntryUnchanged,
    planSha256,
    planPath: planFileName,
    artifact: artifactEvidence(plan.artifact),
    controls,
    scenarioReceipts,
  }
  const evidencePath = path.join(plan.evidenceRoot, evidenceFileName)
  writeJson(evidencePath, evidence)
  const summaryDigestPath = path.join(plan.evidenceRoot, evidenceDigestFileName)
  writeJson(summaryDigestPath, {
    format: "codevalanche-windows-installer-matrix-evidence-digest/v1",
    evidenceFile: evidenceFileName,
    evidenceSha256: sha256(fs.readFileSync(evidencePath)),
  })
  return { plan, evidence, evidencePath, summaryDigestPath }
}

export function verifyCodevalancheWindowsInstallerMatrixEvidence(input = {}) {
  const errors = []
  let evidence
  const evidencePath = path.resolve(String(input.evidencePath || ""))
  try {
    evidence = readJsonObject(evidencePath, "evidence")
  } catch {
    return { ok: false, errors: ["evidence_invalid"] }
  }
  if (evidence.format !== "codevalanche-windows-installer-matrix-evidence/v1") {
    errors.push("evidence_format_invalid")
  }
  const evidenceRoot = path.dirname(evidencePath)
  const digestPath = path.join(evidenceRoot, evidenceDigestFileName)
  try {
    const digest = readJsonObject(digestPath, "evidence_digest")
    if (digest.format !== "codevalanche-windows-installer-matrix-evidence-digest/v1"
      || digest.evidenceFile !== evidenceFileName) {
      errors.push("evidence_digest_invalid")
    } else if (digest.evidenceSha256 !== sha256(fs.readFileSync(evidencePath))) {
      errors.push("evidence_sha256_mismatch")
    }
  } catch {
    errors.push("evidence_digest_invalid")
  }

  let plan = null
  if (evidence.planPath !== planFileName) {
    errors.push("evidence_plan_path_invalid")
  } else {
    try {
      plan = readJsonObject(path.join(evidenceRoot, planFileName), "plan")
      const actualPlanSha256 = sha256(Buffer.from(canonicalJson(plan), "utf8"))
      if (evidence.planSha256 !== actualPlanSha256) errors.push("evidence_plan_sha256_mismatch")
      if (canonicalJson(evidence.artifact) !== canonicalJson(artifactEvidence(plan.artifact))) {
        errors.push("evidence_artifact_mismatch")
      }
      const artifactCheck = verifyArtifactBinding(plan.artifact)
      if (!artifactCheck.ok) errors.push(`evidence_${artifactCheck.reason}`)
    } catch {
      errors.push("evidence_plan_invalid")
    }
  }

  const controls = evidence.controls && typeof evidence.controls === "object" ? evidence.controls : {}
  const controlChecks = Array.isArray(controls.productionUninstallEntryChecks)
    ? controls.productionUninstallEntryChecks
    : []
  const expectedIds = CODEVALANCHE_WINDOWS_INSTALLER_MATRIX_SCENARIOS.map((scenario) => scenario.id)
  const controlsUnchanged = controlChecks.length === expectedIds.length
    && controlChecks.every((check, index) => check?.id === expectedIds[index]
      && check?.unchanged === (canonicalJson(check?.entry)
        === canonicalJson(controls.productionUninstallEntryBefore)))
    && canonicalJson(controls.productionUninstallEntryAfter)
      === canonicalJson(controls.productionUninstallEntryBefore)
  if (controls.productionUninstallEntryUnchanged !== controlsUnchanged) {
    errors.push("production_uninstall_control_mismatch")
  }
  const receipts = Array.isArray(evidence.scenarioReceipts) ? evidence.scenarioReceipts : []
  if (JSON.stringify(receipts.map((receipt) => receipt?.id)) !== JSON.stringify(expectedIds)) {
    errors.push("scenario_set_mismatch")
  } else {
    for (const summary of receipts) {
      if (!isSafeReceiptPath(summary.receiptPath)) {
        errors.push(`scenario_receipt_path_invalid:${summary.id}`)
        continue
      }
      const receiptPath = path.join(evidenceRoot, ...summary.receiptPath.split("/"))
      if (!fs.statSync(receiptPath, { throwIfNoEntry: false })?.isFile()) {
        errors.push(`scenario_receipt_missing:${summary.id}`)
        continue
      }
      const receiptBytes = fs.readFileSync(receiptPath)
      if (sha256(receiptBytes) !== summary.receiptSha256) {
        errors.push(`scenario_receipt_sha256_mismatch:${summary.id}`)
        continue
      }
      let receipt
      try {
        receipt = JSON.parse(receiptBytes.toString("utf8"))
      } catch {
        errors.push(`scenario_receipt_invalid:${summary.id}`)
        continue
      }
      if (receipt.status !== summary.status) {
        errors.push(`scenario_summary_status_mismatch:${summary.id}`)
      }
      if (receipt.format !== "codevalanche-windows-installer-matrix-scenario/v1") {
        errors.push(`scenario_receipt_format_invalid:${summary.id}`)
      }
      if (receipt.id !== summary.id) errors.push(`scenario_receipt_id_mismatch:${summary.id}`)
      if (receipt.planSha256 !== evidence.planSha256) {
        errors.push(`scenario_receipt_plan_mismatch:${summary.id}`)
      }
      if (canonicalJson(receipt.artifact) !== canonicalJson(evidence.artifact)) {
        errors.push(`scenario_receipt_artifact_mismatch:${summary.id}`)
      }
      const resultStatus = receipt.result?.ok === true ? "PASS" : "FAIL"
      if (receipt.status !== resultStatus) {
        errors.push(`scenario_receipt_status_result_mismatch:${summary.id}`)
      }
    }
  }
  const expectedOk = receipts.length === expectedIds.length
    && receipts.every((receipt) => receipt?.status === "PASS")
    && controlsUnchanged
  if (evidence.ok !== expectedOk) errors.push("evidence_ok_mismatch")
  return { ok: errors.length === 0, errors }
}

export function canonicalCodevalancheWindowsInstallerMatrixJson(value) {
  return canonicalJson(value)
}

export function parseCodevalancheWindowsInstallerMatrixArgs(argv) {
  const values = {}
  let allowInstall = false
  let help = false
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === "--allow-install") {
      allowInstall = true
      continue
    }
    if (token === "--help" || token === "-h") {
      help = true
      continue
    }
    const key = {
      "--installer": "installerPath",
      "--build-receipt": "buildReceiptPath",
      "--root": "root",
    }[token]
    if (!key) throw new Error(`codevalanche_windows_installer_matrix_invalid_argument:${token}`)
    const value = argv[index + 1]
    if (!value || value.startsWith("--")) {
      throw new Error(`codevalanche_windows_installer_matrix_missing_value:${token}`)
    }
    values[key] = value
    index += 1
  }
  return {
    installerPath: values.installerPath,
    buildReceiptPath: values.buildReceiptPath,
    root: values.root,
    allowInstall,
    help,
  }
}

function readPayloadPathBudget() {
  const source = fs.readFileSync(payloadPathBudgetPath, "utf8")
  const deepest = source.match(/!define CODEVALANCHE_DESKTOP_PAYLOAD_DEEPEST_RELATIVE_LENGTH\s+(\d+)/u)
  const maximum = source.match(/!define CODEVALANCHE_DESKTOP_PAYLOAD_MAX_INSTALL_ROOT_LENGTH\s+(\d+)/u)
  if (!deepest || !maximum) {
    throw new Error("codevalanche_windows_installer_matrix_payload_path_budget_invalid")
  }
  return Object.freeze({
    sourcePath: payloadPathBudgetPath,
    deepestRelativeLength: Number(deepest[1]),
    maxInstallRootLength: Number(maximum[1]),
  })
}

function buildScenarioPlans(root, maxInstallRootLength) {
  const scenarios = CODEVALANCHE_WINDOWS_INSTALLER_MATRIX_SCENARIOS.map((scenario, index) => {
    const scenarioRoot = path.join(root, `s${index + 1}`)
    let installDir = path.join(scenarioRoot, scenario.id === "custom_path" ? "c p" : "i")
    if (scenario.id === "long_path_refusal") {
      const componentLength = maxInstallRootLength + 1 - scenarioRoot.length - 1
      if (componentLength < 1 || componentLength > 255) {
        throw new Error("codevalanche_windows_installer_matrix_root_exceeds_payload_path_budget")
      }
      installDir = path.join(scenarioRoot, "x".repeat(componentLength))
    } else if (installDir.length > maxInstallRootLength) {
      throw new Error("codevalanche_windows_installer_matrix_root_exceeds_payload_path_budget")
    }
    return Object.freeze({ ...scenario, root: scenarioRoot, installDir })
  })
  return Object.freeze(scenarios)
}

function resolvePhysicalPath(value, label, options = {}) {
  const absolute = requireAbsolutePath(value, label)
  let ancestor = absolute
  const suffix = []
  while (!fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor)
    if (parent === ancestor) break
    suffix.unshift(path.basename(ancestor))
    ancestor = parent
  }
  const physicalAncestor = fs.realpathSync.native(ancestor)
  if (options.rejectReparse && !pathsEqual(ancestor, physicalAncestor)) {
    throw new Error(`codevalanche_windows_installer_matrix_${label}_reparse_point_refused`)
  }
  return path.resolve(physicalAncestor, ...suffix)
}

function stageVerifiedArtifact(input) {
  const sourceLstat = fs.lstatSync(input.sourcePath)
  if (!sourceLstat.isFile() || sourceLstat.isSymbolicLink()) {
    throw new Error("codevalanche_windows_installer_matrix_installer_reparse_point_refused")
  }
  const sourceRealPath = fs.realpathSync.native(input.sourcePath)
  fs.mkdirSync(path.dirname(input.stagedPath), { recursive: true })
  const sourceFd = fs.openSync(input.sourcePath, fs.constants.O_RDONLY)
  let stagedFd
  try {
    const before = fs.fstatSync(sourceFd)
    stagedFd = fs.openSync(input.stagedPath,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600)
    const hash = crypto.createHash("sha512")
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    let total = 0
    while (true) {
      const read = fs.readSync(sourceFd, buffer, 0, buffer.length, null)
      if (read === 0) break
      hash.update(buffer.subarray(0, read))
      let written = 0
      while (written < read) {
        written += fs.writeSync(stagedFd, buffer, written, read - written)
      }
      total += read
    }
    fs.fsyncSync(stagedFd)
    const after = fs.fstatSync(sourceFd)
    const copiedSha512 = hash.digest("base64")
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size
      || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
      throw new Error("codevalanche_windows_installer_matrix_installer_changed_during_staging")
    }
    if (total !== input.expectedSizeBytes || copiedSha512 !== input.expectedSha512) {
      throw new Error("codevalanche_windows_installer_matrix_installer_changed_during_staging")
    }
  } catch (error) {
    if (stagedFd != null) fs.closeSync(stagedFd)
    stagedFd = null
    fs.rmSync(input.stagedPath, { force: true })
    throw error
  } finally {
    if (stagedFd != null) fs.closeSync(stagedFd)
    fs.closeSync(sourceFd)
  }
  const stagedCheck = verifyFileIdentity(input.stagedPath, input.expectedSizeBytes, input.expectedSha512, "staged")
  if (!stagedCheck.ok) throw new Error(`codevalanche_windows_installer_matrix_${stagedCheck.reason}`)
  const sourceCheck = verifyFileIdentity(input.sourcePath, input.expectedSizeBytes, input.expectedSha512, "source")
  if (!sourceCheck.ok || !pathsEqual(fs.realpathSync.native(input.sourcePath), sourceRealPath)) {
    throw new Error(`codevalanche_windows_installer_matrix_${sourceCheck.reason || "artifact_source_identity_mismatch"}`)
  }
  return { sourceRealPath, sha512: input.expectedSha512 }
}

function verifyFileIdentity(filePath, expectedSizeBytes, expectedSha512, label) {
  let stat
  try {
    const lstat = fs.lstatSync(filePath)
    if (lstat.isSymbolicLink() || !lstat.isFile()) return { ok: false, reason: `artifact_${label}_identity_mismatch` }
    stat = lstat
  } catch {
    return { ok: false, reason: `artifact_${label}_missing` }
  }
  if (stat.size !== expectedSizeBytes) return { ok: false, reason: `artifact_${label}_size_mismatch` }
  const sha512 = crypto.createHash("sha512").update(fs.readFileSync(filePath)).digest("base64")
  if (sha512 !== expectedSha512) return { ok: false, reason: `artifact_${label}_sha512_mismatch` }
  return { ok: true }
}

function verifyArtifactBinding(artifact) {
  if (!artifact || typeof artifact !== "object") return { ok: false, reason: "artifact_binding_invalid" }
  const source = verifyFileIdentity(
    artifact.sourcePath,
    artifact.sizeBytes,
    artifact.sourceSha512,
    "source",
  )
  if (!source.ok) return source
  try {
    if (!pathsEqual(fs.realpathSync.native(artifact.sourcePath), artifact.sourceRealPath)) {
      return { ok: false, reason: "artifact_source_identity_mismatch" }
    }
  } catch {
    return { ok: false, reason: "artifact_source_identity_mismatch" }
  }
  return verifyFileIdentity(
    artifact.stagedPath,
    artifact.sizeBytes,
    artifact.stagedSha512,
    "staged",
  )
}

function requireFile(value, label) {
  const resolved = path.resolve(requireText(value, label))
  if (!fs.statSync(resolved, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`codevalanche_windows_installer_matrix_${label}_missing`)
  }
  return resolved
}

function requireAbsolutePath(value, label) {
  const text = requireText(value, label)
  if (!path.isAbsolute(text)) {
    throw new Error(`codevalanche_windows_installer_matrix_${label}_not_absolute`)
  }
  return path.resolve(text)
}

function optionalAbsolutePath(value) {
  if (value == null || value === "") return null
  return requireAbsolutePath(value, "protected_path")
}

function requireText(value, label) {
  const text = typeof value === "string" ? value.trim() : ""
  if (!text) throw new Error(`codevalanche_windows_installer_matrix_${label}_missing`)
  return text
}

function readJsonObject(filePath, label) {
  try {
    const value = JSON.parse(fs.readFileSync(filePath, "utf8"))
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid")
    return value
  } catch {
    throw new Error(`codevalanche_windows_installer_matrix_${label}_invalid`)
  }
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8")
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) =>
      `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`
  }
  return JSON.stringify(value)
}

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex")
}

function sanitizeError(error) {
  return String(error instanceof Error ? error.message : error).slice(0, 500)
}

function isSafeReceiptPath(value) {
  return typeof value === "string"
    && /^receipts\/[a-z_]+\.json$/u.test(value)
    && !path.isAbsolute(value)
    && !value.split("/").includes("..")
}

function pathsOverlap(left, right) {
  return isWithin(path.relative(left, right)) || isWithin(path.relative(right, left))
}

function isWithin(relative) {
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
}

function isStrictlyWithin(parent, candidate) {
  const relative = path.relative(parent, candidate)
  return relative !== "" && isWithin(relative)
}

async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return predicate()
}

const isMain = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href

if (isMain) {
  void runCli().catch((error) => {
    console.error(`[installer-matrix] ${sanitizeError(error)}`)
    process.exitCode = 1
  })
}

async function runCli() {
  const args = parseCodevalancheWindowsInstallerMatrixArgs(process.argv.slice(2))
  if (args.help) {
    console.log(
      "Usage: node scripts/codevalanche-windows-installer-matrix.mjs "
      + "--installer <rehearsal.exe> --build-receipt <receipt.json> "
      + "--root <scratch-dir> --allow-install",
    )
    return
  }
  if (process.platform !== "win32") {
    throw new Error("codevalanche_windows_installer_matrix_windows_required")
  }
  const localAppData = process.env.LOCALAPPDATA || process.env.LocalAppData
  const appData = process.env.APPDATA || process.env.AppData
  if (!localAppData || !appData) {
    throw new Error("codevalanche_windows_installer_matrix_windows_profile_roots_missing")
  }
  const result = await runCodevalancheWindowsInstallerMatrix({
    ...args,
    realInstallRoot: path.join(localAppData, "Programs", "Codevalanche"),
    realUserDataRoot: path.join(appData, "creator-desktop"),
  })
  console.log(`[installer-matrix] evidence ${result.evidencePath}`)
  console.log(`[installer-matrix] scenarios ${result.evidence.scenarioReceipts.length}; ok=${result.evidence.ok}`)
  if (!result.evidence.ok) process.exitCode = 1
}
