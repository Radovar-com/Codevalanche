// PERFORMANCE measurement harness for an INSTALLED Codevalanche Desktop Tauri
// artifact, on a throwaway path.
//
// The external audit asks for numbers on the installed app — cold/warm startup,
// first paint, time-to-usable-Studio, idle RAM, idle CPU — and this script is
// the repeatable instrument that produces them: it installs a given installer
// into an isolated root, launches the installed executable by exact path with
// APPDATA redirected into the scratch tree (the rehearsal machinery's proven
// containment pattern), measures each launch against the sidecar and Studio
// endpoints, samples the idle resource footprint of the full process tree, and
// tears everything down PID-verified.
//
// SAFETY MODEL, inherited from scripts/codevalanche-tauri-install-rehearsal.mjs:
//   * REFUSES any artifact whose build receipt does not say
//     `installIdentity: "rehearsal"` — a production-identity installer writes
//     the real product's HKCU uninstall entry and would repoint the owner's
//     Apps-&-Features entry at a scratch directory;
//   * the install root must be empty/absent, absolute, and outside both real
//     install roots (`Programs\Codevalanche` and `Programs\Creator Desktop`);
//   * the app launches with APPDATA redirected into the scratch tree; the env
//     seams stay unset so the packaged resolvers carry the boot;
//   * only PIDs this script spawned and tracked are ever killed — never by
//     image name;
//   * `/NS` is passed to the installer so no shortcut is created or migrated;
//   * registry keys the install writes beyond the artifact's own rehearsal
//     uninstall GUID (the MANUFACTURER product key, the HKCU Run value) are
//     snapshotted before and restored/removed after — the NSIS uninstaller
//     leaves `Software\<Manufacturer>\<Product>` behind by design, and the
//     production installer's RestorePreviousInstallLocation reads that key
//     FIRST, so leaving it pointed at a deleted scratch directory would aim
//     the owner's next real install at a dead path (measured 2026-08-30: this
//     exact residue existed and was defused).
//
// WHAT "COLD" AND "WARM" MEAN HERE, stated rather than implied:
//   cold — first launch against a FRESH profile directory (first-run code
//          paths: profile creation, WebView2 profile init, key minting). The
//          OS page cache is NOT cold: the installer wrote the payload moments
//          earlier. Disk-cold startup (reboot-cold) is outside what this
//          harness can produce.
//   warm — second launch of the same binary against the SAME profile, after a
//          clean shutdown of the first.
//
// Usage:
//   node scripts/measure-codevalanche-desktop-performance.mjs \
//     --installer <rehearsal-identity installer.exe> \
//     --build-receipt <codevalanche-desktop-tauri-build-receipt.json> \
//     --root <scratch dir> --evidence <dir> --runs 3 --allow-install

import crypto from "node:crypto"
import { get as httpGet } from "node:http"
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

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const PRODUCTION_UNINSTALL_GUID = "ea2317f8-f722-5812-9850-4dffeedd924d"
const REHEARSAL_UNINSTALL_GUID = "c0de0000-0000-4000-8000-rehearsal0c0"
const MANUFACTURER_KEY = "HKCU:\\Software\\Codevalanche Desktop"
const RUN_VALUE_NAME = "Codevalanche Desktop"

// ---------------------------------------------------------------------------
// Summary math — exported for tests/shared/codevalanche-desktop-performance-summary.test.mjs
// ---------------------------------------------------------------------------

/** Order statistics over the finite numbers in `values`; nulls are dropped. */
export function computeQuantileStats(values) {
  const numbers = (values || []).filter((value) => Number.isFinite(value)).sort((a, b) => a - b)
  if (numbers.length === 0) return { count: 0, min: null, max: null, median: null, mean: null }
  const middle = Math.floor(numbers.length / 2)
  const median = numbers.length % 2 === 1
    ? numbers[middle]
    : (numbers[middle - 1] + numbers[middle]) / 2
  const mean = numbers.reduce((sum, value) => sum + value, 0) / numbers.length
  return {
    count: numbers.length,
    min: numbers[0],
    max: numbers[numbers.length - 1],
    median,
    mean: Math.round(mean * 100) / 100,
  }
}

export const PERFORMANCE_SUMMARY_METRICS = Object.freeze([
  "healthMs",
  "studioMs",
  "studioReadyMs",
  "windowVisibleUpperBoundMs",
  "firstWebviewMs",
  "idleRamWorkingSetSumBytes",
  "idleRamPrivateSumBytes",
  "idleRamWorkingSetP95Bytes",
  "idleRamPrivateP95Bytes",
  "idleCpuSumPercentOfOneCore",
  "gracefulShutdownMs",
  "treeDrainMs",
])

/** Medians + min/max per metric, grouped by run mode. Raw runs stay in the receipt. */
export function computePerformanceSummary(runs) {
  const summary = {}
  for (const mode of ["cold", "warm"]) {
    const selected = (runs || []).filter((run) => run && run.mode === mode)
    summary[mode] = { runs: selected.length }
    for (const metric of PERFORMANCE_SUMMARY_METRICS) {
      summary[mode][metric] = computeQuantileStats(selected.map((run) => run.metrics?.[metric]))
    }
  }
  return summary
}

/** Keep measurements from different executable targets in separate summaries. */
export function computeTargetPerformanceSummary(runs, targetIds = ["installed", "candidate"]) {
  return Object.fromEntries(
    targetIds.map((targetId) => [
      targetId,
      computePerformanceSummary((runs || []).filter((run) => run?.targetId === targetId)),
    ]),
  )
}

/**
 * Signed paired observations only. Negative means the candidate measured lower;
 * the harness deliberately does not turn a small sample into a winner claim.
 */
export function computePairedPerformanceDeltas(runs, metrics = PERFORMANCE_SUMMARY_METRICS) {
  const result = {}
  for (const mode of ["cold", "warm"]) {
    const pairs = new Map()
    for (const run of runs || []) {
      if (run?.mode !== mode || typeof run?.pairId !== "string") continue
      if (run.targetId !== "installed" && run.targetId !== "candidate") continue
      const pair = pairs.get(run.pairId) || {}
      pair[run.targetId] = run
      pairs.set(run.pairId, pair)
    }
    const complete = [...pairs.entries()].filter(([, pair]) => (
      pair.installed?.ok === true && pair.candidate?.ok === true
    ))
    const metricSummary = {}
    for (const metric of metrics) {
      const deltas = complete
        .map(([, pair]) => {
          const installed = pair.installed.metrics?.[metric]
          const candidate = pair.candidate.metrics?.[metric]
          return Number.isFinite(installed) && Number.isFinite(candidate)
            ? candidate - installed
            : null
        })
        .filter(Number.isFinite)
      metricSummary[metric] = {
        candidateMinusInstalled: deltas,
        stats: computeQuantileStats(deltas),
      }
    }
    result[mode] = {
      attemptedPairs: pairs.size,
      completePairs: complete.length,
      incompletePairIds: [...pairs.entries()]
        .filter(([, pair]) => pair.installed?.ok !== true || pair.candidate?.ok !== true)
        .map(([pairId]) => pairId)
        .sort(),
      metrics: metricSummary,
      interpretation: "descriptive_only",
    }
  }
  return result
}

function computeDistributionStats(values) {
  const numbers = (values || []).filter(Number.isFinite).sort((left, right) => left - right)
  const base = computeQuantileStats(numbers)
  return {
    ...base,
    p95: numbers.length > 0 ? numbers[Math.ceil(numbers.length * 0.95) - 1] : null,
  }
}

/** Recompute idle memory distributions directly from the raw sample stream. */
export function computeIdleSampleSummary(samples) {
  const rows = Array.isArray(samples) ? samples : []
  return {
    sampleCount: rows.length,
    workingSetBytes: computeDistributionStats(rows.map((sample) => sample?.workingSetSumBytes)),
    privateBytes: computeDistributionStats(rows.map((sample) => sample?.privateSumBytes)),
  }
}

/** `/studio` HTTP 200 is route readiness; this event is renderer readiness. */
export function resolveStudioReadyMetric(events) {
  const event = (events || []).find((entry) => (
    entry?.event === "studio.did-finish-load" && Number.isFinite(entry?.elapsedMs)
  ))
  return {
    source: event ? "app_boot_event" : "missing",
    event: "studio.did-finish-load",
    valueMs: event?.elapsedMs ?? null,
  }
}

/** Content-address the runnable shell together with its complete resources tree. */
export function computeArtifactBundleManifest(exePath) {
  const absoluteExe = path.resolve(exePath)
  if (!existsSync(absoluteExe) || !statSync(absoluteExe).isFile()) {
    throw new Error(`[perf-artifact] executable_missing:${absoluteExe}`)
  }
  const root = path.dirname(absoluteExe)
  const resources = path.join(root, "resources")
  if (!existsSync(resources) || !statSync(resources).isDirectory()) {
    throw new Error(`[perf-artifact] resources_missing:${resources}`)
  }
  const absoluteFiles = [absoluteExe]
  const pending = [resources]
  while (pending.length > 0) {
    const directory = pending.pop()
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name)
      if (entry.isDirectory()) pending.push(absolute)
      else if (entry.isFile()) absoluteFiles.push(absolute)
      else throw new Error(`[perf-artifact] unsupported_entry:${absolute}`)
    }
  }
  const files = absoluteFiles
    .map((absolute) => ({
      absolute,
      relativePath: path.relative(root, absolute).split(path.sep).join("/"),
    }))
    .sort((left, right) => left.relativePath.localeCompare(right.relativePath, "en"))
    .map(({ absolute, relativePath }) => {
      const bytes = readFileSync(absolute)
      return {
        relativePath,
        sizeBytes: bytes.length,
        sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
      }
    })
  const manifestHash = crypto.createHash("sha256")
  for (const file of files) manifestHash.update(`${JSON.stringify(file)}\n`, "utf8")
  return {
    manifestSha256: manifestHash.digest("hex"),
    fileCount: files.length,
    totalBytes: files.reduce((sum, file) => sum + file.sizeBytes, 0),
    files,
  }
}

export function buildAlternatingComparisonPlan(pairCount) {
  if (!Number.isSafeInteger(pairCount) || pairCount < 1) {
    throw new Error("[perf-comparison] pair_count_invalid")
  }
  const plan = []
  for (let index = 1; index <= pairCount; index += 1) {
    const order = index % 2 === 1 ? ["installed", "candidate"] : ["candidate", "installed"]
    order.forEach((targetId, orderIndex) => {
      plan.push({ pairId: `pair-${index}`, targetId, orderIndex })
    })
  }
  return plan
}

export function assessPerformanceHostQuiescence(machine, maxAmbientCpuPercent = 25) {
  const reasons = []
  if (!Number.isFinite(machine?.ambientCpuLoadPercent)) reasons.push("ambient_cpu_unavailable")
  else if (machine.ambientCpuLoadPercent > maxAmbientCpuPercent) {
    reasons.push(`ambient_cpu_above_${maxAmbientCpuPercent}_percent`)
  }
  if (!Number.isFinite(machine?.freeRamBytes) || !Number.isFinite(machine?.totalRamBytes)) {
    reasons.push("free_ram_unavailable")
  } else if (machine.totalRamBytes <= 0 || machine.freeRamBytes / machine.totalRamBytes < 0.1) {
    reasons.push("free_ram_below_10_percent")
  }
  return { ok: reasons.length === 0, maxAmbientCpuPercent, reasons }
}

/**
 * The receipt's own shape gate: every claim the summary makes must be backed by
 * raw per-run data actually present in the receipt. Throws on violation.
 */
export function validatePerformanceReceiptShape(receipt) {
  const problems = []
  const require = (condition, name) => { if (!condition) problems.push(name) }
  require(receipt && typeof receipt === "object", "receipt_is_object")
  require(receipt?.schema === "codevalanche.desktop.tauri-performance@1", "schema")
  require(typeof receipt?.generatedAt === "string", "generatedAt")
  require(receipt?.machine && typeof receipt.machine.cpuName === "string", "machine.cpuName")
  require(Number.isFinite(receipt?.machine?.totalRamBytes), "machine.totalRamBytes")
  require(receipt?.installer && typeof receipt.installer.sha512 === "string", "installer.sha512")
  require(Array.isArray(receipt?.runs) && receipt.runs.length > 0, "runs_present")
  for (const [index, run] of (receipt?.runs || []).entries()) {
    require(run.mode === "cold" || run.mode === "warm", `runs[${index}].mode`)
    require(Array.isArray(run.samples), `runs[${index}].samples_raw`)
    require(run.metrics && typeof run.metrics === "object", `runs[${index}].metrics`)
    require(run.idle && typeof run.idle === "object", `runs[${index}].idle`)
    // A run that never reached usable has idle: { measured: false } and owes no
    // process table; a measured idle section must carry its raw rows.
    if (run.idle?.measured === true) {
      require(Array.isArray(run.idle.processes), `runs[${index}].idle.processes`)
    }
  }
  require(receipt?.summary?.cold && receipt?.summary?.warm, "summary_modes")
  for (const mode of ["cold", "warm"]) {
    for (const metric of PERFORMANCE_SUMMARY_METRICS) {
      const stats = receipt?.summary?.[mode]?.[metric]
      require(stats && "median" in stats && "min" in stats && "max" in stats, `summary.${mode}.${metric}`)
      // The summary must be recomputable from the raw runs it ships with.
      const recomputed = computeQuantileStats(
        (receipt?.runs || [])
          .filter((run) => run.mode === mode)
          .map((run) => run.metrics?.[metric]),
      )
      if (stats && JSON.stringify(stats) !== JSON.stringify(recomputed)) {
        problems.push(`summary.${mode}.${metric}_not_recomputable_from_runs`)
      }
    }
  }
  require(Array.isArray(receipt?.limits) && receipt.limits.length > 0, "limits_present")
  require(receipt?.teardown && typeof receipt.teardown === "object", "teardown")
  if (problems.length > 0) {
    throw new Error(`[perf-receipt] shape_invalid: ${problems.join(", ")}`)
  }
  return true
}

/** Evidence gate for the direct installed-vs-candidate comparison receipt. */
export function validatePerformanceComparisonReceiptShape(receipt) {
  const problems = []
  const require = (condition, name) => { if (!condition) problems.push(name) }
  const sha256 = /^[0-9a-f]{64}$/iu
  require(receipt && typeof receipt === "object", "receipt_is_object")
  require(receipt?.schema === "codevalanche.desktop.tauri-performance-comparison@1", "schema")
  require(typeof receipt?.generatedAt === "string", "generatedAt")
  require(receipt?.machine && typeof receipt.machine.cpuName === "string", "machine.cpuName")
  require(Number.isFinite(receipt?.machine?.totalRamBytes), "machine.totalRamBytes")
  for (const targetId of ["installed", "candidate"]) {
    const artifact = receipt?.artifacts?.[targetId]
    require(typeof artifact?.exe?.path === "string", `artifacts.${targetId}.exe.path`)
    require(sha256.test(artifact?.exe?.sha256 || ""), `artifacts.${targetId}.exe.sha256`)
    require(Number.isFinite(artifact?.exe?.sizeBytes), `artifacts.${targetId}.exe.sizeBytes`)
    require(
      sha256.test(artifact?.bundle?.manifestSha256 || ""),
      `artifacts.${targetId}.bundle.manifestSha256`,
    )
    require(Number.isSafeInteger(artifact?.bundle?.fileCount), `artifacts.${targetId}.bundle.fileCount`)
    require(Number.isFinite(artifact?.bundle?.totalBytes), `artifacts.${targetId}.bundle.totalBytes`)
  }
  require(Number.isSafeInteger(receipt?.protocol?.runsPerTarget), "protocol.runsPerTarget")
  require(receipt?.protocol?.coldMeansFreshProfile === true, "protocol.coldMeansFreshProfile")
  require(receipt?.protocol?.alternatingOrder === true, "protocol.alternatingOrder")
  require(Array.isArray(receipt?.runs) && receipt.runs.length > 0, "runs_present")
  for (const [index, run] of (receipt?.runs || []).entries()) {
    const prefix = `runs[${index}]`
    require(run?.targetId === "installed" || run?.targetId === "candidate", `${prefix}.targetId`)
    require(typeof run?.pairId === "string" && run.pairId.length > 0, `${prefix}.pairId`)
    require(run?.orderIndex === 0 || run?.orderIndex === 1, `${prefix}.orderIndex`)
    require(run?.mode === "cold", `${prefix}.mode`)
    require(run?.profile?.fresh === true && run?.profile?.reused === false, `${prefix}.profile_fresh`)
    require(Array.isArray(run?.samples), `${prefix}.samples_raw`)
    if (run?.ok !== true) continue
    require(Number.isFinite(run?.metrics?.studioMs), `${prefix}.metrics.studioMs`)
    require(Number.isFinite(run?.metrics?.studioReadyMs), `${prefix}.metrics.studioReadyMs`)
    require(run?.studioReadiness?.source === "app_boot_event", `${prefix}.studioReadiness.source`)
    require(run?.studioReadiness?.event === "studio.did-finish-load", `${prefix}.studioReadiness.event`)
    require(
      run?.studioReadiness?.valueMs === run?.metrics?.studioReadyMs,
      `${prefix}.studioReadiness.valueMs`,
    )
    for (const phase of ["ready", "idle", "shutdown"]) {
      const tree = run?.processSnapshots?.[phase]
      require(Array.isArray(tree) && tree.length > 0, `${prefix}.processSnapshots.${phase}`)
      for (const [processIndex, process] of (tree || []).entries()) {
        const processPrefix = `${prefix}.processSnapshots.${phase}[${processIndex}]`
        require(Number.isSafeInteger(process?.pid), `${processPrefix}.pid`)
        require(Number.isFinite(process?.creationEpochMs), `${processPrefix}.creationEpochMs`)
        require(typeof process?.name === "string", `${processPrefix}.name`)
      }
    }
    require(run?.idle?.measured === true, `${prefix}.idle.measured`)
    require(Array.isArray(run?.idle?.samples) && run.idle.samples.length > 0, `${prefix}.idle.samples`)
    for (const [sampleIndex, sample] of (run?.idle?.samples || []).entries()) {
      const samplePrefix = `${prefix}.idle.samples[${sampleIndex}]`
      require(Number.isFinite(sample?.tMs), `${samplePrefix}.tMs`)
      require(Number.isFinite(sample?.workingSetSumBytes), `${samplePrefix}.workingSetSumBytes`)
      require(Number.isFinite(sample?.privateSumBytes), `${samplePrefix}.privateSumBytes`)
      require(Array.isArray(sample?.processes) && sample.processes.length > 0, `${samplePrefix}.processes`)
      for (const [processIndex, process] of (sample?.processes || []).entries()) {
        const processPrefix = `${samplePrefix}.processes[${processIndex}]`
        require(Number.isSafeInteger(process?.pid), `${processPrefix}.pid`)
        require(Number.isFinite(process?.creationEpochMs), `${processPrefix}.creationEpochMs`)
        require(Number.isFinite(process?.workingSetBytes), `${processPrefix}.workingSetBytes`)
        require(Number.isFinite(process?.privateBytes), `${processPrefix}.privateBytes`)
      }
    }
    const recomputedIdle = computeIdleSampleSummary(run?.idle?.samples)
    if (JSON.stringify(run?.idle?.summary) !== JSON.stringify(recomputedIdle)) {
      problems.push(`${prefix}.idle.summary_not_recomputable`)
    }
    const expectedIdleMetrics = {
      idleRamWorkingSetSumBytes: recomputedIdle.workingSetBytes.median,
      idleRamPrivateSumBytes: recomputedIdle.privateBytes.median,
      idleRamWorkingSetP95Bytes: recomputedIdle.workingSetBytes.p95,
      idleRamPrivateP95Bytes: recomputedIdle.privateBytes.p95,
    }
    for (const [metric, expected] of Object.entries(expectedIdleMetrics)) {
      if (run?.metrics?.[metric] !== expected) problems.push(`${prefix}.metrics.${metric}_not_recomputable`)
    }
    const firstIdleSample = run?.idle?.samples?.[0]
    const lastIdleSample = run?.idle?.samples?.at(-1)
    const cpuWindowMs = (lastIdleSample?.tMs ?? 0) - (firstIdleSample?.tMs ?? 0)
    const firstCpuByIdentity = new Map((firstIdleSample?.processes || []).map((process) => [
      `${process.pid}:${process.creationEpochMs}`,
      process,
    ]))
    const rawCpu = cpuWindowMs > 0
      ? Math.round((lastIdleSample?.processes || []).reduce((sum, process) => {
          const before = firstCpuByIdentity.get(`${process.pid}:${process.creationEpochMs}`)
          return before && Number.isFinite(before.cpuMs) && Number.isFinite(process.cpuMs)
            ? sum + ((process.cpuMs - before.cpuMs) / cpuWindowMs) * 100
            : sum
        }, 0) * 100) / 100
      : null
    if (run?.metrics?.idleCpuSumPercentOfOneCore !== rawCpu) {
      problems.push(`${prefix}.metrics.idleCpuSumPercentOfOneCore_not_recomputable`)
    }
    require(run?.shutdown?.graceful?.requested === true, `${prefix}.shutdown.graceful.requested`)
    require(typeof run?.shutdown?.graceful?.exited === "boolean", `${prefix}.shutdown.graceful.exited`)
    require(Number.isFinite(run?.shutdown?.graceful?.durationMs), `${prefix}.shutdown.graceful.durationMs`)
    require(typeof run?.shutdown?.forced?.required === "boolean", `${prefix}.shutdown.forced.required`)
    require(typeof run?.shutdown?.forced?.attempted === "boolean", `${prefix}.shutdown.forced.attempted`)
    require(
      run?.shutdown?.forced?.identitiesVerified === true,
      `${prefix}.shutdown.forced.identitiesVerified`,
    )
    require(Array.isArray(run?.shutdown?.forced?.killed), `${prefix}.shutdown.forced.killed`)
    if (run?.shutdown?.forced?.required === true) {
      require(run?.shutdown?.graceful?.exited === false, `${prefix}.shutdown.forced_after_graceful_exit`)
      require(run?.shutdown?.forced?.attempted === true, `${prefix}.shutdown.forced.attempted`)
    } else {
      require(run?.shutdown?.forced?.attempted === false, `${prefix}.shutdown.forced.unexpected_attempt`)
    }
    for (const [killedIndex, process] of (run?.shutdown?.forced?.killed || []).entries()) {
      const killedPrefix = `${prefix}.shutdown.forced.killed[${killedIndex}]`
      require(Number.isSafeInteger(process?.pid), `${killedPrefix}.pid`)
      require(Number.isFinite(process?.creationEpochMs), `${killedPrefix}.creationEpochMs`)
    }
    require(typeof run?.shutdown?.treeDrained === "boolean", `${prefix}.shutdown.treeDrained`)
    require(Number.isFinite(run?.shutdown?.treeDrainMs), `${prefix}.shutdown.treeDrainMs`)
    require(Array.isArray(run?.shutdown?.stillAlive), `${prefix}.shutdown.stillAlive`)
    const expectedGracefulMs = run?.shutdown?.graceful?.exited === true
      ? run.shutdown.graceful.durationMs
      : null
    if (run?.metrics?.gracefulShutdownMs !== expectedGracefulMs) {
      problems.push(`${prefix}.metrics.gracefulShutdownMs_not_recomputable`)
    }
    if (run?.metrics?.treeDrainMs !== run?.shutdown?.treeDrainMs) {
      problems.push(`${prefix}.metrics.treeDrainMs_not_recomputable`)
    }
  }
  const expectedPlan = Number.isSafeInteger(receipt?.protocol?.runsPerTarget)
    ? buildAlternatingComparisonPlan(receipt.protocol.runsPerTarget)
    : []
  require((receipt?.runs || []).length === expectedPlan.length, "protocol.run_count")
  for (const expected of expectedPlan) {
    const matches = (receipt?.runs || []).filter((run) => (
      run?.pairId === expected.pairId && run?.targetId === expected.targetId
    ))
    require(matches.length === 1, `protocol.${expected.pairId}.${expected.targetId}`)
    if (matches.length === 1) {
      require(matches[0].orderIndex === expected.orderIndex, `protocol.${expected.pairId}.${expected.targetId}.orderIndex`)
    }
  }
  const targetSummary = computeTargetPerformanceSummary(receipt?.runs || [])
  if (JSON.stringify(receipt?.summary?.targets) !== JSON.stringify(targetSummary)) {
    problems.push("summary.targets_not_recomputable")
  }
  const pairedSummary = computePairedPerformanceDeltas(receipt?.runs || [])
  if (JSON.stringify(receipt?.summary?.paired) !== JSON.stringify(pairedSummary)) {
    problems.push("summary.paired_not_recomputable")
  }
  require(Array.isArray(receipt?.limits) && receipt.limits.length > 0, "limits_present")
  if (problems.length > 0) {
    throw new Error(`[perf-comparison-receipt] shape_invalid: ${problems.join(", ")}`)
  }
  return true
}

// ---------------------------------------------------------------------------
// PowerShell plumbing (one-shot, JSON out; the rehearsal script's pattern)
// ---------------------------------------------------------------------------

function powershellJson(script, env, timeoutMs = 120_000) {
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { encoding: "utf8", windowsHide: true, timeout: timeoutMs, ...(env ? { env } : {}) },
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
  return powershellJson(
    `$k='HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${guid}';`
    + "if(Test-Path $k){ Get-ItemProperty $k | Select-Object DisplayName,DisplayVersion,"
    + "InstallLocation,UninstallString,Publisher | ConvertTo-Json -Compress } else { '' }",
  )
}

function registryKeyExists(psPath) {
  const result = powershellJson(`@{ exists = (Test-Path '${psPath}') } | ConvertTo-Json -Compress`)
  return result.ok && result.value?.exists === true
}

function readRunValue() {
  return powershellJson(
    "$k='HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';"
    + `$v = (Get-Item $k -ErrorAction SilentlyContinue).GetValue('${RUN_VALUE_NAME}');`
    + "@{ value = $v } | ConvertTo-Json -Compress",
  )
}

export function readMachineContext() {
  return powershellJson(
    "$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1;"
    + "$cs = Get-CimInstance Win32_ComputerSystem;"
    + "$os = Get-CimInstance Win32_OperatingSystem;"
    + "$disk = Get-CimInstance Win32_DiskDrive | Sort-Object Index | Select-Object -First 1;"
    + "@{ cpuName = $cpu.Name; cores = [int]$cpu.NumberOfCores;"
    + " logicalProcessors = [int]$cpu.NumberOfLogicalProcessors;"
    + " maxClockMHz = [int]$cpu.MaxClockSpeed;"
    + " ambientCpuLoadPercent = [int]$cpu.LoadPercentage;"
    + " totalRamBytes = [long]$cs.TotalPhysicalMemory;"
    + " freeRamBytes = ([long]$os.FreePhysicalMemory * 1024);"
    + " osCaption = $os.Caption; osBuild = $os.BuildNumber;"
    + " systemDiskModel = $disk.Model } | ConvertTo-Json -Compress",
  )
}

/** OS-recorded creation time of `pid`, so launcher overhead is not charged to the app. */
function readProcessCreationEpochMs(pid) {
  const result = powershellJson(
    `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue;`
    + "if ($p -and $p.StartTime) { @{ epochMs = [DateTimeOffset]::new($p.StartTime.ToUniversalTime(),"
    + "[TimeSpan]::Zero).ToUnixTimeMilliseconds() } | ConvertTo-Json -Compress } else { '' }",
    undefined,
    15_000,
  )
  return result.ok && Number.isFinite(result.value?.epochMs) ? result.value.epochMs : null
}

function readProcessesByExecutablePath(exePath) {
  const escaped = path.resolve(exePath).replace(/'/gu, "''")
  const result = powershellJson(
    `$wanted = [IO.Path]::GetFullPath('${escaped}'); $rows = @(Get-Process -ErrorAction SilentlyContinue | `
    + "Where-Object { try { $_.Path -and ([IO.Path]::GetFullPath($_.Path) -eq $wanted) } catch { $false } } | "
    + "ForEach-Object { @{ pid = $_.Id; name = ($_.ProcessName + '.exe');"
    + " creationEpochMs = ([DateTimeOffset]$_.StartTime).ToUnixTimeMilliseconds(); executablePath = $_.Path } });"
    + "@{ rows = $rows } | ConvertTo-Json -Compress -Depth 3",
    undefined,
    15_000,
  )
  return result.ok ? normalizeArray(result.value?.rows) : []
}

/**
 * WHY THE BOOT-TIME OBSERVATION AVOIDS WMI ENTIRELY.
 *
 * MEASURED 2026-08-30, session 2: a combined Win32_Process +
 * Get-NetTCPConnection poll (both served by the WMI/CIM service) issued right
 * after launch STALLED ~119 seconds before returning, in all six runs — the
 * app's own boot storm (hardware/system inventory satellites hitting WMI)
 * congests the winmgmt service exactly when the harness wants to observe the
 * boot. The app itself was ready in under 3 s the whole time (its stderr boot
 * timeline proves it). So the hot path now uses only NT-API surfaces:
 *   * `Get-Process` for liveness and MainWindowHandle (not WMI);
 *   * `netstat -ano` for loopback listeners (IP helper API, not WMI);
 *   * the app's OWN stderr boot-timeline log — which this harness redirects to
 *     a file it owns — for proxy-port discovery, read with plain fs.
 * The full ParentProcessId tree walk (WMI) is deferred to AFTER readiness,
 * with a hard timeout and a path-based fallback.
 */
function pollWindowState(rootPid, rootCreationEpochMs, t0EpochMs) {
  const startedAt = Date.now()
  const script =
    `$alive = $false; $handle = 0;`
    + ` try { $gp = Get-Process -Id ${rootPid} -ErrorAction Stop;`
    + ` $created = ([DateTimeOffset]$gp.StartTime).ToUnixTimeMilliseconds(); if($created -eq ${rootCreationEpochMs}){ $alive = $true; $handle = [long]$gp.MainWindowHandle } } catch {};`
    + ` $t0 = [DateTimeOffset]::FromUnixTimeMilliseconds(${t0EpochMs}).LocalDateTime; $wv = 0;`
    + " try { $wv = @(Get-Process -Name msedgewebview2 -ErrorAction SilentlyContinue | Where-Object { $_.StartTime -ge $t0 }).Count } catch {};"
    + " @{ now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); rootAlive = $alive; windowHandle = $handle;"
    + " webviewCount = $wv } | ConvertTo-Json -Compress"
  const result = powershellJson(script)
  if (!result.ok || !result.value) return null
  return { ...result.value, pollMs: Date.now() - startedAt }
}

/** Loopback LISTEN ports owned by `pid`, via netstat (no WMI). */
function readListenerPortsOfPid(pid) {
  const result = spawnSync("netstat", ["-ano", "-p", "TCP"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
  })
  if (result.status !== 0) return []
  const ports = []
  for (const line of String(result.stdout || "").split(/\r?\n/u)) {
    const match = line.match(/^\s*TCP\s+127\.0\.0\.1:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/u)
    if (match && Number(match[2]) === pid) ports.push(Number(match[1]))
  }
  return ports
}

/**
 * The app's stderr boot timeline, read from the redirected log file this
 * harness owns. Port DISCOVERY may use the app's self-reported proxy origin;
 * the readiness METRICS are still established by real HTTP probes against it.
 * The parsed timeline is also kept in the receipt as the app's own account of
 * its boot, beside the harness's black-box numbers.
 */
function readBootTimelineFromLog(stderrPath) {
  if (!existsSync(stderrPath)) return { proxyPort: null, events: [] }
  const text = readFileSync(stderrPath, "utf8")
  const events = []
  for (const line of text.split(/\r?\n/u)) {
    const match = line.match(/boot\.([a-z.-]+) (\{.*\})\s*$/u)
    if (!match) continue
    try {
      const payload = JSON.parse(match[2])
      events.push({ event: payload.event || match[1], elapsedMs: payload.elapsedMs ?? null, origin: payload.origin ?? null })
    } catch { /* partial line still being written */ }
  }
  const proxyReady = events.find((entry) => entry.event === "proxy.ready" && entry.origin)
  const portMatch = proxyReady?.origin?.match(/:(\d+)$/u)
  return { proxyPort: portMatch ? Number(portMatch[1]) : null, events }
}

/**
 * Full process tree via WMI ParentProcessId walk — AFTER readiness only, with
 * a hard timeout, because WMI can stall for minutes during the app's boot.
 * Falls back to an exact path-prefix match (processes whose executable lives
 * under the install directory) plus WebView2 processes started after t0; the
 * fallback is labelled, and its WebView2 attribution is approximate.
 */
function readProcessTree(rootPid, rootCreationEpochMs, installDir, t0EpochMs) {
  const startedAt = Date.now()
  const script =
    "$all = @(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CreationDate,ExecutablePath);"
    + `$want = New-Object System.Collections.Generic.HashSet[int]; [void]$want.Add(${rootPid});`
    + "$changed = $true; while($changed){ $changed = $false; foreach($p in $all){"
    + " if($want.Contains([int]$p.ParentProcessId) -and $want.Add([int]$p.ProcessId)){ $changed = $true } } };"
    + "@($all | Where-Object { $want.Contains([int]$_.ProcessId) } | ForEach-Object {"
    + " $created = if($_.CreationDate){ ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { $null };"
    + " @{ pid = [int]$_.ProcessId; parentPid = [int]$_.ParentProcessId; name = $_.Name;"
    + " creationEpochMs = $created; executablePath = $_.ExecutablePath } }) | ConvertTo-Json -Compress -Depth 3"
  const result = powershellJson(script, undefined, 20_000)
  if (result.ok && result.value) {
    const rows = Array.isArray(result.value) ? result.value : [result.value]
    const root = rows.find((process) => Number(process.pid) === rootPid)
    if (Number(root?.creationEpochMs) !== rootCreationEpochMs) {
      return { method: "root_identity_mismatch", durationMs: Date.now() - startedAt, tree: [] }
    }
    return { method: "wmi_parent_walk", durationMs: Date.now() - startedAt, tree: rows }
  }
  const fallbackScript =
    `$t0 = [DateTimeOffset]::FromUnixTimeMilliseconds(${t0EpochMs}).LocalDateTime;`
    + ` $owned = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith('${installDir.replace(/'/gu, "''")}') });`
    + " $wv = @(Get-Process -Name msedgewebview2 -ErrorAction SilentlyContinue | Where-Object { $_.StartTime -ge $t0 });"
    + " @($owned + $wv | Sort-Object Id -Unique | ForEach-Object {"
    + " @{ pid = $_.Id; parentPid = -1; name = ($_.ProcessName + '.exe');"
    + " creationEpochMs = ([DateTimeOffset]$_.StartTime).ToUnixTimeMilliseconds(); executablePath = $_.Path } })"
    + " | ConvertTo-Json -Compress -Depth 3"
  const fallback = powershellJson(fallbackScript, undefined, 20_000)
  const rows = fallback.ok && fallback.value
    ? (Array.isArray(fallback.value) ? fallback.value : [fallback.value])
    : []
  const root = rows.find((process) => Number(process.pid) === rootPid)
  if (Number(root?.creationEpochMs) !== rootCreationEpochMs) {
    return { method: "root_identity_mismatch", durationMs: Date.now() - startedAt, tree: [] }
  }
  return {
    method: "path_prefix_fallback_wmi_unavailable",
    durationMs: Date.now() - startedAt,
    tree: rows,
  }
}

/** Working set, private bytes and cumulative CPU time for identity-pinned PIDs. */
function sampleTreeResources(processTree) {
  const identities = (processTree || []).filter((process) => Number.isSafeInteger(Number(process?.pid)))
  if (identities.length === 0) return null
  const pids = [...new Set(identities.map((process) => Number(process.pid)))]
  const script =
    `$rows = @(Get-Process -Id ${pids.join(",")} -ErrorAction SilentlyContinue | ForEach-Object {`
    + " try { @{ pid = $_.Id; name = ($_.ProcessName + '.exe');"
    + " creationEpochMs = ([DateTimeOffset]$_.StartTime).ToUnixTimeMilliseconds(); executablePath = $_.Path;"
    + " workingSetBytes = [long]$_.WorkingSet64; privateBytes = [long]$_.PrivateMemorySize64;"
    + " cpuMs = [double]$_.TotalProcessorTime.TotalMilliseconds } } catch {} });"
    + "@{ now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); rows = $rows } | ConvertTo-Json -Compress -Depth 3"
  const result = powershellJson(script)
  if (!result.ok || !result.value) return null
  const expectedByPid = new Map(identities.map((process) => [Number(process.pid), process]))
  const rows = (Array.isArray(result.value.rows) ? result.value.rows : [result.value.rows].filter(Boolean))
  const identityMismatches = []
  const verifiedRows = []
  for (const row of rows) {
    const expected = expectedByPid.get(Number(row.pid))
    if (!expected || Number(row.creationEpochMs) !== Number(expected.creationEpochMs)) {
      identityMismatches.push({
        pid: Number(row.pid),
        expectedCreationEpochMs: expected?.creationEpochMs ?? null,
        observedCreationEpochMs: row.creationEpochMs ?? null,
      })
      continue
    }
    verifiedRows.push({
      ...row,
      pid: Number(row.pid),
      parentPid: Number(expected.parentPid),
      executablePath: row.executablePath || expected.executablePath || null,
    })
  }
  return { ...result.value, rows: verifiedRows, identityMismatches }
}

function sleepSeconds(seconds) {
  spawnSync("powershell.exe", ["-NoProfile", "-Command", `Start-Sleep -Milliseconds ${Math.round(seconds * 1000)}`], {
    windowsHide: true,
  })
}

/**
 * One GET over a FRESH socket (`agent: false`), never the shared keep-alive
 * pool. MEASURED 2026-08-30, session 1: with global-fetch probing, every warm
 * run burned the full 120 s boot budget with probes failing while the very
 * same URL answered 200 to a fresh process at the same moment — the previous
 * run's hard kill left pooled keep-alive sockets to since-reused loopback
 * ports, and the pool kept serving the dead connections. A per-request socket
 * removes the entire class. Returns { status, errorCode }; status 0 = no HTTP
 * response.
 */
function httpStatus(url, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const request = httpGet(url, { agent: false, timeout: timeoutMs }, (response) => {
      response.resume()
      resolve({ status: response.statusCode ?? 0, errorCode: null })
    })
    request.on("timeout", () => request.destroy(new Error("probe_timeout")))
    request.on("error", (error) => resolve({ status: 0, errorCode: error?.code || error?.message || "error" }))
  })
}

function mergeProcessTrees(...trees) {
  const merged = new Map()
  for (const process of trees.flat()) {
    if (!Number.isSafeInteger(Number(process?.pid)) || !Number.isFinite(Number(process?.creationEpochMs))) continue
    const key = `${Number(process.pid)}:${Number(process.creationEpochMs)}`
    merged.set(key, {
      ...merged.get(key),
      ...process,
      pid: Number(process.pid),
      parentPid: Number(process.parentPid),
      creationEpochMs: Number(process.creationEpochMs),
    })
  }
  return [...merged.values()]
}

function normalizeArray(value) {
  if (Array.isArray(value)) return value
  return value === null || value === undefined ? [] : [value]
}

/** Force-stop only the Process objects whose PID + creation time still match. */
function forceStopTrackedProcesses(processes) {
  const identities = (processes || []).filter((process) => (
    Number.isSafeInteger(Number(process?.pid)) && Number.isFinite(Number(process?.creationEpochMs))
  ))
  if (identities.length === 0) {
    return { attempted: false, killed: [], mismatches: [] }
  }
  const expected = identities.map((process) => (
    `@{ pid = ${Number(process.pid)}; created = ${Number(process.creationEpochMs)} }`
  )).join(",")
  const script = `$expected = @(${expected}); $killed = @(); $mismatches = @();`
    + " foreach($item in $expected){ try { $p = Get-Process -Id $item.pid -ErrorAction Stop;"
    + " $created = ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds();"
    + " if($created -ne $item.created){ $mismatches += @{ pid = $item.pid; expectedCreationEpochMs = $item.created; observedCreationEpochMs = $created }; continue };"
    + " $identity = @{ pid = $p.Id; name = ($p.ProcessName + '.exe'); creationEpochMs = $created; executablePath = $p.Path };"
    + " Stop-Process -InputObject $p -Force -ErrorAction Stop; $killed += $identity } catch {} };"
    + " @{ killed = $killed; mismatches = $mismatches } | ConvertTo-Json -Compress -Depth 4"
  const result = powershellJson(script, undefined, 30_000)
  return {
    attempted: true,
    killed: result.ok ? normalizeArray(result.value?.killed) : [],
    mismatches: result.ok ? normalizeArray(result.value?.mismatches) : [{ error: result.error || "force_stop_failed" }],
  }
}

// ---------------------------------------------------------------------------
// One measured launch
// ---------------------------------------------------------------------------

export async function launchAndMeasure(mainExe, profileDir, label, options = {}) {
  const mode = options.mode || (label.startsWith("cold") ? "cold" : "warm")
  const freshProfile = options.freshProfile ?? mode === "cold"
  const appData = path.join(profileDir, "AppData", "Roaming")
  mkdirSync(appData, { recursive: true })
  if (options.isolateTemp === true) mkdirSync(path.join(profileDir, "Temp"), { recursive: true })
  const stdoutPath = path.join(profileDir, `launch-${label}-stdout.log`)
  const stderrPath = path.join(profileDir, `launch-${label}-stderr.log`)
  const env = { ...process.env }
  // Windows env-key casing trap: the spread copy is case-SENSITIVE, so setting
  // APPDATA beside an inherited AppData would hand the child two keys differing
  // only by case. Every variant is removed before the redirect is set.
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase()
    if (upper === "APPDATA" || (options.isolateTemp === true && (upper === "TEMP" || upper === "TMP"))) {
      delete env[key]
    }
  }
  env.APPDATA = appData
  if (options.isolateTemp === true) {
    env.TEMP = path.join(profileDir, "Temp")
    env.TMP = env.TEMP
  }
  // The resolver must do the join itself; the seams stay off — that is the
  // production code path being measured, not a harness-assisted one.
  delete env.CODEVALANCHE_DESKTOP_TAURI_USER_DATA_DIR
  delete env.CODEVALANCHE_DESKTOP_TAURI_APP_ROOT
  delete env.CODEVALANCHE_DESKTOP_TAURI_NODE

  // THE LAUNCHER'S OUTPUT GOES TO A FILE, AND ITS STDIO IS IGNORED — not style.
  //
  // MEASURED 2026-08-30, session 3: with the pid returned over stdout, the
  // launcher spawnSync did not return until powershellJson's 120 s timeout in
  // every single run, then "succeeded" with the buffered output — the launched
  // app's process tree inherits the PowerShell stdio pipe handles and holds
  // the write ends open, so Node keeps waiting for a pipe EOF that never
  // comes. Every timing metric silently carried that stall (~120 s offsets on
  // a 2.3 s boot; a notepad control, which spawns no children, returned in
  // 294 ms). With stdio ignored there is no pipe to hold; the pid arrives via
  // a file.
  const pidFilePath = path.join(profileDir, `launch-${label}-pid.json`)
  const processesBeforeLaunch = readProcessesByExecutablePath(mainExe)
  const launcher = "$ErrorActionPreference = 'Stop'; $si = $null; try { "
    + `$si = Start-Process -FilePath '${mainExe.replace(/'/gu, "''")}' `
    + `-WorkingDirectory '${path.dirname(mainExe).replace(/'/gu, "''")}' `
    + `-RedirectStandardOutput '${stdoutPath.replace(/'/gu, "''")}' `
    + `-RedirectStandardError '${stderrPath.replace(/'/gu, "''")}' -PassThru; `
    + `@{ pid = $si.Id } | ConvertTo-Json -Compress | Out-File -FilePath '${pidFilePath.replace(/'/gu, "''")}' -Encoding ascii -ErrorAction Stop } `
    + "catch { if($si){ Stop-Process -InputObject $si -Force -ErrorAction SilentlyContinue }; exit 1 }"
  const spawnWallClock = Date.now()
  const launcherResult = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", launcher],
    { stdio: "ignore", windowsHide: true, timeout: 60_000, env },
  )
  const launcherMs = Date.now() - spawnWallClock
  let appPid = null
  const pidDeadline = Date.now() + 5000
  while (Date.now() < pidDeadline && appPid === null) {
    if (existsSync(pidFilePath)) {
      try {
        appPid = Number(JSON.parse(readFileSync(pidFilePath, "utf8").trim()).pid) || null
      } catch { /* file still being written */ }
    }
    if (appPid === null) await new Promise((resolve) => setTimeout(resolve, 100))
  }
  if (!appPid) {
    const before = new Set(processesBeforeLaunch.map((process) => `${process.pid}:${process.creationEpochMs}`))
    const newExactProcesses = readProcessesByExecutablePath(mainExe).filter((process) => (
      !before.has(`${process.pid}:${process.creationEpochMs}`)
      && Number(process.creationEpochMs) >= spawnWallClock
    ))
    const recovery = newExactProcesses.length === 1
      ? forceStopTrackedProcesses(newExactProcesses)
      : { attempted: false, killed: [], mismatches: [], ambiguousCandidates: newExactProcesses }
    return {
      ok: false,
      mode,
      targetId: options.targetId,
      pairId: options.pairId,
      orderIndex: options.orderIndex,
      profile: { fresh: freshProfile, reused: !freshProfile },
      samples: [],
      idle: { measured: false },
      reason: "launch_failed",
      detail: `no pid file (launcher exit ${launcherResult.status}, ${launcherMs} ms)`,
      launchRecovery: recovery,
    }
  }
  // T0 is the OS-recorded creation time, so PowerShell's own startup cost is
  // not billed to the app. Falls back to the wall clock taken just before.
  let rootCreationEpochMs = readProcessCreationEpochMs(appPid)
  if (!Number.isFinite(rootCreationEpochMs)) {
    rootCreationEpochMs = readProcessesByExecutablePath(mainExe)
      .find((process) => Number(process.pid) === appPid)?.creationEpochMs ?? null
  }
  if (!Number.isFinite(rootCreationEpochMs)) {
    return {
      ok: false,
      mode,
      targetId: options.targetId,
      pairId: options.pairId,
      orderIndex: options.orderIndex,
      profile: { fresh: freshProfile, reused: !freshProfile },
      samples: [],
      idle: { measured: false },
      reason: "launch_identity_unavailable",
      appPid,
    }
  }
  const rootIdentity = { pid: appPid, creationEpochMs: rootCreationEpochMs }
  const t0 = rootCreationEpochMs

  const samples = []
  const metrics = {
    healthMs: null,
    studioMs: null,
    studioReadyMs: null,
    windowVisibleUpperBoundMs: null,
    firstWebviewMs: null,
  }
  let healthPort = null
  let studioPort = null
  let sidecarDirectStudioStatus = null
  const probeDiagnostics = {}
  const knownPorts = new Set()
  let appTimeline = { proxyPort: null, events: [] }
  let rootAlive = true
  let readyWallClock = null
  let lastWindowPollAt = 0
  let lastNetstatAt = 0
  const bootDeadline = Date.now() + (options.bootBudgetSeconds || 120) * 1000

  // The hot loop runs every ~100 ms and touches NOTHING WMI-backed: the app's
  // own boot log for port discovery, netstat as the discovery fallback, plain
  // HTTP probes for the readiness metrics, and an NT-API window poll at most
  // once a second.
  while (Date.now() < bootDeadline) {
    const nowLoop = Date.now()
    appTimeline = readBootTimelineFromLog(stderrPath)
    const semanticReady = resolveStudioReadyMetric(appTimeline.events)
    if (metrics.studioReadyMs === null && semanticReady.valueMs !== null) {
      metrics.studioReadyMs = semanticReady.valueMs
    }
    if (appTimeline.proxyPort) knownPorts.add(appTimeline.proxyPort)
    if (knownPorts.size === 0 && nowLoop - lastNetstatAt > 2000) {
      lastNetstatAt = nowLoop
      for (const port of readListenerPortsOfPid(appPid)) knownPorts.add(port)
    }
    for (const port of knownPorts) {
      if (metrics.healthMs === null) {
        const probe = await httpStatus(`http://127.0.0.1:${port}/api/health`)
        probeDiagnostics[`health:${port}`] = probe
        if (probe.status === 200) {
          metrics.healthMs = Date.now() - t0
          healthPort = port
        }
      }
      if (metrics.studioMs === null) {
        const probe = await httpStatus(`http://127.0.0.1:${port}/studio`)
        probeDiagnostics[`studio:${port}`] = probe
        if (probe.status === 200) {
          metrics.studioMs = Date.now() - t0
          studioPort = port
        }
      }
    }
    if (
      (metrics.windowVisibleUpperBoundMs === null || metrics.firstWebviewMs === null)
      && nowLoop - lastWindowPollAt > 1000
    ) {
      lastWindowPollAt = nowLoop
      const state = pollWindowState(appPid, rootCreationEpochMs, t0)
      if (state) {
        rootAlive = state.rootAlive
        const relative = state.now - t0
        samples.push({
          tMs: relative,
          windowHandle: state.windowHandle,
          webviewCount: state.webviewCount,
          pollMs: state.pollMs,
          ports: [...knownPorts],
        })
        if (metrics.windowVisibleUpperBoundMs === null && state.windowHandle) {
          metrics.windowVisibleUpperBoundMs = relative
        }
        if (metrics.firstWebviewMs === null && state.webviewCount > 0) {
          metrics.firstWebviewMs = relative
        }
      }
    }
    if (metrics.studioMs !== null && metrics.healthMs !== null && metrics.studioReadyMs !== null) {
      if (readyWallClock === null) readyWallClock = Date.now()
      // The window usually shows before readiness; if its handle has not been
      // observed, wait at most 15 s more rather than burning the whole budget.
      if (
        (metrics.windowVisibleUpperBoundMs !== null && metrics.firstWebviewMs !== null)
        || Date.now() - readyWallClock > 15_000
      ) break
    }
    if (!rootAlive) break
    await new Promise((resolve) => setTimeout(resolve, 100))
  }

  // The full tree is read AFTER readiness (WMI may stall during boot; the read
  // records which method actually answered and how long it took).
  const treeReading = readProcessTree(appPid, rootCreationEpochMs, path.dirname(mainExe), t0)
  const readyTree = treeReading.tree
  // The launch-token boundary: /studio direct on the SIDECAR's own port must
  // refuse. The sidecar is the node.exe child; its ports come from netstat.
  const sidecarPid = readyTree.find((entry) => entry.name === "node.exe")?.pid
  if (sidecarPid) {
    for (const port of readListenerPortsOfPid(Number(sidecarPid))) {
      if (port === studioPort) continue
      const probe = await httpStatus(`http://127.0.0.1:${port}/studio`)
      probeDiagnostics[`studio-direct:${port}`] = probe
      if (probe.status === 403) sidecarDirectStudioStatus = { port, status: probe.status }
    }
  }

  const usable = metrics.studioReadyMs !== null
  // -- idle footprint --------------------------------------------------------
  let idle = { measured: false }
  let idleTreeReading = { method: "not_measured", durationMs: 0, tree: [] }
  if (usable) {
    const idleReadyAt = readyWallClock || Date.now()
    const idleSeconds = Number.isFinite(options.idleSeconds) ? options.idleSeconds : 30
    const waitMs = idleReadyAt + idleSeconds * 1000 - Date.now()
    if (waitMs > 0) sleepSeconds(waitMs / 1000)
    const lateState = pollWindowState(appPid, rootCreationEpochMs, t0)
    if (lateState && metrics.windowVisibleUpperBoundMs === null && lateState.windowHandle) {
      metrics.windowVisibleUpperBoundMs = lateState.now - t0
    }
    idleTreeReading = readProcessTree(appPid, rootCreationEpochMs, path.dirname(mainExe), t0)
    const idleTree = idleTreeReading.tree.length > 0 ? idleTreeReading.tree : readyTree
    const memorySamples = Number.isInteger(options.memorySamples) && options.memorySamples > 0
      ? options.memorySamples
      : 10
    const memorySampleIntervalMs = Number.isFinite(options.memorySampleIntervalMs)
      ? Math.max(100, options.memorySampleIntervalMs)
      : 1000
    const idleSamples = []
    const identityMismatches = []
    for (let index = 0; index < memorySamples; index += 1) {
      const capture = sampleTreeResources(idleTree)
      if (capture) {
        const rows = normalizeArray(capture.rows)
        idleSamples.push({
          tMs: capture.now - t0,
          workingSetSumBytes: rows.reduce((sum, row) => sum + Number(row.workingSetBytes || 0), 0),
          privateSumBytes: rows.reduce((sum, row) => sum + Number(row.privateBytes || 0), 0),
          processes: rows,
        })
        identityMismatches.push(...normalizeArray(capture.identityMismatches))
      }
      if (index + 1 < memorySamples) {
        await new Promise((resolve) => setTimeout(resolve, memorySampleIntervalMs))
      }
    }
    if (idleSamples.length > 0) {
      const first = idleSamples[0]
      const last = idleSamples.at(-1)
      const cpuWindowMs = last.tMs - first.tMs
      const firstByIdentity = new Map(first.processes.map((row) => [
        `${row.pid}:${row.creationEpochMs}`,
        row,
      ]))
      const processes = last.processes.map((row) => {
        const before = firstByIdentity.get(`${row.pid}:${row.creationEpochMs}`)
        const cpuPercent = before && cpuWindowMs > 0
          ? Math.round(((row.cpuMs - before.cpuMs) / cpuWindowMs) * 100 * 100) / 100
          : null
        return { ...row, cpuPercentOfOneCore: cpuPercent }
      })
      const summary = computeIdleSampleSummary(idleSamples)
      idle = {
        measured: true,
        idleSecondsBeforeSampling: idleSeconds,
        sampleIntervalMs: memorySampleIntervalMs,
        samples: idleSamples,
        summary,
        processTree: idleTree,
        identityMismatches,
        cpuWindowMs,
        processes,
        workingSetSumBytes: summary.workingSetBytes.median,
        privateSumBytes: summary.privateBytes.median,
        cpuSumPercentOfOneCore: Math.round(
          processes.reduce((sum, row) => sum + (row.cpuPercentOfOneCore || 0), 0) * 100,
        ) / 100,
      }
      metrics.idleRamWorkingSetSumBytes = idle.workingSetSumBytes
      metrics.idleRamPrivateSumBytes = idle.privateSumBytes
      metrics.idleRamWorkingSetP95Bytes = summary.workingSetBytes.p95
      metrics.idleRamPrivateP95Bytes = summary.privateBytes.p95
      metrics.idleCpuSumPercentOfOneCore = idle.cpuSumPercentOfOneCore
    }
  }

  // -- shutdown: graceful close first, then PID-verified kill of stragglers ---
  const shutdownTreeReading = readProcessTree(appPid, rootCreationEpochMs, path.dirname(mainExe), t0)
  const webviewIdentityTrusted = [treeReading, idleTreeReading, shutdownTreeReading]
    .some((reading) => reading.method === "wmi_parent_walk")
  const trackedProcesses = mergeProcessTrees(
    readyTree,
    idleTreeReading.tree,
    shutdownTreeReading.tree,
  ).filter((process) => webviewIdentityTrusted || process.name !== "msedgewebview2.exe")
  const shutdownIdentityAvailable = trackedProcesses.some((process) => (
    process.pid === appPid && process.creationEpochMs === rootCreationEpochMs
  ))
  const closeRequestedAt = Date.now()
  const closeResult = powershellJson(
    `try { $p = Get-Process -Id ${appPid} -ErrorAction Stop;`
    + " $created = ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds();"
    + ` if($created -ne ${rootCreationEpochMs}){ @{ closed = $false; identityMismatch = $true } | ConvertTo-Json -Compress }`
    + " else { @{ closed = $p.CloseMainWindow(); identityMismatch = $false } | ConvertTo-Json -Compress } }"
    + " catch { @{ closed = $false; identityMismatch = $false } | ConvertTo-Json -Compress }",
  )
  const closeDeadline = Date.now() + 15_000
  let liveProcesses = trackedProcesses
  let rootExitedAt = null
  let treeDrainedAt = null
  const shutdownIdentityMismatches = []
  if (closeResult.value?.identityMismatch === true) {
    shutdownIdentityMismatches.push({
      pid: appPid,
      expectedCreationEpochMs: rootCreationEpochMs,
      observedCreationEpochMs: null,
      phase: "close_main_window",
    })
  }
  while (Date.now() < closeDeadline) {
    const live = sampleTreeResources(trackedProcesses)
    if (live) {
      liveProcesses = normalizeArray(live.rows)
      shutdownIdentityMismatches.push(...normalizeArray(live.identityMismatches))
      if (rootExitedAt === null && !liveProcesses.some((process) => process.pid === appPid)) {
        rootExitedAt = Date.now()
      }
      if (liveProcesses.length === 0) {
        treeDrainedAt = Date.now()
        break
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  const gracefulExited = rootExitedAt !== null
  const forceResult = liveProcesses.length > 0
    ? forceStopTrackedProcesses(liveProcesses)
    : { attempted: false, killed: [], mismatches: [] }
  shutdownIdentityMismatches.push(...forceResult.mismatches)
  if (forceResult.attempted) {
    const forceDeadline = Date.now() + 10_000
    while (Date.now() < forceDeadline) {
      const live = sampleTreeResources(trackedProcesses)
      if (live) {
        liveProcesses = normalizeArray(live.rows)
        shutdownIdentityMismatches.push(...normalizeArray(live.identityMismatches))
        if (liveProcesses.length === 0) {
          treeDrainedAt = Date.now()
          break
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }
  const shutdown = {
    graceful: {
      requested: closeResult.value?.closed === true,
      exited: gracefulExited,
      durationMs: (rootExitedAt || Math.min(Date.now(), closeDeadline)) - closeRequestedAt,
    },
    forced: {
      required: forceResult.attempted,
      attempted: forceResult.attempted,
      identitiesVerified: shutdownIdentityAvailable && shutdownIdentityMismatches.length === 0,
      killed: forceResult.killed,
      mismatches: shutdownIdentityMismatches,
    },
    treeDrained: shutdownIdentityAvailable && liveProcesses.length === 0,
    treeDrainMs: treeDrainedAt === null ? null : treeDrainedAt - closeRequestedAt,
    stillAlive: liveProcesses,
  }
  metrics.gracefulShutdownMs = shutdown.graceful.exited ? shutdown.graceful.durationMs : null
  metrics.treeDrainMs = shutdown.treeDrainMs

  const stdout = existsSync(stdoutPath) ? readFileSync(stdoutPath, "utf8") : ""
  const stderr = existsSync(stderrPath) ? readFileSync(stderrPath, "utf8") : ""
  // Final read of the app's own timeline, so events later than the boot loop's
  // exit (studio.did-finish-load lands ~0.4 s after /studio answers) are kept.
  appTimeline = readBootTimelineFromLog(stderrPath)
  const studioReadiness = resolveStudioReadyMetric(appTimeline.events)
  metrics.studioReadyMs = studioReadiness.valueMs
  return {
    ok: usable && idle.measured === true && shutdown.treeDrained,
    mode,
    targetId: options.targetId,
    pairId: options.pairId,
    orderIndex: options.orderIndex,
    profile: { fresh: freshProfile, reused: !freshProfile },
    label,
    appPid,
    rootIdentity,
    t0EpochMs: t0,
    t0Source: "os_process_creation_time",
    launcherMs,
    metrics,
    healthPort,
    studioPort,
    sidecarDirectStudioStatus,
    probeDiagnostics,
    studioReadiness,
    appReportedBootTimeline: appTimeline.events,
    treeMethod: treeReading.method,
    treeReadDurationMs: treeReading.durationMs,
    processTreeAtIdle: idleTreeReading.tree,
    processSnapshots: {
      ready: readyTree,
      idle: idleTreeReading.tree,
      shutdown: shutdownTreeReading.tree,
    },
    treeReads: {
      ready: { method: treeReading.method, durationMs: treeReading.durationMs },
      idle: { method: idleTreeReading.method, durationMs: idleTreeReading.durationMs },
      shutdown: { method: shutdownTreeReading.method, durationMs: shutdownTreeReading.durationMs },
    },
    samples,
    idle,
    shutdown,
    logFiles: { stdoutPath, stderrPath },
    stdoutTail: stdout.split(/\r?\n/u).slice(-15).join("\n"),
    stderrTail: stderr.split(/\r?\n/u).slice(-10).join("\n"),
  }
}

// ---------------------------------------------------------------------------
// The session
// ---------------------------------------------------------------------------

export async function runCodevalancheDesktopPerformanceMeasurement(options = {}) {
  const steps = []
  const record = (phase, result) => {
    steps.push({ phase, ok: result?.ok === true, ...result })
    console.log(
      `[perf-harness] ${phase}: ${result?.ok === true ? "PASS" : "REFUSED/FAIL"}`
      + (result?.reason ? ` (${result.reason})` : ""),
    )
    return result
  }

  const installerPath = options.installerPath ? path.resolve(options.installerPath) : null
  const root = options.root ? path.resolve(options.root) : null
  const installDir = root ? path.join(root, "install") : null
  const runs = Number.isInteger(options.runs) && options.runs > 0 ? options.runs : 3
  const localAppData = process.env.LOCALAPPDATA || process.env.LocalAppData
  const realInstallRoots = localAppData
    ? [path.join(localAppData, "Programs", "Codevalanche"), path.join(localAppData, "Programs", "Creator Desktop")]
    : []

  // -- preflight: the same refusals the install rehearsal enforces ------------
  const preflight = (() => {
    if (!installerPath || !existsSync(installerPath)) {
      return { ok: false, reason: "installer_missing", precondition: "--installer <path>" }
    }
    if (!root || !path.isAbsolute(root)) return { ok: false, reason: "root_missing_or_not_absolute" }
    let receipt = null
    if (options.buildReceiptPath && existsSync(options.buildReceiptPath)) {
      try {
        receipt = JSON.parse(readFileSync(options.buildReceiptPath, "utf8"))
      } catch {
        return { ok: false, reason: "build_receipt_unreadable" }
      }
    }
    if (!receipt) return { ok: false, reason: "build_receipt_required", precondition: "--build-receipt <path>" }
    if (receipt.installIdentity !== "rehearsal") {
      return {
        ok: false,
        reason: "artifact_carries_production_install_identity",
        detail:
          `this artifact writes HKCU\\...\\Uninstall\\${PRODUCTION_UNINSTALL_GUID} — installing it would `
          + "repoint the owner's real Apps & Features entry at a scratch directory. Rebuild with "
          + "--rehearsal --install-identity rehearsal and measure that twin (identical payload).",
      }
    }
    if (receipt.releaseBindable !== false) return { ok: false, reason: "artifact_claims_release_bindable" }
    for (const realRoot of realInstallRoots) {
      const relative = path.relative(realRoot, installDir)
      if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) {
        return { ok: false, reason: "install_dir_inside_real_install_root", realRoot }
      }
    }
    if (existsSync(installDir) && readdirSync(installDir).length > 0) {
      return { ok: false, reason: "install_dir_not_empty", installDir }
    }
    const installerBytes = readFileSync(installerPath)
    return {
      ok: true,
      installerPath,
      installerSizeBytes: statSync(installerPath).size,
      installerSha512: crypto.createHash("sha512").update(installerBytes).digest("base64"),
      buildLabel: receipt.buildLabel ?? null,
      version: receipt.version ?? null,
      payloadProfile: receipt.payloadProfile ?? null,
      installIdentity: receipt.installIdentity,
    }
  })()
  record("preflight", preflight)
  if (!preflight.ok) return finish(steps, null, options)

  // -- machine + registry state before anything is written --------------------
  const machineProbe = readMachineContext()
  const machine = machineProbe.ok ? machineProbe.value : { error: machineProbe.error }
  const before = {
    ok: true,
    productionUninstallEntry: readUninstallEntry(PRODUCTION_UNINSTALL_GUID),
    rehearsalUninstallEntry: readUninstallEntry(REHEARSAL_UNINSTALL_GUID),
    manufacturerKeyExisted: registryKeyExists(MANUFACTURER_KEY),
    runValue: readRunValue().value?.value ?? null,
  }
  record("before", before)

  if (!options.allowInstall) {
    record("install", { ok: false, reason: "install_not_authorized", precondition: "--allow-install" })
    return finish(steps, null, options)
  }

  // -- install: silent, no shortcuts, exact /D= target ------------------------
  mkdirSync(installDir, { recursive: true })
  const installStarted = Date.now()
  const installResult = spawnSync(installerPath, ["/S", "/NS", `/D=${installDir}`], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 15 * 60_000,
  })
  const mainExe = path.join(installDir, "Codevalanche.exe")
  record("install", {
    ok: installResult.status === 0 && existsSync(mainExe),
    invocation: ["/S", "/NS", `/D=${installDir}`],
    exitCode: installResult.status,
    durationMs: Date.now() - installStarted,
    mainExePresent: existsSync(mainExe),
    nodeRuntimePresent: existsSync(path.join(installDir, "resources", "runtime", "node", "node.exe")),
    standalonePresent: existsSync(path.join(installDir, "resources", "app", ".next", "standalone", "server.js")),
  })

  // -- measured runs: cold (fresh profile) then warm (same profile) -----------
  const measuredRuns = []
  if (existsSync(mainExe)) {
    for (let index = 1; index <= runs; index += 1) {
      const profileDir = path.join(root, "profiles", `run-${index}`)
      mkdirSync(profileDir, { recursive: true })
      const cold = await launchAndMeasure(mainExe, profileDir, `cold-${index}`, options)
      record(`run-cold-${index}`, { ok: cold.ok, reason: cold.ok ? undefined : "run_incomplete" })
      measuredRuns.push(cold)
      sleepSeconds(3)
      const warm = await launchAndMeasure(mainExe, profileDir, `warm-${index}`, options)
      record(`run-warm-${index}`, { ok: warm.ok, reason: warm.ok ? undefined : "run_incomplete" })
      measuredRuns.push(warm)
      sleepSeconds(3)
    }
  }

  // -- uninstall + registry hygiene -------------------------------------------
  const uninstallExe = path.join(installDir, "uninstall.exe")
  let uninstall = { ok: false, reason: "uninstaller_missing" }
  if (existsSync(uninstallExe)) {
    const uninstallResult = spawnSync(uninstallExe, ["/S"], { encoding: "utf8", windowsHide: true, timeout: 10 * 60_000 })
    const settleDeadline = Date.now() + 60_000
    while (Date.now() < settleDeadline && existsSync(mainExe)) sleepSeconds(0.5)
    uninstall = {
      ok: uninstallResult.status === 0 && !existsSync(mainExe),
      exitCode: uninstallResult.status,
      mainExeRemoved: !existsSync(mainExe),
    }
  }
  record("uninstall", uninstall)

  // The NSIS uninstaller leaves Software\<Manufacturer>\<Product> behind unless
  // "delete app data" was ticked — and the production installer trusts that key
  // FIRST when choosing a directory. It must not survive pointing at scratch.
  const hygiene = { ok: true }
  hygiene.rehearsalUninstallEntryAfter = readUninstallEntry(REHEARSAL_UNINSTALL_GUID).value ?? null
  if (hygiene.rehearsalUninstallEntryAfter) {
    powershellJson(
      `Remove-Item 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${REHEARSAL_UNINSTALL_GUID}'`
      + " -Recurse -Force -Confirm:$false -ErrorAction SilentlyContinue; @{ done = $true } | ConvertTo-Json -Compress",
    )
    hygiene.rehearsalUninstallEntryRemovedByHarness = true
  }
  const manufacturerKeyAfter = registryKeyExists(MANUFACTURER_KEY)
  if (manufacturerKeyAfter && !before.manufacturerKeyExisted) {
    powershellJson(
      `Remove-Item '${MANUFACTURER_KEY}' -Recurse -Force -Confirm:$false -ErrorAction SilentlyContinue;`
      + " @{ done = $true } | ConvertTo-Json -Compress",
    )
    hygiene.manufacturerKeyRemovedByHarness = true
  }
  hygiene.manufacturerKeyRemains = registryKeyExists(MANUFACTURER_KEY)
  hygiene.runValueAfter = readRunValue().value?.value ?? null
  hygiene.runValueUnchanged = hygiene.runValueAfter === before.runValue
  const productionAfter = readUninstallEntry(PRODUCTION_UNINSTALL_GUID)
  hygiene.productionUninstallEntryUnchanged =
    JSON.stringify(before.productionUninstallEntry) === JSON.stringify(productionAfter)
  hygiene.ok = hygiene.productionUninstallEntryUnchanged
    && hygiene.runValueUnchanged
    && !hygiene.manufacturerKeyRemains
  record("registry-hygiene", hygiene)

  // -- root removal + stray-process proof -------------------------------------
  const strayProbe = powershellJson(
    "$rows = @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and "
    // PowerShell single-quoted strings take backslashes literally; only the
    // quote itself needs doubling.
    + `$_.ExecutablePath.StartsWith('${root.replace(/'/gu, "''")}') } | `
    + "ForEach-Object { @{ pid = [int]$_.ProcessId; exe = $_.ExecutablePath } });"
    + "@{ rows = $rows } | ConvertTo-Json -Compress -Depth 3",
  )
  const strays = strayProbe.ok && strayProbe.value?.rows
    ? (Array.isArray(strayProbe.value.rows) ? strayProbe.value.rows : [strayProbe.value.rows])
    : []
  // Freshly-killed WebView2 stragglers and antivirus scans can hold files for
  // a few seconds; removal is retried rather than declared failed on the first
  // locked handle (measured in session 1).
  for (let attempt = 0; attempt < 6 && existsSync(root); attempt += 1) {
    try {
      rmSync(root, { recursive: true, force: true })
    } catch { /* retried */ }
    if (existsSync(root)) sleepSeconds(2)
  }
  record("teardown", {
    ok: strays.length === 0 && !existsSync(root),
    strayProcessesUnderRoot: strays,
    rootRemoved: !existsSync(root),
  })

  const receipt = buildReceipt(steps, preflight, machine, measuredRuns, options)
  return finish(steps, receipt, options)
}

function buildReceipt(steps, preflight, machine, measuredRuns, options) {
  const teardownStep = steps.find((step) => step.phase === "teardown")
  const hygieneStep = steps.find((step) => step.phase === "registry-hygiene")
  const uninstallStep = steps.find((step) => step.phase === "uninstall")
  const receipt = {
    schema: "codevalanche.desktop.tauri-performance@1",
    generatedAt: new Date().toISOString(),
    host: { platform: process.platform, node: process.version },
    machine,
    installer: {
      path: preflight.installerPath,
      sizeBytes: preflight.installerSizeBytes,
      sha512: preflight.installerSha512,
      buildLabel: preflight.buildLabel,
      version: preflight.version,
      payloadProfile: preflight.payloadProfile,
      installIdentity: preflight.installIdentity,
    },
    protocol: {
      runsPerMode: Number.isInteger(options.runs) && options.runs > 0 ? options.runs : 3,
      installOncePerSession: true,
      coldMeansFreshProfile: true,
      warmMeansSecondLaunchSameProfile: true,
      idleSecondsBeforeSampling: options.idleSeconds || 30,
      cpuSampleWindowSeconds: options.cpuWindowSeconds || 10,
    },
    runs: measuredRuns,
    summary: computePerformanceSummary(measuredRuns),
    steps,
    teardown: {
      uninstallOk: uninstallStep?.ok ?? false,
      registryHygieneOk: hygieneStep?.ok ?? false,
      rootRemoved: teardownStep?.rootRemoved ?? false,
      strayProcessesUnderRoot: teardownStep?.strayProcessesUnderRoot ?? null,
    },
    limits: [
      "First paint is NOT directly observable without GUI hooks. windowVisibleUpperBoundMs is the first poll "
        + "(~1 s cadence, NT-API Get-Process) at which the shell reported a visible main window handle; actual "
        + "pixels appear between window-show and shortly after the WebView2 children load. firstWebviewMs records "
        + "when WebView2 renderer processes (started after t0) first existed. Neither is a renderer paint event.",
      "healthMs and studioMs are 200-responses measured over fresh HTTP sockets at ~100 ms polling resolution. "
        + "Port discovery reads the app's own boot log (proxy.ready origin) with netstat as fallback, so discovery "
        + "adds at most ~2 s of positive bias; the app's self-reported boot timeline is stored per run "
        + "(appReportedBootTimeline) as a cross-check.",
      "WMI/CIM queries stall for ~2 minutes during this app's boot (its inventory satellites saturate the winmgmt "
        + "service), so the process-tree walk runs only after readiness, with a timeout and a path-prefix fallback; "
        + "the method used and its duration are recorded per run. In fallback mode WebView2 processes are "
        + "attributed by start time, which can over-count if another WebView2 app starts in the same window.",
      "Cold means a fresh profile, not a cold OS page cache: the installer wrote the payload minutes before the "
        + "first launch, so disk-cold (post-reboot) startup would be slower than every number here.",
      "Idle CPU is the delta of cumulative process time across the sample window, expressed in percent of ONE "
        + "core; divide by machine.logicalProcessors for whole-machine percent.",
      "The machine was not otherwise quiesced; ambientCpuLoadPercent and freeRamBytes record the background level "
        + "at session start. The owner's real product may be running concurrently.",
      "Only APPDATA is redirected (the rehearsal machinery's proven pattern); LOCALAPPDATA is not, so WebView2 "
        + "may cache under the real LOCALAPPDATA for the throwaway profile.",
      "Measured on a rehearsal-identity twin of the audited artifact (identical staged payload, different "
        + "uninstall GUID/default directory) because installing a production-identity artifact would rewrite the "
        + "real product's uninstall entry — the fleet's install-rehearsal law.",
    ],
  }
  // The receipt must reach disk even when its shape gate fails — losing the
  // raw session data to a validator refusal is worse than shipping a receipt
  // that says, in its own fields, that it is malformed (measured in session 1:
  // the throw here discarded six runs of samples).
  try {
    validatePerformanceReceiptShape(receipt)
    receipt.shapeValid = true
  } catch (error) {
    receipt.shapeValid = false
    receipt.shapeError = error instanceof Error ? error.message : String(error)
  }
  return receipt
}

function finish(steps, receipt, options) {
  const report = receipt ?? {
    schema: "codevalanche.desktop.tauri-performance@1",
    generatedAt: new Date().toISOString(),
    ok: false,
    steps,
  }
  report.ok = steps.every((step) => step.ok) && report.shapeValid !== false
  if (options.evidenceDir) {
    mkdirSync(options.evidenceDir, { recursive: true })
    const receiptPath = path.join(
      options.evidenceDir,
      `tauri-performance-${report.generatedAt.replace(/[:.]/gu, "-")}.json`,
    )
    writeFileSync(receiptPath, `${JSON.stringify(report, null, 2)}\n`, "utf8")
    console.log(`[perf-harness] receipt ${receiptPath}`)
  }
  return report
}

function parseArgs(argv) {
  const parsed = { flags: new Set() }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith("--")) throw new Error(`[perf-harness] invalid_argument:${token}`)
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

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    const args = parseArgs(process.argv.slice(2))
    const report = await runCodevalancheDesktopPerformanceMeasurement({
      installerPath: args.installer,
      buildReceiptPath: args["build-receipt"],
      root: args.root,
      runs: args.runs ? Number(args.runs) : 3,
      idleSeconds: args["idle-seconds"] ? Number(args["idle-seconds"]) : 30,
      cpuWindowSeconds: args["cpu-window-seconds"] ? Number(args["cpu-window-seconds"]) : 10,
      bootBudgetSeconds: args["boot-budget-seconds"] ? Number(args["boot-budget-seconds"]) : 120,
      evidenceDir: args.evidence
        ? path.resolve(args.evidence)
        : path.join(repoRoot, "scratchpad", "claude-fleet-20260830", "agent-g", "evidence"),
      allowInstall: args.flags.has("allow-install"),
    })
    if (!report.ok) process.exitCode = 1
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
