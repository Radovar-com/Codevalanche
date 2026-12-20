import "./_helpers/declareTestRuntime.mts"

import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { REPO_ROOT, describeEscapes, runUnderPoisonedAmbient } from "./_helpers/codevalancheTestSandboxProbe.mts"
import { SWEEP_MANIFEST_PATH, hashTestFile, listTestFiles, toRepoRelative } from "./_helpers/codevalancheTestSandboxSweep.mjs"
import { captureSandboxSweepInputs, canReuseSandboxSweepEntry, sandboxSweepInputsMatch } from "./_helpers/codevalancheTestSandboxInputs.mjs"

/**
 * Test isolation, proven — board node P2.0.5.
 *
 * On 2026-08-05 a test run wrote to a PRODUCTION database, overwrote the
 * configuration of an agent that was live on a mission, and the fixtures then
 * deleted that database with no backup. The mechanism was not a dangerous path
 * written into a test. It was an isolation locator being UNSET, production code
 * falling back to the user's real data directory, and a test writing there.
 *
 * That mechanism is live in this repository. With CODEVALANCHE_DESKTOP_USER_DATA_DIR
 * unset, resolveCodevalancheManagedLocalEnginePaths() resolves to
 * %APPDATA%\Codevalanche Desktop, which on a developer machine holds the session
 * secret, the secret-authority record, the provider auth store and downloaded
 * model weights. No test source has to mention any of that for the write to land
 * there, which is why a grep over test sources could not have caught the
 * incident: the destination is composed at runtime, inside lib/.
 *
 * So this pin does not grep for paths. It RUNS code with the ambient user
 * locations redirected into empty, disposable directories, and then looks at
 * what appeared in them. Residue in those directories is proof, after the fact,
 * that the code under observation resolved its state location through the
 * ambient fall-back instead of through an isolation locator — and it is agnostic
 * to how the write happened, which an fs monkeypatch is not (measured: the
 * Claude thread store writes through `node:fs/promises` named imports, which a
 * patch on the `node:fs` module object never sees).
 *
 * WHAT CHANGED, AND WHY. This pin used to close with a CENSUS: a hand-kept list
 * of the test files whose own source text named an ambient location, asserted
 * not to grow. That layer was measured and replaced, because it sampled the
 * wrong population in both directions. Executing all 1105 test files under the
 * poison found 13 files putting Codevalanche's own state into a real user location —
 * and only 4 of them named an ambient location in their source, so the census
 * was blind to 9. Meanwhile the three files whose appearance turned the census
 * red were each executed and each proved CLEAN: the list was demanding review
 * for files that had no defect. A list that misses two thirds of the real
 * defects while flagging non-defects is not a weak proof of the property, it is
 * a proof of a different property nobody needs.
 *
 * The layers now, weakest claim to strongest:
 *
 *  1. ORACLE. The detector separates the incident shape from a correctly
 *     isolated test, both executed against the same real production resolver.
 *     If this ever stops discriminating, every green below it is vacuous.
 *  2. EXEMPTION HONESTY. The tool-noise exemption is DERIVED from a run of a
 *     bare third-party spawn, and is proven unable to match Codevalanche state.
 *  3. COVERAGE BY EXECUTION. Every test file in the repository is either
 *     executed under the poison right now, or is byte-identical to content a
 *     recorded sweep already executed and cleared. Nothing is sampled.
 *  4. RESIDUE. No unrecognised leak shape has appeared at the repository root.
 *
 * Layer 3 also binds the observed inputs: reviewed source, helpers, runtime and
 * native/dependency outputs. An incomplete input graph forces reobservation;
 * legacy test-bytes-only receipts cannot certify changed product behavior.
 */

const isProbeChild = process.env.CODEVALANCHE_TEST_SANDBOX_CHILD === "1"

test("R11: sweep verdict requires a successful, executed, non-skipped test file", () => {
  const sweep = readFileSync(path.join(REPO_ROOT, "tests/_helpers/codevalancheTestSandboxSweep.mjs"), "utf8")
  const expression = /const verdict =([\s\S]*?)\n      results\[file\]/u.exec(sweep)?.[1]?.trim()
  assert.ok(expression, "the sweep must classify each observed file")
  const classify = Function("result", `return ${expression}`) as (result: Record<string, unknown>) => string
  const base = { escapes: [], timedOut: false, testsRun: 2, exitCode: 0, stdout: "ℹ tests 2\nℹ skipped 0" }
  assert.equal(classify(base), "clean")
  assert.equal(classify({ ...base, exitCode: 1 }), "unverified-failed")
  assert.equal(classify({ ...base, testsRun: 0 }), "unverified-zero-tests")
  assert.equal(classify({ ...base, stdout: "ℹ tests 2\nℹ skipped 2" }), "unverified-skipped-only")
  assert.equal(classify({ ...base, testsRun: null, exitCode: 1 }), "unverified-failed")
  assert.equal(classify({ ...base, escapes: [{ locator: "HOME", relativePath: "state" }], exitCode: 1 }), "unverified-failed")
})

test("R11: the real probe reports skipped-only and import-startup failures", () => {
  const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), "codevalanche-r11-"))
  try {
    const skippedFile = path.join(fixtureRoot, "skipped.test.mts")
    const startupFile = path.join(fixtureRoot, "startup.test.mts")
    writeFileSync(skippedFile, 'import test from "node:test"; test("skipped", { skip: true }, () => {})\n')
    writeFileSync(startupFile, 'import "./missing-at-startup.mjs"\n')
    const skipped = runUnderPoisonedAmbient(skippedFile, { asTestFile: true, timeoutMs: 10_000 })
    const startup = runUnderPoisonedAmbient(startupFile, { asTestFile: true, timeoutMs: 10_000 })
    const sweep = readFileSync(path.join(REPO_ROOT, "tests/_helpers/codevalancheTestSandboxSweep.mjs"), "utf8")
    const expression = /const verdict =([\s\S]*?)\n      results\[file\]/u.exec(sweep)?.[1]?.trim()
    assert.ok(expression)
    const classify = Function("result", `return ${expression}`) as (result: Record<string, unknown>) => string
    assert.equal(skipped.testsRun, 1)
    assert.equal(skipped.exitCode, 0)
    assert.equal(classify(skipped), "unverified-skipped-only")
    assert.equal(startup.exitCode, 1)
    assert.equal(classify(startup), "unverified-failed")

    // Execute the pin's final path, not just the sweep classifier: an uncovered
    // file is probed directly after its hash misses the manifest.
    const pin = readFileSync(path.join(REPO_ROOT, "tests/codevalanche-desktop-test-isolation-sandbox-pin.test.mts"), "utf8")
      .replace(/\r\n/g, "\n")
    const start = pin.indexOf("      const escapes = result.escapes.map", pin.indexOf("ran.push(file)"))
    const end = pin.indexOf("\n    }\n\n    // Unverified files", start)
    assert.ok(start >= 0 && end > start)
    const directBlock = pin.slice(start, end)
    const verifyDirect = Function("result", "codevalancheStateResidue", "describeEscapes", `
      const offenders = []
      const blocked = new Set()
      for (const file of ["fixture.test.mts"]) { ${directBlock} }
      return offenders
    `) as (result: Record<string, unknown>, residue: (escapes: string[]) => string[], describe: () => string) => string[]
    const noResidue = () => []
    assert.match(verifyDirect(skipped, noResidue, () => "")[0] ?? "", /skipped/i)
    assert.match(verifyDirect(startup, noResidue, () => "")[0] ?? "", /failed|exit/i)
    const failedWithResidue = {
      ...startup,
      escapes: [{ locator: "HOME", relativePath: "state", realEquivalent: "C:/state" }],
    }
    const bothFailures = verifyDirect(failedWithResidue, (escapes) => escapes, () => "state residue")
    assert.equal(bothFailures.length, 2, "a failed child and its residue must both be reported")
    assert.match(bothFailures[0] ?? "", /state residue/)
    assert.match(bothFailures[1] ?? "", /failed|exit/i)
  } finally {
    const relative = path.relative(path.resolve(os.tmpdir()), path.resolve(fixtureRoot))
    assert.ok(relative.startsWith("codevalanche-r11-") && !path.isAbsolute(relative) && !relative.startsWith(".."))
    rmSync(fixtureRoot, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------------ *
 * Layer 1 — the oracle.
 * ------------------------------------------------------------------ */

test("the 2026-08-05 shape is caught: an unset locator resolving to the real user data directory", () => {
  const result = runUnderPoisonedAmbient("tests/_helpers/codevalancheTestSandboxLeakingProbe.mjs")

  assert.equal(
    result.timedOut,
    false,
    "the leaking probe timed out, so it never reached the write and this verdict would be vacuous",
  )
  assert.notEqual(
    result.escapes.length,
    0,
    "the leaking probe reproduces the incident against real production code and MUST leave residue. " +
      `It left none, so the detector is not detecting.\nstderr:\n${result.stderr}`,
  )

  const realAppData = process.env.APPDATA
  assert.ok(realAppData, "this machine has no APPDATA, so the incident's destination cannot be named")

  const written = result.escapes.find((escape) => escape.relativePath.endsWith("leaked-by-a-test.json"))
  assert.ok(
    written,
    `the probe's file never appeared in the poisoned location. Residue was:\n${describeEscapes(result.escapes)}`,
  )
  assert.equal(written.locator, "APPDATA", "the leak must be attributed to the ambient locator it flowed through")
  assert.ok(
    written.realEquivalent.startsWith(realAppData),
    `the residue must map back to a real destination under ${realAppData}, got ${written.realEquivalent}`,
  )
  assert.match(
    written.realEquivalent,
    /Codevalanche Desktop/,
    "the destination must be the product's real user data directory, not some unrelated path",
  )
})

test("a test that isolates itself the way this codebase already does is left alone", () => {
  const result = runUnderPoisonedAmbient("tests/_helpers/codevalancheTestSandboxIsolatedProbe.mjs")

  assert.equal(result.timedOut, false, "the isolated probe timed out")
  assert.equal(
    result.exitCode,
    0,
    `the isolated probe must run cleanly under the poison; it did not.\nstderr:\n${result.stderr}`,
  )
  // It calls the SAME production resolver and writes MORE than the leaking probe
  // does. The only difference is that it set its locator first. Without this
  // case, a detector that shouted "escape" at every run would look identical to
  // one that works.
  assert.deepEqual(
    result.escapes,
    [],
    "a correctly isolated test must leave the ambient locations untouched, but it wrote:\n" +
      describeEscapes(result.escapes),
  )
})

test("a leaking file handed to `node --test` is really evaluated, and really observed", () => {
  // Layer 3 runs candidate files through `node --test`. This proves that path
  // works end to end, because a measured false green lives in it: a child that
  // inherits NODE_TEST_CONTEXT from this very process prints a recursion warning,
  // runs NOTHING and exits 0, which is indistinguishable from a clean test unless
  // the count is checked. Both halves are asserted below: the file ran, AND the
  // leak was seen.
  const result = runUnderPoisonedAmbient("tests/_helpers/codevalancheTestSandboxLeakingTestProbe.mts", {
    asTestFile: true,
  })

  assert.equal(result.timedOut, false, "the leaking test-file probe timed out")
  assert.equal(
    result.testsRun,
    1,
    "the child must report having run exactly the one test in the probe. Reporting none means the runner " +
      `skipped the file and every layer-3 verdict is worthless.\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  )
  assert.ok(
    result.escapes.some((escape) => escape.relativePath.endsWith("leaked-by-a-test-file.json")),
    `the probe's write was not observed. Residue was:\n${describeEscapes(result.escapes)}`,
  )
})

/* ------------------------------------------------------------------ *
 * Layer 2 — what may be forgiven, and the proof that it is not a hole.
 * ------------------------------------------------------------------ */

/**
 * Residue the operating system's own tooling creates, not this repository.
 *
 * `powershell.exe -NoProfile -NonInteractive` creates its profile directories on
 * startup; cargo and rustup create ~/.rustup; npm creates its cache. A Codevalanche
 * test that shells out to any of them inherits the residue without having
 * written a byte of it, and on a real machine those directories already exist.
 *
 * These shapes are NOT trusted because they are written here. The test below
 * runs a file that spawns PowerShell and nothing else, and requires this list to
 * cover what actually appeared — and separately requires that no entry can match
 * a Codevalanche state path. An exemption that could swallow the defect it exempts
 * around would fail that second assertion.
 */
const TOOL_RESIDUE_SHAPES: readonly { readonly match: RegExp; readonly tool: string }[] = [
  { match: /^USERPROFILE:AppData(\/(Local|Roaming))?$/, tool: "powershell.exe, on startup" },
  { match: /^USERPROFILE:AppData\/(Local|Roaming)\/Microsoft(\/|$)/, tool: "powershell.exe / Windows components" },
  { match: /^LOCALAPPDATA:Microsoft(\/|$)/, tool: "powershell.exe / Windows components" },
  { match: /^USERPROFILE:\.rustup(\/|$)/, tool: "rustup, invoked by the Rust conformance suites" },
  { match: /^USERPROFILE:\.cargo(\/|$)/, tool: "cargo, invoked by the Rust conformance suites" },
  { match: /^USERPROFILE:AppData\/Roaming\/Adobe(\/|$)/, tool: "Windows icon and shell tooling" },
  { match: /^(LOCALAPPDATA|HOME):npm-cache(\/|$)/, tool: "npm, invoked by the gate suites" },
]

/** Residue shapes that are Codevalanche's own state, i.e. the thing being defended. */
const CODEVALANCHE_STATE_RESIDUE_SAMPLES: readonly string[] = [
  "APPDATA:Codevalanche Desktop/codevalanche-session-secret",
  "APPDATA:Codevalanche Desktop/codevalanche-models/model.gguf",
  "LOCALAPPDATA:CodevalancheDesktop/usage.json",
  "LOCALAPPDATA:CodevalancheDesktop/claude-threads.json",
  "USERPROFILE:.creator-desktop/claude-threads.json",
  "USERPROFILE:AppData/Roaming/Codevalanche Desktop/codevalanche-engine",
  "HOME:.creator-desktop/claude-threads.json",
  // macOS: the platform default is now the packaged app's OWN userData root
  // (productName "Codevalanche Desktop"), so an unlocated write here lands in the
  // real store rather than in a fabricated ~/AppData tree. That makes this pin
  // load-bearing on macOS, which is exactly why the shape is listed.
  "HOME:Library/Application Support/Codevalanche Desktop/settings.json",
  "HOME:Library/Application Support/Codevalanche Desktop/codevalanche-models/model.gguf",
]

function isToolResidue(escape: string): boolean {
  return TOOL_RESIDUE_SHAPES.some((shape) => shape.match.test(escape))
}

test("the tool-noise exemption is derived from a bare tool spawn, not from belief", () => {
  const result = runUnderPoisonedAmbient("tests/_helpers/codevalancheTestSandboxToolResidueProbe.mjs")
  assert.equal(result.timedOut, false, "the tool-residue probe timed out")
  assert.equal(result.exitCode, 0, `the tool-residue probe failed:\n${result.stderr}`)

  const observed = result.escapes.map((escape) => `${escape.locator}:${escape.relativePath}`)
  const unexplained = observed.filter((escape) => !isToolResidue(escape))
  assert.deepEqual(
    unexplained,
    [],
    "spawning a third-party tool with NO Codevalanche code in the process produced residue this pin does not " +
      "recognise as tool noise. Either the tool changed, or something in the probe is doing more than it " +
      `claims. Every test that shells out will now be reported as a leaker:\n  ${unexplained.join("\n  ")}`,
  )
})

test("no tool-noise exemption can swallow a write to Codevalanche's own state", () => {
  const swallowed = CODEVALANCHE_STATE_RESIDUE_SAMPLES.filter((sample) => isToolResidue(sample))
  assert.deepEqual(
    swallowed,
    [],
    "these Codevalanche state paths are matched by a tool-noise exemption, so a test writing them would be " +
      `reported clean. That is the 2026-08-05 defect with the alarm disconnected:\n  ${swallowed.join("\n  ")}`,
  )
})

/**
 * Files that cannot be OBSERVED to completion under a redirected home, with the
 * reason each one cannot.
 *
 * A file listed here is NOT excused from the residue check. It is excused only
 * from having to finish: its residue is still collected and still has to be
 * clean of Codevalanche state. The distinction matters — "we could not watch it" is a
 * reason to look harder, not a reason to stop looking.
 */
const VERIFICATION_BLOCKED: readonly { readonly file: string; readonly reason: string }[] = [
  {
    file: "tests/shared/codevalanche-workspace-preview-credentialless.test.mts",
    reason: "exceeds the sweep timeout under a redirected home; residue still required clean",
  },
  {
    file: "tests/codevalanche-studio-queued-steer-compact-mounted.test.mts",
    reason:
      "the mounted DOM proof exceeds even a measured 240-second redirected-home sweep; its completed " +
      "ordinary test receipt remains separate and its residue up to the kill is still required clean",
  },
]

test("every verification-blocked file is real, and none is excused from the residue check", () => {
  const live = new Set(listTestFiles(path.join(REPO_ROOT, "tests")).map(toRepoRelative))
  const dead = VERIFICATION_BLOCKED.filter((entry) => !live.has(entry.file)).map((entry) => entry.file)
  assert.deepEqual(
    dead,
    [],
    "these files are excused from completing but no longer exist. A dead excuse is how a list of three " +
      `grows into a list of thirty nobody reads:\n  ${dead.join("\n  ")}`,
  )
  const unreasoned = VERIFICATION_BLOCKED.filter((entry) => entry.reason.trim().length < 40).map((e) => e.file)
  assert.deepEqual(unreasoned, [], `these exemptions carry no usable reason:\n  ${unreasoned.join("\n  ")}`)
})

/* ------------------------------------------------------------------ *
 * Layer 3 — coverage by execution.
 * ------------------------------------------------------------------ */

type SweepEntry = { inputs?: unknown; verdict: string; hash: string; testsRun: number | null; exitCode?: number | null; escapes: string[] }

function recordedSweepVerdictNeedsVerification(recorded: SweepEntry, blocked: boolean): boolean {
  if (blocked) return false
  if (recorded.verdict === "clean") {
    return recorded.exitCode !== 0 || recorded.testsRun === null || recorded.testsRun === 0
  }
  // Tool residue may explain a recorded leak, but it cannot certify a failed
  // process or a file whose every test was skipped.
  return recorded.verdict === "unverified-failed"
    || recorded.verdict === "unverified-skipped-only"
    || !(recorded.escapes ?? []).length
}

test("R11: failed and skipped-only sweep entries remain uncertified even with tool residue", () => {
  const entry = { hash: "hash", testsRun: 2, exitCode: 0, escapes: ["USERPROFILE:.rustup"] }
  assert.equal(recordedSweepVerdictNeedsVerification({ ...entry, verdict: "unverified-failed" }, false), true)
  assert.equal(recordedSweepVerdictNeedsVerification({ ...entry, verdict: "unverified-skipped-only" }, false), true)
  assert.equal(recordedSweepVerdictNeedsVerification({ ...entry, verdict: "leak" }, false), false)
  assert.equal(recordedSweepVerdictNeedsVerification({ ...entry, verdict: "clean" }, false), false)
  assert.equal(recordedSweepVerdictNeedsVerification({ ...entry, verdict: "clean", exitCode: 1 }, false), true)

  const pin = readFileSync(path.join(REPO_ROOT, "tests/codevalanche-desktop-test-isolation-sandbox-pin.test.mts"), "utf8")
    .replace(/\r\n/g, "\n")
  const start = pin.lastIndexOf("      if (canReuseSandboxSweepEntry(recorded, currentHash, currentInputs))")
  const end = pin.indexOf("\n\n      // Not covered", start)
  assert.ok(start >= 0 && end > start)
  const recordedBlock = pin.slice(start, end)
  const verifyRecorded = Function("recorded", "recordedSweepVerdictNeedsVerification", `
    const offenders = []
    const blocked = new Set()
    const codevalancheStateResidue = () => []
    for (const file of ["fixture.test.mts"]) {
      const currentHash = "hash"
      const currentInputs = null
      const canReuseSandboxSweepEntry = (entry, hash) => entry && entry.hash === hash
      ${recordedBlock}
    }
    return offenders
  `) as (recorded: SweepEntry, check: typeof recordedSweepVerdictNeedsVerification) => string[]
  assert.equal(verifyRecorded({ ...entry, verdict: "unverified-failed" }, recordedSweepVerdictNeedsVerification).length, 1)
  assert.equal(verifyRecorded({ ...entry, verdict: "unverified-skipped-only" }, recordedSweepVerdictNeedsVerification).length, 1)
  assert.equal(verifyRecorded({ ...entry, verdict: "clean", exitCode: 1 }, recordedSweepVerdictNeedsVerification).length, 1)
  assert.deepEqual(verifyRecorded({ ...entry, verdict: "clean" }, recordedSweepVerdictNeedsVerification), [])
})

function readSweepManifest(): Record<string, SweepEntry> {
  try {
    return JSON.parse(readFileSync(SWEEP_MANIFEST_PATH, "utf8")).files ?? {}
  } catch {
    return {}
  }
}

/** Codevalanche-state residue in a set of escapes, i.e. everything tool noise cannot explain. */
function codevalancheStateResidue(escapes: readonly string[]): string[] {
  return escapes.filter((escape) => !isToolResidue(escape))
}

test(
  "every test file keeps Codevalanche's state out of the user's real locations, run or recorded",
  { skip: isProbeChild ? "running as a probe child" : false },
  () => {
    const manifest = readSweepManifest()
    const currentInputs = captureSandboxSweepInputs({ root: REPO_ROOT })
    const blocked = new Set(VERIFICATION_BLOCKED.map((entry) => entry.file))
    const files = listTestFiles(path.join(REPO_ROOT, "tests"))
      .map(toRepoRelative)
      // This file spawns children; running itself inside itself would not terminate.
      .filter((file) => file !== "tests/codevalanche-desktop-test-isolation-sandbox-pin.test.mts")
      .sort()

    const offenders: string[] = []
    const ran: string[] = []
    const unverified: string[] = []

    // THE BUDGET, and why this layer has to have one.
    //
    // Every file not covered by a recorded run of identical bytes is executed
    // here, and each execution is allowed up to 90 seconds. That is unbounded
    // work: measured on this branch, 335 of 1,153 files were uncovered, which is
    // up to eight hours in one test. Run alone, this file did not fail — it
    // never returned, which is indistinguishable from a hang and is why nobody
    // noticed the manifest had gone stale.
    //
    // The budget does not excuse anything. A file that could not be reached
    // inside it is UNVERIFIED and fails below, with the command that fixes it.
    // The only thing that changes is that the answer arrives in minutes.
    const budgetMs = Number(process.env.CODEVALANCHE_TEST_SANDBOX_PIN_BUDGET_MS ?? 240_000)
    assert.ok(
      Number.isFinite(budgetMs) && budgetMs > 0,
      `CODEVALANCHE_TEST_SANDBOX_PIN_BUDGET_MS must be a positive number, got ${String(budgetMs)}`,
    )
    const deadline = Date.now() + budgetMs

    for (const file of files) {
      const recorded = manifest[file]
      const currentHash = hashTestFile(path.join(REPO_ROOT, file))

      // Covered: the exact bytes in front of us were executed under the poison
      // and its material input identity still matches. Otherwise reobserve.
      if (canReuseSandboxSweepEntry(recorded, currentHash, currentInputs)) {
        const residue = codevalancheStateResidue(recorded.escapes ?? [])
        if (residue.length > 0) {
          offenders.push(`  ${file}\n    recorded leak: ${residue.join(", ")}`)
        }
        if (recordedSweepVerdictNeedsVerification(recorded, blocked.has(file))) {
          offenders.push(`  ${file}\n    recorded ${recorded.verdict}: nothing proves this file was observed`)
        }
        continue
      }

      // Not covered — so run it now. This is what makes a new or edited test file
      // impossible to add without being observed.
      if (Date.now() >= deadline) {
        unverified.push(file)
        continue
      }
      ran.push(file)
      const result = runUnderPoisonedAmbient(file, { asTestFile: true, timeoutMs: 90_000 })
      const escapes = result.escapes.map((escape) => `${escape.locator}:${escape.relativePath}`)
      const residue = codevalancheStateResidue(escapes)
      // Report residue and execution failure independently; neither erases the other.
      if (residue.length > 0) {
        offenders.push(`  ${file}\n${describeEscapes(result.escapes.filter((e) => residue.includes(`${e.locator}:${e.relativePath}`)))}`)
      }
      if (blocked.has(file)) continue
      // A file that could not be OBSERVED has not been cleared. Fail closed: an
      // unverifiable file is exactly where a leak would hide, and a child that
      // exits 0 without evaluating a single line looks identical to a clean one.
      if (result.timedOut) {
        offenders.push(`  ${file}\n    could not be verified: the run timed out`)
      } else if (result.exitCode !== 0) {
        offenders.push(`  ${file}\n    could not be verified: the child exited with code ${String(result.exitCode)}`)
      } else if (result.testsRun === null) {
        offenders.push(
          `  ${file}\n    could not be verified: the child reported no test count, so nothing proves it ran` +
            `\n    child stderr: ${result.stderr.trim().split("\n")[0] ?? "(empty)"}`,
        )
      } else if (result.testsRun === 0) {
        offenders.push(`  ${file}\n    could not be verified: the child ran 0 tests`)
      } else if (Number(/(?:^|\n)\s*(?:ℹ|#)\s*skipped\s+(\d+)/u.exec(result.stdout)?.[1] ?? 0) === result.testsRun) {
        offenders.push(`  ${file}\n    could not be verified: every test was skipped`)
      }
    }

    // Unverified files are reported FIRST and separately, because "we ran out
    // of time" is a different fact from "this file leaked", and a reader who
    // sees them mixed will treat both as noise.
    if (currentInputs) assert.ok(sandboxSweepInputsMatch(currentInputs, captureSandboxSweepInputs({ root: REPO_ROOT })), "sandbox material inputs changed during verification")

    assert.deepEqual(
      unverified,
      [],
      `${unverified.length} of ${files.length} test files could not be observed inside the ` +
        `${Math.round(budgetMs / 1000)}-second budget, because the recorded sweep no longer covers their bytes. ` +
        "They are NOT cleared. Refresh the manifest so their verdicts are recorded again:\n\n" +
        "  node --experimental-strip-types --experimental-specifier-resolution=node \\n" +
        "    tests/_helpers/codevalancheTestSandboxSweep.mjs\n\n" +
        "Raise CODEVALANCHE_TEST_SANDBOX_PIN_BUDGET_MS to spend longer here instead. The first few:\n" +
        unverified.slice(0, 10).map((file) => `  ${file}`).join("\n"),
    )

    assert.deepEqual(
      offenders,
      [],
      `${files.length} test files checked, ${ran.length} executed now and the rest covered by recorded runs ` +
        "of identical bytes. These resolved a Codevalanche state path through the ambient user locations instead " +
        "of an isolation locator. On a machine where nobody poisoned those variables, the paths below are " +
        `what they would have written to for real:\n${offenders.join("\n")}\n\n` +
        "Fix: import ./_helpers/codevalancheTestSandboxIsolate.mts FIRST, which mints a disposable root and sets " +
        "Codevalanche's own locators. If the test hands a SYNTHETIC env object to a resolver, that object needs " +
        "the locator too — setting it on process.env cannot reach it.",
    )
  },
)

/* ------------------------------------------------------------------ *
 * Layer 4 — residue already on disk at the repository root.
 * ------------------------------------------------------------------ */

test("tests leave no empty directories at the repository root", () => {
  const tracked = new Set(
    execFileSync("git", ["ls-files", "-z"], { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
      .split("\0")
      .filter(Boolean)
      .map((file) => file.split("/")[0]),
  )

  const rootLeaks: string[] = []
  for (const entry of readdirSync(REPO_ROOT, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    if (entry.name === ".git" || entry.name === "node_modules" || tracked.has(entry.name)) continue
    let children: string[]
    try {
      children = readdirSync(path.join(REPO_ROOT, entry.name))
    } catch {
      continue
    }
    // An EMPTY untracked directory at the repository root is the signature: no
    // build step, no tool and no developer workflow produces one, and git cannot
    // report it. A non-empty untracked directory is build output or scratch and
    // is out of scope here.
    if (children.length !== 0) continue
    rootLeaks.push(entry.name)
  }

  assert.deepEqual(
    rootLeaks,
    [],
    "empty untracked directories appeared at the repository root. Tests must create disposable state under " +
      "scratchpad or the test sandbox, never beside product sources. Git cannot report these directories " +
      `because it does not track empty directories:\n${rootLeaks.map((name) => `  ${name}`).join("\n")}`,
  )
})

test("tests and agents leave no disposable artifacts at the repository root", () => {
  const disposableDirectoryNames = new Set([".tmp", "tmp", "test-results", "graphify-out"])
  const disposableArtifacts = readdirSync(REPO_ROOT, { withFileTypes: true })
    .filter((entry) => {
      if (entry.isDirectory()) return disposableDirectoryNames.has(entry.name)
      if (!entry.isFile()) return false
      return /^(?:\.(?:codex|codevalanche)-.*\.log|dist-build-.*\.(?:log|pid)|.*\.tsbuildinfo)$/.test(entry.name)
    })
    .map((entry) => entry.name)
    .sort()

  assert.deepEqual(
    disposableArtifacts,
    [],
    "tests and agents must write disposable logs, reports, caches, and state under scratchpad or the test " +
      `sandbox, never the repository root:\n${disposableArtifacts.map((name) => `  ${name}`).join("\n")}`,
  )
})
