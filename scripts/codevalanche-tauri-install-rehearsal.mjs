// INSTALL rehearsal for a Tauri NSIS artifact, on a throwaway path.
//
// Distinct from scripts/codevalanche-tauri-update-rehearsal.mjs, which drives the
// FEED path (stage -> gate -> install -> rollback). This one answers a narrower
// question: does the installer this build produced actually install, launch,
// resolve the right user-data root, and uninstall cleanly — without touching
// anything the shipped product owns.
//
// ---------------------------------------------------------------------------
// WHY THE ARTIFACT MUST CARRY A REHEARSAL IDENTITY
// ---------------------------------------------------------------------------
// The production NSIS template writes the real product's uninstall entry
// (DisplayName, InstallLocation, UninstallString) into
// `HKCU\...\Uninstall\ea2317f8-…`, because that is what makes a Tauri installer
// an UPGRADE of the existing Electron product rather than a second product.
// Installing a rehearsal build with that identity would repoint the owner's real
// Apps-&-Features entry at a scratch directory — a destructive side effect of a
// test. So this script REFUSES to install an artifact whose build receipt does
// not say `installIdentity: "rehearsal"`. That refusal is the whole safety
// model; everything else here is observation.
//
// Three more hard refusals, each closing a way to damage the machine:
//   * the install directory must be empty or absent, must be absolute, and must
//     NOT be inside the real install root;
//   * the app is launched with APPDATA redirected into the scratch tree, so the
//     user-data resolver's join is exercised without a byte reaching the real
//     %APPDATA%\creator-desktop;
//   * only the process this script spawned is ever killed, by PID.
//
// Usage:
//   node scripts/codevalanche-tauri-install-rehearsal.mjs \
//     --installer dist-tauri/<rehearsal artifact>.exe \
//     --build-receipt dist-tauri/codevalanche-desktop-tauri-build-receipt.json \
//     --root <scratch dir> --evidence <dir> --allow-install

import crypto from "node:crypto"
import { spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { readInstalledIdentity, verifyInstalledIdentity } from "./codevalanche-desktop-install-identity.mjs"
import { CODEVALANCHE_DESKTOP_WINDOWS_REHEARSAL_IDENTITY } from "./generate-codevalanche-desktop-tauri-nsis-template.mjs"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const PRODUCTION_UNINSTALL_GUID = "ea2317f8-f722-5812-9850-4dffeedd924d"
const REAL_INSTALL_ROOT = () => {
  if (process.platform === "win32") {
    const installed = readInstalledIdentity(PRODUCTION_UNINSTALL_GUID)
    if (installed) {
      const location = String(installed.installLocation || "").trim().replace(/^"(.*)"$/u, "$1")
      if (!path.win32.isAbsolute(location)) throw new Error("production_install_location_unresolved")
      return location
    }
  }
  const localAppData = process.env.LOCALAPPDATA || process.env.LocalAppData
  return localAppData ? path.join(localAppData, "Programs", "Codevalanche") : null
}
const REAL_USER_DATA = () => {
  const appData = process.env.APPDATA || process.env.AppData
  return appData ? path.join(appData, "creator-desktop") : null
}

export function powershellJson(script, env) {
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { encoding: "utf8", windowsHide: true, timeout: 120_000, ...(env ? { env } : {}) },
  )
  if (result.status !== 0) return { ok: false, error: String(result.stderr || "").slice(0, 500) }
  const text = String(result.stdout || "").trim()
  if (!text) return { ok: true, value: null }
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false, error: `unparseable:${text.slice(0, 200)}` }
  }
}

function readUninstallEntry(guid) {
  try { return { ok: true, value: readInstalledIdentity(guid) } }
  catch (error) { return { ok: false, error: error.message } }
}

/**
 * Directories the LIVE product rewrites continuously. Excluded from the
 * containment fingerprint because including them makes the instrument useless,
 * not because changes there would be acceptable.
 *
 * MEASURED 2026-08-30: with nothing of this agent's running, two fingerprints of
 * %APPDATA%\creator-desktop taken 8 seconds apart already differed —
 * `logs/main.log` grew by ~261 KB. A whole-tree equality check over a live
 * profile therefore cannot distinguish "the rehearsal wrote here" from "the
 * product is running"; the first run of this script duly reported
 * `realUserDataUnchanged: false` and meant nothing by it. The fingerprint now
 * covers the state an installer could plausibly damage and skips the churn, and
 * the control measurement is recorded beside the result so the reader can see
 * why the exclusions exist.
 */
const VOLATILE_PROFILE_SEGMENTS = new Set([
  "logs", "cache", "code cache", "gpucache", "dawngraphitecache", "dawnwebgpucache",
  "chromium-cache", "network", "session storage", "shared dictionary", "service worker",
  "blob_storage", "indexeddb", "local storage", "webstorage", "partitions",
  "dips", "dips-wal", "sharedstorage", "sharedstorage-wal", "devtoolsactiveport",
  "lockfile", "agent-events", "agent-events-v2", "dev-agent-events",
])

/** A bounded, READ-ONLY fingerprint. Never writes, never opens file contents. */
export function fingerprintTree(root, { maxEntries = 200_000, excludeVolatile = false } = {}) {
  if (!root || !existsSync(root)) return { present: false, entries: 0, digest: null }
  const names = []
  const stack = [root]
  let scanned = 0
  while (stack.length > 0 && scanned < maxEntries) {
    const current = stack.pop()
    let stat
    try {
      stat = statSync(current)
    } catch {
      continue
    }
    const relative = path.relative(root, current).replace(/\\/gu, "/")
    if (
      excludeVolatile
      && relative
      && relative.split("/").some((segment) => VOLATILE_PROFILE_SEGMENTS.has(segment.toLowerCase()))
    ) continue
    scanned += 1
    if (relative) names.push(`${relative}:${stat.isDirectory() ? "d" : stat.size}`)
    if (stat.isDirectory()) {
      let children = []
      try {
        children = readdirSync(current)
      } catch {
        continue
      }
      for (const child of children) stack.push(path.join(current, child))
    }
  }
  names.sort()
  return {
    present: true,
    entries: names.length,
    truncated: scanned >= maxEntries,
    excludedVolatile: excludeVolatile,
    digest: crypto.createHash("sha256").update(names.join("\n")).digest("hex"),
  }
}

/**
 * Measures how much the live profile drifts on its own over a short window.
 * Recorded next to the containment verdict so "unchanged" is a claim with a
 * control behind it rather than an assumption that the profile is quiet.
 */
function measureProfileDrift(root, seconds = 6) {
  if (!root || !existsSync(root)) return { measured: false }
  const before = fingerprintTree(root, { excludeVolatile: true })
  spawnSync("powershell.exe", ["-NoProfile", "-Command", `Start-Sleep -Seconds ${seconds}`], {
    windowsHide: true,
  })
  const after = fingerprintTree(root, { excludeVolatile: true })
  return {
    measured: true,
    windowSeconds: seconds,
    stableSubsetDrifts: before.digest !== after.digest,
    entries: after.entries,
  }
}

export function runCodevalancheTauriInstallRehearsal(options = {}) {
  const steps = []
  const record = (phase, result) => {
    steps.push({ phase, ok: result?.ok === true, ...result })
    console.log(
      `[install-rehearsal] ${phase}: ${result?.ok === true ? "PASS" : "REFUSED/FAIL"}`
      + (result?.reason ? ` (${result.reason})` : ""),
    )
    return result
  }

  // -- preflight -------------------------------------------------------------
  const installerPath = options.installerPath ? path.resolve(options.installerPath) : null
  const root = options.root ? path.resolve(options.root) : null
  const installDir = root ? path.join(root, "install") : null
  const profileDir = root ? path.join(root, "profile") : null
  const realInstallRoot = REAL_INSTALL_ROOT()
  const realUserData = REAL_USER_DATA()

  const preflight = (() => {
    if (!installerPath || !existsSync(installerPath)) {
      return { ok: false, reason: "installer_missing", precondition: "--installer <path>" }
    }
    if (!root) return { ok: false, reason: "root_missing", precondition: "--root <scratch dir>" }
    if (!path.isAbsolute(installDir)) return { ok: false, reason: "install_dir_not_absolute" }

    let receipt = null
    if (options.buildReceiptPath && existsSync(options.buildReceiptPath)) {
      try {
        receipt = JSON.parse(readFileSync(options.buildReceiptPath, "utf8"))
      } catch {
        return { ok: false, reason: "build_receipt_unreadable" }
      }
    }
    if (!receipt) {
      return {
        ok: false,
        reason: "build_receipt_required",
        precondition:
          "--build-receipt <dist-tauri/codevalanche-desktop-tauri-build-receipt.json>; the receipt is "
          + "how this script knows the artifact carries a rehearsal install identity",
      }
    }
    // THE SAFETY GATE. A production-identity artifact writes the real product's
    // uninstall entry, so it is never installed by a rehearsal.
    if (receipt.installIdentity !== "rehearsal") {
      return {
        ok: false,
        reason: "artifact_carries_production_install_identity",
        installIdentity: receipt.installIdentity ?? null,
        detail:
          "this artifact writes HKCU\\...\\Uninstall\\" + PRODUCTION_UNINSTALL_GUID
          + " — installing it would repoint the real Apps & Features entry at a scratch directory. "
          + "Rebuild with --install-identity rehearsal.",
      }
    }
    if (receipt.releaseBindable !== false) {
      return { ok: false, reason: "artifact_claims_release_bindable" }
    }
    if (!receipt.version) return { ok: false, reason: "artifact_version_missing" }
    if (options.rehearsalGuid && options.rehearsalGuid !== CODEVALANCHE_DESKTOP_WINDOWS_REHEARSAL_IDENTITY.uninstallKeyGuid) {
      return { ok: false, reason: "rehearsal_identity_mismatch" }
    }
    if (realInstallRoot) {
      const relative = path.relative(realInstallRoot, installDir)
      if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) {
        return { ok: false, reason: "install_dir_inside_real_install_root", realInstallRoot }
      }
    }
    if (existsSync(installDir) && readdirSync(installDir).length > 0) {
      return { ok: false, reason: "install_dir_not_empty", installDir }
    }
    return {
      ok: true,
      installerPath,
      installerSizeBytes: statSync(installerPath).size,
      installerSha256: crypto.createHash("sha256").update(readFileSync(installerPath)).digest("hex"),
      installDir,
      profileDir,
      realInstallRoot,
      realUserData,
      installIdentity: receipt.installIdentity,
      version: receipt.version,
      payloadProfile: receipt.payloadProfile ?? null,
    }
  })()
  record("preflight", preflight)
  if (!preflight.ok) return finish(steps, options)

  // -- before: read-only snapshot of everything the product owns --------------
  const before = {
    ok: true,
    realUninstallEntry: readUninstallEntry(PRODUCTION_UNINSTALL_GUID),
    rehearsalUninstallEntry: options.rehearsalGuid ? readUninstallEntry(options.rehearsalGuid) : null,
    realInstallRoot: fingerprintTree(realInstallRoot),
    realUserData: fingerprintTree(realUserData, { excludeVolatile: true }),
    // The control: how much the stable subset moves on its own.
    profileDrift: measureProfileDrift(realUserData),
  }
  record("before", before)

  if (!options.allowInstall) {
    record("install", {
      ok: false,
      reason: "install_not_authorized",
      precondition: "--allow-install",
    })
    return finish(steps, options)
  }

  // -- the MAX_PATH guard must REFUSE, loudly, before writing payload ---------
  record("path-budget-guard", assertInstallPathBudgetRefuses(installerPath, root))

  // -- install ---------------------------------------------------------------
  mkdirSync(installDir, { recursive: true })
  mkdirSync(profileDir, { recursive: true })
  // `/D=` MUST be the last argument and must not be quoted — an NSIS rule, not a
  // style choice. `--force-run` is deliberately NOT passed: it would relaunch the
  // app under the REAL environment, and this rehearsal launches it itself with a
  // redirected APPDATA. The deviation from the frozen argv is recorded.
  const installArgs = ["/S", `/D=${installDir}`]
  const startedAt = Date.now()
  const installResult = spawnSync(installerPath, installArgs, {
    encoding: "utf8",
    windowsHide: true,
    timeout: options.installTimeoutMs || 15 * 60_000,
  })
  record("install", {
    ok: installResult.status === 0,
    invocation: installArgs,
    frozenArgvDeviation: "--force-run omitted on purpose; see the comment above the invocation",
    exitCode: installResult.status,
    signal: installResult.signal || null,
    durationMs: Date.now() - startedAt,
    error: installResult.error ? String(installResult.error.message) : null,
  })

  // -- what landed -----------------------------------------------------------
  const mainExe = path.join(installDir, "Codevalanche.exe")
  const uninstallExe = path.join(installDir, "uninstall.exe")
  const layout = {
    ok: existsSync(mainExe),
    mainExe,
    mainExePresent: existsSync(mainExe),
    uninstallerPresent: existsSync(uninstallExe),
    resourcesPresent: existsSync(path.join(installDir, "resources")),
    nodeRuntimePresent: existsSync(path.join(installDir, "resources", "runtime", "node", "node.exe")),
    standalonePresent: existsSync(
      path.join(installDir, "resources", "app", ".next", "standalone", "server.js"),
    ),
    nativeDirPresent: existsSync(path.join(installDir, "resources", "native")),
    installedTree: fingerprintTree(installDir),
  }
  record("installed-layout", layout)
  const verifyRehearsalIdentity = () => {
    const guid = CODEVALANCHE_DESKTOP_WINDOWS_REHEARSAL_IDENTITY.uninstallKeyGuid
    const observed = readUninstallEntry(guid)
    return observed.ok ? verifyInstalledIdentity(observed.value ? [observed.value] : [], {
      guid, installDir, version: preflight.version,
    }) : observed
  }
  const installedIdentity = record("installed-identity", verifyRehearsalIdentity())

  // -- containment: the product's own state must be untouched ----------------
  const afterInstall = {
    realUninstallEntry: readUninstallEntry(PRODUCTION_UNINSTALL_GUID),
    realInstallRoot: fingerprintTree(realInstallRoot),
    realUserData: fingerprintTree(realUserData, { excludeVolatile: true }),
  }
  const containment = {
    ok: true,
    realUninstallEntryUnchanged:
      JSON.stringify(before.realUninstallEntry) === JSON.stringify(afterInstall.realUninstallEntry),
    realInstallRootUnchanged: before.realInstallRoot.digest === afterInstall.realInstallRoot.digest,
    realUserDataUnchanged: before.realUserData.digest === afterInstall.realUserData.digest,
    realUninstallEntryBefore: before.realUninstallEntry.value ?? null,
    realUninstallEntryAfter: afterInstall.realUninstallEntry.value ?? null,
  }
  containment.ok = containment.realUninstallEntryUnchanged
    && containment.realInstallRootUnchanged
    && containment.realUserDataUnchanged
  record("containment-after-install", containment)

  // -- launch, with APPDATA redirected into the scratch tree ------------------
  const launch = layout.mainExePresent && installedIdentity.ok
    ? launchIsolated(mainExe, profileDir, options)
    : { ok: false, reason: layout.mainExePresent ? "installed_identity_unverified" : "main_executable_missing" }
  record("launch", launch)
  record("installed-identity-after-launch", verifyRehearsalIdentity())

  // -- uninstall -------------------------------------------------------------
  let uninstall = { ok: false, reason: "uninstaller_missing" }
  if (existsSync(uninstallExe)) {
    const uninstallResult = spawnSync(uninstallExe, ["/S"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: options.installTimeoutMs || 10 * 60_000,
    })
    // NSIS uninstallers copy themselves to %TEMP% and return immediately, so a
    // settle window is part of the observation, not a workaround for a race.
    const deadline = Date.now() + 60_000
    while (Date.now() < deadline && existsSync(mainExe)) {
      spawnSync("powershell.exe", ["-NoProfile", "-Command", "Start-Sleep -Milliseconds 500"], {
        windowsHide: true,
      })
    }
    uninstall = {
      ok: uninstallResult.status === 0 && !existsSync(mainExe),
      exitCode: uninstallResult.status,
      mainExeRemoved: !existsSync(mainExe),
      resourcesRemoved: !existsSync(path.join(installDir, "resources")),
      remainingEntries: existsSync(installDir) ? readdirSync(installDir).slice(0, 20) : [],
      remainingTree: fingerprintTree(installDir),
    }
  }
  record("uninstall", uninstall)

  const afterUninstall = {
    ok: true,
    realUninstallEntry: readUninstallEntry(PRODUCTION_UNINSTALL_GUID),
    realUserData: fingerprintTree(realUserData, { excludeVolatile: true }),
  }
  afterUninstall.realUninstallEntryUnchanged =
    JSON.stringify(before.realUninstallEntry) === JSON.stringify(afterUninstall.realUninstallEntry)
  afterUninstall.realUserDataUnchanged =
    before.realUserData.digest === afterUninstall.realUserData.digest
  afterUninstall.ok = afterUninstall.realUninstallEntryUnchanged && afterUninstall.realUserDataUnchanged
  record("containment-after-uninstall", afterUninstall)

  return finish(steps, options)
}

/**
 * Launches the installed shell with APPDATA pointed into the scratch tree.
 *
 * This is how the user-data resolver is exercised WITHOUT writing to the real
 * profile: the resolver joins APPDATA with the constant `creator-desktop`, so a
 * redirected APPDATA proves the join and the directory name while every byte
 * lands in the scratch directory. The real %APPDATA%\creator-desktop is never
 * opened for writing, and the containment step above proves it did not change.
 */
/**
 * The regression test for the silent-truncation bug.
 *
 * MEASURED 2026-08-30, before the guard existed: installing into a 262-character
 * root returned **exit 0** and wrote 5,510 of 5,939 standalone files. NSIS does
 * not warn or fail when a target path exceeds MAX_PATH — it skips the file — so
 * the app died later on a missing Next internal module and nothing in the
 * install pointed at the cause.
 *
 * This drives a deliberately over-long root and requires the installer to refuse
 * it: a non-zero exit AND no payload on disk. A trace breadcrumb is allowed
 * (that is how the refusal explains itself); anything else means the guard let
 * bytes through.
 */
function assertInstallPathBudgetRefuses(installerPath, scratchRoot) {
  const padded = path.join(scratchRoot, "path-budget-guard", "x".repeat(120))
  const target = padded.length >= 200 ? padded : path.join(padded, "y".repeat(200 - padded.length))
  try {
    rmSync(path.join(scratchRoot, "path-budget-guard"), { recursive: true, force: true })
  } catch { /* first run */ }
  mkdirSync(target, { recursive: true })
  const result = spawnSync(installerPath, ["/S", `/D=${target}`], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 10 * 60_000,
  })
  const written = existsSync(target) ? readdirSync(target) : []
  // The trace breadcrumb is the refusal explaining itself; payload is not.
  const payloadWritten = written.filter((name) => name !== ".codevalanche-install-trace.log")
  const tracePath = path.join(target, ".codevalanche-install-trace.log")
  const trace = existsSync(tracePath) ? readFileSync(tracePath, "utf8").trim() : ""
  return {
    ok: result.status !== 0 && payloadWritten.length === 0,
    rootLength: target.length,
    exitCode: result.status,
    payloadEntriesWritten: payloadWritten.length,
    entries: written.slice(0, 10),
    trace,
    expectation: "a root past the payload budget must exit non-zero and write no payload",
  }
}

const PLANTED_WORKSPACE_ID = "cws_11111111-2222-3333-4444-555555555555"
const PLANTED_WORKSPACE_TENANT = "local-dev"

/**
 * Writes one pre-rename workspace into the isolated profile.
 *
 * `gitManagement: "creator"` is the legacy value the round's migration recovers.
 * The workspace is planted BEFORE boot so the listing route has to go through
 * the migration path to see it — planting after boot would only prove the store
 * can read what it just wrote.
 */
function plantPreRenameWorkspace(userDataPath) {
  const root = path.join(userDataPath, ".creator-workspaces", PLANTED_WORKSPACE_TENANT, PLANTED_WORKSPACE_ID)
  const manifestDir = path.join(root, ".creator")
  mkdirSync(manifestDir, { recursive: true })
  const manifest = {
    id: PLANTED_WORKSPACE_ID,
    tenantId: PLANTED_WORKSPACE_TENANT,
    ownerId: "local-user",
    name: "Pre-rename project",
    slug: "pre-rename-project",
    templateId: "general_code_project",
    brief: null,
    fidelityMode: "close",
    intakeCreatedAt: null,
    createdAt: "2026-05-01T10:00:00.000Z",
    updatedAt: "2026-05-02T10:00:00.000Z",
    rootDir: root.replace(/\\/gu, "/"),
    gitInitialized: true,
    gitManagement: "creator",
    latestCommitSha: null,
    projectContextId: null,
  }
  writeFileSync(path.join(manifestDir, "workspace.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8")
  return { workspaceId: PLANTED_WORKSPACE_ID, tenantId: PLANTED_WORKSPACE_TENANT, root, manifest }
}

/**
 * Product-route probes through the PROXY, where Rust injects the launch token
 * and the signed session cookie. Direct sidecar requests are 403 by design, so
 * the proxy port is the only one that can answer these.
 */
function probeProductRoutes(proxyPort, plantedWorkspaceId) {
  const base = `http://127.0.0.1:${proxyPort}`
  const workspaces = httpProbe(`${base}/api/codevalanche/workspaces`)
  const inventory = httpProbe(`${base}/api/codevalanche-desktop/providers/inventory`)
  const listsPlanted = typeof workspaces.sample === "string"
    && workspaces.sample.includes(plantedWorkspaceId)
  return {
    proxyPort,
    workspaces: {
      status: workspaces.status,
      listsPlantedWorkspace: listsPlanted,
      sample: typeof workspaces.sample === "string" ? workspaces.sample.slice(0, 400) : null,
      error: workspaces.error ?? null,
      why: "the planted pre-rename workspace must appear; if it does not, the gitManagement"
        + " migration did not reach the packaged bundle",
    },
    providersInventory: {
      status: inventory.status,
      sample: typeof inventory.sample === "string" ? inventory.sample.slice(0, 240) : null,
      error: inventory.error ?? null,
      why: "500 here is the stub-host signature; 200 means the packaged-executable env cluster"
        + " (kernel-host path and friends) reached the sidecar",
    },
    ok: workspaces.status === 200 && listsPlanted && inventory.status === 200,
  }
}

function sleepSeconds(seconds) {
  spawnSync("powershell.exe", ["-NoProfile", "-Command", `Start-Sleep -Seconds ${seconds}`], {
    windowsHide: true,
  })
}

/** Whole process tree rooted at `rootPid`, via ParentProcessId, bounded. */
export function readProcessTree(rootPid) {
  const script = `$all = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath;`
    + `$want = New-Object System.Collections.Generic.HashSet[int]; [void]$want.Add(${rootPid});`
    + `for($i=0;$i -lt 6;$i++){ foreach($p in $all){ if($want.Contains([int]$p.ParentProcessId)){ [void]$want.Add([int]$p.ProcessId) } } };`
    + `$all | Where-Object { $want.Contains([int]$_.ProcessId) } | `
    + `Select-Object ProcessId,ParentProcessId,Name,ExecutablePath | ConvertTo-Json -Compress -Depth 3`
  const result = powershellJson(script)
  if (!result.ok || !result.value) return []
  return Array.isArray(result.value) ? result.value : [result.value]
}

/** TCP ports in LISTEN owned by any of `pids`. */
function readListeningPorts(pids) {
  if (pids.length === 0) return []
  const list = pids.join(",")
  const script = `Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | `
    + `Where-Object { @(${list}) -contains $_.OwningProcess } | `
    + `Select-Object LocalAddress,LocalPort,OwningProcess | ConvertTo-Json -Compress -Depth 3`
  const result = powershellJson(script)
  if (!result.ok || !result.value) return []
  const rows = Array.isArray(result.value) ? result.value : [result.value]
  return rows.filter((row) => String(row.LocalAddress).startsWith("127."))
}

/** One HTTP GET, reported as status + a short body sample. Never throws. */
function httpProbe(url) {
  const script = `try { $r = Invoke-WebRequest -Uri '${url}' -UseBasicParsing -TimeoutSec 15 -MaximumRedirection 0 -ErrorAction Stop; `
    + `@{ status = [int]$r.StatusCode; length = $r.RawContentLength; sample = ($r.Content.Substring(0,[Math]::Min(160,$r.Content.Length))) } | ConvertTo-Json -Compress } `
    + `catch { $s = if ($_.Exception.Response) { [int]$_.Exception.Response.StatusCode } else { 0 }; `
    + `@{ status = $s; error = $_.Exception.Message.Substring(0,[Math]::Min(160,$_.Exception.Message.Length)) } | ConvertTo-Json -Compress }`
  const result = powershellJson(script)
  return { url, ...(result.ok && result.value ? result.value : { status: 0, error: result.error || "probe_failed" }) }
}

/**
 * Launches the installed shell with APPDATA redirected into the scratch tree,
 * then OBSERVES it: process tree, listening ports, HTTP endpoints, the resolved
 * user-data directory, and whatever refused.
 *
 * THE USER-DATA OVERRIDE IS DELIBERATELY NOT SET. `CODEVALANCHE_DESKTOP_TAURI_USER_DATA_DIR`
 * would pin the profile directly and prove nothing about the resolver. Redirecting
 * APPDATA alone makes the shell's own resolver do the join, so observing
 * `<scratch>\AppData\Roaming\creator-desktop` appear is evidence that the default
 * path really is `%APPDATA%\creator-desktop` — the finding this whole lane turns
 * on — while every byte still lands in the scratch tree and the real profile is
 * never opened for writing.
 */
function launchIsolated(mainExe, profileDir, options) {
  const appData = path.join(profileDir, "AppData", "Roaming")
  mkdirSync(appData, { recursive: true })
  const expectedUserData = path.join(appData, "creator-desktop")
  const stdoutPath = path.join(profileDir, "launch-stdout.log")
  const stderrPath = path.join(profileDir, "launch-stderr.log")
  const env = { ...process.env, APPDATA: appData }
  delete env.CODEVALANCHE_DESKTOP_TAURI_USER_DATA_DIR
  // MEASURED 2026-08-30: the shell's `resolve_app_root()` walks UP from the
  // executable's directory looking for `.next/standalone/server.js`, but the
  // packaging map lands the app payload DOWN at `resources/app/` — so a packaged
  // launch dies with `boot_failed:app_root_not_found`. The shell exposes
  // CODEVALANCHE_DESKTOP_TAURI_APP_ROOT as an explicit seam, so the rehearsal
  // uses it to observe everything downstream of that one mismatch while the
  // mismatch itself is reported to the shell's owner rather than worked around
  // in the payload. The value is asserted below, so a build whose layout changes
  // fails here instead of silently testing a path that no longer exists.
  // THE ENV SEAMS ARE OFF BY DEFAULT, and that is the evidence.
  //
  // Both `resolve_app_root()` and `resolve_node_executable()` originally knew
  // only the dev layout, so a packaged launch died at `app_root_not_found` and
  // then `node_version_mismatch`, and this rehearsal drove them through
  // CODEVALANCHE_DESKTOP_TAURI_APP_ROOT / _NODE to observe everything downstream.
  // Those resolvers now probe the packaged layout themselves, so a booting app
  // WITHOUT the seams is the proof that the fix works end to end. `--use-seams`
  // is kept only to re-isolate a future regression.
  const packagedAppRoot = path.join(path.dirname(mainExe), "resources", "app")
  const appRootPresent = existsSync(path.join(packagedAppRoot, ".next", "standalone", "server.js"))
  if (appRootPresent && options.useSeams) env.CODEVALANCHE_DESKTOP_TAURI_APP_ROOT = packagedAppRoot
  // Same class of gap, same treatment: `resolve_node_executable()` checks its env
  // seam and then PATH, and never looks at the packaged runtime — so a packaged
  // launch resolves whatever Node is on PATH (v24.18.0 on this host) and dies
  // with `boot_failed:node_version_mismatch` against the required v24.18.1. Using
  // the seam here proves the packaged binary is the correct one; the missing
  // packaged candidate is reported to the shell's owner.
  // Plant a PRE-RENAME workspace before the app boots, so the round's
  // gitManagement legacy migration has something real to recover. The fixture is
  // the shape Agent B's probe uses — `gitManagement: "creator"` is the
  // pre-rename value; a build without the migration lists nothing for it, which
  // is exactly how 9 of the owner's 37 workspaces stayed invisible.
  const plantedWorkspace = plantPreRenameWorkspace(expectedUserData)

  const packagedNode = path.join(path.dirname(mainExe), "resources", "runtime", "node", "node.exe")
  const packagedNodePresent = existsSync(packagedNode)
  if (packagedNodePresent && options.useSeams) env.CODEVALANCHE_DESKTOP_TAURI_NODE = packagedNode

  // Detached: the shell has to keep running while it is observed. Output is
  // redirected to files by the shell that starts it, so nothing is lost when
  // this process later kills the tree.
  const launcher = `$si = Start-Process -FilePath '${mainExe.replace(/'/gu, "''")}' `
    + `-WorkingDirectory '${path.dirname(mainExe).replace(/'/gu, "''")}' `
    + `-RedirectStandardOutput '${stdoutPath.replace(/'/gu, "''")}' `
    + `-RedirectStandardError '${stderrPath.replace(/'/gu, "''")}' -PassThru; `
    + `@{ pid = $si.Id } | ConvertTo-Json -Compress`
  const started = powershellJson(launcher, env)
  if (!started.ok || !started.value?.pid) {
    return { ok: false, reason: "launch_failed", detail: started.error || "no pid" }
  }
  const appPid = Number(started.value.pid)

  // Boot budget: the sidecar has to start Node, load the standalone server and
  // answer readiness. Polled rather than slept-through so a fast boot is not
  // charged the full wait.
  const bootBudgetSeconds = options.launchBootSeconds || 75
  let tree = []
  let ports = []
  let sidecarHealth = null
  const deadline = Date.now() + bootBudgetSeconds * 1000
  while (Date.now() < deadline) {
    sleepSeconds(3)
    tree = readProcessTree(appPid)
    ports = readListeningPorts(tree.map((entry) => Number(entry.ProcessId)))
    if (ports.length > 0) {
      for (const port of ports) {
        const probe = httpProbe(`http://127.0.0.1:${port.LocalPort}/api/health`)
        if (probe.status > 0) {
          sidecarHealth = { ...probe, owningProcess: port.OwningProcess, port: port.LocalPort }
          break
        }
      }
    }
    if (sidecarHealth && sidecarHealth.status === 200) break
    if (!tree.some((entry) => Number(entry.ProcessId) === appPid)) break
  }

  // Every loopback listener the tree owns gets a /studio probe; the one that
  // answers is the proxy, and which one that is gets recorded rather than assumed.
  const studioProbes = ports.map((port) => ({
    port: port.LocalPort,
    owningProcess: port.OwningProcess,
    ...httpProbe(`http://127.0.0.1:${port.LocalPort}/studio`),
  }))

  // The proxy is the port that answered /studio with 200; the sidecar answers 403
  // there by design. Product routes are probed through the proxy for the same
  // reason - it is the only side that carries the launch token.
  const proxyProbe = studioProbes.find((entry) => entry.status === 200)
  const productRoutes = proxyProbe
    ? probeProductRoutes(proxyProbe.port, plantedWorkspace.workspaceId)
    : { ok: false, reason: "no proxy port answered /studio with 200" }

  const stdout = existsSync(stdoutPath) ? readFileSync(stdoutPath, "utf8") : ""
  const stderr = existsSync(stderrPath) ? readFileSync(stderrPath, "utf8") : ""
  const combined = `${stdout}\n${stderr}`
  const refusals = combined
    .split(/\r?\n/u)
    .filter((line) => /refus|unavailable|unsupported|not implemented|failed|error|missing|denied/iu.test(line))
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 60)

  // Teardown, PID-verified. Only the tree this function started is touched, and
  // it is killed by PID — never by image name.
  // RE-ENUMERATE BEFORE KILLING, and retry.
  //
  // MEASURED 2026-08-30: killing the tree snapshot taken before the HTTP probes
  // left 5 processes alive — the app spawns further WebView2 children while the
  // probes run, and those were never in the snapshot. A teardown that reports
  // "stillAlive" for processes it never tried to kill is both a false alarm and
  // a real leak risk, so the kill now works from a FRESH enumeration each pass.
  const teardownPasses = []
  let teardownAlive = []
  for (let pass = 0; pass < 3; pass += 1) {
    const current = readProcessTree(appPid)
      .map((entry) => Number(entry.ProcessId))
      .filter((value) => Number.isSafeInteger(value))
    if (current.length === 0) {
      teardownAlive = []
      teardownPasses.push({ pass: pass + 1, targeted: 0, remaining: 0 })
      break
    }
    const killScript = `foreach ($p in @(${current.join(",")})) { `
      + "Stop-Process -Id $p -Force -ErrorAction SilentlyContinue }; Start-Sleep -Seconds 2; "
      + `$alive = @(); foreach ($p in @(${current.join(",")})) { `
      + "if (Get-Process -Id $p -ErrorAction SilentlyContinue) { $alive += $p } }; "
      + "@{ alive = $alive } | ConvertTo-Json -Compress"
    const result = powershellJson(killScript)
    teardownAlive = result.value?.alive
      ? (Array.isArray(result.value.alive) ? result.value.alive : [result.value.alive])
      : []
    teardownPasses.push({ pass: pass + 1, targeted: current.length, remaining: teardownAlive.length })
    if (teardownAlive.length === 0 && readProcessTree(appPid).length === 0) break
  }
  const teardown = {
    ok: teardownAlive.length === 0 && readProcessTree(appPid).length === 0,
    value: { stillAlive: teardownAlive, passes: teardownPasses },
  }

  const userDataPresent = existsSync(expectedUserData)
  // Boot-time secret injection: a FRESH profile has no saved provider keys, so
  // the boot must not claim to have loaded any, and must not mint a Chromium
  // `Local State` (the OSCrypt key store) as a side effect of merely starting.
  // Both are cheap string/stat checks on evidence already collected.
  const loadedSecretsClaim = combined
    .split(/\r?\n/u)
    .filter((line) => /loaded encrypted provider keys/iu.test(line))
    .map((line) => line.trim())
  const localStatePath = path.join(expectedUserData, "Local State")
  const secretInjection = {
    profileIsFresh: true,
    claimedLoadedSecrets: loadedSecretsClaim.length > 0,
    claimLines: loadedSecretsClaim.slice(0, 5),
    localStatePath,
    localStateCreated: existsSync(localStatePath),
    ok: loadedSecretsClaim.length === 0 && !existsSync(localStatePath),
    why: "a fresh isolated profile has no saved keys: the boot must inject nothing and must not"
      + " mint a Local State key store just by starting",
  }
  return {
    // Launching is an OBSERVATION. The verdict is: the process started, the
    // teardown left nothing alive, and the resolver landed inside the scratch
    // tree. Refusals from unimplemented command groups are DATA, not failures.
    ok: Boolean(
      appPid
      && tree.length > 0
      && teardown.ok
      && (teardown.value?.stillAlive?.length ?? 0) === 0
      && secretInjection.ok
      && productRoutes.ok,
    ),
    mainExe,
    appPid,
    packagedAppRoot,
    packagedAppRootPresent: appRootPresent,
    appRootSeamUsed: Boolean(appRootPresent && options.useSeams),
    packagedNode,
    packagedNodePresent,
    nodeSeamUsed: Boolean(packagedNodePresent && options.useSeams),
    appRootSeamReason:
      "the shell's resolve_app_root() searches UPWARD from the executable; the payload map places"
      + " the app at resources/app. Reported to the shell owner; not worked around in the payload.",
    processTree: tree.map((entry) => ({
      pid: entry.ProcessId,
      parent: entry.ParentProcessId,
      name: entry.Name,
      exe: entry.ExecutablePath,
    })),
    listeningPorts: ports.map((port) => ({ port: port.LocalPort, owningProcess: port.OwningProcess })),
    sidecarHealth,
    studioProbes,
    isolatedAppData: appData,
    expectedUserDataPath: expectedUserData,
    userDataResolvedIntoScratch: userDataPresent,
    // The claim the coordinator asked for, stated as a comparison rather than a
    // hope: the directory the shell actually created, under a redirected APPDATA.
    userDataMatchesRedirectedAppData: userDataPresent
      && path.resolve(expectedUserData) === path.resolve(path.join(appData, "creator-desktop")),
    userDataEntries: userDataPresent ? readdirSync(expectedUserData).slice(0, 40) : [],
    realProfileUntouchedByDesign:
      "CODEVALANCHE_DESKTOP_TAURI_USER_DATA_DIR intentionally unset; only APPDATA was redirected",
    plantedWorkspace: { id: plantedWorkspace.workspaceId, tenantId: plantedWorkspace.tenantId, root: plantedWorkspace.root },
    productRoutes,
    secretInjection,
    teardown: teardown.value ?? { error: teardown.error },
    refusals,
    stdoutTail: stdout.split(/\r?\n/u).slice(-60).join("\n"),
    stderrTail: stderr.split(/\r?\n/u).slice(-40).join("\n"),
  }
}

function finish(steps, options) {
  const report = {
    schema: "codevalanche.desktop.tauri-install-rehearsal@1",
    generatedAt: new Date().toISOString(),
    host: { platform: process.platform, node: process.version },
    ok: steps.every((step) => step.ok),
    steps,
  }
  if (options.evidenceDir) {
    mkdirSync(options.evidenceDir, { recursive: true })
    const receiptPath = path.join(
      options.evidenceDir,
      `tauri-install-rehearsal-${report.generatedAt.replace(/[:.]/gu, "-")}.json`,
    )
    writeFileSync(receiptPath, `${JSON.stringify(report, null, 2)}\n`, "utf8")
    console.log(`[install-rehearsal] receipt ${receiptPath}`)
  }
  return report
}

function parseArgs(argv) {
  const parsed = { flags: new Set() }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith("--")) throw new Error(`[install-rehearsal] invalid_argument:${token}`)
    const name = token.slice(2)
    const next = argv[index + 1]
    if (next === undefined || next.startsWith("--")) {
      parsed.flags.add(name)
      continue
    }
    parsed[name] = next
    index += 1
  }
  return parsed
}

// --rollback-scenarios: the update-rollback scenarios F1-F6, C1-C3 and S1 over
// two rehearsal artifacts (scripts/codevalanche-tauri-install-rollback-scenarios.mjs).
async function runRollbackScenariosCli(args) {
  const { runCodevalancheTauriInstallRollbackScenarios } = await import("./codevalanche-tauri-install-rollback-scenarios.mjs")
  const report = runCodevalancheTauriInstallRollbackScenarios({
    installerA: args["installer-a"],
    installerB: args["installer-b"],
    buildReceiptA: args["build-receipt-a"],
    buildReceiptB: args["build-receipt-b"],
    root: args.root,
    scenarios: args.scenarios,
    evidenceDir: args.evidence ? path.resolve(args.evidence) : undefined,
    allowInstall: args.flags.has("allow-install"),
    keepRoots: args.flags.has("keep-roots"),
    installTimeoutMs: args["install-timeout-ms"] ? Number(args["install-timeout-ms"]) : undefined,
    recoveryWaitMs: args["recovery-wait-ms"] ? Number(args["recovery-wait-ms"]) : undefined,
  })
  if (!report.ok) process.exitCode = 1
}

export { REAL_INSTALL_ROOT as realInstallRoot }

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    const args = parseArgs(process.argv.slice(2))
    if (args.flags.has("rollback-scenarios")) {
      runRollbackScenariosCli(args).catch((error) => {
        console.error(error instanceof Error ? error.message : String(error))
        process.exitCode = 1
      })
    } else {
      const report = runCodevalancheTauriInstallRehearsal({
        installerPath: args.installer,
        buildReceiptPath: args["build-receipt"],
        root: args.root,
        rehearsalGuid: args["rehearsal-guid"],
        evidenceDir: args.evidence
          ? path.resolve(args.evidence)
          : path.join(repoRoot, "scratchpad", "claude-fleet-20260830", "agent-c", "evidence"),
        allowInstall: args.flags.has("allow-install"),
        useSeams: args.flags.has("use-seams"),
        launchTimeoutMs: args["launch-timeout-ms"] ? Number(args["launch-timeout-ms"]) : undefined,
      })
      if (!report.ok) process.exitCode = 1
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}

export const CODEVALANCHE_TAURI_INSTALL_REHEARSAL_PRODUCTION_GUID = PRODUCTION_UNINSTALL_GUID
