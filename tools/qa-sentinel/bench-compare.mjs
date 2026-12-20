import { execFileSync, spawn } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { auditProfile } from "./audit-profile.mjs"
import { sampleWindowsIdleCpu } from "./cdp-probes.mjs"

/**
 * Pure parser for Codevalanche's boot milestone journal (`boot.jsonl` / `boot-*.jsonl`).
 * Extracts wall-clock deltas (ms) from process start to window creation, first UI frame,
 * and Studio ready — never invents values when milestones are absent.
 */
export function parseBootMilestones(jsonlText) {
  let startMs = null
  let windowCreatedMs = null
  let firstFrameMs = null
  let studioReadyMs = null

  for (const line of String(jsonlText || "").split(/\r?\n/u)) {
    if (!line.trim()) continue
    let ev
    try {
      ev = JSON.parse(line)
    } catch {
      continue
    }
    const ts = typeof ev.ts === "number" ? ev.ts : typeof ev.ts === "string" ? Date.parse(ev.ts) : Number.NaN
    const elapsed = Number(ev.elapsedMs ?? ev.elapsed_ms ?? Number.NaN)
    const stage = String(ev.stage ?? ev.event ?? ev.name ?? "").toLowerCase()
    const phase = String(ev.phase ?? ev.status ?? "").toLowerCase()
    const combined = `${stage} ${phase}`

    if (Number.isFinite(ts) && startMs === null) startMs = ts
    const relMs = Number.isFinite(elapsed)
      ? elapsed
      : Number.isFinite(ts) && startMs !== null
        ? Math.max(0, ts - startMs)
        : null
    if (relMs === null) continue

    if (windowCreatedMs === null && (combined.includes("window.created") || combined.includes("window_created") || combined.includes("main_window_ready"))) {
      windowCreatedMs = Math.round(relMs * 100) / 100
    }
    if (firstFrameMs === null && (combined.includes("first_frame") || combined.includes("first-frame") || combined.includes("ui.first_paint") || combined.includes("first_paint"))) {
      firstFrameMs = Math.round(relMs * 100) / 100
    }
    if (studioReadyMs === null && (combined.includes("studio.ready") || combined.includes("studio_loaded") || combined.includes("studio.loaded") || combined.includes("composer.ready"))) {
      studioReadyMs = Math.round(relMs * 100) / 100
    }
  }

  return { windowCreatedMs, firstFrameMs, studioReadyMs }
}

/**
 * The app's own start journal is `<profile>/logs/main.log` (desktop/src-tauri/src/logging.rs): one line a
 * milestone, `<utc> +<ms>ms [info] [codevalanche-desktop] boot.<event> {"event":…,"elapsedMs":…,"outcome":…}`.
 * It writes no `boot.jsonl`, so reading only that file left the three start times empty (found 8 Dec 2026).
 * Times are ms from the process start: the line's `elapsedMs`, or its `+<ms>ms` when the details were cut.
 * A log that holds several starts answers for the last one. A milestone the log lacks stays null.
 */
const MAIN_LOG_MILESTONES = { "window.created": "windowCreatedMs", "main.first-paint": "firstFrameMs", "studio.interactive": "studioReadyMs" }
const MAIN_LOG_BOOT_LINE = /^\S+ \+(\d+(?:\.\d+)?)ms \[[a-z]+\] \[[^\]]+\] boot\.([A-Za-z0-9_.-]+)(?: (\{.*\}))?\s*$/u

export function parseMainLogMilestones(logText) {
  let found = { windowCreatedMs: null, firstFrameMs: null, studioReadyMs: null }
  for (const line of String(logText || "").split(/\r?\n/u)) {
    const match = MAIN_LOG_BOOT_LINE.exec(line)
    if (!match) continue
    const [, prefixMs, event, details] = match
    if (event === "main.start") found = { windowCreatedMs: null, firstFrameMs: null, studioReadyMs: null }
    const field = MAIN_LOG_MILESTONES[event]
    if (!field || found[field] !== null) continue
    let record = null
    try { record = details ? JSON.parse(details) : null } catch { record = null }
    if (record && typeof record.outcome === "string" && record.outcome !== "ok") continue
    const ms = record && typeof record.elapsedMs === "number" && Number.isFinite(record.elapsedMs) ? record.elapsedMs : Number.parseFloat(prefixMs)
    found[field] = Math.round(ms * 100) / 100
  }
  return found
}

/** One launch's start times: the app's main.log; `boot.jsonl` only for a build that still wrote one. */
export function readLaunchMilestones(profileDir) {
  const logs = path.join(profileDir, "logs")
  const mainLog = path.join(logs, "main.log"), bootLog = path.join(logs, "boot.jsonl")
  if (existsSync(mainLog)) return parseMainLogMilestones(readFileSync(mainLog, "utf8"))
  if (existsSync(bootLog)) return parseBootMilestones(readFileSync(bootLog, "utf8"))
  return { windowCreatedMs: null, firstFrameMs: null, studioReadyMs: null }
}

export function median(values) {
  const nums = values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b)
  if (nums.length === 0) return null
  const mid = Math.floor(nums.length / 2)
  const val = nums.length % 2 === 0 ? (nums[mid - 1] + nums[mid]) / 2 : nums[mid]
  return Math.round(val * 100) / 100
}

export function summarizeRuns(runs) {
  return {
    count: runs.length,
    windowCreatedMs: median(runs.map((r) => r.windowCreatedMs)),
    firstFrameMs: median(runs.map((r) => r.firstFrameMs)),
    studioReadyMs: median(runs.map((r) => r.studioReadyMs)),
    workingSetMb: median(runs.map((r) => r.workingSetMb)),
    idleCpuPct: median(runs.map((r) => r.idleCpuPct)),
    sentinelPassed: runs.every((r) => r.sentinelPassed !== false),
  }
}

export function pctDelta(base, candidate) {
  if (typeof base !== "number" || typeof candidate !== "number" || !Number.isFinite(base) || !Number.isFinite(candidate) || base === 0) {
    return null
  }
  return Math.round(((candidate - base) / base) * 10_000) / 100
}

export function compareCandidates(baseline, candidate) {
  const b = summarizeRuns(baseline.runs)
  const c = summarizeRuns(candidate.runs)
  return {
    baselineLabel: baseline.label,
    candidateLabel: candidate.label,
    baseline: b,
    candidate: c,
    deltasPct: {
      windowCreatedMs: pctDelta(b.windowCreatedMs, c.windowCreatedMs),
      firstFrameMs: pctDelta(b.firstFrameMs, c.firstFrameMs),
      studioReadyMs: pctDelta(b.studioReadyMs, c.studioReadyMs),
      workingSetMb: pctDelta(b.workingSetMb, c.workingSetMb),
      idleCpuPct: pctDelta(b.idleCpuPct, c.idleCpuPct),
    },
  }
}

export function renderBenchMarkdown(comparison) {
  const fmt = (v, unit) => (v === null || v === undefined ? "n/a" : `${v} ${unit}`)
  const fmtDelta = (d) => (d === null || d === undefined ? "n/a" : `${d > 0 ? "+" : ""}${d}%`)
  const rows = [
    ["Window created (median)", fmt(comparison.baseline.windowCreatedMs, "ms"), fmt(comparison.candidate.windowCreatedMs, "ms"), fmtDelta(comparison.deltasPct.windowCreatedMs)],
    ["First UI frame (median)", fmt(comparison.baseline.firstFrameMs, "ms"), fmt(comparison.candidate.firstFrameMs, "ms"), fmtDelta(comparison.deltasPct.firstFrameMs)],
    ["Studio loaded (median)", fmt(comparison.baseline.studioReadyMs, "ms"), fmt(comparison.candidate.studioReadyMs, "ms"), fmtDelta(comparison.deltasPct.studioReadyMs)],
    ["Process-tree RAM (median)", fmt(comparison.baseline.workingSetMb, "MB"), fmt(comparison.candidate.workingSetMb, "MB"), fmtDelta(comparison.deltasPct.workingSetMb)],
    ["Idle CPU % of 1 core (median)", fmt(comparison.baseline.idleCpuPct, "%"), fmt(comparison.candidate.idleCpuPct, "%"), fmtDelta(comparison.deltasPct.idleCpuPct)],
    ["QA Sentinel (0 tokens)", comparison.baseline.sentinelPassed ? "PASS" : "FAIL", comparison.candidate.sentinelPassed ? "PASS" : "FAIL", "—"],
  ]
  return [
    `# Zero-Token Benchmark · ${comparison.candidateLabel} vs ${comparison.baselineLabel}`,
    "",
    `- **Runs per build (interleaved A/B):** ${comparison.baseline.count} vs ${comparison.candidate.count}`,
    "",
    `| Metric | ${comparison.baselineLabel} | ${comparison.candidateLabel} | Delta |`,
    "|---|---:|---:|---:|",
    ...rows.map((r) => `| ${r[0]} | ${r[1]} | ${r[2]} | ${r[3]} |`),
    "",
  ].join("\n")
}

export function sampleWindowsTreeMemoryMb(rootPid) {
  if (process.platform !== "win32" || !Number.isInteger(rootPid) || rootPid <= 0) return null
  const script = `
    $root = ${rootPid}
    $all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId
    $ids = New-Object 'System.Collections.Generic.HashSet[int]'
    [void]$ids.Add($root)
    $changed = $true
    while ($changed) {
      $changed = $false
      foreach ($p in $all) {
        if ($ids.Contains([int]$p.ParentProcessId) -and -not $ids.Contains([int]$p.ProcessId)) {
          [void]$ids.Add([int]$p.ProcessId)
          $changed = $true
        }
      }
    }
    $bytes = 0L
    foreach ($id in $ids) {
      try { $bytes += (Get-Process -Id $id -ErrorAction Stop).WorkingSet64 } catch {}
    }
    [Math]::Round($bytes / 1MB, 1)
  `
  const raw = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    timeout: 15_000,
  }).trim()
  const val = Number.parseFloat(raw)
  return Number.isFinite(val) ? val : null
}

function killWindowsTree(rootPid) {
  if (process.platform !== "win32" || !Number.isInteger(rootPid) || rootPid <= 0) return
  try {
    execFileSync("taskkill.exe", ["/PID", String(rootPid), "/T", "/F"], { stdio: "ignore", timeout: 10_000 })
  } catch {
    // Already exited
  }
}

async function runSingleLaunch({ exePath, profileDir, settleSec, idleSec }) {
  mkdirSync(profileDir, { recursive: true })
  const child = spawn(exePath, [], {
    env: {
      ...process.env,
      CREATOR_DESKTOP_PROFILE_DIR: profileDir,
      CODEVALANCHE_DESKTOP_PROFILE_DIR: profileDir,
      CODEVALANCHE_DISABLE_MASCOT: "1",
    },
    stdio: "ignore",
    windowsHide: false,
  })
  try {
    await new Promise((r) => setTimeout(r, Math.max(2, settleSec) * 1000))
    const workingSetMb = sampleWindowsTreeMemoryMb(child.pid)
    const cpu = sampleWindowsIdleCpu(child.pid, Math.max(2, idleSec))
    killWindowsTree(child.pid)
    await new Promise((r) => setTimeout(r, 800))

    const milestones = readLaunchMilestones(profileDir)
    const sentinel = auditProfile(profileDir)
    return {
      ...milestones,
      workingSetMb,
      idleCpuPct: cpu.skipped ? null : cpu.cpuPercentOfOneCore,
      sentinelPassed: sentinel.passed,
      sentinelFindings: sentinel.findings,
    }
  } finally {
    killWindowsTree(child.pid)
  }
}

function parseCli(argv) {
  const opts = {
    baseExe: null,
    baseLabel: "baseline",
    candExe: null,
    candLabel: "candidate",
    runs: 4,
    settleSec: 8,
    idleSec: 6,
    labRoot: null,
    outDir: null,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i]
    const v = argv[i + 1]
    if (k === "--base-exe" && v) { opts.baseExe = v; i += 1 }
    else if (k === "--base-label" && v) { opts.baseLabel = v; i += 1 }
    else if (k === "--cand-exe" && v) { opts.candExe = v; i += 1 }
    else if (k === "--cand-label" && v) { opts.candLabel = v; i += 1 }
    else if (k === "--runs" && v) { opts.runs = Math.max(1, Number.parseInt(v, 10) || 4); i += 1 }
    else if (k === "--settle-sec" && v) { opts.settleSec = Math.max(2, Number.parseInt(v, 10) || 8); i += 1 }
    else if (k === "--idle-sec" && v) { opts.idleSec = Math.max(2, Number.parseInt(v, 10) || 6); i += 1 }
    else if (k === "--lab-root" && v) { opts.labRoot = v; i += 1 }
    else if (k === "--out" && v) { opts.outDir = v; i += 1 }
  }
  return opts
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/u, "$1"))
if (isMain) {
  const opts = parseCli(process.argv.slice(2))
  if (!opts.baseExe || !opts.candExe || !opts.labRoot || !opts.outDir) {
    console.error("Usage: node tools/qa-sentinel/bench-compare.mjs --base-exe <exe> --cand-exe <exe> --lab-root <dir> --out <dir> [--base-label 1.1.79] [--cand-label 1.1.81.1] [--runs 4]")
    process.exit(2)
  }
  const baseRuns = []
  const candRuns = []
  for (let i = 0; i < opts.runs; i += 1) {
    const order = i % 2 === 0
      ? [{ bucket: baseRuns, exe: opts.baseExe, tag: `base-${i}` }, { bucket: candRuns, exe: opts.candExe, tag: `cand-${i}` }]
      : [{ bucket: candRuns, exe: opts.candExe, tag: `cand-${i}` }, { bucket: baseRuns, exe: opts.baseExe, tag: `base-${i}` }]
    for (const step of order) {
      const profileDir = path.join(opts.labRoot, `bench-${step.tag}-${Date.now()}`)
      const sample = await runSingleLaunch({
        exePath: step.exe,
        profileDir,
        settleSec: opts.settleSec,
        idleSec: opts.idleSec,
      })
      step.bucket.push(sample)
      rmSync(profileDir, { recursive: true, force: true })
    }
  }
  const comparison = compareCandidates(
    { label: opts.baseLabel, runs: baseRuns },
    { label: opts.candLabel, runs: candRuns },
  )
  mkdirSync(opts.outDir, { recursive: true })
  writeFileSync(path.join(opts.outDir, "bench-compare.json"), `${JSON.stringify({ comparison, baseRuns, candRuns }, null, 2)}\n`, "utf8")
  const md = renderBenchMarkdown(comparison)
  writeFileSync(path.join(opts.outDir, "BENCH-COMPARE.md"), md, "utf8")
  console.log(md)
}
