// Codevalanche Super Regression — adapter over scripts/r300-gate-census.mjs.
//
// The census is the repository's own answer to "which test files does an npm
// lane actually reach?". This module is deliberately a thin adapter and nothing
// more: the super-regression manifest must never carry its own copy of the test
// inventory, because a second copy is exactly how a test file goes dark without
// anybody noticing. Ask the census every run; trust nothing cached.
//
// Note on the census exit code: it exits 1 while the dark set is non-empty. That
// is its designed signal, not a crash — only >= 2 (or a null status) is broken.
// See scripts/r300-dark-baseline.mjs, which makes the same distinction.

import { spawnSync } from "node:child_process"
import {
  closeSync, existsSync, globSync, mkdtempSync, openSync, readFileSync, rmSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import {
  enumerateCodevalancheProductTests,
  toCodevalancheProductTestPosixPath,
} from "../../codevalanche-product-test-inventory.mjs"

export const REPO_ROOT = path.resolve(fileURLToPath(new URL("../../..", import.meta.url)))
const CENSUS_SCRIPT = path.join(REPO_ROOT, "scripts", "r300-gate-census.mjs")

export class CensusUnavailableError extends Error {
  constructor(message, detail) {
    super(message)
    this.name = "CensusUnavailableError"
    this.detail = detail
  }
}

// The census is read through a FILE, never a pipe, and that is not a style
// preference. scripts/r300-gate-census.mjs writes ~100 KB of JSON at :941 and
// then calls process.exit() at :1082; on a pipe, stdout is asynchronous, so the
// process dies with the write half-done and the reader gets exactly 65536 bytes
// of valid-looking-but-truncated JSON. Redirecting to a file makes the write
// synchronous and the record whole.
//
// This is a live defect, not a historical note — see FINDING-001 in
// tests/super-regression/README.md. scripts/r300-dark-baseline.mjs still reads
// the census over a pipe and is therefore broken at this commit, which takes
// the repository's own dark-test ratchet down with it. This adapter routes
// around the defect for its own reads; it deliberately does NOT patch the
// product script, so the super-regression report can keep reporting the truth
// about it.
export function readCensus({ nodeExecutable = process.execPath, root = REPO_ROOT } = {}) {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "codevalanche-superreg-census-"))
  const outPath = path.join(scratch, "census.json")
  let fd
  try {
    fd = openSync(outPath, "w")
    const result = spawnSync(nodeExecutable, [CENSUS_SCRIPT, "--json", "--show-covered", "--root", root], {
      cwd: root,
      windowsHide: true,
      stdio: ["ignore", fd, "pipe"],
    })
    closeSync(fd)
    fd = undefined
    if (result.error || result.status === null || result.status >= 2) {
      throw new CensusUnavailableError(
        `r300-gate-census exited ${result.status}`,
        String(result.stderr ?? "").slice(0, 4000),
      )
    }
    const stdout = readFileSync(outPath, "utf8")
    let record
    try {
      record = JSON.parse(stdout)
    } catch (error) {
      throw new CensusUnavailableError(
        `r300-gate-census output is not JSON: ${error.message}`,
        stdout.slice(0, 2000),
      )
    }
    return normalizeCensus(record, { root })
  } finally {
    if (fd !== undefined) closeSync(fd)
    rmSync(scratch, { recursive: true, force: true })
  }
}

// Everything downstream reads these fields. Normalizing here means a census
// schema bump breaks in one place with a clear name, instead of silently
// yielding an empty dark set — which would read as "all clear".
export function normalizeCensus(record, { root = REPO_ROOT } = {}) {
  const missing = []
  if (!record || typeof record !== "object") missing.push("record")
  if (!record?.totals || typeof record.totals !== "object") missing.push("totals")
  if (!Array.isArray(record?.darkTestFiles)) missing.push("darkTestFiles")
  if (!Array.isArray(record?.gates)) missing.push("gates")
  if (missing.length > 0) {
    throw new CensusUnavailableError(
      `census record is missing required fields: ${missing.join(", ")}`,
      JSON.stringify(Object.keys(record ?? {})).slice(0, 500),
    )
  }

  const darkTestFiles = record.darkTestFiles.map(toPosix).sort()
  const darkSet = new Set(darkTestFiles)
  const inventory = new Set(enumerateCodevalancheProductTests(root))

  // The census reports dark files and totals but not the covered list itself,
  // and its gate runners carry unexpanded glob PATTERNS rather than resolved
  // paths. Expand them here with the same fs.globSync the census documents in
  // `globMatcher.implementation`, so the manifest can attribute every covered
  // file to the lane(s) that actually reach it. A covered file still needs a
  // level: without that attribution "fast vs regression" is a claim with
  // nothing behind it.
  const laneByFile = new Map()
  const browserLaneByFile = new Map()
  const complementBrowserFiles = new Set()
  const exactCoverage = Array.isArray(record.coveredTestFiles)
    ? new Map(record.coveredTestFiles.map((entry) => [toPosix(entry.file), new Set(entry.scripts)]))
    : null
  for (const gate of record.gates) {
    const script = gate?.script
    if (!script) continue
    for (const runner of gate.runners ?? []) {
      if ((runner.kind === "playwright-complement" || runner.kind === "node-complement") && exactCoverage) {
        const browserComplement = runner.kind === "playwright-complement"
        const configuration = browserComplement ? browserConfiguration(gate, runner, root) : null
        for (const [file, scripts] of exactCoverage) {
          if (!inventory.has(file) || !scripts.has(script)) continue
          if (browserComplement ? !configuration?.accepts(file) : !/\.test\.[cm]?[jt]sx?$/u.test(file)) continue
          if (browserComplement) complementBrowserFiles.add(file)
          if (!laneByFile.has(file)) laneByFile.set(file, new Set())
          laneByFile.get(file).add(script)
        }
        continue
      }
      const runnerCwd = path.resolve(root, runner.cwd ?? ".")
      const browser = runner.kind === "playwright" ? browserConfiguration(gate, runner, root) : null
      if (runner.kind === "playwright" && !browser) continue
      const patterns = runner.patterns ?? []
      const matches = browser && patterns.length === 0
        ? [...inventory]
        : patterns.flatMap((pattern) => expandPattern(pattern, runnerCwd, root))
      for (const match of matches) {
          if (!inventory.has(match) || darkSet.has(match)) continue
          if (exactCoverage && !exactCoverage.get(match)?.has(script)) continue
          if (browser && !browser.accepts(match)) continue
          if (!laneByFile.has(match)) laneByFile.set(match, new Set())
          laneByFile.get(match).add(script)
          if (browser) {
            if (!browserLaneByFile.has(match)) browserLaneByFile.set(match, [])
            browserLaneByFile.get(match).push({ lane: script, config: browser.config, cwd: runner.cwd ?? "." })
          }
      }
    }
  }

  return {
    raw: record,
    generatedAt: record.generatedAt ?? null,
    gitHead: record.gitHead ?? null,
    node: record.node ?? null,
    totals: record.totals,
    darkTestFiles,
    darkSet,
    darkFamilies: record.darkFamilies ?? [],
    gateScripts: record.gates.map((gate) => gate.script).filter(Boolean).sort(),
    laneByFile,
    browserLaneByFile,
    complementBrowserFiles,
    workflowGaps: record.workflowGaps ?? [],
    darkButNamedByWorkflow: record.darkButNamedByWorkflow ?? [],
    playwright: record.playwright ?? { note: null, runners: [] },
    crates: record.crates ?? [],
    darkCrates: record.darkCrates ?? [],
  }
}

export function enumerateTestFiles(root = REPO_ROOT) {
  return enumerateCodevalancheProductTests(root)
}

function expandPattern(pattern, cwd, root) {
  const normalized = toPosix(pattern)
  // A literal path is by far the common case; skip globbing when there is no
  // magic character, both for speed and so a non-existent literal still gets
  // reported rather than silently expanding to nothing.
  if (!/[*?[\]{}]/u.test(normalized)) {
    const absolute = path.resolve(cwd, normalized)
    return existsSync(absolute) ? [toPosix(path.relative(root, absolute))] : []
  }
  try {
    return globSync(normalized, { cwd })
      .map((match) => toPosix(path.relative(root, path.resolve(cwd, match))))
  } catch {
    return []
  }
}

function browserConfiguration(gate, runner, root) {
  // The census serializes runner patterns but keeps flags in the real command.
  const flags = [...String(gate.command ?? "").matchAll(/(?:--config|-c)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s;&]+))/gu)]
  if (!runner.config && flags.length > 1) return null
  const config = runner.config ?? (flags[0]?.[1] || flags[0]?.[2] || flags[0]?.[3]) ?? "playwright.config.ts"
  const configPath = path.resolve(root, runner.cwd ?? ".", config)
  try {
    const source = readFileSync(configPath, "utf8")
    const directory = /testDir\s*:\s*["']([^"']+)["']/u.exec(source)?.[1]
    const match = /testMatch\s*:\s*\/((?:\\.|[^/])+)\/([a-z]*)/u.exec(source)
    // Dynamic/unsupported configuration cannot certify a named route.
    if (!directory || !match) return null
    const testDir = path.resolve(path.dirname(configPath), directory)
    const expression = new RegExp(match[1], match[2])
    return {
      config,
      accepts(file) {
        const relative = path.relative(testDir, path.resolve(root, file))
        expression.lastIndex = 0
        return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`)
          && !path.isAbsolute(relative) && /\.spec\.[cm]?[jt]sx?$/u.test(file)
          && expression.test(path.basename(file))
      },
    }
  } catch {
    return null
  }
}

export function toPosix(value) {
  return toCodevalancheProductTestPosixPath(value)
}
