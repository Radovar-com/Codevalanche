import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

export const CODEVALANCHE_PROTECTED_PROCESS_MONITOR_SOURCE = String.raw`
$ErrorActionPreference = 'Stop'
$intervalMs = 25
$seen = New-Object 'System.Collections.Generic.HashSet[string]'
$startedAt = [DateTime]::UtcNow
$last = $null
$firstSample = $null
$lastSample = $null
$samples = 0
$maxGapMs = 0.0
[IO.File]::WriteAllText($env:CODEVALANCHE_MONITOR_READY, $startedAt.ToString('o'))
while (-not (Test-Path -LiteralPath $env:CODEVALANCHE_MONITOR_STOP)) {
  $now = [DateTime]::UtcNow
  [IO.File]::AppendAllText($env:CODEVALANCHE_MONITOR_SAMPLES, ($now.ToString('o') + [Environment]::NewLine))
  if ($null -eq $firstSample) { $firstSample = $now }
  if ($null -ne $last) {
    $gap = ($now - $last).TotalMilliseconds
    if ($gap -gt $maxGapMs) { $maxGapMs = $gap }
  }
  $last = $now
  $lastSample = $now
  $samples += 1
  foreach ($process in [Diagnostics.Process]::GetProcessesByName('Codevalanche Desktop')) {
    $key = [string]$process.Id
    try { $key += ':' + $process.StartTime.ToUniversalTime().Ticks } catch {}
    if ($seen.Contains($key)) { continue }
    [void]$seen.Add($key)
    $details = $null
    $inspectionStatus = 'ok'
    $inspectionError = $null
    try {
      $details = Get-CimInstance Win32_Process -Filter ("ProcessId = " + [int]$process.Id) -ErrorAction Stop
      if ($null -eq $details) { throw 'process details unavailable' }
      if ([string]::IsNullOrWhiteSpace([string]$details.ExecutablePath)) { throw 'executable path unavailable' }
      if ([string]::IsNullOrWhiteSpace([string]$details.CommandLine)) { throw 'command line unavailable' }
    } catch {
      $inspectionStatus = 'unavailable'
      $inspectionError = [string]$_.Exception.Message
    }
    $row = [ordered]@{
      observedAt = $now.ToString('o')
      processId = [int]$process.Id
      processName = 'Codevalanche.exe'
      executablePath = if ($details -and -not [string]::IsNullOrWhiteSpace([string]$details.ExecutablePath)) { [string]$details.ExecutablePath } else { $null }
      commandLine = if ($details -and -not [string]::IsNullOrWhiteSpace([string]$details.CommandLine)) { [string]$details.CommandLine } else { $null }
      inspectionStatus = $inspectionStatus
      inspectionError = $inspectionError
    }
    [IO.File]::AppendAllText($env:CODEVALANCHE_MONITOR_LOG, (($row | ConvertTo-Json -Compress) + [Environment]::NewLine))
  }
  Start-Sleep -Milliseconds $intervalMs
}
$stats = [ordered]@{
  sampleIntervalMs = $intervalMs
  sampleCount = $samples
  maxGapMs = [Math]::Round($maxGapMs, 3)
  firstSampleAt = if ($firstSample) { $firstSample.ToString('o') } else { $null }
  lastSampleAt = if ($lastSample) { $lastSample.ToString('o') } else { $null }
}
[IO.File]::WriteAllText($env:CODEVALANCHE_MONITOR_STATS, ($stats | ConvertTo-Json -Compress))
`

export async function startCodevalancheProtectedProcessMonitor(options = {}) {
  if (process.platform !== "win32") throw new Error("protected_process_monitor_windows_required")
  const root = mkdtempSync(path.join(tmpdir(), "cv-ub-monitor-"))
  const readyPath = path.join(root, "ready.txt")
  const stopPath = path.join(root, "stop.txt")
  const logPath = path.join(root, "events.jsonl")
  const samplesPath = path.join(root, "samples.jsonl")
  const statsPath = path.join(root, "stats.json")
  const monitorStartedAt = new Date().toISOString()
  let child
  let childSpawnError = null
  try {
    child = (options.spawn || spawn)("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      CODEVALANCHE_PROTECTED_PROCESS_MONITOR_SOURCE,
    ], {
      env: {
        ...process.env,
        CODEVALANCHE_MONITOR_READY: readyPath,
        CODEVALANCHE_MONITOR_STOP: stopPath,
        CODEVALANCHE_MONITOR_LOG: logPath,
        CODEVALANCHE_MONITOR_SAMPLES: samplesPath,
        CODEVALANCHE_MONITOR_STATS: statsPath,
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })
    child.on("error", (error) => { childSpawnError ??= error })
  } catch (error) {
    return finalizeCodevalancheProtectedProcessMonitor({
      collect: async () => { throw error },
      cleanup: async () => rmOwnedRoot(root),
    })
  }
  let stderr = ""
  child.stderr?.on("data", (chunk) => { stderr += String(chunk) })
  const cleanup = () => cleanupMonitorProcessAndRoot(child, root)
  try {
    await waitFor(() => childSpawnError !== null || existsSync(readyPath) || child.exitCode !== null, 20_000)
    if (childSpawnError) throw childSpawnError
    if (!existsSync(readyPath)) {
      throw new Error(`protected_process_monitor_start_failed:${stderr.trim().slice(0, 300)}`)
    }
    const readyAt = canonicalizePowerShellTimestamp(readFileSync(readyPath, "utf8").trim())
    let stopped = false
    return Object.freeze({
      root,
      startedAt: monitorStartedAt,
      readyAt,
      async stop() {
        if (stopped) throw new Error("protected_process_monitor_already_stopped")
        stopped = true
        return finalizeCodevalancheProtectedProcessMonitor({
          collect: async () => {
            if (childSpawnError) throw childSpawnError
            await new Promise((resolve) => setTimeout(resolve, 75))
            if (childSpawnError) throw childSpawnError
            writeFileSync(stopPath, "stop", "utf8")
            try {
              await waitFor(() => childSpawnError !== null || child.exitCode !== null, 20_000)
            } catch {
              throw new Error("protected_process_monitor_stop_timeout")
            }
            if (childSpawnError) throw childSpawnError
            if (child.exitCode !== 0) {
              throw new Error(`protected_process_monitor_failed:${stderr.trim().slice(0, 300)}`)
            }
            if (!existsSync(statsPath)) throw new Error("protected_process_monitor_stats_missing")
            let stats
            try { stats = JSON.parse(readFileSync(statsPath, "utf8")) } catch {
              throw new Error("protected_process_monitor_stats_malformed")
            }
            let samples
            try {
              samples = parseJsonLines(samplesPath, (line) => canonicalizePowerShellTimestamp(line))
            } catch {
              throw new Error("protected_process_monitor_samples_malformed")
            }
            let events
            try {
              events = parseJsonLines(logPath, (line) => {
                const event = JSON.parse(line)
                event.observedAt = canonicalizePowerShellTimestamp(event.observedAt)
                return event
              })
            } catch {
              throw new Error("protected_process_monitor_events_malformed")
            }
            if (stats.sampleIntervalMs !== 25 || stats.sampleCount !== samples.length) {
              throw new Error("protected_process_monitor_stats_inconsistent")
            }
            const summary = summarizeMonitorSamples(samples)
            const evidence = {
              mechanism: "Process.GetProcessesByName@25ms",
              startedAt: monitorStartedAt,
              readyAt,
              stoppedAt: new Date().toISOString(),
              sampleIntervalMs: 25,
              sampleCount: samples.length,
              maxGapMs: summary.maxGapMs,
              firstSampleAt: samples[0] ?? null,
              lastSampleAt: samples.at(-1) ?? null,
              samples,
              events,
              logSha256: monitorCanonicalLogSha256(samples, events),
            }
            if (typeof options.evaluateEvidence === "function") options.evaluateEvidence(evidence)
            return evidence
          },
          cleanup,
        })
      },
    })
  } catch (error) {
    return finalizeCodevalancheProtectedProcessMonitor({
      collect: async () => { throw error },
      cleanup,
    })
  }
}

export async function finalizeCodevalancheProtectedProcessMonitor({ collect, cleanup }) {
  let primaryError = null
  let evidence
  try {
    evidence = await collect()
  } catch (error) {
    primaryError = error
  }
  const cleanupErrors = []
  try {
    await cleanup()
  } catch (error) {
    cleanupErrors.push(...(Array.isArray(error?.cleanupErrors) ? error.cleanupErrors : [error]))
  }
  if (primaryError || cleanupErrors.length > 0) {
    const error = new Error(
      `protected_process_monitor_finalize_failed:primary=${primaryError?.message || "none"}`
      + `:cleanup=${cleanupErrors.map((entry) => entry.message).join("|") || "none"}`,
      { cause: primaryError || cleanupErrors[0] },
    )
    error.primaryError = primaryError
    error.cleanupErrors = cleanupErrors
    throw error
  }
  return evidence
}

export async function withCodevalancheProtectedProcessMonitor(options, run) {
  const monitor = await startCodevalancheProtectedProcessMonitor(options)
  let primaryError = null
  let value
  try {
    value = await run({ startedAt: monitor.startedAt, readyAt: monitor.readyAt })
  } catch (error) {
    primaryError = error
  }
  let evidence = null
  let monitorError = null
  try {
    evidence = await monitor.stop()
  } catch (error) {
    monitorError = error
  }
  if (primaryError || monitorError) {
    const error = new Error(
      `protected_process_monitor_interval_failed:primary=${primaryError?.message || "none"}`
      + `:monitor=${monitorError?.message || "none"}`,
      { cause: primaryError || monitorError },
    )
    error.primaryError = primaryError
    error.cleanupErrors = monitorError ? [monitorError] : []
    throw error
  }
  return { value, evidence }
}

function parseJsonLines(filePath, parse) {
  if (!existsSync(filePath)) return []
  return readFileSync(filePath, "utf8").split(/\r?\n/u).filter(Boolean).map(parse)
}

function summarizeMonitorSamples(samples) {
  let maxGapMs = 0
  for (let index = 1; index < samples.length; index += 1) {
    maxGapMs = Math.max(maxGapMs, Date.parse(samples[index]) - Date.parse(samples[index - 1]))
  }
  return { maxGapMs }
}

function monitorCanonicalLogSha256(samples, events) {
  const lines = [
    ...samples.map((observedAt) => canonical({ kind: "sample", observedAt })),
    ...events.map((event) => canonical({ kind: "event", ...event })),
  ]
  return createHash("sha256").update(`${lines.join("\n")}\n`, "utf8").digest("hex")
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) =>
      `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`
  }
  return JSON.stringify(value)
}

function canonicalizePowerShellTimestamp(value) {
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) throw new Error("protected_process_monitor_timestamp_invalid")
  return new Date(parsed).toISOString()
}

async function cleanupMonitorProcessAndRoot(child, root) {
  const errors = []
  try {
    if (child.exitCode === null) {
      child.kill()
      try { await waitFor(() => child.exitCode !== null, 5_000) } catch (error) { errors.push(error) }
    }
  } catch (error) {
    errors.push(error)
  }
  try { rmOwnedRoot(root) } catch (error) { errors.push(error) }
  if (errors.length > 0) {
    const error = new Error(`protected_process_monitor_cleanup_failed:${errors.map((entry) => entry.message).join("|")}`)
    error.cleanupErrors = errors
    throw error
  }
}

function rmOwnedRoot(root) {
  const resolved = path.resolve(root)
  const scratch = path.resolve(tmpdir())
  if (!resolved.startsWith(`${scratch}${path.sep}`) || !path.basename(resolved).startsWith("cv-ub-monitor-")) {
    throw new Error("protected_process_monitor_root_not_owned")
  }
  rmSync(resolved, { recursive: true, force: true })
  if (existsSync(resolved)) throw new Error("protected_process_monitor_root_cleanup_incomplete")
}

async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("protected_process_monitor_timeout")
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}
