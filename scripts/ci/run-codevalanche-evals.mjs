#!/usr/bin/env node
import { getEnvironment } from '../../lib/config/environment.ts'
// W7-CI: runner for the fixed Codevalanche eval set (scripts/ci/evals/codevalanche-eval-set.v1.json).
//
// Two modes:
//   --mode fake  (default) No model, no network, no CLI. Each task's `fake` block stands in for a
//                harness: the runner applies it to a fresh workspace and grades it. It proves the
//                set is well-formed, every grader works, and no task is vacuous (each task must
//                FAIL on an empty answer over an untouched workspace). This is what CI runs when
//                no provider secret exists.
//   --mode live  Runs the NATIVE CLIs unchanged (claude -p, codex exec, gemini -p), headless, in a
//                throwaway workspace per task. A harness runs only when one of its secretEnv
//                variables is set AND its command is found; every other harness is reported as
//                skipped. Codevalanche does not wrap, rewrite or gate what the CLI does: the runner
//                only prepares the folder, passes the prompt and grades the result.
//
// Other flags:
//   --set <path>          eval set file (default: the v1 set next to this script)
//   --out <dir>           write results.json and summary.md there
//   --harness <a,b>       live mode: restrict to these harnesses
//   --timeout-ms <n>      live mode: per-task timeout (default 300000)
//   --print-pins          print the pinned CLI versions (for CI installs) and exit
//
// Exit codes: 0 ok, 1 eval failure (fake: any failure; live: pass rate below minLivePassRate),
// 2 invalid set or usage.

import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const SCRIPT_PATH = fileURLToPath(import.meta.url)
export const REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), "..", "..")
export const DEFAULT_SET_PATH = path.join(REPO_ROOT, "scripts", "ci", "evals", "codevalanche-eval-set.v1.json")
const QUALIFIED_PINS_PATH = path.join(REPO_ROOT, "desktop", "native", "rust", "codevalanche-cli-update", "qualified-cli-pins.json")
const RUNTIME_PACKS_DIR = path.join(REPO_ROOT, "desktop", "runtime-packs")

export const CHECK_KINDS = Object.freeze([
  "answer-includes",
  "answer-not-includes",
  "answer-matches",
  "answer-json-equals",
  "file-equals",
  "file-includes",
  "file-not-includes",
  "file-matches",
  "file-absent",
  "json-file-equals",
])

const MIN_TASKS = 10
const MAX_TASKS = 20

// ---------------------------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------------------------

function isSafeRelativePath(candidate) {
  if (typeof candidate !== "string" || candidate.length === 0) return false
  if (path.isAbsolute(candidate) || /^[a-zA-Z]:/u.test(candidate)) return false
  const normalized = path.posix.normalize(candidate.replace(/\\/gu, "/"))
  return !normalized.startsWith("../") && normalized !== ".." && !normalized.startsWith("/")
}

export function validateEvalSet(set) {
  const problems = []
  if (!set || typeof set !== "object") return ["eval set is not an object"]
  if (set.schema !== "codevalanche.eval-set@1") problems.push(`unknown schema ${JSON.stringify(set.schema)}`)
  const tasks = Array.isArray(set.tasks) ? set.tasks : []
  if (tasks.length < MIN_TASKS || tasks.length > MAX_TASKS) {
    problems.push(`the set must hold ${MIN_TASKS}-${MAX_TASKS} tasks, found ${tasks.length}`)
  }
  if (typeof set.minLivePassRate !== "number" || set.minLivePassRate <= 0 || set.minLivePassRate > 1) {
    problems.push("minLivePassRate must be a number in (0, 1]")
  }
  for (const [name, harness] of Object.entries(set.harnesses ?? {})) {
    if (typeof harness?.command !== "string" || !Array.isArray(harness.args)) problems.push(`harness ${name} needs command and args`)
    else if (!harness.args.includes("{prompt}")) problems.push(`harness ${name} args never pass {prompt}`)
    if (!Array.isArray(harness?.secretEnv) || harness.secretEnv.length === 0) problems.push(`harness ${name} needs secretEnv`)
  }
  const ids = new Set()
  for (const task of tasks) {
    const label = task?.id ?? "<no id>"
    if (typeof task?.id !== "string" || !/^[a-z0-9-]+$/u.test(task.id)) problems.push(`task ${label}: id must be kebab-case`)
    if (ids.has(task?.id)) problems.push(`task ${label}: duplicate id`)
    ids.add(task?.id)
    if (typeof task?.prompt !== "string" || task.prompt.trim().length === 0) problems.push(`task ${label}: empty prompt`)
    for (const file of Object.keys(task?.workspace ?? {})) {
      if (!isSafeRelativePath(file)) problems.push(`task ${label}: unsafe workspace path ${file}`)
    }
    if (!Array.isArray(task?.checks) || task.checks.length === 0) problems.push(`task ${label}: no checks`)
    for (const check of task?.checks ?? []) {
      if (!CHECK_KINDS.includes(check?.kind)) problems.push(`task ${label}: unknown check kind ${check?.kind}`)
      if (check?.kind?.startsWith("file-") || check?.kind === "json-file-equals") {
        if (!isSafeRelativePath(check.path)) problems.push(`task ${label}: unsafe check path ${check.path}`)
      }
      if (check?.pattern !== undefined) {
        try { new RegExp(check.pattern, check.flags ?? "u") } catch (error) { problems.push(`task ${label}: bad pattern ${error.message}`) }
      }
    }
    if (!task?.fake || typeof task.fake.answer !== "string") problems.push(`task ${label}: needs a fake.answer for CI`)
    for (const file of [...Object.keys(task?.fake?.files ?? {}), ...(task?.fake?.delete ?? [])]) {
      if (!isSafeRelativePath(file)) problems.push(`task ${label}: unsafe fake path ${file}`)
    }
  }
  return problems
}

// ---------------------------------------------------------------------------------------------
// Workspace + grading
// ---------------------------------------------------------------------------------------------

export function prepareWorkspace(task, parentDir) {
  const dir = mkdtempSync(path.join(parentDir, `${task.id}-`))
  for (const [relative, content] of Object.entries(task.workspace ?? {})) {
    const target = path.join(dir, relative)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
  return dir
}

function readWorkspaceFile(dir, relative) {
  const target = path.join(dir, relative)
  return existsSync(target) ? readFileSync(target, "utf8") : null
}

function extractJson(answer) {
  const trimmed = answer.trim().replace(/^```(?:json)?\s*/u, "").replace(/\s*```$/u, "")
  try { return { ok: true, value: JSON.parse(trimmed) } } catch { /* fall through */ }
  const start = trimmed.indexOf("{")
  const end = trimmed.lastIndexOf("}")
  if (start >= 0 && end > start) {
    try { return { ok: true, value: JSON.parse(trimmed.slice(start, end + 1)) } } catch { /* fall through */ }
  }
  return { ok: false }
}

function deepEqual(a, b) {
  return JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b))
}

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys(value[key])]))
  }
  return value
}

export function gradeCheck(check, { answer, workspaceDir }) {
  const text = answer ?? ""
  switch (check.kind) {
    case "answer-includes": return text.includes(check.value)
    case "answer-not-includes": return text.trim().length > 0 && !text.includes(check.value)
    case "answer-matches": return new RegExp(check.pattern, check.flags ?? "u").test(text)
    case "answer-json-equals": {
      const parsed = extractJson(text)
      return parsed.ok && deepEqual(parsed.value, check.value)
    }
    case "file-equals": {
      const content = readWorkspaceFile(workspaceDir, check.path)
      return content !== null && content.replace(/\r\n/gu, "\n").trim() === String(check.value).trim()
    }
    case "file-includes": {
      const content = readWorkspaceFile(workspaceDir, check.path)
      return content !== null && content.includes(check.value)
    }
    case "file-not-includes": {
      const content = readWorkspaceFile(workspaceDir, check.path)
      return content !== null && !content.includes(check.value)
    }
    case "file-matches": {
      const content = readWorkspaceFile(workspaceDir, check.path)
      return content !== null && new RegExp(check.pattern, check.flags ?? "u").test(content.replace(/\r\n/gu, "\n"))
    }
    case "file-absent": return readWorkspaceFile(workspaceDir, check.path) === null
    case "json-file-equals": {
      const content = readWorkspaceFile(workspaceDir, check.path)
      if (content === null) return false
      try { return deepEqual(JSON.parse(content)?.[check.key], check.value) } catch { return false }
    }
    default: return false
  }
}

export function gradeTask(task, outcome) {
  const checks = task.checks.map((check) => ({ kind: check.kind, passed: gradeCheck(check, outcome) }))
  return { passed: checks.every((check) => check.passed), checks }
}

// ---------------------------------------------------------------------------------------------
// Harnesses
// ---------------------------------------------------------------------------------------------

export function applyFake(task, workspaceDir) {
  for (const [relative, content] of Object.entries(task.fake?.files ?? {})) {
    const target = path.join(workspaceDir, relative)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
  for (const relative of task.fake?.delete ?? []) rmSync(path.join(workspaceDir, relative), { force: true })
  return { answer: task.fake?.answer ?? "", exitCode: 0 }
}

export function runFakeEvals(set, { tempRoot = os.tmpdir() } = {}) {
  const parent = mkdtempSync(path.join(tempRoot, "codevalanche-evals-fake-"))
  try {
    return set.tasks.map((task) => {
      // Vacuity guard: an empty answer over an untouched workspace must fail the task.
      const emptyDir = prepareWorkspace(task, parent)
      const empty = gradeTask(task, { answer: "", workspaceDir: emptyDir })
      const fakeDir = prepareWorkspace(task, parent)
      const outcome = applyFake(task, fakeDir)
      const graded = gradeTask(task, { answer: outcome.answer, workspaceDir: fakeDir })
      const vacuous = empty.passed
      return {
        id: task.id,
        harness: "fake",
        status: graded.passed && !vacuous ? "passed" : "failed",
        vacuous,
        checks: graded.checks,
      }
    })
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
}

export function harnessAvailability(set, env = getEnvironment(), { commandExists = defaultCommandExists, only = null } = {}) {
  return Object.entries(set.harnesses ?? {}).map(([name, harness]) => {
    if (only && !only.includes(name)) return { name, available: false, reason: "not selected" }
    const secret = harness.secretEnv.find((key) => typeof env[key] === "string" && env[key].length > 0)
    if (!secret) return { name, available: false, reason: `no ${harness.secretEnv.join(" / ")} secret` }
    if (!commandExists(harness.command)) return { name, available: false, reason: `${harness.command} not found` }
    return { name, available: true, reason: `secret ${secret} present` }
  })
}

function defaultCommandExists(command) {
  const probe = process.platform === "win32"
    ? spawnSync("where", [command], { encoding: "utf8", windowsHide: true })
    : spawnSync("sh", ["-c", `command -v ${JSON.stringify(command)}`], { encoding: "utf8" })
  return probe.status === 0
}

export function buildHarnessInvocation(harness, prompt) {
  return { command: harness.command, args: harness.args.map((arg) => (arg === "{prompt}" ? prompt : arg)) }
}

export function runLiveEvals(set, {
  env = getEnvironment(),
  tempRoot = os.tmpdir(),
  timeoutMs = 300_000,
  only = null,
  spawn = spawnSync,
  commandExists = defaultCommandExists,
} = {}) {
  const availability = harnessAvailability(set, env, { commandExists, only })
  const results = []
  const parent = mkdtempSync(path.join(tempRoot, "codevalanche-evals-live-"))
  try {
    for (const entry of availability) {
      if (!entry.available) {
        results.push({ id: "*", harness: entry.name, status: "skipped", reason: entry.reason })
        continue
      }
      const harness = set.harnesses[entry.name]
      for (const task of set.tasks) {
        const workspaceDir = prepareWorkspace(task, parent)
        const invocation = buildHarnessInvocation(harness, task.prompt)
        const started = Date.now()
        const run = spawn(invocation.command, invocation.args, {
          cwd: workspaceDir,
          env,
          encoding: "utf8",
          timeout: timeoutMs,
          windowsHide: true,
          // No shell: the prompt reaches the CLI as one argv entry, byte for byte. The CI live
          // job runs on Linux, where the npm-installed CLIs are plain executables.
          shell: false,
          maxBuffer: 16 * 1024 * 1024,
        })
        const graded = gradeTask(task, { answer: run.stdout ?? "", workspaceDir })
        results.push({
          id: task.id,
          harness: entry.name,
          status: graded.passed ? "passed" : "failed",
          exitCode: run.status,
          timedOut: run.error?.code === "ETIMEDOUT",
          durationMs: Date.now() - started,
          checks: graded.checks,
        })
      }
    }
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
  return results
}

// ---------------------------------------------------------------------------------------------
// Verdict, report, pins
// ---------------------------------------------------------------------------------------------

export function verdict(set, mode, results) {
  const graded = results.filter((result) => result.status !== "skipped")
  const passed = graded.filter((result) => result.status === "passed").length
  const rate = graded.length === 0 ? null : passed / graded.length
  if (mode === "fake") {
    return { ok: graded.length === set.tasks.length && passed === graded.length, passed, total: graded.length, rate }
  }
  // Live: no harness available is not a failure of the product, it is "nothing measured".
  if (graded.length === 0) return { ok: true, passed, total: 0, rate, note: "no harness had a secret; nothing measured" }
  return { ok: rate >= set.minLivePassRate, passed, total: graded.length, rate }
}

export function renderSummary(set, mode, results, outcome) {
  const lines = [
    `# Codevalanche evals — ${set.id} rev ${set.revision} (${mode})`,
    "",
    `Result: ${outcome.ok ? "OK" : "FAILED"} — ${outcome.passed}/${outcome.total} passed${outcome.rate === null ? "" : ` (${Math.round(outcome.rate * 100)}%)`}${outcome.note ? ` — ${outcome.note}` : ""}`,
    "",
    "| task | harness | status | detail |",
    "| --- | --- | --- | --- |",
  ]
  for (const result of results) {
    const failed = (result.checks ?? []).filter((check) => !check.passed).map((check) => check.kind)
    const detail = result.reason ?? (result.vacuous ? "VACUOUS: passes on an empty answer" : failed.length ? `failed: ${failed.join(", ")}` : "")
    lines.push(`| ${result.id} | ${result.harness} | ${result.status} | ${detail} |`)
  }
  return `${lines.join("\n")}\n`
}

export function resolvePinnedCliVersions(set, { pinsPath = QUALIFIED_PINS_PATH, packsDir = RUNTIME_PACKS_DIR } = {}) {
  const pins = existsSync(pinsPath) ? JSON.parse(readFileSync(pinsPath, "utf8")) : { packages: [] }
  const packFiles = existsSync(packsDir) ? readdirSync(packsDir) : []
  const resolved = {}
  for (const [name, harness] of Object.entries(set.harnesses ?? {})) {
    const pin = harness.pin ?? {}
    let version = null
    if (pin.source === "qualified-cli-pins") {
      version = pins.packages?.find((entry) => entry.packageName === pin.packageName)?.version ?? null
    } else if (pin.source === "runtime-pack" && pin.prefix) {
      const match = packFiles
        .map((file) => new RegExp(`^${pin.prefix}(\\d+\\.\\d+\\.\\d+)-`, "u").exec(file)?.[1])
        .filter(Boolean)
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0]
      version = match ?? null
    }
    resolved[name] = { packageName: pin.packageName ?? null, version }
  }
  return resolved
}

function parseArgs(argv) {
  const options = { mode: "fake", set: DEFAULT_SET_PATH, out: null, only: null, timeoutMs: 300_000, printPins: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = () => {
      const value = argv[index + 1]
      if (value === undefined) throw new Error(`${arg} needs a value`)
      index += 1
      return value
    }
    if (arg === "--mode") options.mode = next()
    else if (arg === "--set") options.set = path.resolve(next())
    else if (arg === "--out") options.out = path.resolve(next())
    else if (arg === "--harness") options.only = next().split(",").map((name) => name.trim()).filter(Boolean)
    else if (arg === "--timeout-ms") options.timeoutMs = Number(next())
    else if (arg === "--print-pins") options.printPins = true
    else throw new Error(`unknown argument ${arg}`)
  }
  if (!["fake", "live"].includes(options.mode)) throw new Error(`unknown mode ${options.mode}`)
  return options
}

export function main(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr, env = getEnvironment() } = {}) {
  let options
  try { options = parseArgs(argv) } catch (error) { stderr.write(`run-codevalanche-evals: ${error.message}\n`); return 2 }
  let set
  try { set = JSON.parse(readFileSync(options.set, "utf8")) } catch (error) {
    stderr.write(`run-codevalanche-evals: cannot read ${options.set}: ${error.message}\n`)
    return 2
  }
  const problems = validateEvalSet(set)
  if (problems.length > 0) {
    stderr.write(`run-codevalanche-evals: invalid eval set:\n${problems.map((problem) => `  - ${problem}`).join("\n")}\n`)
    return 2
  }
  if (options.printPins) {
    stdout.write(`${JSON.stringify(resolvePinnedCliVersions(set), null, 2)}\n`)
    return 0
  }
  const results = options.mode === "fake"
    ? runFakeEvals(set)
    : runLiveEvals(set, { env, timeoutMs: options.timeoutMs, only: options.only })
  const outcome = verdict(set, options.mode, results)
  const summary = renderSummary(set, options.mode, results, outcome)
  stdout.write(summary)
  if (options.out) {
    mkdirSync(options.out, { recursive: true })
    writeFileSync(path.join(options.out, "results.json"), `${JSON.stringify({ set: set.id, revision: set.revision, mode: options.mode, outcome, results }, null, 2)}\n`)
    writeFileSync(path.join(options.out, "summary.md"), summary)
  }
  return outcome.ok ? 0 : 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT_PATH) {
  process.exitCode = main()
}
