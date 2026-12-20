// Codevalanche Super Regression — the Playwright lane.
//
// The repo's own census said it plainly: "no npm script invokes playwright —
// every playwright spec on disk is dark by construction". This system inherited
// that and made it visible by marking the specs `quarantined`, which was honest
// and still left 32 files nothing executed.
//
// This lane executes them. It exists as a separate runner because a Playwright
// spec needs something no `node --test` file does: a Next dev server, a browser
// binary, and a port. Those are exactly the things that can be absent, and when
// they are, the answer is BLOCKED — never a pass, and never silence.
//
// The zero-spec rule is the point of the file: a Playwright invocation that
// matches nothing exits 0 and prints "0 passed", which is indistinguishable
// from success to anything that only reads the exit code.

import { spawn } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs"
import path from "node:path"

import { REPO_ROOT } from "./lib/census.mjs"
import { OUTCOMES } from "./lib/levels.mjs"

const DEFAULT_PORT = 3799

/**
 * Runs the pre-existing Playwright specs under tests/e2e.
 *
 * `port` is deliberately not 3000: the developer's own `npm run dev` lives
 * there, and reusing it would measure their working tree instead of this one.
 */
export async function runPlaywrightLevel({
  port = Number(process.env.CODEVALANCHE_SUPERREG_PLAYWRIGHT_PORT ?? DEFAULT_PORT),
  timeoutMs = Number(process.env.CODEVALANCHE_SUPERREG_PLAYWRIGHT_TIMEOUT_MS ?? 2_400_000),
  outDir = path.join(REPO_ROOT, "scratchpad", "super-regression", "playwright"),
  specs = [],
} = {}) {
  const configPath = path.join(REPO_ROOT, "playwright.config.ts")
  if (!existsSync(configPath)) {
    return blocked("playwright.config.ts is not present, so no spec can be executed")
  }

  mkdirSync(outDir, { recursive: true })
  const jsonPath = path.join(outDir, "playwright.json")
  rmSync(jsonPath, { force: true })

  const started = Date.now()
  const result = await spawnPlaywright({ port, timeoutMs, jsonPath, specs })

  if (result.timedOut) {
    return blocked(`the Playwright lane exceeded ${Math.round(timeoutMs / 1000)}s and was stopped; `
      + "a timeout is not a failure and not a pass — the run did not find out",
      { durationMs: Date.now() - started })
  }

  if (!existsSync(jsonPath)) {
    // No report at all means Playwright never got as far as running specs:
    // a missing browser binary, a webServer that never came up, a config error.
    return blocked("Playwright produced no report, so it never reached a spec"
      + `${result.tail ? ` — ${result.tail}` : ""}`,
      { durationMs: Date.now() - started })
  }

  const report = JSON.parse(readFileSync(jsonPath, "utf8"))
  const tests = flattenTests(report)
  const executed = tests.filter((test) => test.status !== "skipped")

  // THE RULE. Zero executed specs is not a pass, however clean the exit code.
  if (executed.length === 0) {
    return blocked(
      `Playwright exited ${result.exitCode} having executed zero specs `
      + `(${tests.length} discovered, all skipped or filtered out)`,
      { durationMs: Date.now() - started, discovered: tests.length })
  }

  const failed = executed.filter((test) => test.status !== "passed")
  return {
    id: "playwright",
    outcome: failed.length === 0 ? OUTCOMES.pass : OUTCOMES.regression,
    durationMs: Date.now() - started,
    reason: failed.length === 0
      ? null
      : `${failed.length} of ${executed.length} executed specs failed`,
    summary: {
      files: new Set(executed.map((test) => test.file)).size,
      filesPassed: new Set(executed.filter((t) => t.status === "passed").map((t) => t.file)).size,
      tests: executed.length,
      passed: executed.length - failed.length,
      failed: failed.length,
      skipped: tests.length - executed.length,
    },
    // Failure IDENTITY, not just a count — so two runs can be compared and a
    // different set of reds with the same total is still visible as a change.
    failures: failed.map((test) => ({ file: test.file, title: test.title, status: test.status })),
    firstDefect: failed[0]
      ? { kind: "playwright-failure", file: failed[0].file, assertion: failed[0].title }
      : null,
  }
}

function blocked(reason, extra = {}) {
  return { id: "playwright", outcome: OUTCOMES.blocked, reason, ...extra }
}

function spawnPlaywright({ port, timeoutMs, jsonPath, specs }) {
  return new Promise((resolve) => {
    const child = spawn(
      "npx",
      ["playwright", "test", ...specs, "--reporter=json"],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          PORT: String(port),
          PLAYWRIGHT_BASE_URL: `http://localhost:${port}`,
          PLAYWRIGHT_JSON_OUTPUT_NAME: jsonPath,
          // Reusing a server on this port would measure whatever the developer
          // happens to be running, not this checkout.
          CI: process.env.CI ?? "",
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    )
    let tail = ""
    const keep = (chunk) => {
      tail = `${tail}${chunk}`.slice(-2000)
    }
    child.stdout.on("data", keep)
    child.stderr.on("data", keep)
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      resolve({ exitCode: null, timedOut: true, tail: lastLine(tail) })
    }, timeoutMs)
    child.on("close", (exitCode) => {
      clearTimeout(timer)
      resolve({ exitCode, timedOut: false, tail: lastLine(tail) })
    })
  })
}

function lastLine(text) {
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean)
  return lines[lines.length - 1] ?? ""
}

/** Playwright's JSON report nests specs under suites, which nest arbitrarily. */
export function flattenTests(report) {
  const out = []
  const walk = (suite, file) => {
    const suiteFile = suite.file ?? file
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests ?? []) {
        const status = test.results?.[test.results.length - 1]?.status ?? "unknown"
        out.push({
          file: spec.file ?? suiteFile ?? "unknown",
          title: spec.title,
          status: test.status === "skipped" ? "skipped" : status,
        })
      }
    }
    for (const child of suite.suites ?? []) walk(child, suiteFile)
  }
  for (const suite of report.suites ?? []) walk(suite, suite.file)
  return out
}
