import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { auditProfile, DEFAULT_THRESHOLDS } from "./audit-profile.mjs"
import { runCdpUiProbes, sampleWindowsIdleCpu } from "./cdp-probes.mjs"

function parseArgs(argv) {
  const args = {
    profile: null,
    cdpUrl: null,
    pid: null,
    idleSeconds: 10,
    maxIdleCpu: 2.0,
    maxWakes: DEFAULT_THRESHOLDS.maxCoordinatorWakes,
    maxHandoffChars: DEFAULT_THRESHOLDS.maxHandoffContextChars,
    outDir: null,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i]
    const next = argv[i + 1]
    if (key === "--profile" && next) { args.profile = next; i += 1 }
    else if (key === "--cdp-url" && next) { args.cdpUrl = next; i += 1 }
    else if (key === "--pid" && next) { args.pid = Number.parseInt(next, 10); i += 1 }
    else if (key === "--idle-seconds" && next) { args.idleSeconds = Number.parseInt(next, 10); i += 1 }
    else if (key === "--max-idle-cpu" && next) { args.maxIdleCpu = Number.parseFloat(next); i += 1 }
    else if (key === "--max-wakes" && next) { args.maxWakes = Number.parseInt(next, 10); i += 1 }
    else if (key === "--max-handoff-chars" && next) { args.maxHandoffChars = Number.parseInt(next, 10); i += 1 }
    else if (key === "--out" && next) { args.outDir = next; i += 1 }
  }
  return args
}

export function renderMarkdownVerdict(report) {
  const badge = report.passed ? "PASS (VERDE)" : "FAIL (ROSU)"
  const lines = [
    `# QA Sentinel Verdict · ${badge}`,
    "",
    `- **Generated:** ${report.generatedAt}`,
    `- **Profile:** ${report.profile?.profileDir ?? "not specified"}`,
    `- **CDP Endpoint:** ${report.cdp?.metrics?.cdpUrl ?? "not specified"}`,
    "",
    "## Findings",
  ]
  if (report.findings.length === 0) {
    lines.push("- Zero violations detected across all active probes.")
  } else {
    for (const f of report.findings) {
      lines.push(`- **[${f.severity.toUpperCase()}] \`${f.code}\`**: ${f.message}`)
    }
  }
  if (report.cpu && !report.cpu.skipped) {
    lines.push("", "## Idle CPU Sample", `- **${report.cpu.cpuPercentOfOneCore}%** of 1 logical core over ${report.cpu.elapsedSec}s (${report.cpu.processCount} processes)`)
  }
  lines.push("")
  return lines.join("\n")
}

export async function runSentinel(options) {
  const thresholds = {
    ...DEFAULT_THRESHOLDS,
    maxCoordinatorWakes: options.maxWakes ?? DEFAULT_THRESHOLDS.maxCoordinatorWakes,
    maxHandoffContextChars: options.maxHandoffChars ?? DEFAULT_THRESHOLDS.maxHandoffContextChars,
  }
  const report = {
    generatedAt: new Date().toISOString(),
    passed: true,
    profile: null,
    cdp: null,
    cpu: null,
    findings: [],
  }

  if (options.profile) {
    report.profile = auditProfile(options.profile, thresholds)
    report.findings.push(...report.profile.findings)
  }

  if (options.cdpUrl) {
    report.cdp = await runCdpUiProbes({
      cdpUrl: options.cdpUrl,
      screenshotDir: options.outDir ? path.join(options.outDir, "screenshots") : null,
    })
    report.findings.push(...report.cdp.findings)
  }

  if (Number.isInteger(options.pid) && options.pid > 0) {
    report.cpu = sampleWindowsIdleCpu(options.pid, options.idleSeconds ?? 10)
    if (!report.cpu.skipped && report.cpu.cpuPercentOfOneCore > (options.maxIdleCpu ?? 2.0)) {
      report.findings.push({
        code: "idle_cpu_exceeded",
        severity: "fail",
        message: `Idle CPU ${report.cpu.cpuPercentOfOneCore}% exceeded threshold ${options.maxIdleCpu ?? 2.0}%`,
      })
    }
  }

  report.passed = report.findings.every((f) => f.severity !== "fail")

  if (options.outDir) {
    mkdirSync(options.outDir, { recursive: true })
    writeFileSync(path.join(options.outDir, "sentinel-report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8")
    writeFileSync(path.join(options.outDir, "SENTINEL-VERDICT.md"), renderMarkdownVerdict(report), "utf8")
  }

  return report
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/u, "$1"))
if (isMain) {
  const args = parseArgs(process.argv.slice(2))
  if (!args.profile && !args.cdpUrl && !args.pid) {
    console.error("Usage: node tools/qa-sentinel/sentinel.mjs [--profile <dir>] [--cdp-url <http://127.0.0.1:9222>] [--pid <pid>] [--out <dir>]")
    process.exit(2)
  }
  const report = await runSentinel(args)
  console.log(renderMarkdownVerdict(report))
  process.exit(report.passed ? 0 : 1)
}
