// Direct Windows comparison harness for two complete Codevalanche Tauri layouts.
//
// It never installs either target and never touches registry state. Each target
// is launched by exact executable path against a fresh APPDATA/TEMP profile; the
// probe records semantic Studio readiness, repeated full-tree memory samples,
// recursive process snapshots, and identity-verified shutdown evidence.
//
// Usage:
//   node scripts/compare-codevalanche-desktop-performance.mjs \
//     --installed-exe "C:\\...\\Codevalanche.exe" \
//     --candidate-exe "C:\\...\\Codevalanche.exe" \
//     --root "C:\\...\\scratchpad\\perf-work" \
//     --evidence "C:\\...\\scratchpad\\perf-evidence" \
//     --runs 5 --idle-seconds 15 --memory-samples 10 \
//     --sample-interval-ms 1000 --allow-launch

import { spawnSync } from "node:child_process"
import {
  copyFileSync,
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
import {
  assessPerformanceHostQuiescence,
  buildAlternatingComparisonPlan,
  computeArtifactBundleManifest,
  computePairedPerformanceDeltas,
  computeTargetPerformanceSummary,
  launchAndMeasure,
  readMachineContext,
  validatePerformanceComparisonReceiptShape,
} from "./measure-codevalanche-desktop-performance.mjs"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const ROOT_MARKER_SCHEMA = "codevalanche.desktop.performance-comparison-root@1"

function parseArgs(argv) {
  const parsed = { flags: new Set() }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith("--")) throw new Error(`[perf-comparison] invalid_argument:${token}`)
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

function isWithin(parent, child) {
  const relative = path.relative(parent, child)
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

function requireEmptyOrMissing(directory, name) {
  if (!existsSync(directory)) return
  if (!statSync(directory).isDirectory()) throw new Error(`[perf-comparison] ${name}_not_directory`)
  if (readdirSync(directory).length > 0) throw new Error(`[perf-comparison] ${name}_not_empty`)
}

function readBuildInfo(exePath) {
  const buildInfoPath = path.join(
    path.dirname(exePath),
    "resources",
    "build-info",
    "creator-desktop-build-info.json",
  )
  if (!existsSync(buildInfoPath)) return { path: buildInfoPath, value: null, error: "missing" }
  try {
    return { path: buildInfoPath, value: JSON.parse(readFileSync(buildInfoPath, "utf8")), error: null }
  } catch {
    return { path: buildInfoPath, value: null, error: "unreadable" }
  }
}

function readWindowsExecutableMetadata(exePath) {
  const escaped = exePath.replace(/'/gu, "''")
  const result = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `$v=[Diagnostics.FileVersionInfo]::GetVersionInfo('${escaped}');`
        + "@{ fileVersion=$v.FileVersion; productVersion=$v.ProductVersion; productName=$v.ProductName; companyName=$v.CompanyName }"
        + " | ConvertTo-Json -Compress",
    ],
    { encoding: "utf8", windowsHide: true, timeout: 15_000 },
  )
  if (result.status !== 0) return { error: String(result.stderr || "metadata_failed").trim() }
  try {
    return JSON.parse(String(result.stdout || "").trim())
  } catch {
    return { error: "metadata_unparseable" }
  }
}

function readAmbientTargetProcesses(exePath) {
  const escaped = exePath.replace(/'/gu, "''")
  const result = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `$wanted=[IO.Path]::GetFullPath('${escaped}'); $rows=@(Get-Process -ErrorAction SilentlyContinue | `
        + "Where-Object { try { $_.Path -and ([IO.Path]::GetFullPath($_.Path) -eq $wanted) } catch { $false } } | "
        + "ForEach-Object { @{ pid=$_.Id; creationEpochMs=([DateTimeOffset]$_.StartTime).ToUnixTimeMilliseconds() } });"
        + "@{ rows=$rows } | ConvertTo-Json -Compress -Depth 3",
    ],
    { encoding: "utf8", windowsHide: true, timeout: 15_000 },
  )
  if (result.status !== 0) return { rows: [], error: String(result.stderr || "ambient_probe_failed").trim() }
  try {
    const parsed = JSON.parse(String(result.stdout || "").trim())
    return { rows: Array.isArray(parsed.rows) ? parsed.rows : [parsed.rows].filter(Boolean), error: null }
  } catch {
    return { rows: [], error: "ambient_probe_unparseable" }
  }
}

function summarizeArtifact(targetId, exePath, evidenceDir) {
  const manifest = computeArtifactBundleManifest(exePath)
  const exeEntry = manifest.files.find((file) => file.relativePath === path.basename(exePath))
  if (!exeEntry) throw new Error(`[perf-comparison] ${targetId}_exe_missing_from_manifest`)
  const manifestEvidencePath = path.join(evidenceDir, `artifact-${targetId}-manifest.json`)
  writeFileSync(manifestEvidencePath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8")
  const buildInfo = readBuildInfo(exePath)
  return {
    exe: {
      path: exePath,
      sha256: exeEntry.sha256,
      sizeBytes: exeEntry.sizeBytes,
      metadata: readWindowsExecutableMetadata(exePath),
    },
    bundle: {
      manifestSha256: manifest.manifestSha256,
      fileCount: manifest.fileCount,
      totalBytes: manifest.totalBytes,
      evidencePath: manifestEvidencePath,
    },
    buildInfo,
    ambientProcessesBefore: readAmbientTargetProcesses(exePath),
  }
}

function copyRunLogs(run, sessionEvidenceDir) {
  if (!run?.logFiles) return run
  const logDir = path.join(sessionEvidenceDir, "logs")
  mkdirSync(logDir, { recursive: true })
  const copied = {}
  for (const [stream, source] of Object.entries(run.logFiles)) {
    if (!source || !existsSync(source)) continue
    const destination = path.join(logDir, `${run.targetId}-${run.pairId}-${stream}.log`)
    copyFileSync(source, destination)
    copied[stream] = destination
  }
  const { logFiles: _discarded, ...withoutTemporaryPaths } = run
  return { ...withoutTemporaryPaths, logEvidence: copied }
}

function writeReceipt(receipt, sessionEvidenceDir) {
  const receiptPath = path.join(sessionEvidenceDir, "performance-comparison.json")
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8")
  return receiptPath
}

function parsePositiveInteger(value, fallback, name) {
  if (value === undefined) return fallback
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`[perf-comparison] ${name}_invalid`)
  return parsed
}

function parseNonNegativeNumber(value, fallback, name) {
  if (value === undefined) return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`[perf-comparison] ${name}_invalid`)
  return parsed
}

export async function runCodevalancheDesktopPerformanceComparison(options = {}) {
  if (process.platform !== "win32") throw new Error("[perf-comparison] windows_required")
  const installedExe = options.installedExe ? path.resolve(options.installedExe) : null
  const candidateExe = options.candidateExe ? path.resolve(options.candidateExe) : null
  const stamp = new Date().toISOString().replace(/[:.]/gu, "-")
  const root = path.resolve(options.root || path.join(repoRoot, "scratchpad", `performance-work-${stamp}`))
  const evidenceBase = path.resolve(options.evidenceDir || path.join(repoRoot, "scratchpad", "performance-evidence"))
  const sessionEvidenceDir = path.join(evidenceBase, `comparison-${stamp}`)
  const pairs = parsePositiveInteger(options.runs, 5, "runs")
  const idleSeconds = parseNonNegativeNumber(options.idleSeconds, 15, "idle_seconds")
  const memorySamples = parsePositiveInteger(options.memorySamples, 10, "memory_samples")
  const memorySampleIntervalMs = parsePositiveInteger(
    options.memorySampleIntervalMs,
    1000,
    "sample_interval_ms",
  )
  const bootBudgetSeconds = parsePositiveInteger(options.bootBudgetSeconds, 120, "boot_budget_seconds")
  const maxAmbientCpuPercent = parseNonNegativeNumber(
    options.maxAmbientCpuPercent,
    25,
    "max_ambient_cpu_percent",
  )

  if (!options.allowLaunch) throw new Error("[perf-comparison] launch_not_authorized:pass --allow-launch")
  for (const [targetId, exePath] of [["installed", installedExe], ["candidate", candidateExe]]) {
    if (!exePath || !path.isAbsolute(exePath) || !existsSync(exePath) || !statSync(exePath).isFile()) {
      throw new Error(`[perf-comparison] ${targetId}_exe_missing`)
    }
    if (!existsSync(path.join(path.dirname(exePath), "resources"))) {
      throw new Error(`[perf-comparison] ${targetId}_resources_missing`)
    }
    if (isWithin(root, exePath) || isWithin(exePath, root)) {
      throw new Error(`[perf-comparison] ${targetId}_overlaps_root`)
    }
  }
  if (installedExe.toLowerCase() === candidateExe.toLowerCase()) {
    throw new Error("[perf-comparison] targets_are_same_path")
  }
  if (isWithin(root, sessionEvidenceDir) || isWithin(sessionEvidenceDir, root)) {
    throw new Error("[perf-comparison] root_evidence_overlap")
  }
  requireEmptyOrMissing(root, "root")
  if (existsSync(sessionEvidenceDir)) throw new Error("[perf-comparison] evidence_session_exists")
  const machineProbe = readMachineContext()
  const machine = machineProbe.ok
    ? machineProbe.value
    : { cpuName: "unavailable", totalRamBytes: 0, error: machineProbe.error }
  const quiescence = assessPerformanceHostQuiescence(machine, maxAmbientCpuPercent)
  if (!options.allowBusyHost && !quiescence.ok) {
    throw new Error(`[perf-comparison] host_not_quiescent:${quiescence.reasons.join(",")}`)
  }

  mkdirSync(root, { recursive: true })
  const markerPath = path.join(root, ".codevalanche-performance-comparison-root.json")
  const marker = { schema: ROOT_MARKER_SCHEMA, createdAt: new Date().toISOString(), root }
  writeFileSync(markerPath, `${JSON.stringify(marker)}\n`, { encoding: "utf8", flag: "wx" })
  mkdirSync(sessionEvidenceDir, { recursive: true })

  let rootRemoved = false
  let receipt
  try {
    const artifacts = {
      installed: summarizeArtifact("installed", installedExe, sessionEvidenceDir),
      candidate: summarizeArtifact("candidate", candidateExe, sessionEvidenceDir),
    }
    if (artifacts.installed.bundle.manifestSha256 === artifacts.candidate.bundle.manifestSha256) {
      throw new Error("[perf-comparison] targets_are_byte_identical")
    }
    const targets = { installed: installedExe, candidate: candidateExe }
    const runs = []
    const plan = buildAlternatingComparisonPlan(pairs)
    for (const item of plan) {
      const profileDir = path.join(root, "profiles", item.pairId, item.targetId)
      mkdirSync(profileDir, { recursive: true })
      console.log(`[perf-comparison] ${item.pairId} ${item.orderIndex + 1}/2 ${item.targetId}`)
      const run = await launchAndMeasure(
        targets[item.targetId],
        profileDir,
        `${item.targetId}-${item.pairId}`,
        {
          mode: "cold",
          freshProfile: true,
          isolateTemp: true,
          targetId: item.targetId,
          pairId: item.pairId,
          orderIndex: item.orderIndex,
          idleSeconds,
          memorySamples,
          memorySampleIntervalMs,
          bootBudgetSeconds,
        },
      )
      runs.push(copyRunLogs(run, sessionEvidenceDir))
      await new Promise((resolve) => setTimeout(resolve, 2000))
    }
    receipt = {
      schema: "codevalanche.desktop.tauri-performance-comparison@1",
      generatedAt: new Date().toISOString(),
      host: { platform: process.platform, arch: process.arch, node: process.version },
      machine,
      environment: { quiescence, overrideBusyHost: options.allowBusyHost === true },
      artifacts,
      protocol: {
        runsPerTarget: pairs,
        coldMeansFreshProfile: true,
        coldOsPageCache: false,
        alternatingOrder: true,
        appDataRedirected: true,
        tempRedirected: true,
        localAppDataRedirected: false,
        idleSecondsBeforeSampling: idleSeconds,
        memorySamples,
        memorySampleIntervalMs,
        bootBudgetSeconds,
      },
      runs,
      summary: {
        targets: computeTargetPerformanceSummary(runs),
        paired: computePairedPerformanceDeltas(runs),
      },
      claimPolicy: {
        interpretation: "descriptive_only",
        reason: "One local session cannot establish a durable performance gain; repeat across quiescent sessions.",
      },
      limits: [
        "Cold means a never-reused APPDATA and TEMP profile. It does not mean a cold Windows filesystem cache or reboot-cold launch.",
        "studioMs is the first successful /studio route response; studioReadyMs is the app-emitted studio.did-finish-load event and is the semantic readiness metric.",
        "LOCALAPPDATA stays unchanged so Windows WebView2 runtime discovery follows the real product path. The Tauri shell pins WebView data under the redirected APPDATA profile.",
        "Artifact manifests hash the executable and every file under resources. Summary deltas are signed candidate-minus-installed observations only.",
        "Existing processes using either exact executable path are recorded but never stopped. Their machine load can add noise even though they are excluded from the measured descendant trees.",
      ],
    }
    try {
      validatePerformanceComparisonReceiptShape(receipt)
      receipt.shapeValid = true
    } catch (error) {
      receipt.shapeValid = false
      receipt.shapeError = error instanceof Error ? error.message : String(error)
    }
    receipt.ok = receipt.shapeValid && runs.every((run) => run.ok === true)
  } finally {
    if (existsSync(markerPath)) {
      try {
        const currentMarker = JSON.parse(readFileSync(markerPath, "utf8"))
        if (currentMarker.schema === ROOT_MARKER_SCHEMA && path.resolve(currentMarker.root) === root) {
          rmSync(root, { recursive: true, force: true })
          rootRemoved = !existsSync(root)
        }
      } catch { /* receipt records the retained root below */ }
    }
  }

  receipt.teardown = { root, rootRemoved }
  const receiptPath = writeReceipt(receipt, sessionEvidenceDir)
  console.log(`[perf-comparison] receipt ${receiptPath}`)
  return { receipt, receiptPath }
}

function usage() {
  return [
    "Usage:",
    "  node scripts/compare-codevalanche-desktop-performance.mjs \\",
    "    --installed-exe <Codevalanche.exe> --candidate-exe <Codevalanche.exe> \\",
    "    --root <empty scratch directory> --evidence <evidence base directory> \\",
    "    [--runs 5] [--idle-seconds 15] [--memory-samples 10] [--sample-interval-ms 1000] \\",
    "    [--boot-budget-seconds 120] [--max-ambient-cpu-percent 25] --allow-launch",
    "",
    "  --allow-busy-host is a diagnostic override; receipts remain descriptive-only.",
  ].join("\n")
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    const args = parseArgs(process.argv.slice(2))
    if (args.flags.has("help")) {
      console.log(usage())
    } else {
      const { receipt } = await runCodevalancheDesktopPerformanceComparison({
        installedExe: args["installed-exe"],
        candidateExe: args["candidate-exe"],
        root: args.root,
        evidenceDir: args.evidence,
        runs: args.runs,
        idleSeconds: args["idle-seconds"],
        memorySamples: args["memory-samples"],
        memorySampleIntervalMs: args["sample-interval-ms"],
        bootBudgetSeconds: args["boot-budget-seconds"],
        maxAmbientCpuPercent: args["max-ambient-cpu-percent"],
        allowLaunch: args.flags.has("allow-launch"),
        allowBusyHost: args.flags.has("allow-busy-host"),
      })
      if (!receipt.ok) process.exitCode = 1
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
