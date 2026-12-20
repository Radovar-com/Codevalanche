import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const CENSUS = path.join(REPO_ROOT, "scripts", "r300-gate-census.mjs")
const RATCHET = path.join(REPO_ROOT, "scripts", "r300-dark-baseline.mjs")

/**
 * `process.stdout` is SYNCHRONOUS to a file or a TTY and ASYNCHRONOUS to a
 * pipe. A script that writes a large report and then calls `process.exit()`
 * tears the process down before the pipe drains, and the reader receives
 * exactly one 64 KiB buffer of truncated JSON.
 *
 * That is not hypothetical here. The gate census emits ~100 KB and every
 * parent reads it through `spawnSync`, which is a pipe — so the dark-test
 * ratchet died with "census output is not JSON" and `npm test` was red. The
 * failure read like a broken script rather than a ratchet violation, which is
 * why it survived: the guard built to stop dark tests accumulating was itself
 * disabled by the accumulation of dark tests.
 *
 * These tests pin the fix at the level that actually broke: the bytes a PIPE
 * receives, not the bytes a file receives.
 */

test("the gate census delivers its whole report through a PIPE, not one buffer of it", () => {
  // spawnSync gives the child a pipe — the same shape every real caller uses.
  const piped = spawnSync(process.execPath, [CENSUS, "--json"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  })

  assert.notEqual(piped.status, null, "the census must exit, not be killed by a signal")
  assert.ok(piped.stdout.length > 0, "the census wrote nothing to stdout")

  // The tell-tale of the bug: output ending at exactly one pipe buffer.
  assert.notEqual(
    piped.stdout.length,
    65536,
    "stdout is exactly 64 KiB — the pipe was truncated by process.exit()",
  )

  // The real assertion: it parses. A truncated payload cannot.
  let parsed: unknown
  assert.doesNotThrow(() => {
    parsed = JSON.parse(piped.stdout)
  }, "the census report through a pipe must be complete JSON")

  const record = parsed as { darkTestFiles?: unknown }
  assert.ok(Array.isArray(record.darkTestFiles), "the report must carry darkTestFiles")
})

test("a PIPE and a FILE receive byte-identical census output", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "codevalanche-census-stdout-"))
  try {
    const target = path.join(dir, "census.json")
    // Writing to a file is the path that always worked; it is the control.
    const toFile = spawnSync(
      process.execPath,
      ["-e", `const {openSync}=require("node:fs");const fd=openSync(${JSON.stringify(target)},"w");require("node:child_process").spawnSync(process.execPath,[${JSON.stringify(CENSUS)},"--json"],{stdio:["ignore",fd,"ignore"],cwd:${JSON.stringify(REPO_ROOT)}});`],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    )
    assert.equal(toFile.status, 0, toFile.stderr)

    const piped = spawnSync(process.execPath, [CENSUS, "--json"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    })

    assert.equal(
      piped.stdout.length,
      readFileSync(target, "utf8").length,
      "a pipe must receive exactly what a file receives",
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the dark-test ratchet reaches its own verdict instead of dying on truncated JSON", () => {
  const ratchet = spawnSync(process.execPath, [RATCHET], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  })

  // Exit 2 is the census-is-broken code. The ratchet's OWN verdicts are 0 (clean)
  // and 1 (ratchet violated). Whether the ratchet passes is a separate question,
  // tracked by codevalanche-dark-test-ratchet; what this pins is that it gets to ask.
  assert.notEqual(
    ratchet.status,
    2,
    `the ratchet could not read the census: ${ratchet.stderr.split("\n")[0] ?? ""}`,
  )
  assert.doesNotMatch(
    ratchet.stderr,
    /census output is not JSON/,
    "the ratchet is still being handed truncated JSON",
  )
})
