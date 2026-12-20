import "../_helpers/declareTestRuntime.mts"

import assert from "node:assert/strict"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  CODEVALANCHE_TEST_SANDBOX_PARENT,
  REPO_ROOT,
  isCodevalancheSandboxPathConfined,
  runUnderPoisonedAmbient,
} from "../_helpers/codevalancheTestSandboxProbe.mts"
import { SWEEP_MANIFEST_PATH } from "../_helpers/codevalancheTestSandboxSweep.mjs"

/**
 * The isolation harness stays inside its own sandbox — D18, 2026-09-04.
 *
 * WHAT HAPPENED. The running app died mid-session: "The run failed: The Claude
 * CLI could not be started." The model had in fact answered. The real cause was
 * that the three EMPTY subdirectories of the app's live sterile-Git runtime —
 * `<TEMP>\codevalanche-sterile-git-<pid>-*\{hooks,template,home}` — were gone, so
 * every git call afterwards threw ENOENT on `lstat`, the provider's catch-all
 * classified any ENOENT as `claude_cli_not_installed`, and the finished answer
 * was discarded along with it. Every run in the app failed until restart. All
 * 1,739 stale `codevalanche-sterile-git-*` directories in that same `%TEMP%` had
 * lost theirs too, and the timestamps matched a test run.
 *
 * WHAT WAS MEASURED HERE, on 5c0ef1a4d, before the fix these tests pin:
 *
 *   - A child spawned by `runUnderPoisonedAmbient` reported `os.tmpdir()` as
 *     `C:\Users\dev\AppData\Local\Temp` — the machine's own, the very
 *     directory the installed app keeps its live runtime in.
 *   - A directory that child created there SURVIVED the sandbox's disposal.
 *   - That `%TEMP%` held 1,745 stale `codevalanche-sterile-git-*` directories at
 *     the moment of the measurement.
 *
 * So the harness and the running app shared one directory, and the harness left
 * litter in it a thousand entries at a time. Which process removed those empty
 * subdirectories was never established — a temp cleaner would do the same, and
 * the product has to survive that either way (a separate lane's problem). This
 * lane's problem is simpler and fully in hand: a test harness has no business in
 * that directory at all.
 *
 * These tests are the standing statement of that. Two of them failed against
 * the unfixed probe; the deletion canary did not, and is kept as a regression
 * rather than offered as evidence about the deleter's identity.
 */

const TEMP_PROBE = "tests/_helpers/codevalancheTestSandboxTempProbe.mjs"

type TempProbeReport = {
  readonly tmpdir: string
  readonly env: { readonly TEMP: string | null; readonly TMP: string | null; readonly TMPDIR: string | null }
  readonly canaryRoot: string
  readonly canaryEmptyChild: string
  readonly sandboxRoot: string | null
}

function runTempProbe(): { report: TempProbeReport; stdout: string; stderr: string } {
  const result = runUnderPoisonedAmbient(TEMP_PROBE)
  assert.equal(result.timedOut, false, "the temp probe timed out, so its report proves nothing")
  assert.equal(result.exitCode, 0, `the temp probe did not run cleanly:\n${result.stderr}`)
  const line = result.stdout.trim().split("\n").filter((entry) => entry.startsWith("{")).at(-1)
  assert.ok(line, `the temp probe printed no report. stdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
  return { report: JSON.parse(line) as TempProbeReport, stdout: result.stdout, stderr: result.stderr }
}

/* ------------------------------------------------------------------ *
 * 1 — the child's scratch is the sandbox's, not the machine's.
 * ------------------------------------------------------------------ */

test("a probe child's temporary directory is inside the sandbox, not the machine's", () => {
  const { report } = runTempProbe()

  assert.ok(report.sandboxRoot, "the child was given no sandbox root")
  assert.ok(
    isCodevalancheSandboxPathConfined(report.tmpdir),
    "the child resolved os.tmpdir() to " + report.tmpdir + ", outside " + CODEVALANCHE_TEST_SANDBOX_PARENT +
      ". That is the machine's shared temporary directory — the one the installed app keeps its live " +
      "sterile-Git runtime in — and a test child has no business writing into it.",
  )
  assert.ok(
    path.resolve(report.tmpdir).startsWith(path.resolve(report.sandboxRoot)),
    `the child's temp (${report.tmpdir}) is not inside its own sandbox (${report.sandboxRoot})`,
  )

  // All three names, because `os.tmpdir()` reads TMPDIR then TMP then TEMP on
  // POSIX and TEMP then TMP on Windows, and git/cargo/PowerShell each read one
  // of them. Two out of three leaves the machine's directory reachable.
  for (const [name, value] of Object.entries(report.env)) {
    assert.ok(value, `${name} was not redirected, so a tool that reads it reaches the machine's temp`)
    assert.ok(
      isCodevalancheSandboxPathConfined(value),
      `${name} points at ${value}, outside ${CODEVALANCHE_TEST_SANDBOX_PARENT}`,
    )
  }
})

/* ------------------------------------------------------------------ *
 * 2 — nothing a child makes outlives the sandbox.
 * ------------------------------------------------------------------ */

test("nothing a probe child leaves in its temp survives, and none of it lands on the machine", () => {
  const machineTemp = os.tmpdir()
  const before = new Set(
    readdirSync(machineTemp).filter((entry) => entry.startsWith("codevalanche-")),
  )

  const { report } = runTempProbe()

  // The child deliberately does NOT clean up after itself: the question is what
  // an untidy child leaves behind, which is exactly what accumulated 1,745
  // directories on the machine that was measured.
  assert.equal(
    existsSync(report.canaryRoot),
    false,
    `the child's scratch directory outlived the sandbox: ${report.canaryRoot}`,
  )
  assert.equal(
    existsSync(report.canaryEmptyChild),
    false,
    `the child's empty subdirectory outlived the sandbox: ${report.canaryEmptyChild}`,
  )

  // Scoped to the product's own prefix so an unrelated process minting a temp
  // directory mid-test cannot fail this; every directory the harness makes
  // carries it.
  const after = readdirSync(machineTemp).filter((entry) => entry.startsWith("codevalanche-"))
  const appeared = after.filter(
    (entry) => !before.has(entry) && path.join(machineTemp, entry) !== CODEVALANCHE_TEST_SANDBOX_PARENT,
  )
  assert.deepEqual(
    appeared,
    [],
    `a probe run added these to the machine's temporary directory (${machineTemp}). Everything the ` +
      `harness creates belongs under ${CODEVALANCHE_TEST_SANDBOX_PARENT}, which is disposed with the run.`,
  )
})

/* ------------------------------------------------------------------ *
 * 3 — the harness removes nothing it did not create.
 * ------------------------------------------------------------------ */

test("a probe run leaves a live sterile-Git runtime in the machine's temp untouched", () => {
  // THE D18 SHAPE, PLANTED. `hooks`, `template` and `home` are EMPTY
  // directories: git tracks no empty directory, nothing in the product
  // recreated them, and nothing in `git status` showed them missing. Their
  // disappearance was invisible right up to the moment every run in the app
  // started failing.
  //
  // HONEST LIMIT: this canary did NOT fail against the unfixed probe. Nothing
  // in this repository was found to delete those directories, and this test is
  // not evidence that anything did. It is here because the harness is now
  // provably out of that directory, and a future change that puts it back —
  // a "clean up stale temp" convenience, most likely — should have to walk
  // past a failing test to do it.
  const machineTemp = os.tmpdir()
  const canaryRoot = path.join(machineTemp, `codevalanche-sterile-git-${process.pid}-confinement-canary`)
  const canaryChildren = ["hooks", "template", "home"].map((name) => path.join(canaryRoot, name))
  try {
    for (const child of canaryChildren) mkdirSync(child, { recursive: true })

    runTempProbe()

    const missing = canaryChildren.filter((child) => !existsSync(child))
    assert.deepEqual(
      missing,
      [],
      "a probe run removed empty subdirectories of a sterile-Git runtime in the machine's temporary " +
        "directory. That is D18: the running app's git calls all throw ENOENT afterwards and every run " +
        "fails until restart.",
    )
    assert.ok(existsSync(canaryRoot), "a probe run removed the runtime root itself")
  } finally {
    rmSync(canaryRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
})

/* ------------------------------------------------------------------ *
 * 4 — the disposer's confinement rule, directly.
 * ------------------------------------------------------------------ */

test("the sandbox disposer's confinement rule admits only paths under its own parent", () => {
  const parent = CODEVALANCHE_TEST_SANDBOX_PARENT

  assert.equal(isCodevalancheSandboxPathConfined(path.join(parent, "codevalanche-isolation-probe-abc123")), true)
  assert.equal(isCodevalancheSandboxPathConfined(path.join(parent, "a", "b", "c")), true)

  // Everything a mis-composed path could become. `rmSync(recursive, force)` on
  // any of these is unrecoverable, and the argument is built at runtime.
  const refused = [
    parent,
    os.tmpdir(),
    path.dirname(parent),
    path.join(os.tmpdir(), "codevalanche-sterile-git-1234-Ov8RLx"),
    path.join(parent, "..", "codevalanche-sterile-git-1234-Ov8RLx"),
    path.join(parent, ".."),
    REPO_ROOT,
    os.homedir(),
    process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming"),
    // A sibling whose name merely starts with the parent's, which a
    // `startsWith` check would have accepted.
    `${parent}-sibling`,
  ]
  for (const candidate of refused) {
    assert.equal(
      isCodevalancheSandboxPathConfined(candidate),
      false,
      `the confinement rule admitted ${candidate}, which a recursive delete must never be pointed at`,
    )
  }
})

/* ------------------------------------------------------------------ *
 * 5 — the sweep's only write target.
 * ------------------------------------------------------------------ */

test("the sweep writes to its manifest and to nothing else", () => {
  // A SOURCE-SHAPE CHECK, and labelled as one. It reads the sweep's own text
  // and requires every filesystem write in it to name the manifest — it does
  // not observe a run. Its value is that the module's header claims "It never
  // writes anywhere else", and an unproven claim in a comment is how a second
  // write gets added by someone who read the comment and believed it.
  const sweepPath = path.join(REPO_ROOT, "tests", "_helpers", "codevalancheTestSandboxSweep.mjs")
  const source = readFileSync(sweepPath, "utf8")

  const writeCalls = [...source.matchAll(/\b(writeFileSync|appendFileSync|mkdirSync|rmSync|unlinkSync|rmdirSync|cpSync|renameSync|writeFile|appendFile|rm|mkdir|unlink|rename)\s*\(/gu)]
    .map((match) => {
      const start = match.index ?? 0
      // Flattened, not first-line-only: the sweep's single write spans four
      // lines and its destination argument is on the second of them.
      const call = source.slice(start, start + 200).replace(/\s+/gu, " ")
      return { name: match[1] as string, call }
    })

  assert.ok(writeCalls.length > 0, "found no filesystem write in the sweep at all; this check is not reading it")
  const offenders = writeCalls.filter(
    (entry) => !(entry.name === "writeFileSync" && entry.call.includes("SWEEP_MANIFEST_PATH")),
  )
  assert.deepEqual(
    offenders.map((entry) => entry.call),
    [],
    "the sweep performs a filesystem write that is not its manifest. Every child it spawns is already " +
      "sandboxed; the sweep process itself must touch exactly one path.",
  )

  assert.ok(
    path.resolve(SWEEP_MANIFEST_PATH).startsWith(path.join(REPO_ROOT, "tests", "_helpers") + path.sep),
    `the sweep manifest is written outside tests/_helpers: ${SWEEP_MANIFEST_PATH}`,
  )
})
