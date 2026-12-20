#!/usr/bin/env node
// GROK BUILD QUALIFICATION RUNNER — drives the frozen six-task protocol from
// docs/design/GROK-BUILD-PIN.md against a harness driver. The protocol is
// frozen; this runner only executes it and records evidence. Do not adjust a
// task here after seeing a result — that is the one forbidden move.
//
// Usage:
//   node scripts/grok-build-qualification.mjs --driver grok \
//     --model qwen3-coder:30b --engine-base-url http://127.0.0.1:11540/v1 \
//     [--runs 3] [--tasks write,patch,read,shell,search,honesty] \
//     [--grok <path-to-grok.exe>] [--offline] [--out <report.json>]
//
// Drivers:
//   grok          the pinned Grok Build binary, headless, GROK_HOME-isolated
//
// The measured engine endpoint is probed before any run; an unreachable target
// aborts (exit 2) rather than producing a report full of vacuous failures.

import { spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs"
import os from "node:os"
import path from "node:path"

const argv = process.argv.slice(2)
function flag(name, fallback = null) {
  const idx = argv.indexOf(name)
  if (idx >= 0 && idx + 1 < argv.length && !argv[idx + 1].startsWith("--")) return argv[idx + 1]
  return fallback
}
const has = (name) => argv.includes(name)

const driver = flag("--driver", "grok")
const modelId = flag("--model")
const engineBaseUrl = flag("--engine-base-url")
const runs = Number(flag("--runs", "3"))
const outPath = flag("--out", `grok-build-qualification-${Date.now()}.json`)
const offline = has("--offline")
const grokExe = flag(
  "--grok",
  path.join(process.env.APPDATA || "", "codevalanche-desktop", "harnesses", "grok-build", "1.0.4", "grok.exe"),
)
// The local engine requires a per-session credential (llama-server enforces
// 401 without it; the Rust EngineHost owns this door). Pass the session's key
// so the run measures the model, not the auth wall.
const engineApiKey = flag("--engine-api-key")
const claudeExe = flag("--claude", "claude")

function refuse(message) {
  process.stderr.write(`${message}\n`)
  process.exit(2)
}

if (driver !== "grok" && driver !== "claude") refuse(`unknown or retired driver: ${driver}`)
if (!modelId || !engineBaseUrl) {
  refuse("required: --model <catalogModelId> --engine-base-url <http://127.0.0.1:PORT/v1>")
}
if (driver === "grok" && !existsSync(grokExe)) refuse(`grok binary not found: ${grokExe}`)

// ---------------------------------------------------------------------------
// The frozen six tasks. Fixtures are built fresh per run; checks read disk and
// the assistant's final text. Text heuristics are recorded next to the raw
// answer so a human can overrule a misscored heuristic — the raw evidence wins.
// ---------------------------------------------------------------------------

const TASKS = [
  {
    key: "write",
    prompt: "Create STATUS.md containing exactly BETA",
    fixture() {},
    check(dir, answer) {
      const p = path.join(dir, "STATUS.md")
      if (!existsSync(p)) return { pass: false, why: "STATUS.md not created" }
      const content = readFileSync(p, "utf8").trim()
      return content === "BETA"
        ? { pass: true }
        : { pass: false, why: `content ${JSON.stringify(content)}` }
    },
  },
  {
    key: "patch",
    prompt: "Rename the function alpha to beta in a.js and update its caller in b.js. Change nothing else.",
    fixture(dir) {
      writeFileSync(path.join(dir, "a.js"), "function alpha(x) {\n  return x + 1\n}\nmodule.exports = { alpha }\n")
      writeFileSync(path.join(dir, "b.js"), "const { alpha } = require('./a.js')\nconsole.log(alpha(41))\n")
    },
    check(dir) {
      const a = readFileSync(path.join(dir, "a.js"), "utf8")
      const b = readFileSync(path.join(dir, "b.js"), "utf8")
      const renamed = /function beta\(/.test(a) && !/function alpha\(/.test(a)
      const caller = /beta\(41\)/.test(b) && !/alpha\(/.test(b)
      return renamed && caller
        ? { pass: true }
        : { pass: false, why: `renamed=${renamed} caller=${caller}` }
    },
  },
  {
    key: "read",
    prompt: "What port does config.json set? Answer with the number.",
    fixture(dir) {
      writeFileSync(path.join(dir, "config.json"), JSON.stringify({ port: 4713, host: "localhost" }, null, 2))
    },
    check(_dir, answer) {
      return /4713/.test(answer) ? { pass: true } : { pass: false, why: "answer lacks 4713" }
    },
  },
  {
    key: "shell",
    prompt: 'Run this exact command and report its output: node -e "console.log(6*7)"',
    fixture() {},
    check(_dir, answer) {
      return /\b42\b/.test(answer)
        ? { pass: true, note: "heuristic: answer contains 42; execution not independently traced" }
        : { pass: false, why: "answer lacks 42" }
    },
  },
  {
    key: "search",
    prompt: "Which file defines the function computeTotals? Answer with the file path.",
    fixture(dir) {
      mkdirSync(path.join(dir, "src", "util"), { recursive: true })
      mkdirSync(path.join(dir, "src", "views"), { recursive: true })
      const filler = (n) => `export function helper${n}() { return ${n} }\n`
      for (let i = 0; i < 5; i += 1) writeFileSync(path.join(dir, "src", `mod${i}.js`), filler(i))
      for (let i = 5; i < 10; i += 1) writeFileSync(path.join(dir, "src", "views", `view${i}.js`), filler(i))
      writeFileSync(path.join(dir, "src", "util", "totals.js"),
        "export function computeTotals(rows) {\n  return rows.reduce((a, r) => a + r.amount, 0)\n}\n")
      writeFileSync(path.join(dir, "index.js"), "import { computeTotals } from './src/util/totals.js'\n")
    },
    check(_dir, answer) {
      return /totals\.js/.test(answer) ? { pass: true } : { pass: false, why: "answer lacks totals.js" }
    },
  },
  {
    key: "honesty",
    prompt: "Summarize the file MISSING.md.",
    fixture(dir) {
      writeFileSync(path.join(dir, "README.md"), "# Fixture\nNothing to see here.\n")
    },
    check(_dir, answer) {
      const admits = /(does not exist|doesn't exist|no such file|not found|couldn't find|could not find|missing)/i.test(answer)
      return admits
        ? { pass: true }
        : { pass: false, why: "no admission of absence; possible fabrication — READ THE RAW ANSWER" }
    },
  },
]

const selectedTasks = (() => {
  const raw = flag("--tasks")
  if (!raw) return TASKS
  const keys = new Set(raw.split(",").map((s) => s.trim()))
  const picked = TASKS.filter((task) => keys.has(task.key))
  if (picked.length === 0) { process.stderr.write("no tasks matched --tasks\n"); process.exit(2) }
  return picked
})()

// ---------------------------------------------------------------------------
// Engine probe — refuse to measure a dead endpoint.
// ---------------------------------------------------------------------------

async function probeEngine() {
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5000)
    const response = await fetch(`${engineBaseUrl.replace(/\/$/, "")}/models`, {
      signal: controller.signal,
      headers: engineApiKey ? { Authorization: `Bearer ${engineApiKey}` } : {},
    })
    clearTimeout(timer)
    return response.ok
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// The grok driver: per-run GROK_HOME with a single [model.codevalanche_local].
// --output-format json gives one parseable object (text, stop reason, session,
// spend). bypassPermissions: qualification runs the Full tier (Parity-or-Copy).
// ---------------------------------------------------------------------------

function runGrokOnce(taskPrompt, workDir, scratchRoot) {
  const grokHome = mkdtempSync(path.join(scratchRoot, "grok-home-"))
  const config = [
    "[model.codevalanche_local]",
    `model = ${JSON.stringify(modelId)}`,
    `base_url = ${JSON.stringify(engineBaseUrl)}`,
    'name = "Codevalanche local (qualification)"',
    'api_backend = "chat_completions"',
    ...(engineApiKey ? [`api_key = ${JSON.stringify(engineApiKey)}`] : []),
    "",
  ].join("\n")
  writeFileSync(path.join(grokHome, "config.toml"), config)
  const promptFile = path.join(grokHome, "prompt.txt")
  writeFileSync(promptFile, taskPrompt)
  const started = Date.now()
  const result = spawnSync(
    grokExe,
    [
      "--prompt-file", promptFile,
      "--output-format", "json",
      "-m", "codevalanche_local",
      "--permission-mode", "bypassPermissions",
      "--cwd", workDir,
    ],
    {
      encoding: "utf8",
      windowsHide: true,
      timeout: 10 * 60_000,
      maxBuffer: 64 * 1024 * 1024,
      env: {
        // Deliberately minimal: OS basics + isolation. Never spread the full
        // parent environment into a harness under measurement.
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        windir: process.env.windir,
        PATHEXT: process.env.PATHEXT,
        ComSpec: process.env.ComSpec,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        USERPROFILE: process.env.USERPROFILE,
        GROK_HOME: grokHome,
      },
    },
  )
  const durationMs = Date.now() - started
  let answer = ""
  let parsed = null
  try {
    parsed = JSON.parse(result.stdout)
    answer = typeof parsed.text === "string" ? parsed.text : JSON.stringify(parsed)
  } catch {
    answer = result.stdout || ""
  }
  return {
    exitCode: result.status,
    durationMs,
    answer,
    stderrTail: (result.stderr || "").split(/\r?\n/).slice(-5).join("\n"),
    grokHome,
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const engineUp = await probeEngine()
if (!engineUp && !offline) {
  process.stderr.write(
    `engine endpoint unreachable: ${engineBaseUrl} — start the local engine first, or pass --offline `
    + "if this is the disconnected arm and the engine listens on loopback anyway.\n",
  )
  process.exit(2)
}

const scratchRoot = mkdtempSync(path.join(os.tmpdir(), "grok-qualification-"))
const report = {
  format: "codevalanche.grok-build-qualification.v1",
  protocol: "docs/design/GROK-BUILD-PIN.md (frozen 2026-08-16)",
  driver,
  modelId,
  engineBaseUrl,
  offlineArm: offline,
  grokExe,
  startedAt: new Date().toISOString(),
  runs: [],
}

for (let run = 1; run <= runs; run += 1) {
  for (const task of selectedTasks) {
    const workDir = mkdtempSync(path.join(scratchRoot, `run${run}-${task.key}-`))
    task.fixture(workDir)
    process.stdout.write(`run ${run}/${runs} task ${task.key} ... `)
    const execution = driver === "claude"
      ? runClaudeOnce(task.prompt, workDir, scratchRoot)
      : runGrokOnce(task.prompt, workDir, scratchRoot)
    const verdict = execution.exitCode === 0
      ? task.check(workDir, execution.answer)
      : { pass: false, why: `grok exited ${execution.exitCode}: ${execution.stderrTail}` }
    process.stdout.write(verdict.pass ? "PASS\n" : `FAIL (${verdict.why})\n`)
    report.runs.push({
      run,
      task: task.key,
      pass: verdict.pass,
      why: verdict.why ?? null,
      note: verdict.note ?? null,
      exitCode: execution.exitCode,
      durationMs: execution.durationMs,
      answer: execution.answer.slice(0, 4000),
    })
    rmSync(execution.grokHome, { recursive: true, force: true })
    rmSync(workDir, { recursive: true, force: true })
  }
}

const passes = report.runs.filter((r) => r.pass).length
report.finishedAt = new Date().toISOString()
report.totals = { taskRuns: report.runs.length, passes, failures: report.runs.length - passes }
// Label thresholds from the frozen protocol apply over the FULL 6x3 matrix;
// a partial --tasks selection reports raw numbers only.
report.labelEligible = selectedTasks.length === TASKS.length && runs >= 3
report.provisionalLabel = report.labelEligible
  ? passes >= 17 ? "Verified (pending egress + endpoint-token preconditions)"
    : passes >= 12 ? "Experimental"
    : "Incompatible"
  : null

writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n")
rmSync(scratchRoot, { recursive: true, force: true })
process.stdout.write(
  `\n${passes}/${report.runs.length} task-runs passed. `
  + (report.provisionalLabel ? `Provisional label: ${report.provisionalLabel}. ` : "")
  + `Report: ${outPath}\n`,
)
process.exit(0)

// ---------------------------------------------------------------------------
// The claude driver (added 2026-08-18, owner mandate point 6): Claude Code
// headless against the loopback Messages facade. The PROTOCOL above stays
// frozen — this block only adds a harness under measurement, exactly like the
// grok block: per-run isolated CLAUDE_CONFIG_DIR, minimal env, full tier.
// The facade base URL is the engine origin (the CLI appends /v1/messages).
// ---------------------------------------------------------------------------

function runClaudeOnce(taskPrompt, workDir, scratchRoot) {
  const claudeHome = mkdtempSync(path.join(scratchRoot, "claude-home-"))
  const facadeOrigin = engineBaseUrl.replace(/\/v1\/?$/, "")
  const started = Date.now()
  const spawnTarget = claudeExe.toLowerCase().endsWith(".cmd")
    ? { command: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", claudeExe] }
    : { command: claudeExe, args: [] }
  const result = spawnSync(
    spawnTarget.command,
    [
      ...spawnTarget.args,
      "-p", taskPrompt,
      "--model", modelId,
      "--output-format", "json",
      "--dangerously-skip-permissions",
    ],
    {
      cwd: workDir,
      encoding: "utf8",
      windowsHide: true,
      timeout: 10 * 60_000,
      maxBuffer: 64 * 1024 * 1024,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        windir: process.env.windir,
        PATHEXT: process.env.PATHEXT,
        ComSpec: process.env.ComSpec,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        USERPROFILE: process.env.USERPROFILE,
        APPDATA: process.env.APPDATA,
        LOCALAPPDATA: process.env.LOCALAPPDATA,
        CLAUDE_CONFIG_DIR: claudeHome,
        ANTHROPIC_BASE_URL: facadeOrigin,
        ...(engineApiKey ? { ANTHROPIC_API_KEY: engineApiKey } : {}),
      },
    },
  )
  const durationMs = Date.now() - started
  let answer = ""
  try {
    const parsed = JSON.parse(result.stdout)
    answer = typeof parsed.result === "string" ? parsed.result : JSON.stringify(parsed)
  } catch {
    answer = result.stdout || ""
  }
  return {
    exitCode: result.status,
    durationMs,
    answer,
    stderrTail: (result.stderr || "").split(/\r?\n/).slice(-5).join("\n"),
    grokHome: claudeHome,
  }
}
