/**
 * The Rust satellite harness grading ITSELF — with a real Rust binary, never with
 * its own opinion.
 *
 * `tests/helpers/rustSatelliteHarness.mts` claims to make three failure modes
 * structurally impossible for the whole Rust fleet:
 *
 *   1. a satellite that GRADES ITSELF,
 *   2. a SKIP that reads as a pass,
 *   3. a HANG that reads as inconclusive.
 *
 * A harness asserting those in a doc comment would be the exact self-attestation
 * it exists to abolish. So every claim below is proven by running
 * `codevalanche-harness-probe` — a real Rust satellite, built by the harness, listed
 * in the registry, graded by the same product readers as the engine host — in a
 * mode that deliberately exhibits the failure: it emits a non-conforming
 * identity, it hangs forever, it dies before speaking. Plus a fixture crate that
 * genuinely does not compile.
 *
 * The completeness pin is checked here too: a Rust crate present under the fleet
 * roots but absent from the registry makes this file RED, so a new satellite
 * cannot be added to this repo without being graded. The former transitional
 * `pendingHarnessMigration` set is now pinned empty: every binary is prepared
 * by an exact Cargo build and graded by a named product reader.
 */

import assert from "node:assert/strict"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import os from "node:os"
import path from "node:path"
import { after, test } from "node:test"

import { getEnvironment } from "../lib/config/environment.ts"
import * as engineHostContract from "./helpers/satelliteContracts/engineHost.ts"
import { PTY_PROTOCOL_VERSION } from "./helpers/satelliteContracts/ptyHost.ts"
import * as rustHarness from "./helpers/rustSatelliteHarness.mts"
import {
  REPO_ROOT,
  RustSatelliteHarnessError,
  assertGradersAreTheRealProductReaders,
  assertRustSatelliteRegistryIsComplete,
  assertSatelliteBinariesAreFullyDeclared,
  assertTestRunExecutedSomething,
  connectSatelliteNamedPipe,
  deriveJsonFrame,
  discoverRustFleet,
  discoverRustPackages,
  gradeObservation,
  gradeObservationWithEntry,
  listRustSatellites,
  observeResponseText,
  observedRecord,
  planRustFleetExecution,
  prepareRustSatellite,
  prepareRustSatelliteEntry,
  runNegativeControls,
  runProcessToCompletion,
  satelliteSpawnEnvironment,
  startSatelliteProcess,
  type RustSatellite,
  type SatelliteObservation,
} from "./helpers/rustSatelliteHarness.mts"

/**
 * No skip option anywhere in this file, and none in the harness either. The
 * build below either produces the probe or throws — an absent toolchain cannot
 * make this suite look green.
 */
const probeBinaries = await prepareRustSatellite("harness-probe")
const probeExe = probeBinaries["codevalanche-harness-probe"] as string

const PROBE_PORT = 47_311
const started: Array<{ stop: () => void }> = []

function startProbe(args: readonly string[]): ReturnType<typeof startSatelliteProcess> {
  const child = startSatelliteProcess(probeExe, args)
  started.push(child)
  return child
}

after(() => {
  for (const child of started) child.stop()
})

/**
 * One real emitted identity, observed BEFORE any test registers: several tests
 * below need a genuine observation to hand to failure paths. Initialized here —
 * not at the bottom of the file — because node's runner may begin executing
 * early-registered tests while a later top-level await is still pending, and a
 * test that touches a const in its temporal dead zone dies with a
 * ReferenceError instead of its own assertion.
 */
const seedObservation: SatelliteObservation = await (async () => {
  const probe = startProbe(["emit-identity", "--port", String(PROBE_PORT)])
  const observation = await probe.observeStdoutJsonLine("codevalanche-harness-probe seed identity", 10_000)
  await probe.waitForExit("codevalanche-harness-probe", 10_000)
  assert.equal(observedRecord(observation).engineName, "codevalanche-harness-probe")
  return observation
})()

function writeFixtureManifest(directory: string, text: string): string {
  mkdirSync(directory, { recursive: true })
  const manifestPath = path.join(directory, "Cargo.toml")
  writeFileSync(manifestPath, text, "utf8")
  return manifestPath
}

function fixtureMetadata(
  workspaceRoot: string,
  packages: readonly { readonly id: string; readonly name: string; readonly manifestPath: string }[],
  workspaceMembers: readonly string[],
  workspaceDefaultMembers: readonly string[],
): Record<string, unknown> {
  return {
    version: 1,
    workspace_root: workspaceRoot,
    target_directory: path.join(workspaceRoot, "target"),
    packages: packages.map((entry) => ({
      id: entry.id,
      name: entry.name,
      manifest_path: entry.manifestPath,
      targets: [],
    })),
    workspace_members: [...workspaceMembers],
    workspace_default_members: [...workspaceDefaultMembers],
  }
}

// ---------------------------------------------------------------------------
// The completeness pin
// ---------------------------------------------------------------------------

test("the fleet planner preserves workspace policy and pins exact Cargo args", () => {
  const plan = planRustFleetExecution()
  // 36: the prior 35-crate fleet plus the packaged share-lease addon, now
  // explicitly owned by the native-host registry row. The earlier count was
  // exact after `2aff7d524` deleted the graphics-recovery satellite whole (crate,
  // grader, packaging entry, workspace membership and registry row), one commit
  // after `a68dd9e01` did the same for mobile-tunnel. That commit says the
  // completeness pin "stays exact"; this copy of it was missed because no lane
  // runs this file. The count is the ratchet, so it stays a literal.
  // 37 (9 Oct 2026, F07): codevalanche-process-birth, the one process-birth
  // primitive the share-lease addon and native-host now share.
  // 38 (28 Oct 2026, Astra 131): codevalanche-desktop-route-domains, the
  // library crate holding the HTTP route domains native-host and the desktop
  // shell both serve.
  // 75 (10 Dec 2026): the fleet is ONE workspace, desktop/native/rust, since the consolidated
  // desktop domains (8168f8eedf) and the later crates; the count is still the ratchet.
  // 82 (22 Dec 2026): the crates that came with 1.1.86-1.1.89.
  // 84 (23 Dec 2026): the two library crates of "Several PCs" that came with the
  // 1.1.90 source, workspace members built and tested like the rest:
  // codevalanche-remote-pc (b25a80e466, this PC as a client of another PC) and
  // codevalanche-repo-key (32c10db13b, one private name for a project across PCs).
  // 85 (27 Dec 2026): codevalanche-browser-bridge, the library that lets the
  // browser extension reach the shell; it came with the 1.1.92.3 source.
  // Six libraries extracted from existing members must run in the same fleet.
  const extracted = [
    "codevalanche-ai-transport",
    "codevalanche-digest-contract",
    "codevalanche-fs-journal-atomic",
    "codevalanche-local-ai",
    "codevalanche-projects-core",
    "codevalanche-text-core-glob",
  ]
  assert.equal(plan.packages.length, 91)
  assert.equal(plan.packages.filter((pkg) => !extracted.includes(pkg.name)).length, 85)
  for (const name of extracted) {
    assert.equal(plan.packages.filter((pkg) => pkg.name === name).length, 1, name)
  }
  // The deleted satellites are deliberately NOT named here. A first draft listed
  // them so a re-introduction would say which one came back, and
  // tests/codevalanche-dead-code-deletion-guards refused it: naming a retired
  // identifier in authored source is the thing that guard exists to catch, and
  // it owns this question already. The count above plus the exact workspace list
  // below is what this file ratchets.
  assert.deepEqual(
    plan.workspaces.map((entry) => entry.workspaceDir),
    ["desktop/native/rust"],
  )
  for (const workspace of plan.workspaces) {
    assert.equal(
      workspace.buildPasses.filter((entry) => entry.kind === "default").length,
      1,
      `${workspace.workspaceDir} must have exactly one default build`,
    )
    assert.equal(workspace.testPasses.length, 1, `${workspace.workspaceDir} must have exactly one test pass`)
    assert.ok(workspace.buildPasses[0]?.args.includes("--workspace"), `${workspace.workspaceDir} build must cover all members`)
    assert.ok(workspace.testPasses[0]?.args.includes("--workspace"), `${workspace.workspaceDir} test must cover all members`)
  }
  const root = plan.workspaces.find((entry) => entry.workspaceDir === "desktop/native/rust")
  assert.ok(root)
  assert.deepEqual(root.buildPasses[0]?.args, ["build", "--release", "--workspace", "--offline"])
  assert.deepEqual(root.testPasses[0]?.args, ["test", "--release", "--workspace", "--no-fail-fast", "--offline"])
  assert.deepEqual(
    plan.workspaces.flatMap((workspace) =>
      workspace.buildPasses
        .filter((entry) => entry.kind === "feature")
        .map((entry) => ({ workspaceDir: workspace.workspaceDir, packages: entry.packages }))),
    [
      { workspaceDir: "desktop/native/rust", packages: ["codevalanche-contained-fs"] },
      { workspaceDir: "desktop/native/rust", packages: ["codevalanche-static-preview"] },
    ],
  )
  assert.deepEqual(root.buildPasses[1]?.args, [
    "build",
    "--release",
    "--offline",
    "--features",
    "probe-cli",
    "-p",
    "codevalanche-contained-fs",
  ])
})

test("the fleet planner refuses unknown, conflicting, or non-normalizable cargoBuildArgs", () => {
  const fleet = discoverRustFleet()
  const satellites = listRustSatellites()
  const replaceArgs = (id: string, cargoBuildArgs: readonly string[]): readonly RustSatellite[] =>
    satellites.map((entry) => entry.id === id ? { ...entry, cargoBuildArgs } : entry)

  assert.match(
    captureFailure(() => planRustFleetExecution(fleet, replaceArgs("native-host-beachhead", ["--jobs", "2"]))),
    /native-host-beachhead.*--jobs/iu,
  )
  assert.match(
    captureFailure(() => planRustFleetExecution(fleet, replaceArgs("native-host-beachhead", ["-p"]))),
    /native-host-beachhead.*-p/iu,
  )
  assert.match(
    captureFailure(() => planRustFleetExecution(
      fleet,
      replaceArgs("native-host-beachhead", ["-p", "codevalanche-native-host", "--package", "codevalanche-native-protocol"]),
    )),
    /native-host-beachhead.*package scope/iu,
  )
  assert.match(
    captureFailure(() => planRustFleetExecution(
      fleet,
      replaceArgs("contained-fs", ["--all-features", "--features", "probe-cli", "-p", "codevalanche-contained-fs"]),
    )),
    /contained-fs.*all-features.*features/iu,
  )
})

test("Cargo metadata refuses a physically nested excluded package", () => {
  const repoRoot = mkdtempSync(path.join(os.tmpdir(), "codevalanche-rust-fleet-excluded-"))
  try {
    const workspaceRoot = path.join(repoRoot, "rust")
    writeFixtureManifest(workspaceRoot, '[workspace]\nmembers = ["member"]\nexclude = ["excluded"]\n')
    const memberManifest = writeFixtureManifest(path.join(workspaceRoot, "member"), '[package]\nname = "member"\nversion = "0.1.0"\n')
    const excludedManifest = writeFixtureManifest(path.join(workspaceRoot, "excluded"), '[package]\nname = "excluded"\nversion = "0.1.0"\n')
    const metadata = fixtureMetadata(
      workspaceRoot,
      [{ id: "opaque-member", name: "member", manifestPath: memberManifest }],
      ["opaque-member"],
      ["opaque-member"],
    )
    const message = captureFailure(() => discoverRustFleet({
      repoRoot,
      discoveryRoots: ["rust"],
      readCargoMetadata: () => metadata,
    }))
    assert.match(message, /excluded.*not.*workspace member/iu)
    assert.match(message, new RegExp(escapeRegExp(excludedManifest), "iu"))
  } finally {
    rmSync(repoRoot, { recursive: true, force: true })
  }
})

test("Cargo metadata includes a non-default member in explicit workspace passes", () => {
  const repoRoot = mkdtempSync(path.join(os.tmpdir(), "codevalanche-rust-fleet-nondefault-"))
  try {
    const workspaceRoot = path.join(repoRoot, "rust")
    writeFixtureManifest(workspaceRoot, '[workspace]\nmembers = ["member", "nondefault"]\ndefault-members = ["member"]\n')
    const memberManifest = writeFixtureManifest(path.join(workspaceRoot, "member"), '[package]\nname = "member"\nversion = "0.1.0"\n')
    const nondefaultManifest = writeFixtureManifest(path.join(workspaceRoot, "nondefault"), '[package]\nname = "nondefault"\nversion = "0.1.0"\n')
    const metadata = fixtureMetadata(
      workspaceRoot,
      [
        { id: "opaque-member", name: "member", manifestPath: memberManifest },
        { id: "opaque-nondefault", name: "nondefault", manifestPath: nondefaultManifest },
      ],
      ["opaque-member", "opaque-nondefault"],
      ["opaque-member"],
    )
    const discovered = discoverRustFleet({
      repoRoot,
      discoveryRoots: ["rust"],
      readCargoMetadata: () => metadata,
    })
    const satellites: readonly RustSatellite[] = [
      { id: "member", summary: "fixture", workspaceDir: "rust", crates: ["member"], binaries: [], ledgerOnly: { reason: "fixture" }, buildTimeoutMs: 1_000 },
      { id: "nondefault", summary: "fixture", workspaceDir: "rust", crates: ["nondefault"], binaries: [], ledgerOnly: { reason: "fixture" }, buildTimeoutMs: 1_000 },
    ]
    const workspace = planRustFleetExecution(discovered, satellites).workspaces[0]
    assert.deepEqual(workspace?.packages, ["member", "nondefault"])
    assert.deepEqual(workspace?.buildPasses[0]?.args, ["build", "--release", "--workspace"])
    assert.deepEqual(workspace?.testPasses[0]?.args, ["test", "--release", "--workspace", "--no-fail-fast"])
  } finally {
    rmSync(repoRoot, { recursive: true, force: true })
  }
})

test("missing or mismatched Cargo metadata fails closed and the command is exact", () => {
  const repoRoot = mkdtempSync(path.join(os.tmpdir(), "codevalanche-rust-fleet-metadata-"))
  try {
    const workspaceRoot = path.join(repoRoot, "rust")
    const workspaceManifest = writeFixtureManifest(workspaceRoot, '[workspace]\nmembers = ["member"]\n')
    const memberManifest = writeFixtureManifest(path.join(workspaceRoot, "member"), '[package]\nname = "member"\nversion = "0.1.0"\n')
    let request: { readonly args: readonly string[]; readonly timeoutMs: number } | null = null
    const good = fixtureMetadata(
      workspaceRoot,
      [{ id: "opaque-member", name: "member", manifestPath: memberManifest }],
      ["opaque-member"],
      ["opaque-member"],
    )
    discoverRustFleet({ repoRoot, discoveryRoots: ["rust"], readCargoMetadata: (value) => { request = value; return good } })
    assert.deepEqual(request?.args, [
      "metadata", "--format-version", "1", "--no-deps", "--offline", "--manifest-path", workspaceManifest,
    ])
    assert.equal(request?.timeoutMs, 120_000)

    assert.match(
      captureFailure(() => discoverRustFleet({
        repoRoot,
        discoveryRoots: ["rust"],
        readCargoMetadata: () => { throw new Error("metadata timed out") },
      })),
      /metadata timed out/iu,
    )
    assert.match(
      captureFailure(() => discoverRustFleet({
        repoRoot,
        discoveryRoots: ["rust"],
        readCargoMetadata: () => ({ ...good, workspace_root: path.join(repoRoot, "wrong") }),
      })),
      /workspace_root.*rust/iu,
    )
    assert.match(
      captureFailure(() => discoverRustFleet({
        repoRoot,
        discoveryRoots: ["rust"],
        readCargoMetadata: () => ({ ...good, workspace_members: ["missing-id"] }),
      })),
      /workspace_members.*missing-id/iu,
    )
    assert.match(
      captureFailure(() => discoverRustFleet({
        repoRoot,
        discoveryRoots: ["rust"],
        readCargoMetadata: () => ({ ...good, workspace_default_members: ["missing-id"] }),
      })),
      /workspace_default_members.*missing-id/iu,
    )
  } finally {
    rmSync(repoRoot, { recursive: true, force: true })
  }
})

test("zero Cargo tests require an executed exact-workspace alternate receipt", () => {
  const assertNonVacuous = rustHarness.assertRustWorkspaceTestRunIsNonVacuous as (
    workspace: ReturnType<typeof planRustFleetExecution>["workspaces"][number],
    cargoExecuted: number,
    receipt?: Record<string, unknown>,
  ) => { readonly pass: number; readonly fail: number; readonly skipped: number } | null
  assert.equal(typeof assertNonVacuous, "function")
  const plan = planRustFleetExecution()
  // One workspace now: harness-probe is a member of desktop/native/rust, which carries its alternate.
  const harnessProbe = plan.workspaces.find((entry) => entry.workspaceDir === "desktop/native/rust")
  assert.ok(harnessProbe)
  // The same workspace without its alternate stands for a workspace that has none.
  const noAlternate = { ...harnessProbe, alternateTestPasses: [] }
  assert.deepEqual(harnessProbe.alternateTestPasses, [{
    satelliteId: "harness-probe",
    workspaceDir: "desktop/native/rust",
    suitePath: "tests/codevalanche-rust-satellite-harness.test.mts",
    testNamePattern: "^the harness grades what a REAL Rust binary emitted, with the product reader$",
    timeoutMs: 6 * 60_000,
    args: [
      "--experimental-strip-types",
      "--experimental-specifier-resolution=node",
      "--test",
      "--test-concurrency=1",
      "--test-reporter=tap",
      "--test-name-pattern",
      "^the harness grades what a REAL Rust binary emitted, with the product reader$",
      "tests/codevalanche-rust-satellite-harness.test.mts",
    ],
  }])
  assert.match(
    captureFailure(() => assertNonVacuous(noAlternate, 0)),
    /desktop\/native\/rust.*ZERO.*alternate/iu,
  )

  const output = [
    "TAP version 13",
    "ok 1 - the harness grades what a REAL Rust binary emitted, with the product reader",
    "# tests 35",
    "# pass 1",
    "# fail 0",
    "# skipped 34",
  ].join("\n")
  assert.deepEqual(assertNonVacuous(harnessProbe, 0, {
    workspaceDir: harnessProbe.workspaceDir,
    suitePath: harnessProbe.alternateTestPasses[0]?.suitePath,
    testNamePattern: harnessProbe.alternateTestPasses[0]?.testNamePattern,
    exitCode: 0,
    output,
  }), { tests: 35, pass: 1, fail: 0, skipped: 34 })
})

test("a failing, mismatched, or vacuous alternate cannot authorize zero Cargo tests", () => {
  const assertNonVacuous = rustHarness.assertRustWorkspaceTestRunIsNonVacuous as (
    workspace: ReturnType<typeof planRustFleetExecution>["workspaces"][number],
    cargoExecuted: number,
    receipt?: Record<string, unknown>,
  ) => unknown
  assert.equal(typeof assertNonVacuous, "function")
  const workspace = planRustFleetExecution().workspaces.find(
    (entry) => entry.workspaceDir === "desktop/native/rust",
  )
  assert.ok(workspace)
  const base = {
    workspaceDir: workspace.workspaceDir,
    suitePath: workspace.alternateTestPasses[0]?.suitePath,
    testNamePattern: workspace.alternateTestPasses[0]?.testNamePattern,
  }
  const summary = (pass: number, fail: number): string => [
    "TAP version 13",
    pass > 0 ? "ok 1 - the harness grades what a REAL Rust binary emitted, with the product reader" : "",
    `# tests ${pass + fail}`,
    `# pass ${pass}`,
    `# fail ${fail}`,
    "# skipped 0",
  ].join("\n")
  assert.match(captureFailure(() => assertNonVacuous(workspace, 0, { ...base, exitCode: 1, output: summary(1, 0) })), /exit(?:ed)? 1/iu)
  assert.match(captureFailure(() => assertNonVacuous(workspace, 0, { ...base, exitCode: 0, output: summary(0, 0) })), /exactly one.*pass/iu)
  assert.match(captureFailure(() => assertNonVacuous(workspace, 0, { ...base, exitCode: 0, output: summary(2, 0) })), /exactly one.*pass/iu)
  assert.match(captureFailure(() => assertNonVacuous(workspace, 0, {
    ...base,
    suitePath: "tests/a-different-suite.test.mts",
    exitCode: 0,
    output: summary(1, 0),
  })), /does not match.*suite/iu)
})

test("the fleet planner refuses a package discovered more than once", () => {
  const discovered = discoverRustFleet()
  const victim = discovered.packages[0]
  assert.ok(victim)
  const message = captureFailure(() =>
    planRustFleetExecution({
      packages: [...discovered.packages, victim],
      workspaces: discovered.workspaces,
    }),
  )
  assert.match(message, /package discovered more than once/iu)
  assert.match(message, new RegExp(escapeRegExp(victim.name), "u"))
  assert.match(message, new RegExp(escapeRegExp(victim.manifestPath), "u"))
})

test("the fleet planner refuses a Cargo workspace discovered more than once", () => {
  const discovered = discoverRustFleet()
  const victim = discovered.workspaces[0]
  assert.ok(victim)
  const message = captureFailure(() =>
    planRustFleetExecution({
      packages: discovered.packages,
      workspaces: [...discovered.workspaces, victim],
    }),
  )
  assert.match(message, /workspace discovered more than once/iu)
  assert.match(message, new RegExp(escapeRegExp(victim.workspaceDir), "u"))
  assert.match(message, new RegExp(escapeRegExp(victim.manifestPath), "u"))
})

test("every Rust crate on disk is claimed by the registry, so no satellite can be added ungraded", (t) => {
  const discovered = discoverRustPackages()
  t.diagnostic(
    `fleet crates discovered: ${discovered.map((entry) => `${entry.name}${entry.producesBinary ? " (bin)" : " (lib)"}`).join(", ")}`,
  )
  assert.ok(discovered.length > 0, "discovery found no Rust crates at all — the fleet roots must be wrong")
  // Throws with a fix recipe naming the crate and the manifest if anything is unclaimed.
  assertRustSatelliteRegistryIsComplete()
})

test("an unclaimed crate is reported by NAME, MANIFEST and FIX — the message the next agent will read", () => {
  // Simulates what a sibling lane's new crate looks like to the pin, without
  // touching the real registry: `crates` here omits a crate that is on disk.
  const discovered = discoverRustPackages()
  const victim = discovered[0]
  assert.ok(victim, "discovery must find at least one crate to model the failure on")
  const claimed = new Set(listRustSatellites().flatMap((entry) => entry.crates))
  assert.ok(claimed.has(victim.name), "sanity: the real registry claims every discovered crate")
  // The pin's message contract: whatever else changes, these must survive,
  // because they are what makes the failure actionable rather than cryptic.
  const message = captureFailure(() => {
    const stripped = listRustSatellites().map((entry) => ({ ...entry, crates: entry.crates.filter((crate) => crate !== victim.name) }))
    assertRegistryCompleteAgainst(stripped, discovered)
  })
  assert.match(message, new RegExp(escapeRegExp(victim.name), "u"), "the unclaimed crate must be named")
  assert.match(message, new RegExp(escapeRegExp(victim.manifestPath), "u"), "its manifest must be named")
  assert.match(message, /rustSatelliteRegistry\.mts/u, "the file to edit must be named")
  assert.match(message, /INCOMPLETE/u)
})

test("registry entries grade with the ACTUAL product readers, not stand-ins that merely name them", async () => {
  for (const satellite of listRustSatellites()) {
    // Re-imports each contract module from disk and compares function identity.
    await assertGradersAreTheRealProductReaders(satellite)
    if (satellite.ledgerOnly || satellite.pendingHarnessMigration) continue
    assert.match(
      satellite.contractModulePath ?? "",
      /^(?:lib|tests\/helpers\/satelliteContracts)\//u,
      `${satellite.id} must be graded by product TypeScript or by its frozen reader`,
    )
    for (const kind of Object.keys(satellite.graders ?? {})) {
      const controls = (satellite.negativeControls ?? []).filter((control) => control.kind === kind)
      assert.ok(controls.length > 0, `${satellite.id}/${kind} must declare at least one negative control`)
    }
  }
})

// ---------------------------------------------------------------------------
// Final fleet closure: no transitional state, no unbuilt consumer
// ---------------------------------------------------------------------------

test("pendingHarnessMigration is empty: every Rust binary is built and product-graded", (t) => {
  const expected: readonly string[] = []
  const pending = listRustSatellites()
    .filter((entry) => entry.pendingHarnessMigration)
    .map((entry) => entry.id)
    .sort()
  t.diagnostic(`pending harness migration: ${pending.join(", ") || "(none)"}`)
  assert.deepEqual(pending, expected,
    "pendingHarnessMigration is closed: every binary must use an exact Cargo build and a product grader.")
})

test("each migrated native tool has an obligatory suite and a source-built reader check", () => {
  const suites = JSON.parse(readFileSync(path.join(REPO_ROOT, "scripts/testing/verification-suites.json"), "utf8")).suites
  const required = suites["test:recuperate"].args as string[]
  const tools = {
    "desktop-host-domain": "tests/settings/fn7-terminal-cli-native-workspace.test.mts",
    "store-restore": "tests/store/codevalanche-store-restore-binary.test.mts",
    "browser-consent": "tests/adapters/fn5-browser-consent-probe.test.mts",
    "conversations": "tests/chat/fn4-conversations-probes.test.mts",
    "static-preview": "tests/adapters/fn6a-static-preview-probe.test.mts",
    "agent-process": "tests/agents/fn3a-claude-launch.test.mts",
    "claude-permission-bridge": "tests/agents/fn3a-permission-differential.test.mts",
  }
  for (const [id, file] of Object.entries(tools)) {
    assert.equal(required.filter(entry => entry === file).length, 1, file)
    const satellite = listRustSatellites().find(entry => entry.id === id)
    assert.ok(satellite)
    assert.equal(satellite.alternateZeroTest, undefined)
    // The build is scoped to the tool's own crate, optionally narrowed to its one
    // declared binary (store-restore builds only codevalanche-store-restore).
    const scope = satellite.cargoBuildArgs?.at(-2) === "--bin" ? satellite.cargoBuildArgs.slice(-4) : satellite.cargoBuildArgs?.slice(-2)
    const expectedScope = scope?.length === 4 ? ["-p", satellite.crates[0], "--bin", satellite.binaries[0]] : ["-p", satellite.crates[0]]
    assert.deepEqual(scope, expectedScope, id)
    assert.equal(satellite.contractModulePath, "tests/helpers/satelliteContracts/nativeTools.ts")
    const consumer = id === "desktop-host-domain" ? "tests/settings/fn7-terminal-cli.test.mjs" : file
    const source = readFileSync(path.join(REPO_ROOT, consumer), "utf8")
    assert.match(source, /prepareRustSatellite\(satellite\)/u)
    assert.doesNotMatch(source, /prepareRustSatelliteEntry|gradeObservationWithEntry|\bskip\s*:|\.skip\(/u)
    for (const kind of Object.keys(satellite.graders ?? {})) {
      assert.ok(source.includes(`(satellite, "${kind}",`) || source.includes(`(satellite, '${kind}',`), `${file}: ${kind}`)
    }
  }
})

test("the final fleet closure pins exact Cargo binaries and product grader exports", () => {
  const expected = {
    downloader: {
      workspaceDir: "desktop/native/rust",
      binaries: ["codevalanche-downloader"],
      cargoBuildArgs: ["--offline", "-p", "codevalanche-downloader"],
      contractModulePath: "lib/desktop/codevalancheDesktopRustDownloaderClient.ts",
      graders: { outcome: "readCodevalancheRustDownloadOutcome" },
    },
    "pty-host": {
      workspaceDir: "desktop/native/rust",
      binaries: ["codevalanche-pty-host"],
      cargoBuildArgs: ["--offline", "-p", "codevalanche-pty-host"],
      contractModulePath: "tests/helpers/satelliteContracts/ptyHost.ts",
      graders: { frame: "readCodevalancheDesktopRustPtyHostFrame" },
      graderInput: { frame: "jsonLine" },
    },
    "process-supervisor": {
      workspaceDir: "desktop/native/rust",
      binaries: ["codevalanche-process-supervisor"],
      cargoBuildArgs: ["--offline", "-p", "codevalanche-process-supervisor"],
      contractModulePath: "tests/helpers/satelliteContracts/processSupervisor.ts",
      graders: {
        prepared: "readCodevalancheDesktopProcessSupervisorPreparedReceipt",
        cleanup: "readCodevalancheDesktopProcessSupervisorCleanupReceipt",
      },
    },
  } as const

  for (const [id, contract] of Object.entries(expected)) {
    const satellite = listRustSatellites().find((entry) => entry.id === id)
    assert.ok(satellite, `missing ${id}`)
    assert.equal(satellite.pendingHarnessMigration, undefined)
    assert.equal(satellite.alternateZeroTest, undefined, `${id} may not use an alternate-test exemption`)
    assert.equal(satellite.workspaceDir, contract.workspaceDir)
    assert.deepEqual(satellite.binaries, contract.binaries)
    assert.deepEqual(satellite.cargoBuildArgs, contract.cargoBuildArgs)
    assert.equal(satellite.contractModulePath, contract.contractModulePath)
    assert.deepEqual(satellite.graders, contract.graders)
    assert.deepEqual(satellite.graderInput, "graderInput" in contract ? contract.graderInput : undefined)
  }
})

test("the harness mints JSON observations from a real bounded named-pipe frame", async () => {
  const pipeName = `\\\\.\\pipe\\Codevalanche.RustSatelliteHarness.${randomUUID()}`
  const server = createServer((socket) => {
    socket.end('CODEVALANCHE-HARNESS-RECEIPT/1 {"type":"receipt","sequence":7}\n')
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(pipeName, resolve)
  })
  try {
    const pipe = await connectSatelliteNamedPipe(pipeName, {
      deadlineMs: 5_000,
      label: "harness named-pipe self-test",
    })
    const captured = await pipe.observeJsonFrame(
      "CODEVALANCHE-HARNESS-RECEIPT/1 ",
      "harness named-pipe receipt",
      5_000,
    )
    assert.equal(captured.frame, 'CODEVALANCHE-HARNESS-RECEIPT/1 {"type":"receipt","sequence":7}\n')
    assert.deepEqual(observedRecord(captured.observation), { type: "receipt", sequence: 7 })
    pipe.destroy()
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test("the Cargo-built downloader emits a terminal outcome graded by its product reader", async () => {
  const binaries = await prepareRustSatellite("downloader")
  const downloader = startSatelliteProcess(binaries["codevalanche-downloader"] as string, [], { stdin: "pipe" })
  started.push(downloader)
  const root = mkdtempSync(path.join(os.tmpdir(), "codevalanche-rust-fleet-downloader-"))
  try {
    downloader.write(`${JSON.stringify({
      type: "download",
      protocolVersion: 3,
      url: "https://127.0.0.1/never-contacted",
      expectedSha256: "",
      expectedSizeBytes: 1,
      stagingDir: path.join(root, "staging"),
      destinationPath: path.join(root, "published.bin"),
    })}\n`)
    downloader.closeStdin()
    const observation = await downloader.observeStdoutJsonLine("Rust downloader fatal outcome", 10_000)
    const outcome = gradeObservation<{ readonly kind: string; readonly code: string }>(
      "downloader",
      "outcome",
      observation,
      "the Cargo-built downloader's terminal outcome",
    )
    assert.deepEqual({ kind: outcome.kind, code: outcome.code }, { kind: "fatal", code: "digest_missing" })
    assert.equal(await downloader.waitForExit("Rust downloader", 10_000), 2)
  } finally {
    downloader.stop()
    rmSync(root, { recursive: true, force: true })
  }
})

test("the Cargo-built PTY host emits a handshake graded by its product reader", async () => {
  const binaries = await prepareRustSatellite("pty-host")
  const pty = startSatelliteProcess(binaries["codevalanche-pty-host"] as string, [], { stdin: "pipe" })
  started.push(pty)
  try {
    pty.write(`${JSON.stringify({ type: "hello", protocolVersion: PTY_PROTOCOL_VERSION, client: "rust-fleet-harness" })}\n`)
    const observation = await pty.observeStdoutJsonLine("Rust PTY hello acknowledgement", 10_000)
    const frame = gradeObservation<Record<string, unknown>>(
      "pty-host",
      "frame",
      observation,
      "the Cargo-built PTY host's handshake",
    )
    assert.equal(frame.type, "hello_ack")
    assert.equal(frame.protocolVersion, PTY_PROTOCOL_VERSION)
    assert.equal(frame.host, "codevalanche-pty-host")
    assert.ok(Number.isSafeInteger(frame.pid) && Number(frame.pid) > 0)
    pty.write(`${JSON.stringify({ type: "shutdown", id: 1 })}\n`)
    const shutdown = await pty.observeStdoutJsonLine("Rust PTY shutdown acknowledgement", 10_000)
    assert.deepEqual(observedRecord(shutdown), { type: "ack", id: 1 })
    assert.equal(await pty.waitForExit("Rust PTY host", 10_000), 0)
  } finally {
    pty.stop()
  }
})

test("the Cargo-built Rust supervisor emits real named-pipe job receipts graded by product readers", async () => {
  const binaries = await prepareRustSatellite("process-supervisor")
  const supervisorExe = binaries["codevalanche-process-supervisor"] as string
  const pipeName = `\\\\.\\pipe\\Codevalanche.ProcessSupervisor.${randomBytes(16).toString("hex")}`
  const nonce = randomBytes(32)
  const nonceSha256 = createHash("sha256").update(nonce).digest("hex")
  const sourceSha256 = createHash("sha256").update(readFileSync(path.join(
    REPO_ROOT,
    "desktop",
    "native",
    "rust",
    "process-supervisor",
    "src",
    "main.rs",
  ))).digest("hex")
  const args = [
    "--protocol", "3",
    "--parent-pid", String(process.pid),
    "--control-client-pid", String(process.pid),
    "--control-pipe", pipeName,
    "--capability-sha256", nonceSha256,
    "--source-sha256", sourceSha256,
    "--containment", "job",
    "--target-stdin", "null",
    "--network-policy", "inherited",
    "--cwd", REPO_ROOT,
    "--", process.execPath,
    "-e", "process.exit(0)",
  ]
  const supervisor = startSatelliteProcess(supervisorExe, args)
  started.push(supervisor)
  let pipe: Awaited<ReturnType<typeof connectSatelliteNamedPipe>> | null = null
  try {
    const ready = `CODEVALANCHE-SUPERVISOR-CONTROL-READY/3 ${createHash("sha256").update(pipeName).digest("hex")}`
    const readyDeadline = Date.now() + 10_000
    while (!supervisor.log().includes(ready) && Date.now() < readyDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.ok(supervisor.log().includes(ready), `supervisor control pipe did not become ready\n${supervisor.log()}`)

    pipe = await connectSatelliteNamedPipe(pipeName, {
      deadlineMs: 10_000,
      label: "Cargo-built Rust supervisor control pipe",
      logSource: supervisor.log,
    })
    const environment = satelliteSpawnEnvironment()
    const seenEnvironmentNames = new Set<string>()
    const environmentNames = Object.keys(environment)
      .filter((name) => environment[name] !== undefined)
      .filter((name) => {
        const folded = name.toLowerCase()
        if (seenEnvironmentNames.has(folded)) return false
        seenEnvironmentNames.add(folded)
        return true
      })
      .sort((left, right) => {
        const foldedLeft = left.replace(/[A-Z]/gu, (value) => value.toLowerCase())
        const foldedRight = right.replace(/[A-Z]/gu, (value) => value.toLowerCase())
        return foldedLeft < foldedRight ? -1 : foldedLeft > foldedRight ? 1 : 0
      })
    const environmentPacket = Buffer.from(
      `${environmentNames.map((name) => `${name}=${environment[name]}`).join("\0")}\0\0`,
      "utf16le",
    )
    const preparedPromise = pipe.observeJsonFrame(
      "CODEVALANCHE-SUPERVISOR-PREPARED/3 ",
      "Cargo-built Rust supervisor PREPARED receipt",
      20_000,
    )
    pipe.write(`CODEVALANCHE-SUPERVISOR/3 ${nonce.toString("base64")}\n`)
    pipe.write(
      `CODEVALANCHE-SUPERVISOR-ENV/3 ${environmentPacket.byteLength} ` +
        `${createHash("sha256").update(environmentPacket).digest("hex")}\n`,
    )
    pipe.write(environmentPacket)
    const preparedFrame = await preparedPromise
    const prepared = gradeObservation<Record<string, unknown>>(
      "process-supervisor",
      "prepared",
      preparedFrame.observation,
      "the Cargo-built Rust supervisor's PREPARED receipt",
    )
    assert.equal(prepared.implementation, "native_rust")
    assert.equal(prepared.containment, "job")
    assert.equal(prepared.processInJob, true)
    assert.equal(prepared.pidInJob, true)

    const cleanupPromise = pipe.observeJsonFrame(
      "CODEVALANCHE-SUPERVISOR-CLEANUP/3 ",
      "Cargo-built Rust supervisor CLEANUP receipt",
      20_000,
    )
    const preparedFrameSha256 = createHash("sha256").update(preparedFrame.frame).digest("hex")
    pipe.write(`CODEVALANCHE-SUPERVISOR-RESUME/3 ${nonceSha256} ${preparedFrameSha256}\n`)
    const cleanupFrame = await cleanupPromise
    const cleanup = gradeObservation<Record<string, unknown>>(
      "process-supervisor",
      "cleanup",
      cleanupFrame.observation,
      "the Cargo-built Rust supervisor's CLEANUP receipt",
    )
    assert.equal(cleanup.implementation, "native_rust")
    assert.equal(cleanup.jobClosed, true)
    assert.equal(cleanup.targetExited, true)
    assert.equal(cleanup.preparedFrameSha256, preparedFrameSha256)
    assert.equal(await supervisor.waitForExit("Cargo-built Rust supervisor", 20_000), 1000)
  } catch (error) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    throw new Error(`${(error as Error).message}\nSupervisor log:\n${supervisor.log()}`)
  } finally {
    pipe?.destroy()
    supervisor.stop()
  }
})

// ---------------------------------------------------------------------------
// Claim 1: a satellite cannot grade itself
// ---------------------------------------------------------------------------

test("the harness grades what a REAL Rust binary emitted, with the product reader", async (t) => {
  const probe = startProbe(["emit-identity", "--port", String(PROBE_PORT)])
  const observation = await probe.observeStdoutJsonLine("codevalanche-harness-probe identity", 10_000)
  t.diagnostic(`probe emitted: ${JSON.stringify(observation.value)}`)
  const identity = gradeObservation<{ engineName: string; port: number; baseUrl: string }>(
    "harness-probe",
    "identity",
    observation,
    "the probe's startup identity",
  )
  assert.equal(identity.engineName, "codevalanche-harness-probe")
  assert.equal(identity.port, PROBE_PORT)
  assert.equal(new URL(identity.baseUrl).port, String(PROBE_PORT))
  assert.equal(await probe.waitForExit("codevalanche-harness-probe", 10_000), 0)
})

test("a frame that the satellite never sent cannot be laundered through a real observation", async () => {
  // deriveJsonFrame is the one path from an observed body to a graded value, and
  // it takes the frame's TEXT so it can check the frame really occurs in what the
  // process sent. Handing it a plausible fabrication must fail.
  const probe = startProbe(["emit-identity", "--port", String(PROBE_PORT)])
  const line = await probe.nextStdoutLine("codevalanche-harness-probe identity", 10_000)
  const body = await observeResponseText(new Response(`data: ${line}\n\n`), "a real streamed body")
  // A slice of what really arrived is fine.
  assert.doesNotThrow(() => deriveJsonFrame(body.observation, "real frame", line))
  // A fabrication with the same shape is not.
  const forged = JSON.stringify({ ...JSON.parse(line), engineName: "something-else" })
  assert.match(
    captureFailure(() => deriveJsonFrame(body.observation, "forged frame", forged)),
    /does not occur in/u,
  )
  await probe.waitForExit("codevalanche-harness-probe", 10_000)
})

test("no harness consumer may skip, and none may reach around the registry", (t) => {
  // The harness cannot stop a consumer from writing a skip option in its own
  // file, so this pins the consumers instead. Both doors matter: a skip
  // reintroduces "unbuilt reads green", and the entry-taking seams (which exist
  // only for the harness's own self-tests) would let a suite grade a satellite
  // the completeness pin never sees.
  const testsDir = path.join(REPO_ROOT, "tests")
  const consumers = readdirSync(testsDir)
    .filter((name) => name.endsWith(".test.mts"))
    .filter((name) => readFileSync(path.join(testsDir, name), "utf8").includes("helpers/rustSatelliteHarness.mts"))
  t.diagnostic(`harness consumers: ${consumers.join(", ")}`)
  assert.ok(consumers.length >= 3, `expected the harness to have real consumers, found ${consumers.length}`)

  const selfTestFile = "codevalanche-rust-satellite-harness.test.mts"
  for (const name of consumers) {
    const source = readFileSync(path.join(testsDir, name), "utf8")
    assert.ok(
      !/\bskip\s*:/u.test(source),
      `${name} uses node:test's skip option. Skipped is not passed — the harness builds what a suite needs, ` +
        "so there is nothing legitimate left to skip on.",
    )
    if (name === selfTestFile) continue
    assert.ok(
      !/prepareRustSatelliteEntry|gradeObservationWithEntry/u.test(source),
      `${name} uses an entry-taking harness seam. Those exist only for the harness's own self-tests; a ` +
        "product suite must go through the registry, because that is what subjects its satellite to the " +
        "completeness pin.",
    )
  }
})

test("a fabricated value cannot be graded: only a real run mints an observation", () => {
  const fabricated = {
    source: "my imagination",
    value: { engineName: "x", engineVersion: "1", dialect: "openai-compatible", startup: "self-managed", port: 1, baseUrl: "http://127.0.0.1:1" },
    log: "",
  } as unknown as SatelliteObservation
  const message = captureFailure(() =>
    gradeObservation("harness-probe", "identity", fabricated, "a hand-written literal"),
  )
  assert.match(message, /did not come from a real satellite run/u)
  // And the literal is one the reader WOULD have accepted, so the refusal is
  // about provenance, not about the shape being wrong.
  assert.notEqual(engineHostContract.readEngineHostIdentity((fabricated as unknown as { value: unknown }).value), null)
})

test("a REAL non-conforming line from the Rust binary is RED, not quietly accepted", async (t) => {
  const probe = startProbe(["emit-broken-identity", "--port", String(PROBE_PORT)])
  const observation = await probe.observeStdoutJsonLine("codevalanche-harness-probe broken identity", 10_000)
  t.diagnostic(`probe emitted (deliberately broken): ${JSON.stringify(observation.value)}`)
  // The Rust side really did emit this; the TypeScript reader really does refuse it.
  const message = captureFailure(() =>
    gradeObservation("harness-probe", "identity", observation, "the probe's deliberately broken identity"),
  )
  assert.match(message, /REJECTED what harness-probe actually emitted/u)
  assert.match(message, /readEngineHostIdentity/u)
  await probe.waitForExit("codevalanche-harness-probe", 10_000)
})

// ---------------------------------------------------------------------------
// Claim 1b: negative controls — a grader that cannot say NO fails on first use
// ---------------------------------------------------------------------------

test("negative controls run against the REAL emitted sample and every one of them is rejected", async (t) => {
  const probe = startProbe(["emit-identity", "--port", String(PROBE_PORT)])
  const observation = await probe.observeStdoutJsonLine("codevalanche-harness-probe identity", 10_000)
  const rejected = runNegativeControls("harness-probe", "identity", observation)
  t.diagnostic(`controls the reader rejected: ${rejected.join(" | ")}`)
  assert.ok(rejected.length >= 2, "the probe must declare more than one way to be wrong")
  await probe.waitForExit("codevalanche-harness-probe", 10_000)
})

test("an ALWAYS-PASSING grader cannot certify anything: it fails on its first grade", async () => {
  const probe = startProbe(["emit-identity", "--port", String(PROBE_PORT)])
  const observation = await probe.observeStdoutJsonLine("codevalanche-harness-probe identity", 10_000)
  // The decorative gate this harness exists to catch: a reader that says yes to
  // everything. It is wired up exactly as a real satellite would wire one.
  const decorative: RustSatellite = {
    id: "decorative-grader",
    summary: "a satellite whose reader accepts everything",
    workspaceDir: "desktop/native/rust/harness-probe",
    crates: ["codevalanche-harness-probe"],
    binaries: ["codevalanche-harness-probe"],
    contractModulePath: "tests/helpers/satelliteContracts/engineHost.ts",
    contractModule: { alwaysAccepts: (value: unknown) => value ?? {} },
    graders: { identity: "alwaysAccepts" },
    negativeControls: [
      {
        name: "identity whose baseUrl port disagrees",
        kind: "identity",
        corrupt: (real) => ({ ...real, baseUrl: `http://127.0.0.1:${Number(real.port) + 1}` }),
      },
    ],
    buildTimeoutMs: 60_000,
  }
  const message = captureFailure(() =>
    gradeObservationWithEntry(decorative, "identity", observation, "a grade by an always-passing reader"),
  )
  assert.match(message, /NEGATIVE CONTROL FAILED/u)
  assert.match(message, /cannot say NO/u)
  await probe.waitForExit("codevalanche-harness-probe", 10_000)
})

test("a grader that is not the named product export is refused before it can grade", async () => {
  const impostor: RustSatellite = {
    id: "impostor-grader",
    summary: "a satellite that names a product module but supplies its own reader",
    workspaceDir: "desktop/native/rust/harness-probe",
    crates: ["codevalanche-harness-probe"],
    binaries: ["codevalanche-harness-probe"],
    contractModulePath: "tests/helpers/satelliteContracts/engineHost.ts",
    contractModule: { readEngineHostIdentity: (value: unknown) => value ?? {} },
    graders: { identity: "readEngineHostIdentity" },
    negativeControls: [{ name: "port mismatch", kind: "identity", corrupt: (real) => ({ ...real, port: 0 }) }],
    buildTimeoutMs: 60_000,
  }
  await assert.rejects(
    () => assertGradersAreTheRealProductReaders(impostor),
    (error: unknown) =>
      error instanceof RustSatelliteHarnessError && /is NOT tests\/helpers\/satelliteContracts\/engineHost\.ts/u.test(error.message),
  )
})

test("grading authority outside lib/ is refused: a test-local shape may not certify a satellite", () => {
  for (const contractModulePath of [
    "desktop/native/rust/harness-probe/grader.ts",
    "tests/codevalanche-rust-satellite-harness.test.mts",
    "tests/helpers/satelliteContracts/../rustSatelliteHarness.mts",
  ]) {
    const selfGrading: RustSatellite = {
      id: "self-grading",
      summary: "a satellite nominating a grader from its own tree",
      workspaceDir: "desktop/native/rust/harness-probe",
      crates: ["codevalanche-harness-probe"],
      binaries: ["codevalanche-harness-probe"],
      contractModulePath,
      contractModule: { readIt: (value: unknown) => value },
      graders: { identity: "readIt" },
      negativeControls: [{ name: "anything", kind: "identity", corrupt: (real) => real }],
      buildTimeoutMs: 60_000,
    }
    const message = captureFailure(() =>
      gradeObservationWithEntry(selfGrading, "identity", seedObservation, "a self-graded satellite"),
    )
    assert.match(message, /graders must come from lib\/ or tests\/helpers\/satelliteContracts\//u)
    assert.match(message, /grading itself/u)
  }
})

// ---------------------------------------------------------------------------
// Claim 2: a skip cannot read as a pass
// ---------------------------------------------------------------------------

test("nested Cargo builds honor the caller's single-job limit", () => {
  const prior = getEnvironment().CARGO_BUILD_JOBS
  try {
    getEnvironment().CARGO_BUILD_JOBS = "1"
    assert.equal(satelliteSpawnEnvironment().CARGO_BUILD_JOBS, "1")
  } finally {
    if (prior === undefined) delete getEnvironment().CARGO_BUILD_JOBS
    else getEnvironment().CARGO_BUILD_JOBS = prior
  }
})

test("satellite target custody defaults to its checkout despite an ambient Cargo target", async () => {
  const originalTarget = process.env.CARGO_TARGET_DIR
  const originalOptIn = process.env.CODEVALANCHE_TEST_CARGO_TARGET_DIR
  const fixtureRoot = path.join(REPO_ROOT, "test-results", "fn7")
  mkdirSync(fixtureRoot, { recursive: true })
  const fixture = mkdtempSync(path.join(fixtureRoot, "satellite-target-default-"))
  try {
    process.env.CARGO_TARGET_DIR = path.join(fixture, "ambient-must-not-be-used")
    delete process.env.CODEVALANCHE_TEST_CARGO_TARGET_DIR
    const entry = listRustSatellites().find((entry) => entry.id === "harness-probe")!
    const binaries = await prepareRustSatelliteEntry(entry)
    assert.equal(binaries["codevalanche-harness-probe"], path.join(REPO_ROOT, entry.workspaceDir, "target", "release", path.basename(probeExe)))
    assert.equal(existsSync(process.env.CARGO_TARGET_DIR), false, "ambient target must not receive the source build")
  } finally {
    if (originalTarget === undefined) delete process.env.CARGO_TARGET_DIR
    else process.env.CARGO_TARGET_DIR = originalTarget
    if (originalOptIn === undefined) delete process.env.CODEVALANCHE_TEST_CARGO_TARGET_DIR
    else process.env.CODEVALANCHE_TEST_CARGO_TARGET_DIR = originalOptIn
    assert.ok(path.resolve(fixture).startsWith(path.resolve(fixtureRoot) + path.sep))
    rmSync(fixture, { recursive: true, force: true })
  }
})

test("explicit satellite targets build source and keep separate prepared-cache identities", async () => {
  const originalOptIn = process.env.CODEVALANCHE_TEST_CARGO_TARGET_DIR
  const fixtureRoot = path.join(REPO_ROOT, "test-results", "fn7")
  mkdirSync(fixtureRoot, { recursive: true })
  const fixture = mkdtempSync(path.join(fixtureRoot, "satellite-target-explicit-"))
  try {
    let firstBinaries: Readonly<Record<string, string>> | undefined
    for (const name of ["first", "second", "first"]) {
      const target = path.join(fixture, name)
      const expected = path.join(target, "release", path.basename(probeExe))
      if (name === "second" || !firstBinaries) assert.equal(existsSync(expected), false)
      process.env.CODEVALANCHE_TEST_CARGO_TARGET_DIR = target
      const inherited = await runProcessToCompletion(process.execPath, ["-p", "process.env.CODEVALANCHE_TEST_CARGO_TARGET_DIR || ''"], {
        deadlineMs: 10_000, label: "explicit test target inheritance",
      })
      assert.equal(inherited.exitCode, 0)
      assert.equal(inherited.stdout.trim(), target, "nested test runners must retain the explicit custody opt-in")
      const binaries = await prepareRustSatellite("harness-probe")
      assert.equal(binaries["codevalanche-harness-probe"], expected)
      assert.ok(existsSync(expected), "the opted-in empty target must contain the Cargo-built executable")
      if (name === "first" && firstBinaries) assert.strictEqual(binaries, firstBinaries, "the original target retains its own cache entry")
      if (name === "first" && !firstBinaries) firstBinaries = binaries
      const child = startSatelliteProcess(expected, ["emit-identity", "--port", String(PROBE_PORT)])
      started.push(child)
      const observation = await child.observeStdoutJsonLine("source-built explicit-target probe", 10_000)
      const identity = gradeObservation<{ engineName: string; port: number }>("harness-probe", "identity", observation, "source-built explicit-target probe")
      assert.equal(identity.engineName, "codevalanche-harness-probe")
      assert.equal(identity.port, PROBE_PORT)
      assert.equal(await child.waitForExit("source-built explicit-target probe", 10_000), 0)
    }
  } finally {
    if (originalOptIn === undefined) delete process.env.CODEVALANCHE_TEST_CARGO_TARGET_DIR
    else process.env.CODEVALANCHE_TEST_CARGO_TARGET_DIR = originalOptIn
    assert.ok(path.resolve(fixture).startsWith(path.resolve(fixtureRoot) + path.sep))
    rmSync(fixture, { recursive: true, force: true })
  }
})

test("an explicit satellite target must be absolute even when its satellite was cached", async () => {
  const originalOptIn = process.env.CODEVALANCHE_TEST_CARGO_TARGET_DIR
  try {
    for (const value of ["", ".", "relative-target"]) {
      process.env.CODEVALANCHE_TEST_CARGO_TARGET_DIR = value
      await assert.rejects(() => prepareRustSatellite("harness-probe"), (error: unknown) => {
        assert.ok(error instanceof RustSatelliteHarnessError)
        assert.match(error.message, /CODEVALANCHE_TEST_CARGO_TARGET_DIR.*absolute/iu)
        return true
      })
    }
  } finally {
    if (originalOptIn === undefined) delete process.env.CODEVALANCHE_TEST_CARGO_TARGET_DIR
    else process.env.CODEVALANCHE_TEST_CARGO_TARGET_DIR = originalOptIn
  }
})

test("a declared binary the build does not produce is a FAILURE, not a skip", async () => {
  const wrong: RustSatellite = {
    id: "missing-binary",
    summary: "declares a binary this workspace never builds",
    workspaceDir: "desktop/native/rust/harness-probe",
    crates: ["codevalanche-harness-probe"],
    binaries: ["codevalanche-harness-probe", "a-binary-that-does-not-exist"],
    contractModulePath: "tests/helpers/satelliteContracts/engineHost.ts",
    contractModule: engineHostContract,
    graders: { identity: "readEngineHostIdentity" },
    negativeControls: [{ name: "port mismatch", kind: "identity", corrupt: (real) => ({ ...real, port: 0 }) }],
    buildTimeoutMs: 5 * 60_000,
  }
  await assert.rejects(
    () => prepareRustSatelliteEntry(wrong),
    (error: unknown) => {
      assert.ok(error instanceof RustSatelliteHarnessError)
      assert.match(error.message, /declared binary\/binaries are ABSENT/u)
      assert.match(error.message, /a-binary-that-does-not-exist/u)
      assert.match(error.message, /will not report a satellite as conformant/u)
      return true
    },
  )
})

test("a satellite that does not compile is a FAILURE carrying rustc's own complaint", async () => {
  const unbuildable: RustSatellite = {
    id: "unbuildable",
    summary: "a fixture crate with a deliberate type error",
    // Outside the fleet roots on purpose: a fixture is not a satellite.
    workspaceDir: "tests/fixtures/rust-unbuildable-satellite",
    crates: ["codevalanche-unbuildable-fixture"],
    binaries: ["codevalanche-unbuildable-fixture"],
    contractModulePath: "tests/helpers/satelliteContracts/engineHost.ts",
    contractModule: engineHostContract,
    graders: { identity: "readEngineHostIdentity" },
    negativeControls: [{ name: "port mismatch", kind: "identity", corrupt: (real) => ({ ...real, port: 0 }) }],
    buildTimeoutMs: 5 * 60_000,
  }
  await assert.rejects(
    () => prepareRustSatelliteEntry(unbuildable),
    (error: unknown) => {
      assert.ok(error instanceof RustSatelliteHarnessError)
      assert.match(error.message, /FAILED TO BUILD/u)
      assert.match(error.message, /This is a failure, not a skip/u)
      // rustc's real diagnostic, not a harness paraphrase.
      assert.match(error.message, /mismatched types|expected `u32`/u)
      assert.match(error.message, /cargo build --release/u)
      return true
    },
  )
})

test("the harness exposes no way to turn an unavailable satellite into a skip", () => {
  // Structural, not stylistic: `prepareRustSatellite` resolves to binaries or
  // throws. There is no boolean, string or null for a caller to feed to
  // node:test's skip option, which is how "not built" quietly becomes "green".
  const value: Awaited<ReturnType<typeof prepareRustSatellite>> = probeBinaries
  assert.equal(typeof value, "object")
  for (const [bin, exe] of Object.entries(value)) {
    assert.equal(typeof exe, "string", `${bin} must resolve to a path, never to a skip reason`)
    assert.ok(path.isAbsolute(exe))
  }
})

test("a suite that EXECUTED NOTHING is a failure, whatever made it execute nothing", () => {
  // The general form of the disease, independent of its cause. Both shapes below
  // were MEASURED: origin/main's engine-host conformance reported
  // pass 1 / skipped 23 / exit 0 with no binaries built, and this branch's
  // beachhead, pre-migration, reported pass 0 / fail 0 / skipped 10 / exit 0.
  const executedNothing = "ℹ tests 15\nℹ pass 0\nℹ fail 0\nℹ skipped 15\n"
  assert.match(captureFailure(() => assertTestRunExecutedSomething(executedNothing, "a suite")), /EXECUTED NOTHING/u)

  const mostlySkipped = "# tests 24\n# pass 1\n# fail 0\n# skipped 23\n"
  assert.match(captureFailure(() => assertTestRunExecutedSomething(mostlySkipped, "a suite")), /SKIPPED 23 of 24/u)

  const unreadable = "everything is fine, trust me"
  assert.match(captureFailure(() => assertTestRunExecutedSomething(unreadable, "a suite")), /could not read a test summary/u)

  // And a real run passes the guard, so it is not simply always-failing.
  const honest = "ℹ tests 16\nℹ pass 16\nℹ fail 0\nℹ skipped 0\n"
  assert.deepEqual(assertTestRunExecutedSomething(honest, "a suite"), { tests: 16, pass: 16, fail: 0, skipped: 0 })
})

test("a registered satellite's suite really does execute something, in a real child run", async (t) => {
  // Not a synthetic summary: node --test is actually run over a satellite suite
  // and its output is put through the guard.
  const run = await runProcessToCompletion(
    process.execPath,
    [
      "--experimental-strip-types",
      "--experimental-specifier-resolution=node",
      "--test",
      "--test-concurrency=1",
      "tests/adapters/codevalanche-native-host-beachhead.test.mts",
    ],
    { cwd: REPO_ROOT, deadlineMs: 10 * 60_000, label: "node --test (native-host-beachhead)" },
  )
  const summary = assertTestRunExecutedSomething(run.log, "the native-host-beachhead conformance suite")
  t.diagnostic(`child run: tests ${summary.tests}, pass ${summary.pass}, fail ${summary.fail}, skipped ${summary.skipped}, exit ${String(run.exitCode)}`)
  assert.equal(run.exitCode, 0, `the satellite suite must pass:\n${run.log}`)
})

// ---------------------------------------------------------------------------
// Claim 3: a hang cannot read as inconclusive
// ---------------------------------------------------------------------------

test("a HANGING satellite fails with its captured log, inside the deadline, and is killed", async (t) => {
  const probe = startProbe(["hang"])
  const pid = probe.child.pid
  assert.ok(pid, "the hanging probe must have a pid")
  const startedAt = Date.now()
  let message = ""
  try {
    await probe.nextStdoutLine("codevalanche-harness-probe (deliberate hang)", 1_200)
    assert.fail("waiting on a process that never writes must NOT succeed")
  } catch (error) {
    assert.ok(error instanceof RustSatelliteHarnessError, `expected a harness failure, got ${String(error)}`)
    message = error.message
  }
  const wallMs = Date.now() - startedAt
  t.diagnostic(`the hang was reported as a failure after ${wallMs}ms`)

  // Bounded: reported as a failure, not left to stall the runner.
  assert.ok(wallMs < 10_000, `the hang took ${wallMs}ms to be reported — that is a stall, not a failure`)
  assert.ok(wallMs >= 1_200, "sanity: the deadline must actually have been waited out")
  assert.match(message, /no stdout line within 1200ms/u)
  assert.match(message, /KILLED/u)
  // The log the process DID produce comes back with the failure — this is the
  // difference between a debuggable red and a mystery.
  assert.match(message, /entering the deliberate hang/u)

  // And the process tree is really gone, not leaked for the rest of the run.
  await waitUntil(() => !isAlive(pid), 5_000, "the hung probe must be killed")
})

test("a hang in a run-to-completion satellite is a failure too, not an unbounded wait", async (t) => {
  const startedAt = Date.now()
  await assert.rejects(
    () => runProcessToCompletion(probeExe, ["hang"], { deadlineMs: 900, label: "codevalanche-harness-probe (hang)" }),
    (error: unknown) => {
      assert.ok(error instanceof RustSatelliteHarnessError)
      assert.match(error.message, /TIMED OUT after 900ms and was killed/u)
      assert.match(error.message, /A hang is a FAILURE/u)
      assert.match(error.message, /entering the deliberate hang/u)
      return true
    },
  )
  t.diagnostic(`run-to-completion hang reported after ${Date.now() - startedAt}ms`)
})

test("a satellite that dies before speaking fails IMMEDIATELY with its log, not after the deadline", async (t) => {
  const probe = startProbe(["exit-nonzero"])
  const startedAt = Date.now()
  await assert.rejects(
    () => probe.nextStdoutLine("codevalanche-harness-probe (early death)", 30_000),
    (error: unknown) => {
      assert.ok(error instanceof RustSatelliteHarnessError)
      assert.match(error.message, /exited before emitting a stdout line/u)
      assert.match(error.message, /exit code 3/u)
      assert.match(error.message, /deliberate non-zero exit/u)
      return true
    },
  )
  const wallMs = Date.now() - startedAt
  t.diagnostic(`early death reported after ${wallMs}ms against a 30000ms deadline`)
  // The whole point: a dead satellite is not worth waiting 30 seconds for.
  assert.ok(wallMs < 5_000, `early death took ${wallMs}ms to report despite the process being gone`)
})

// ---------------------------------------------------------------------------
// Local helpers
// ---------------------------------------------------------------------------

function captureFailure(action: () => unknown): string {
  try {
    action()
  } catch (error) {
    assert.ok(error instanceof RustSatelliteHarnessError, `expected a harness failure, got ${String(error)}`)
    return error.message
  }
  return assert.fail("expected the harness to fail, but it returned normally")
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitUntil(condition: () => boolean, timeoutMs: number, description: string): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (condition()) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.fail(`${description} (still false after ${timeoutMs}ms)`)
}

/**
 * The completeness pin re-run against a doctored view of the registry, so the
 * failure message can be asserted without mutating the real one. It mirrors
 * `assertRustSatelliteRegistryIsComplete`'s unclaimed-crate branch exactly; the
 * test above pins that the real function's message keeps the same three facts.
 */
function assertRegistryCompleteAgainst(
  satellites: readonly RustSatellite[],
  discovered: readonly { name: string; manifestPath: string }[],
): void {
  const claimed = new Set(satellites.flatMap((entry) => entry.crates))
  const ungraded = discovered.filter((entry) => !claimed.has(entry.name))
  if (ungraded.length === 0) return
  throw new RustSatelliteHarnessError(
    `Rust satellite registry is INCOMPLETE: ${ungraded.length} crate(s) exist on disk but appear in no registry entry.\n\n` +
      ungraded.map((entry) => `  - ${entry.name}   (${entry.manifestPath})`).join("\n") +
      "\n\nHOW TO FIX (edit tests/helpers/rustSatelliteRegistry.mts): add the crate to the entry for its satellite.",
  )
}

/**
 * THE PIN THAT PINS THE BINARY PIN.
 *
 * `assertSatelliteBinariesAreFullyDeclared` exists because five entries carried
 * `binaries: []` over seven real executables, and one of their suites therefore
 * reported `pass 0 / fail 0`, exit 0. A pin that cannot be shown to discriminate
 * is the same shape as the defect it was written for, so all three of its
 * verdicts are exercised here against synthetic entries — the real registry is
 * never mutated.
 */
const BINARY_PIN_FIXTURE = [
  {
    name: "fixture-crate",
    manifestPath: "desktop/native/rust/fixture/Cargo.toml",
    producesBinary: true,
    binaries: [
      { stem: "fixture-tool", requiredFeatures: [] },
      { stem: "fixture-probe", requiredFeatures: ["probe-cli"] },
    ],
  },
] as const

function fixtureSatellite(overrides: Partial<RustSatellite>): RustSatellite {
  return {
    id: "fixture",
    summary: "synthetic entry used only to exercise the binary-declaration pin",
    workspaceDir: "desktop/native/rust/fixture",
    crates: ["fixture-crate"],
    binaries: ["fixture-tool", "fixture-probe"],
    cargoBuildArgs: ["--features", "probe-cli"],
    buildTimeoutMs: 60_000,
    ...overrides,
  } as RustSatellite
}

test("the binary pin accepts an entry whose declaration matches the manifests exactly", () => {
  assert.doesNotThrow(() => assertSatelliteBinariesAreFullyDeclared(BINARY_PIN_FIXTURE as never, [fixtureSatellite({})]))
})

test("UNDER-declaring a binary is RED — the exact defect that let a suite run zero tests and exit 0", () => {
  const message = captureFailure(() =>
    assertSatelliteBinariesAreFullyDeclared(BINARY_PIN_FIXTURE as never, [fixtureSatellite({ binaries: ["fixture-tool"] })]),
  )
  assert.ok(message.includes("UNDER-DECLARED (1)"), message)
  assert.ok(message.includes("fixture-probe"), message)
  // The message must carry WHY, or the next agent deletes the line to go green.
  assert.ok(message.includes("pass 0 / fail 0"), "the message must say what the defect looked like in the wild")
})

test("OVER-declaring a binary no crate builds is RED, so the harness never waits for a file Cargo cannot emit", () => {
  const message = captureFailure(() =>
    assertSatelliteBinariesAreFullyDeclared(BINARY_PIN_FIXTURE as never, [
      fixtureSatellite({ binaries: ["fixture-tool", "fixture-probe", "fixture-ghost"] }),
    ]),
  )
  assert.ok(message.includes("OVER-DECLARED (1)"), message)
  assert.ok(message.includes("fixture-ghost"), message)
})

test("a feature-gated binary declared WITHOUT its feature is RED — an unkeepable build-or-fail promise", () => {
  const message = captureFailure(() =>
    assertSatelliteBinariesAreFullyDeclared(BINARY_PIN_FIXTURE as never, [fixtureSatellite({ cargoBuildArgs: [] })]),
  )
  assert.ok(message.includes("UNSATISFIABLE (1)"), message)
  assert.ok(message.includes("fixture-probe"), message)
  assert.ok(message.includes("probe-cli"), message)
})

test("a pendingHarnessMigration entry is EXEMPT, because its binaries are not this layer’s contract", () => {
  // assertGradingAuthority REQUIRES binaries: [] here; the two rules must not
  // contradict each other, or the registry becomes unwritable.
  assert.doesNotThrow(() => assertSatelliteBinariesAreFullyDeclared(BINARY_PIN_FIXTURE as never, [
    fixtureSatellite({
      binaries: [],
      cargoBuildArgs: [],
      pendingHarnessMigration: { suitePath: "tests/codevalanche-rust-satellite-harness.test.mts", reason: "fixture" },
    }),
  ]))
})

test("every REAL graded satellite declares exactly the binaries its manifests build", (t) => {
  const discovered = discoverRustPackages()
  const graded = listRustSatellites().filter((entry) => !entry.pendingHarnessMigration)
  t.diagnostic(`graded satellites checked: ${graded.map((entry) => entry.id).join(", ")}`)
  assert.ok(graded.length > 0, "no graded satellites — the pin would be vacuous")
  assertSatelliteBinariesAreFullyDeclared(discovered, graded)
})
