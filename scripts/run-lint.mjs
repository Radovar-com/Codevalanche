#!/usr/bin/env node
/**
 * `npm run verifica:schimbarea -- --suita lint:v2` — oxlint over the V2 lint path list, plus the residual
 * ESLint config over its JavaScript files, judged once.
 *
 * oxlint (`.oxlintrc.json`) carries the ruleset: eslint:recommended, the
 * typescript-eslint recommended set, the V2 import boundaries, no-console and
 * no-explicit-any for product code. `eslint.config.mjs` keeps only what oxlint
 * 1.87 cannot check (its header lists the three measured gaps); it sees
 * .js/.mjs/.cjs files plus audited React hook files. Measured on 9 Oct 2026 over the same
 * 2,693 files: ESLint alone 16 s, this runner about 2 s.
 *
 * WHY A RUNNER AND NOT `oxlint <paths>` IN package.json:
 *
 *   1. oxlint takes paths, not globs. ESLint expanded `"lib/*.ts"` itself;
 *      oxlint treats it as a literal file name and exits 1 with "No files
 *      found to lint". The quoted globs in `lint:v2` are expanded here, with
 *      ESLint's refusal kept: a pattern that matches nothing is an error, never
 *      a silently smaller lint.
 *   2. The expanded list is ~27,000 characters today (the test globs alone
 *      match ~460 files) against Windows' 32,767-character command line. It is
 *      linted in argv-sized chunks, and every chunk's findings are summed
 *      BEFORE `--max-warnings` applies, so chunking never turns one
 *      over-budget run into several under-budget ones.
 *
 * Nested oxlint configs are disabled, so no stray config under a linted
 * directory can change the verdict. The summary line keeps ESLint's shape,
 * `✖ N problems (E errors, W warnings)`, which scripts/canonical-gate-lib.mjs
 * reads.
 */
import { auditedReactHookFiles } from "../eslint.config.mjs"
import { spawn } from "node:child_process"
import { existsSync, globSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import process from "node:process"
import { fileURLToPath } from "node:url"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const OXLINT_BIN = path.join(REPO_ROOT, "node_modules", "oxlint", "bin", "oxlint")
export const OXLINT_CONFIG = ".oxlintrc.json"
/** Room for node.exe, the launcher and the fixed flags under 32,767. */
export const ARGV_CHAR_BUDGET = 24_000

const GLOB = /[*?[\]{}]/u
const JAVASCRIPT = /\.[cm]?js$/u
const AUDITED_REACT_HOOK_FILES = new Set(auditedReactHookFiles)

/** `--max-warnings=N` / `--max-warnings N` and paths; any other flag is refused. */
export function parseLintArgs(argv) {
  const paths = []
  let maxWarnings = null
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === "--max-warnings" || arg.startsWith("--max-warnings=")) {
      const raw = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : argv[++index]
      if (!/^\d+$/u.test(raw ?? "")) throw new Error(`--max-warnings needs a non-negative integer, got ${raw}`)
      maxWarnings = Number(raw)
      continue
    }
    if (arg.startsWith("-")) {
      throw new Error(`run-lint: unsupported flag ${arg}; rules belong in ${OXLINT_CONFIG} or eslint.config.mjs`)
    }
    paths.push(arg)
  }
  if (paths.length === 0) throw new Error("run-lint: no paths given")
  return { paths, maxWarnings }
}

/** Directories and files pass through; globs expand (sorted). No token may match nothing. */
export function expandLintPaths(tokens, cwd = REPO_ROOT) {
  const out = []
  const seen = new Set()
  for (const token of tokens) {
    const matches = GLOB.test(token)
      ? globSync(token, { cwd }).map((match) => match.split(path.sep).join("/")).sort()
      : existsSync(path.resolve(cwd, token)) ? [token] : []
    if (matches.length === 0) throw new Error(`No files matching the pattern "${token}" were found.`)
    for (const match of matches) {
      if (seen.has(match)) continue
      seen.add(match)
      out.push(match)
    }
  }
  return out
}

export function chunkByArgvBudget(paths, budget = ARGV_CHAR_BUDGET) {
  const chunks = []
  let current = []
  let length = 0
  for (const entry of paths) {
    if (current.length > 0 && length + entry.length + 1 > budget) {
      chunks.push(current)
      current = []
      length = 0
    }
    current.push(entry)
    length += entry.length + 1
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

/** Residual JS rules and the explicitly audited React files, including direct file targets. */
export function eslintTargets(paths, cwd = REPO_ROOT) {
  return paths.filter((entry) => JAVASCRIPT.test(entry)
    || AUDITED_REACT_HOOK_FILES.has(path.relative(cwd, path.resolve(cwd, entry)).split(path.sep).join("/"))
    || statSync(path.resolve(cwd, entry)).isDirectory())
}

function runOxlintChunk(chunk) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [OXLINT_BIN, "-c", OXLINT_CONFIG, "--disable-nested-config", "-f", "json", ...chunk],
      { cwd: REPO_ROOT, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    )
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (data) => { stdout += data })
    child.stderr.setEncoding("utf8").on("data", (data) => { stderr += data })
    child.on("error", reject)
    child.on("close", (status) => {
      let report
      try {
        report = JSON.parse(stdout)
      } catch {
        reject(new Error(`oxlint did not produce a report (exit ${status}):\n${stdout}\n${stderr}`))
        return
      }
      if (!Array.isArray(report.diagnostics) || typeof report.number_of_files !== "number") {
        reject(new Error(`oxlint report has an unexpected shape (exit ${status}):\n${stdout.slice(0, 2000)}`))
        return
      }
      resolve({
        files: report.number_of_files,
        diagnostics: report.diagnostics.map((diagnostic) => ({
          file: String(diagnostic.filename ?? "<unknown>").split(path.sep).join("/"),
          line: diagnostic.labels?.[0]?.span?.line ?? 0,
          column: diagnostic.labels?.[0]?.span?.column ?? 0,
          severity: diagnostic.severity === "error" ? "error" : "warning",
          message: String(diagnostic.message ?? ""),
          rule: String(diagnostic.code ?? ""),
        })),
      })
    })
  })
}

async function runResidualEslint(targets) {
  if (targets.length === 0) return { files: 0, diagnostics: [] }
  const { ESLint } = await import("eslint")
  const eslint = new ESLint({ cwd: REPO_ROOT, errorOnUnmatchedPattern: false })
  const results = await eslint.lintFiles(targets)
  return {
    files: results.length,
    diagnostics: results.flatMap((result) => result.messages.map((message) => ({
      file: path.relative(REPO_ROOT, result.filePath).split(path.sep).join("/"),
      line: message.line ?? 0,
      column: message.column ?? 0,
      severity: message.severity === 2 ? "error" : "warning",
      message: message.message,
      rule: message.ruleId ? `eslint-residual(${message.ruleId})` : "eslint-residual(parse)",
    }))),
  }
}

export function formatReport(diagnostics) {
  const byFile = new Map()
  for (const diagnostic of diagnostics) {
    if (!byFile.has(diagnostic.file)) byFile.set(diagnostic.file, [])
    byFile.get(diagnostic.file).push(diagnostic)
  }
  const lines = []
  for (const file of [...byFile.keys()].sort()) {
    lines.push("", path.resolve(REPO_ROOT, file))
    const sorted = byFile.get(file).sort((a, b) => a.line - b.line || a.column - b.column)
    for (const { line, column, severity, message, rule } of sorted) {
      lines.push(`  ${line}:${column}  ${severity}  ${message}  ${rule}`.trimEnd())
    }
  }
  return lines
}

async function main() {
  const { paths, maxWarnings } = parseLintArgs(process.argv.slice(2))
  const expanded = expandLintPaths(paths)
  // oxlint runs as child processes while the residual ESLint runs in-process.
  const oxlint = Promise.all(chunkByArgvBudget(expanded).map(runOxlintChunk))
  const residual = await runResidualEslint(eslintTargets(expanded))
  const chunks = await oxlint
  const oxlintFiles = chunks.reduce((sum, chunk) => sum + chunk.files, 0)
  const diagnostics = [...chunks.flatMap((chunk) => chunk.diagnostics), ...residual.diagnostics]
  const errors = diagnostics.filter((diagnostic) => diagnostic.severity === "error").length
  const warnings = diagnostics.length - errors
  for (const line of formatReport(diagnostics)) console.log(line)
  const version = JSON.parse(readFileSync(path.join(REPO_ROOT, "node_modules", "oxlint", "package.json"), "utf8")).version
  if (diagnostics.length > 0) {
    console.log("")
    console.log(`✖ ${diagnostics.length} problem${diagnostics.length === 1 ? "" : "s"} (${errors} error${errors === 1 ? "" : "s"}, ${warnings} warning${warnings === 1 ? "" : "s"})`)
  }
  console.log(`oxlint ${version}: ${oxlintFiles} files (${OXLINT_CONFIG}); residual ESLint: ${residual.files} files (eslint.config.mjs)`)
  if (oxlintFiles === 0) {
    console.error("run-lint: the path list resolved to zero lintable files; a lint over nothing is not a pass")
    return 1
  }
  if (errors > 0) return 1
  if (maxWarnings !== null && warnings > maxWarnings) {
    console.error(`run-lint found too many warnings (maximum: ${maxWarnings}).`)
    return 1
  }
  return 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => { process.exitCode = code }, (error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 2
  })
}
