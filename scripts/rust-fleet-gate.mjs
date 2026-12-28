#!/usr/bin/env node
/**
 * THE RUST FLEET GATE — one fail-closed command for every Cargo workspace in
 * this repository.
 *
 * Manifest, package, workspace, and binary discovery belongs to
 * tests/helpers/rustSatelliteHarness.mts. This runner consumes that projection;
 * it must not grow a second TOML walk or binary parser. The projection plans one
 * default build and one test per distinct workspace, plus only the explicit
 * package builds required for feature-gated binaries.
 *
 * Usage:
 *   node scripts/rust-fleet-gate.mjs              build + test the whole fleet
 *   node scripts/rust-fleet-gate.mjs --no-build   test only (binaries assumed present)
 *   node scripts/rust-fleet-gate.mjs --json       deterministic machine-readable report
 *   CODEVALANCHE_RUST_FLEET_PART=2/5              the same build, and the first quarter of the test programs
 */

import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { getEnvironment } from "../lib/config/environment.ts"
import { resolveCodevalancheCargoOutputDirectory } from "./codevalanche-desktop-cargo-target.mjs"
import { rustEnvironment } from "./rust-toolchain.mjs"
import { prepareRustFleetFrameFixtures } from "./rust-fleet-frame-fixtures.mjs"
import { prepareRustFleetTestEnvironment } from "./rust-fleet-test-environment.mjs"
import { parseRustFleetPart, readRustTestPrograms, rustFleetPartPasses, rustFleetPassEnvironment } from "./rust-fleet-parts.mjs"
import { prepareRustFleetVoiceFixtures, rustFleetVoiceEnvironment } from "./rust-fleet-voice-fixtures.mjs"
import { cargoRunTimes, parseCargoTestOutput, stoppedTestRun } from "./rust-fleet-test-results.mjs"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const EXE = process.platform === "win32" ? ".exe" : ""
const args = process.argv.slice(2)
const wantJson = args.includes("--json")
const skipBuild = args.includes("--no-build")

function resolveCargo() {
  const candidates = [
    process.env.CODEVALANCHE_RUST_CARGO,
    path.join(os.homedir(), ".cargo", "bin", `cargo${EXE}`),
    "cargo",
  ].filter(Boolean)
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ["--version"], { env: rustEnvironment(), encoding: "utf8", windowsHide: true })
    if (probe.status === 0) return { path: candidate, version: probe.stdout.trim() }
  }
  console.error(
    "rust-fleet-gate: cargo not found. Tried:\n" +
      candidates.map((candidate) => `  - ${candidate}`).join("\n") +
      "\nInstall the toolchain, or point CODEVALANCHE_RUST_CARGO at a cargo executable.",
  )
  process.exit(2)
}

function outputTail(result) {
  const lines = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.split(/\r?\n/u)
  // The names and panic messages of failing tests, so a hosted run says what failed, not only how many.
  const failures = lines.flatMap((line, i) => /panicked at/u.test(line) ? lines.slice(i, i + 4)
    : /^test .* FAILED$|STATUS_|exit code: /u.test(line) ? [line] : []).slice(0, 600)
  return [...failures, ...lines.slice(-12)].join("\n")
}

const cargo = resolveCargo()
const fleetPart = parseRustFleetPart(getEnvironment().CODEVALANCHE_RUST_FLEET_PART)
const harness = await import(
  pathToFileURL(path.join(REPO_ROOT, "tests", "helpers", "rustSatelliteHarness.mts")).href
)

let satellites
let fleet
let plan
try {
  harness.assertRustSatelliteRegistryIsComplete()
  satellites = harness.listRustSatellites()
  fleet = harness.discoverRustFleet()
  plan = harness.planRustFleetExecution(fleet, satellites)
} catch (error) {
  const failure = error instanceof Error ? error.message : String(error)
  if (wantJson) {
    console.log(JSON.stringify({ cargo: cargo.version, workspaceRoots: [], packages: [], workspaces: [], alternateTests: [], report: [], failures: [failure] }, null, 2))
  } else {
    console.error(`rust-fleet-gate: fleet planning FAILED\n\n${failure}`)
  }
  process.exit(1)
}

const failures = []
const note = (message) => failures.push(message)
const satelliteById = new Map(satellites.map((satellite) => [satellite.id, satellite]))
const workspaceResults = new Map()

for (const workspace of plan.workspaces) {
  const workspaceDir = path.join(REPO_ROOT, workspace.workspaceDir)
  const workspaceSatellites = workspace.satelliteIds.map((id) => satelliteById.get(id))
  const buildTimeoutMs = Math.max(...workspaceSatellites.map((entry) => entry.buildTimeoutMs))
  const buildPasses = []

  for (const buildPass of workspace.buildPasses) {
    if (skipBuild) {
      buildPasses.push({
        kind: buildPass.kind,
        args: [...buildPass.args],
        packages: [...buildPass.packages],
        requiredFeatures: [...buildPass.requiredFeatures],
        status: "skipped (--no-build)",
        exit: null,
      })
      continue
    }
    const started = Date.now()
    const result = spawnSync(cargo.path, [...buildPass.args], {
      cwd: workspaceDir,
      encoding: "utf8",
      windowsHide: true,
      timeout: buildTimeoutMs,
    })
    const status = result.status === 0 ? "ok" : "FAILED"
    if (fleetPart) console.error(`cargo ${buildPass.args.join(" ")}: ${Math.round((Date.now() - started) / 1000)}s`)
    buildPasses.push({
      kind: buildPass.kind,
      args: [...buildPass.args],
      packages: [...buildPass.packages],
      requiredFeatures: [...buildPass.requiredFeatures],
      status,
      exit: result.status,
    })
    if (result.status !== 0) {
      note(
        `${workspace.workspaceDir}: cargo ${buildPass.args.join(" ")} FAILED ` +
          `(exit ${String(result.status)})\n${outputTail(result)}`,
      )
    }
  }

  const testPass = workspace.testPasses[0]
  const testEnvironment = prepareRustFleetTestEnvironment({
    env: getEnvironment(),
    outputDirectory: resolveCodevalancheCargoOutputDirectory({ workspaceRoot: workspaceDir }),
    repoRoot: REPO_ROOT,
    cwd: workspaceDir,
  })
  Object.assign(testEnvironment, prepareRustFleetFrameFixtures({ repoRoot: REPO_ROOT, env: testEnvironment }))
  const testPasses = fleetPart
    ? rustFleetPartPasses(testPass.args, readRustTestPrograms(cargo.path, workspaceDir), fleetPart)
    : [testPass.args]
  if (fleetPart && process.platform === "win32") {
    // The caller's own values win here too.
    for (const [name, value] of Object.entries(rustFleetVoiceEnvironment(REPO_ROOT))) testEnvironment[name] ??= value
    prepareRustFleetVoiceFixtures({
      programs: testPasses.flatMap((passArgs) => passArgs.filter((_, index) => passArgs[index - 1] === "--test")),
      repoRoot: REPO_ROOT,
      env: testEnvironment,
    })
  }
  const testRuns = testPasses.map((passArgs) => spawnSync(cargo.path, [...passArgs], {
    cwd: workspaceDir,
    encoding: "utf8",
    env: fleetPart ? rustFleetPassEnvironment(passArgs, testEnvironment, fleetPart) : testEnvironment,
    windowsHide: true,
    // A cold release build of the whole workspace on a hosted Windows runner takes longer than 20 minutes.
    timeout: 100 * 60_000,
    // Every crate runs to its end, so the output of all of them has to fit.
    maxBuffer: 64 * 1024 * 1024,
  }))
  // On stderr, so the machine-readable report on stdout stays whole.
  if (fleetPart) testRuns.forEach((run, index) => console.error(cargoRunTimes(run, testPasses[index])))
  const testResult = {
    status: testRuns.find((run) => run.status !== 0)?.status ?? (testRuns.every((run) => run.status === 0) ? 0 : null),
    stdout: testRuns.map((run) => run.stdout ?? "").join("\n"),
    stderr: testRuns.map((run) => run.stderr ?? "").join("\n"),
  }
  const stopped = testRuns.flatMap((run, index) => run.status === null ? [stoppedTestRun(run, testPasses[index])] : [])
  const tests = {
    ...parseCargoTestOutput(`${testResult.stdout ?? ""}\n${testResult.stderr ?? ""}`),
    args: [...testPass.args],
    exit: testResult.status,
  }
  if (testResult.status !== 0) {
    note(
      `${workspace.workspaceDir}: cargo ${testPass.args.join(" ")} FAILED ` +
        `(exit ${String(testResult.status)}): ${tests.failed} failing test(s)\n${[...stopped, outputTail(testResult)].join("\n")}`,
    )
  }
  const alternateTests = []
  if (tests.executed === 0) {
    const alternatePass = workspace.alternateTestPasses[0]
    if (!alternatePass) {
      try {
        harness.assertRustWorkspaceTestRunIsNonVacuous(workspace, tests.executed)
      } catch (error) {
        note(error instanceof Error ? error.message : String(error))
      }
    } else {
      const alternateResult = spawnSync(process.execPath, [...alternatePass.args], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: harness.satelliteSpawnEnvironment(),
        windowsHide: true,
        timeout: alternatePass.timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
      })
      const output = `${alternateResult.stdout ?? ""}\n${alternateResult.stderr ?? ""}`
      const receipt = {
        workspaceDir: workspace.workspaceDir,
        suitePath: alternatePass.suitePath,
        testNamePattern: alternatePass.testNamePattern,
        exitCode: alternateResult.status,
        output,
      }
      const summary = harness.readNodeTestRunSummary(output)
      let status = "FAILED"
      try {
        harness.assertRustWorkspaceTestRunIsNonVacuous(workspace, tests.executed, receipt)
        status = "ok"
      } catch (error) {
        note(error instanceof Error ? error.message : String(error))
      }
      alternateTests.push({
        workspaceDir: workspace.workspaceDir,
        suitePath: alternatePass.suitePath,
        testNamePattern: alternatePass.testNamePattern,
        args: [...alternatePass.args],
        timeoutMs: alternatePass.timeoutMs,
        exit: alternateResult.status,
        pass: summary?.pass ?? 0,
        fail: summary?.fail ?? 0,
        skipped: summary?.skipped ?? 0,
        status,
      })
    }
  }
  workspaceResults.set(workspace.workspaceDir, { buildPasses, tests, alternateTests })
}

const report = satellites.map((satellite) => {
  const packages = plan.packages.filter((entry) => entry.satelliteId === satellite.id)
  const workspaceDir = packages[0]?.workspaceDir ?? satellite.workspaceDir
  const workspaceResult = workspaceResults.get(workspaceDir)
  const outputDirectory = resolveCodevalancheCargoOutputDirectory({ workspaceRoot: path.resolve(REPO_ROOT, workspaceDir) })
  const binaries = packages.flatMap((rustPackage) => rustPackage.binaries.map((binary) => {
    const binaryPath = path.join(outputDirectory, `${binary.stem}${EXE}`)
    const present = existsSync(binaryPath)
    const relativePath = path.relative(REPO_ROOT, binaryPath).replace(/\\/gu, "/")
    if (!present) {
      note(
        `${satellite.id}: declared-by-its-manifest binary ${binary.stem} is ABSENT after the build ` +
          `(expected ${relativePath}). A suite that needs it can only skip.`,
      )
    }
    return {
      stem: binary.stem,
      package: rustPackage.name,
      requiredFeatures: [...binary.requiredFeatures],
      present,
      path: relativePath,
    }
  }))
  return {
    id: satellite.id,
    workspaceDir,
    packages: packages.map((entry) => entry.name),
    gradingAuthority: packages[0]?.gradingAuthority ?? "NOTHING",
    buildPasses: workspaceResult.buildPasses,
    tests: workspaceResult.tests,
    alternateTests: workspaceResult.alternateTests,
    binaries,
  }
})

const workspaceReport = plan.workspaces.map((workspace) => ({
  workspaceDir: workspace.workspaceDir,
  manifestPath: workspace.manifestPath,
  packages: [...workspace.packages],
  satelliteIds: [...workspace.satelliteIds],
  buildPasses: workspaceResults.get(workspace.workspaceDir).buildPasses,
  tests: workspaceResults.get(workspace.workspaceDir).tests,
  alternateTests: workspaceResults.get(workspace.workspaceDir).alternateTests,
}))

if (wantJson) {
  console.log(JSON.stringify({
    cargo: cargo.version,
    workspaceRoots: plan.workspaces.map((entry) => entry.workspaceDir),
    packages: plan.packages.map((entry) => ({
      name: entry.name,
      manifestPath: entry.manifestPath,
      workspaceDir: entry.workspaceDir,
      satelliteId: entry.satelliteId,
      gradingAuthority: entry.gradingAuthority,
      binaries: entry.binaries.map((binary) => ({
        stem: binary.stem,
        requiredFeatures: [...binary.requiredFeatures],
      })),
    })),
    workspaces: workspaceReport,
    alternateTests: workspaceReport.flatMap((workspace) => workspace.alternateTests),
    report,
    failures,
  }, null, 2))
} else {
  console.log(`rust-fleet-gate: ${cargo.version}`)
  console.log(
    `rust-fleet-gate: ${plan.packages.length} packages in ${plan.workspaces.length} workspace(s), ` +
      `${satellites.length} satellite(s)\n`,
  )
  for (const workspace of workspaceReport) {
    const builds = workspace.buildPasses.map((entry) => `${entry.kind}=${entry.status}`).join(" ")
    console.log(
      `  ${workspace.workspaceDir}  ${builds}  tests=${workspace.tests.passed}p/` +
        `${workspace.tests.failed}f/${workspace.tests.ignored}i`,
    )
    console.log(`    packages: ${workspace.packages.join(", ")}`)
    for (const alternate of workspace.alternateTests) {
      console.log(
        `    alternate: ${alternate.status} ${alternate.pass}p/${alternate.fail}f/${alternate.skipped}s ` +
          `${alternate.suitePath} ${alternate.testNamePattern}`,
      )
    }
  }
  console.log("")
  for (const entry of report) {
    const binaries = entry.binaries.length === 0
      ? "no binaries"
      : entry.binaries.map((binary) => `${binary.present ? "+" : "!"}${binary.stem}`).join(" ")
    console.log(`  ${entry.id}  ${binaries}`)
    console.log(`    workspace: ${entry.workspaceDir}`)
    console.log(`    packages: ${entry.packages.join(", ")}`)
    console.log(`    graded by: ${entry.gradingAuthority}`)
  }
  const totals = workspaceReport.reduce(
    (sum, workspace) => ({
      passed: sum.passed + workspace.tests.passed,
      failed: sum.failed + workspace.tests.failed,
      ignored: sum.ignored + workspace.tests.ignored,
      blocks: sum.blocks + workspace.tests.blocks,
    }),
    { passed: 0, failed: 0, ignored: 0, blocks: 0 },
  )
  console.log(
    `\nrust-fleet-gate: cargo totals across every workspace: ${totals.passed} passed, ` +
      `${totals.failed} failed, ${totals.ignored} ignored, ${totals.blocks} result blocks`,
  )
}

if (failures.length > 0) {
  if (!wantJson) {
    console.error(`\nrust-fleet-gate: ${failures.length} FAILURE(S)\n`)
    for (const failure of failures) console.error(`  - ${failure}\n`)
  }
  process.exit(1)
}

if (!wantJson) {
  console.log(
    "rust-fleet-gate: OK — every workspace built once by default, every manifest binary present, nothing vacuous.",
  )
}
