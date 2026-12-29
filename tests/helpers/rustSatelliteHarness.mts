/**
 * The Rust satellite conformance harness.
 *
 * Codevalanche is growing a fleet of Rust satellites. The structural risk is not that
 * one of them is wrong — it is that one of them GRADES ITSELF: if the Rust side
 * both produces the behaviour and asserts the behaviour is correct, the contract
 * proves nothing. That is the root law's failure mode ("the claimant supplies its
 * own evidence") reappearing in a new language.
 *
 * This module generalises the one-off engine-host conformance approach into the
 * harness every satellite is graded by. Three failure modes are made structurally
 * impossible rather than merely discouraged:
 *
 * 1. A SATELLITE THAT GRADES ITSELF.
 *    - `gradeObservation` refuses any value that did not come out of a real
 *      process this harness ran: observations carry a module-private brand
 *      (`OBSERVED`) that only `observeStdoutJsonLine`, `observeResponseJson` and
 *      `observeJsonOverHttp` can mint. A hand-written literal is not gradeable.
 *    - The grader is never supplied by the caller. It is looked up BY NAME from
 *      the registry entry's `contractModule`, and `assertGradingAuthority`
 *      refuses any satellite whose contract module does not live under `lib/` or
 *      `tests/helpers/satelliteContracts/` (the frozen readers of outputs the
 *      product now reads in Rust). The grading authority is therefore never the
 *      shape of one test and never anything in `desktop/native/rust/**`.
 *    - Every graded observation kind must declare at least one NEGATIVE CONTROL,
 *      and `gradeObservation` runs those controls against the real emitted
 *      sample on EVERY grade. A grader that cannot say NO fails the first time
 *      it is used. An always-passing grader cannot survive one call.
 *
 * 2. A SKIP THAT READS AS A PASS.
 *    `prepareRustSatellite` BUILDS the satellite. There is no "unavailable"
 *    return value and no skip path anywhere in this module — missing cargo, a
 *    failed build, or a declared binary absent after a successful build all
 *    THROW, carrying the captured build log and the exact recipe to fix it. A
 *    consumer cannot accidentally degrade to a skip, because it is never handed
 *    a boolean to skip on.
 *
 * 3. A HANG THAT READS AS INCONCLUSIVE.
 *    Every wait in this module has a deadline: build, process start, each stdout
 *    line, each HTTP request, and process shutdown. On a deadline the process
 *    TREE is killed and the failure carries everything the process wrote. A hung
 *    satellite produces a red test with its log inside a bounded time, never a
 *    stalled runner.
 *
 * Plus the completeness pin (`assertRustSatelliteRegistryIsComplete`): a Rust
 * crate present under the fleet roots but absent from the registry FAILS. A new
 * satellite cannot be added without being graded.
 *
 * ---------------------------------------------------------------------------
 * DECISION: THIS HARNESS DOES NOT RUN `cargo test`. It runs `cargo build`.
 * ---------------------------------------------------------------------------
 * A crate's own `#[test]`s are Rust grading Rust — the claimant supplying its
 * own evidence, which is precisely what this layer exists to exclude. They are
 * valuable and lane owners must keep them, but they are not conformance
 * evidence, so the harness never shells out to them and never reports their
 * result as a satellite's verdict.
 *
 * If a future change adds cargo-test shelling anyway, it MUST pass
 * `--all-features`. Plain `cargo test` silently under-runs feature-gated tests:
 * on `task/sub2-rust-contained-fileops` it runs 21 of 22, because that lane's
 * hard-kill test sits behind a feature flag — a suite that quietly executes one
 * test fewer and still prints green is the same disease in a smaller costume.
 *
 * The build-not-skip contract below is the same one that lane arrived at
 * independently (`ensureProbeBuilt` in tests/codevalanche-rust-contained-fileops.test.mts:
 * resolve cargo explicitly, build, assert the binary exists, never skip). This
 * module is that contract generalised for the whole fleet rather than a second,
 * parallel way of doing it — including its `--features` / `-p` needs, which are
 * carried per satellite by `cargoBuildArgs`.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs"
import { connect, type Socket } from "node:net"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import { RUST_SATELLITES, RUST_SATELLITE_DISCOVERY_ROOTS } from "./rustSatelliteRegistry.mts"

/** Repo root, derived from this file's own location — never from `process.cwd()`. */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")

/**
 * The only allowed homes of a grading authority: product TypeScript, or the frozen
 * readers of outputs the product now reads in Rust. Never a shape of one test, and
 * never anything under `desktop/native/rust/**`.
 */
const GRADER_MODULE_ROOTS = ["lib/", "tests/helpers/satelliteContracts/"]

/** How much of a captured log a failure message carries. Enough to debug, bounded enough to read. */
const LOG_TAIL_LINES = 80

const DEFAULT_LINE_DEADLINE_MS = 30_000
const DEFAULT_HTTP_DEADLINE_MS = 30_000
const DEFAULT_EXIT_DEADLINE_MS = 10_000

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * A deliberately-broken variant of a satellite's REAL output, plus the reason it
 * must be rejected. Derived from the real emitted sample so that only the defect
 * is synthetic — a control built from a hand-written literal can pass while the
 * real shape has drifted underneath it.
 */
export interface SatelliteNegativeControl {
  /** Names the defect, e.g. "identity whose baseUrl port disagrees with `port`". */
  readonly name: string
  /** Which graded observation kind this control corrupts. Must be a key of `graders`. */
  readonly kind: string
  /** Receives the real emitted record; returns the broken variant the grader must reject. */
  readonly corrupt: (real: Record<string, unknown>) => unknown
}

/** One registered Rust satellite: what it is, how it is built, and who grades it. */
export interface RustSatellite {
  /** Stable id used by consumers and in failure messages. */
  readonly id: string
  /** One line saying what this satellite is, for the registry's readers. */
  readonly summary: string
  /** Repo-relative directory containing the Cargo manifest to build. */
  readonly workspaceDir: string
  /**
   * Every `[package] name` inside `workspaceDir`. This is the completeness
   * ledger: a crate on disk that appears in no entry's `crates` FAILS.
   */
  readonly crates: readonly string[]
  /** Bin stems that must exist under `target/release` after the build. */
  readonly binaries: readonly string[]
  /** Repo-relative path of the TypeScript contract module supplying the graders. MUST be under `lib/` or `tests/helpers/satelliteContracts/`. */
  readonly contractModulePath?: string
  /** The namespace object of that module (`import * as contract from "..."`). */
  readonly contractModule?: Readonly<Record<string, unknown>>
  /** Observation kind -> the NAME of the exported reader in `contractModule` that grades it. */
  readonly graders?: Readonly<Record<string, string>>
  /** How each product reader receives the observed JSON. Defaults to the parsed value. */
  readonly graderInput?: Readonly<Record<string, "value" | "jsonLine">>
  /** At least one per graded kind. Enforced, not suggested. */
  readonly negativeControls?: readonly SatelliteNegativeControl[]
  /**
   * Extra arguments appended to `cargo build --release`, e.g.
   * `["--features", "probe-cli", "-p", "codevalanche-contained-fs"]`.
   *
   * This is how a satellite whose binaries are behind a NON-DEFAULT feature gets
   * built — and that posture is deliberate and good: a crate that ships no
   * wireable CLI in a default build cannot be pointed at by anything. The
   * harness must never punish it by reading "no binary in a default build" as a
   * missing-binary failure. Declare the features here and the binary is built
   * and graded like any other; the failure this harness hunts is a DECLARED
   * binary that was never built, which is a different thing entirely.
   *
   * `--offline` also belongs here for satellites whose dependencies are already
   * vendored, which keeps a conformance run off the network.
   */
  readonly cargoBuildArgs?: readonly string[]
  /** Deadline for `cargo build --release`. A cold build with dependencies needs minutes. */
  readonly buildTimeoutMs: number
  /** Exact bounded external test permitted to authorize this workspace when Cargo executes zero tests. */
  readonly alternateZeroTest?: {
    readonly suitePath: string
    readonly testNamePattern: string
    readonly timeoutMs: number
  }
  /**
   * One of exactly two ways an entry may omit `graders` — and it is not a
   * matter of opinion. `assertGradingAuthority` reads every claimed crate's
   * manifest and refuses this field if ANY of them produces a binary. Library
   * crates carry no behaviour across a boundary, so there is nothing for
   * TypeScript to grade; a binary always has something, so it is always graded.
   */
  readonly ledgerOnly?: { readonly reason: string }
  /**
   * The other way, and a TRANSITIONAL one: the satellite is graded by a
   * dedicated suite that predates this harness, named here BY PATH so the claim
   * is checkable. `assertGradingAuthority` verifies the suite exists on disk
   * and mentions this satellite; a satellite whose suite is deleted goes RED.
   *
   * WHAT THIS STATE DOES NOT BUY: guarantees 2 and 3 (build-or-fail, bounded
   * waits) hold only for harness-migrated satellites. A pending suite keeps
   * whatever skip/hang behaviour it has today, which is exactly why
   * `prepareRustSatellite` and `gradeObservation` REFUSE pending entries — a
   * satellite is either on the harness or visibly not on it, never half-on.
   * The end state for every entry here is a full graded entry; migrating one
   * is that satellite's own lane slice.
   */
  readonly pendingHarnessMigration?: { readonly suitePath: string; readonly reason: string }
}

/**
 * Module-private brand. Only the `observe*` functions below can mint one, so
 * `gradeObservation` structurally cannot be handed a fabricated value.
 */
const OBSERVED = Symbol("codevalanche.rustSatellite.observation")

/** Something a real satellite process actually emitted, with its log attached. */
export interface SatelliteObservation {
  readonly [OBSERVED]: true
  /** Where it came from, e.g. `stdout line 1 of codevalanche-engine-host` or `GET /identity`. */
  readonly source: string
  /** The parsed JSON value, exactly as emitted. */
  readonly value: unknown
  /** The emitting process's captured output at observation time. */
  readonly log: string
}

/** A satellite process the harness started and is watching. */
export interface SatelliteProcess {
  readonly child: ChildProcess
  readonly exe: string
  readonly args: readonly string[]
  /** Everything the process has written so far, stdout and stderr interleaved. */
  log(): string
  /** Only what the process wrote to STDOUT — for assertions that count frames. */
  stdoutText(): string
  /** The next full stdout line, or a FAILURE carrying the log once `deadlineMs` elapses. */
  nextStdoutLine(label: string, deadlineMs?: number): Promise<string>
  /** The next full UTF-8 stdout line, as a gradeable { line } observation. */
  observeStdoutTextLine(label: string, deadlineMs?: number): Promise<SatelliteObservation>
  /** The next stdout line, parsed as JSON, as a gradeable observation. */
  observeStdoutJsonLine(label: string, deadlineMs?: number): Promise<SatelliteObservation>
  /** Writes to the satellite's stdin. Requires `{ stdin: "pipe" }` at start. */
  write(text: string): void
  /** Closes the satellite's stdin — for hosts whose shutdown contract is EOF. */
  closeStdin(): void
  /** Kills the process tree. Safe to call repeatedly. */
  stop(): void
  /** Waits for exit, or FAILS with the log once `deadlineMs` elapses. */
  waitForExit(label: string, deadlineMs?: number): Promise<number | null>
}

/** A satellite run that was expected to terminate. */
export interface CapturedSatelliteRun {
  readonly exe: string
  readonly args: readonly string[]
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
  readonly log: string
  readonly durationMs: number
}

// ---------------------------------------------------------------------------
// Failure vocabulary
// ---------------------------------------------------------------------------

/**
 * Every failure this harness raises is a `RustSatelliteHarnessError`. It exists
 * so a consumer can never confuse "the satellite is not conformant" with "the
 * harness could not run" — both are failures, and both say which.
 */
export class RustSatelliteHarnessError extends Error {
  override readonly name = "RustSatelliteHarnessError"
}

function fail(message: string): never {
  throw new RustSatelliteHarnessError(message)
}

function tailOf(log: string): string {
  const lines = log.split(/\r?\n/u)
  if (lines.length <= LOG_TAIL_LINES) return log
  return [`… (${lines.length - LOG_TAIL_LINES} earlier lines omitted)`, ...lines.slice(-LOG_TAIL_LINES)].join("\n")
}

// ---------------------------------------------------------------------------
// Registry lookup and validation
// ---------------------------------------------------------------------------

export function listRustSatellites(): readonly RustSatellite[] {
  return RUST_SATELLITES
}

export function findRustSatellite(id: string): RustSatellite {
  const satellite = RUST_SATELLITES.find((entry) => entry.id === id)
  if (!satellite) {
    fail(
      `Unknown Rust satellite id ${JSON.stringify(id)}.\n` +
        `Registered ids: ${RUST_SATELLITES.map((entry) => entry.id).join(", ") || "(none)"}.\n` +
        "Add an entry to tests/helpers/rustSatelliteRegistry.mts — a satellite that is not " +
        "registered is never built, never run and never graded by TypeScript.",
    )
  }
  return satellite
}

/**
 * The grading-authority pin. A satellite may not nominate its own grader: the
 * reader must be a NAMED export of a module under `lib/`, i.e. shipped product
 * TypeScript. This is what stops "the Rust side decides whether the Rust side
 * passed" from being reintroduced as an inline lambda in a test file.
 *
 * An entry is in exactly ONE of three states, and the state is checked against
 * the world rather than believed:
 *   - graded: names a `lib/` module and reader names, with negative controls;
 *   - ledgerOnly: no binaries — refused if any claimed crate builds one;
 *   - pendingHarnessMigration: graded by a named dedicated suite that must
 *     exist on disk and mention the satellite.
 */
export function assertGradingAuthority(satellite: RustSatellite): void {
  const states = [
    satellite.graders !== undefined ? "graded" : null,
    satellite.ledgerOnly ? "ledgerOnly" : null,
    satellite.pendingHarnessMigration ? "pendingHarnessMigration" : null,
  ].filter((state): state is string => state !== null)
  if (states.length !== 1) {
    fail(
      `Satellite ${satellite.id} must be in exactly one grading state, found ${states.length} ` +
        `(${states.join(", ") || "none"}). Declare graders + negativeControls, OR ledgerOnly (no ` +
        "binaries), OR pendingHarnessMigration (a dedicated suite, named by path).",
    )
  }

  if (satellite.ledgerOnly) {
    const binaryProducing = discoverRustPackages().filter(
      (entry) => satellite.crates.includes(entry.name) && entry.producesBinary,
    )
    if (binaryProducing.length > 0) {
      fail(
        `Satellite ${satellite.id} claims ledgerOnly (${JSON.stringify(satellite.ledgerOnly.reason)}), ` +
          "but it claims crates that PRODUCE BINARIES:\n" +
          binaryProducing.map((entry) => `  - ${entry.name}   (${entry.manifestPath})`).join("\n") +
          "\n\nledgerOnly exists for library crates only, and the claim is checked against the manifests " +
          "rather than believed. A binary carries behaviour across a boundary, so a binary is graded by " +
          "TypeScript — otherwise it is graded by the Rust that produced it, which proves nothing.\n" +
          "Drop ledgerOnly and declare contractModulePath / graders / negativeControls for this entry.",
      )
    }
    if (satellite.binaries.length > 0) {
      fail(`Satellite ${satellite.id} claims ledgerOnly but also declares binaries: ${JSON.stringify(satellite.binaries)}`)
    }
    return
  }

  if (satellite.pendingHarnessMigration) {
    const suitePath = satellite.pendingHarnessMigration.suitePath.replace(/\\/gu, "/")
    if (!suitePath.startsWith("tests/") || !suitePath.endsWith(".test.mts")) {
      fail(
        `Satellite ${satellite.id} names ${JSON.stringify(suitePath)} as its pending grading suite, ` +
          "but a grading suite must be a tests/*.test.mts file.",
      )
    }
    const absolute = path.join(REPO_ROOT, suitePath)
    if (!existsSync(absolute)) {
      fail(
        `Satellite ${satellite.id} claims it is graded by ${suitePath}, but that suite DOES NOT EXIST.\n` +
          "pendingHarnessMigration is a checked claim, not a note: a satellite whose grading suite was " +
          "deleted is an ungraded satellite, and ungraded fails rather than skips. Either restore the " +
          "suite or migrate the satellite onto the harness (graders from a lib/ contract module).",
      )
    }
    const suiteSource = readFileSync(absolute, "utf8")
    const mentions = [satellite.workspaceDir, ...satellite.crates].some((needle) => suiteSource.includes(needle))
    if (!mentions) {
      fail(
        `Satellite ${satellite.id} claims it is graded by ${suitePath}, but that suite mentions neither ` +
          `${satellite.workspaceDir} nor any of its crates (${satellite.crates.join(", ")}). ` +
          "Pointing at an unrelated file is not being graded.",
      )
    }
    if (satellite.binaries.length > 0) {
      fail(
        `Satellite ${satellite.id} is pendingHarnessMigration but declares binaries ` +
          `${JSON.stringify(satellite.binaries)}. Binary knowledge belongs to whichever layer builds and ` +
          "grades them: the dedicated suite today, the registry entry once migrated. Declaring both " +
          "invites a consumer to prepare a satellite whose grading lives elsewhere.",
      )
    }
    return
  }

  const modulePath = (satellite.contractModulePath ?? "").replace(/\\/gu, "/")
  if (path.posix.normalize(modulePath) !== modulePath || !GRADER_MODULE_ROOTS.some((root) => modulePath.startsWith(root))) {
    fail(
      `Satellite ${satellite.id} nominates ${JSON.stringify(modulePath)} as its grading authority, ` +
        `but graders must come from ${GRADER_MODULE_ROOTS.join(" or ")}.\n` +
        "A satellite graded by test-local shapes — or by anything under desktop/native/rust/** — " +
        "is a satellite grading itself, which is the exact failure mode this harness exists to prevent.",
    )
  }
  if (!existsSync(path.join(REPO_ROOT, modulePath))) {
    fail(`Satellite ${satellite.id} names a contract module that does not exist: ${modulePath}`)
  }
  const contractModule = satellite.contractModule ?? {}
  const graders = satellite.graders ?? {}
  const negativeControls = satellite.negativeControls ?? []
  const kinds = Object.keys(graders)
  if (kinds.length === 0) {
    fail(`Satellite ${satellite.id} declares no graders, so nothing it emits would ever be checked.`)
  }
  for (const kind of kinds) {
    const graderInput = satellite.graderInput?.[kind] ?? "value"
    if (graderInput !== "value" && graderInput !== "jsonLine") {
      fail(`Satellite ${satellite.id} declares unsupported grader input ${JSON.stringify(graderInput)} for ${kind}.`)
    }
    const exportName = graders[kind] ?? ""
    const grader = contractModule[exportName]
    if (typeof grader !== "function") {
      fail(
        `Satellite ${satellite.id} grades ${JSON.stringify(kind)} with ${JSON.stringify(exportName)}, ` +
          `but ${modulePath} exports no such function.\n` +
          "Graders are resolved BY NAME from the contract module on purpose: an inline lambda in a " +
          "test file could assert anything, including nothing.",
      )
    }
    const controls = negativeControls.filter((control) => control.kind === kind)
    if (controls.length === 0) {
      fail(
        `Satellite ${satellite.id} grades ${JSON.stringify(kind)} with no negative control.\n` +
          "A grader with no proof it can say NO is decoration: an always-passing reader would " +
          "certify every output forever. Declare at least one negativeControls entry with " +
          `kind: ${JSON.stringify(kind)} that corrupts the real emitted sample.`,
      )
    }
  }
  for (const kind of Object.keys(satellite.graderInput ?? {})) {
    if (!(kind in graders)) {
      fail(`Satellite ${satellite.id} declares grader input for unknown kind ${JSON.stringify(kind)}.`)
    }
  }
  for (const control of negativeControls) {
    if (!(control.kind in graders)) {
      fail(
        `Satellite ${satellite.id} declares negative control ${JSON.stringify(control.name)} for ` +
          `kind ${JSON.stringify(control.kind)}, which no grader covers. ` +
          `Known kinds: ${Object.keys(graders).join(", ")}.`,
      )
    }
  }
}

/**
 * Closes the last gap in the grading-authority pin.
 *
 * `assertGradingAuthority` checks that an entry NAMES a module under `lib/` and
 * that the named reader exists on the object it supplied. It cannot, on its own,
 * tell whether that object really is that module — a satellite could name
 * `tests/helpers/satelliteContracts/engineHost.ts` while handing over a hand-written stand-in
 * whose readers accept everything.
 *
 * So this re-imports each declared contract module from disk and asserts the
 * grader functions are IDENTICAL objects. After this passes, "the grader is
 * shipped product TypeScript" is a checked fact rather than a declaration.
 */
export async function assertGradersAreTheRealProductReaders(satellite: RustSatellite): Promise<void> {
  if (satellite.ledgerOnly || satellite.pendingHarnessMigration) return
  const modulePath = (satellite.contractModulePath ?? "").replace(/\\/gu, "/")
  const absolute = path.join(REPO_ROOT, modulePath)
  const imported = (await import(pathToFileURL(absolute).href)) as Record<string, unknown>
  for (const [kind, exportName] of Object.entries(satellite.graders ?? {})) {
    const declared = (satellite.contractModule ?? {})[exportName]
    const real = imported[exportName]
    if (typeof real !== "function") {
      fail(`Satellite ${satellite.id}: ${modulePath} does not export ${JSON.stringify(exportName)} (kind ${kind}).`)
    }
    if (declared !== real) {
      fail(
        `Satellite ${satellite.id} grades ${JSON.stringify(kind)} with something that is NOT ` +
          `${modulePath} -> ${exportName}, despite naming it.\n` +
          "The contractModule field must be the module namespace object itself " +
          `(import * as contract from "../../${modulePath}"), never a stand-in. A satellite that supplies ` +
          "its own reader while pointing at a product module is a satellite grading itself with extra steps.",
      )
    }
  }
}

/**
 * One executable a crate compiles to, read off disk.
 *
 * `requiredFeatures` matters because a binary behind a non-default feature is
 * still a binary the registry must declare — it just cannot appear under
 * `target/release` unless the build enables that feature. Carrying the features
 * here is what lets the registry pin refuse a DECLARED binary whose feature no
 * `cargoBuildArgs` turns on: that is a promise the harness could never keep.
 */
export interface DiscoveredRustBinary {
  /** The file stem under `target/release`, without the platform extension. */
  readonly stem: string
  /** From `required-features` on a `[[bin]]` table; empty for a default-built binary. */
  readonly requiredFeatures: readonly string[]
}

/** A `[package] name` found on disk, with the manifest that declared it. */
export interface DiscoveredRustPackage {
  readonly name: string
  /** Repo-relative, forward slashes. */
  readonly manifestPath: string
  /** Repo-relative Cargo workspace root that owns this package. */
  readonly workspaceDir: string
  /**
   * Whether this crate produces an executable — a `[[bin]]` table, a
   * `src/main.rs`, or anything in `src/bin/`. Read off disk, never taken on the
   * registry's word: this is what makes `ledgerOnly` uncheatable.
   */
  readonly producesBinary: boolean
  /**
   * WHICH executables, not merely whether. `producesBinary` answered a yes/no
   * question and that was enough to keep `ledgerOnly` honest, but it left
   * `binaries: []` on a crate with two `[[bin]]` tables indistinguishable from
   * `binaries: []` on a pure library — and the first is a satellite whose
   * build-or-fail guarantee covers nothing.
   */
  readonly binaries: readonly DiscoveredRustBinary[]
}

/** One Cargo workspace root discovered under the fleet roots. */
export interface DiscoveredRustWorkspace {
  /** Repo-relative, forward slashes. */
  readonly workspaceDir: string
  /** Repo-relative, forward slashes. */
  readonly manifestPath: string
  /** Cargo metadata workspace_members, expressed as package names. */
  readonly members: readonly string[]
  /** Cargo metadata workspace_default_members, expressed as package names. */
  readonly defaultMembers: readonly string[]
}

/** The single manifest-derived projection shared by the harness and fleet gate. */
export interface DiscoveredRustFleet {
  readonly packages: readonly DiscoveredRustPackage[]
  readonly workspaces: readonly DiscoveredRustWorkspace[]
}

export interface CargoMetadataRequest {
  readonly workspaceManifestPath: string
  readonly args: readonly string[]
  readonly timeoutMs: number
}

export interface RustFleetDiscoveryOptions {
  readonly repoRoot?: string
  readonly discoveryRoots?: readonly string[]
  /** Test seam. Production omits this and runs the exact bounded offline Cargo command. */
  readonly readCargoMetadata?: (request: CargoMetadataRequest) => unknown
}

export interface RustFleetBuildPass {
  readonly kind: "default" | "feature"
  readonly args: readonly string[]
  readonly packages: readonly string[]
  readonly requiredFeatures: readonly string[]
}

export interface RustFleetTestPass {
  readonly args: readonly string[]
}

export interface RustFleetAlternateTestPass {
  readonly satelliteId: string
  readonly workspaceDir: string
  readonly suitePath: string
  readonly testNamePattern: string
  readonly timeoutMs: number
  readonly args: readonly string[]
}

export interface RustFleetAlternateTestReceipt {
  readonly workspaceDir: string
  readonly suitePath: string
  readonly testNamePattern: string
  readonly exitCode: number | null
  readonly output: string
}

export interface RustFleetPlannedPackage extends DiscoveredRustPackage {
  readonly satelliteId: string
  readonly gradingAuthority: string
}

export interface RustFleetWorkspacePlan extends DiscoveredRustWorkspace {
  readonly packages: readonly string[]
  readonly satelliteIds: readonly string[]
  readonly buildPasses: readonly RustFleetBuildPass[]
  readonly testPasses: readonly RustFleetTestPass[]
  readonly alternateTestPasses: readonly RustFleetAlternateTestPass[]
}

export interface RustFleetExecutionPlan {
  readonly packages: readonly RustFleetPlannedPackage[]
  readonly workspaces: readonly RustFleetWorkspacePlan[]
}

const PRUNED_DIRECTORY_NAMES = new Set([
  "target",
  "node_modules",
  ".git",
  ".next",
  ".turbo",
  "dist",
  "out",
  "coverage",
  ".worktrees",
  // Vendored third-party source (desktop/native/rust/vendor/codevalanche-ai-json,
  // a library-only serde_json copy excluded from the workspace) is a dependency,
  // not a satellite: it ships no binary and is graded through its consumers.
  "vendor",
])

/**
 * Reads `[package] name` out of a Cargo manifest without a TOML dependency.
 * Workspace-only manifests (no `[package]` table) declare no package and yield
 * null — they produce no binary, so they are not part of the completeness
 * ledger. A `[package]` table whose name cannot be read is a hard failure, not a
 * silent skip: an unreadable manifest must never let a crate slip past the pin.
 */
function readCargoPackageName(manifestPath: string, repoRelative: string): string | null {
  const text = readFileSync(manifestPath, "utf8")
  const lines = text.split(/\r?\n/u)
  let insidePackageTable = false
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (line.startsWith("#")) continue
    if (line.startsWith("[")) {
      insidePackageTable = line === "[package]"
      continue
    }
    if (!insidePackageTable) continue
    const match = /^name\s*=\s*"([^"]+)"/u.exec(line)
    if (match) return match[1] ?? null
  }
  if (/^\s*\[package\]\s*$/mu.test(text)) {
    fail(
      `${repoRelative} declares a [package] table whose name could not be read.\n` +
        "The Rust satellite completeness pin parses package names from every manifest under the " +
        "fleet roots; a manifest it cannot parse would let an ungraded crate through, so this " +
        'is a failure. Write the name as a plain literal on its own line: name = "my-crate".',
    )
  }
  return null
}

function walkForCargoManifests(absoluteDir: string, found: string[]): void {
  let entries: string[]
  try {
    entries = readdirSync(absoluteDir)
  } catch {
    return
  }
  for (const entry of entries) {
    const absolute = path.join(absoluteDir, entry)
    let isDirectory = false
    try {
      isDirectory = statSync(absolute).isDirectory()
    } catch {
      continue
    }
    if (isDirectory) {
      if (PRUNED_DIRECTORY_NAMES.has(entry)) continue
      walkForCargoManifests(absolute, found)
    } else if (entry === "Cargo.toml") {
      found.push(absolute)
    }
  }
}

/**
 * Every executable the crate rooted at `crateDir` compiles to, with the features
 * each one needs.
 *
 * Deliberately hand-rolled rather than pulling in a TOML parser: this file reads
 * manifests in exactly two shapes and a dependency here would be a dependency in
 * the completeness pin itself. The three sources Cargo recognises are all read —
 * `[[bin]]` tables (which may carry `required-features`), the implicit
 * `src/main.rs` binary named after the package, and each `src/bin/*.rs`. A stem
 * is reported once even when a `[[bin]]` table also has a file under `src/bin/`.
 */
function crateBinaries(crateDir: string, packageName: string, manifestText: string): readonly DiscoveredRustBinary[] {
  const byStem = new Map<string, DiscoveredRustBinary>()
  /**
   * Source files an explicit `[[bin]]` table already claims. Cargo does NOT
   * additionally auto-discover a `src/bin/x.rs` that a table points at, so
   * counting it twice would invent a binary that never gets built — and the pin
   * would then demand a file the build cannot produce.
   */
  const claimedPaths = new Set<string>()
  const normalisePath = (value: string): string => value.replace(/\\/gu, "/").replace(/^\.\//u, "")

  // Split on table headers so a `name =` belonging to [package] or [dependencies]
  // can never be read as a binary name.
  for (const section of manifestText.split(/^\s*\[/mu)) {
    if (!section.startsWith("[bin]]")) continue
    const body = section.slice("[bin]]".length)
    const name = /^\s*name\s*=\s*"([^"]+)"/mu.exec(body)?.[1]
    if (!name) continue
    const claimed = /^\s*path\s*=\s*"([^"]+)"/mu.exec(body)?.[1]
    if (claimed) claimedPaths.add(normalisePath(claimed))
    const featuresRaw = /^\s*required-features\s*=\s*\[([^\]]*)\]/mu.exec(body)?.[1] ?? ""
    byStem.set(name, { stem: name, requiredFeatures: [...featuresRaw.matchAll(/"([^"]+)"/gu)].map((m) => m[1]) })
  }

  if (existsSync(path.join(crateDir, "src", "main.rs")) && !claimedPaths.has("src/main.rs")) {
    if (!byStem.has(packageName)) byStem.set(packageName, { stem: packageName, requiredFeatures: [] })
  }

  const binDir = path.join(crateDir, "src", "bin")
  try {
    if (statSync(binDir).isDirectory()) {
      for (const entry of readdirSync(binDir)) {
        if (!entry.endsWith(".rs")) continue
        if (claimedPaths.has(`src/bin/${entry}`)) continue
        const stem = entry.slice(0, -".rs".length)
        if (!byStem.has(stem)) byStem.set(stem, { stem, requiredFeatures: [] })
      }
    }
  } catch {
    // No src/bin directory is the common case, not an error.
  }

  return [...byStem.values()].sort((left, right) => left.stem.localeCompare(right.stem))
}

const CARGO_METADATA_TIMEOUT_MS = 120_000
const CARGO_METADATA_MAX_BUFFER_BYTES = 4 * 1024 * 1024

function canonicalPath(value: string, label: string): string {
  let real: string
  try {
    real = realpathSync(value)
  } catch (error) {
    fail(`${label}: canonical path resolution failed for ${value}: ${(error as Error).message}`)
  }
  const normalized = path.normalize(real)
  return process.platform === "win32" ? normalized.toLowerCase() : normalized
}

function defaultCargoMetadataReader(request: CargoMetadataRequest): unknown {
  const cargo = resolveCargoExecutable()
  const result = spawnSync(cargo, [...request.args], {
    cwd: path.dirname(request.workspaceManifestPath),
    encoding: "utf8",
    env: satelliteSpawnEnvironment(),
    windowsHide: true,
    timeout: request.timeoutMs,
    maxBuffer: CARGO_METADATA_MAX_BUFFER_BYTES,
  })
  if (result.error || result.status !== 0) {
    fail(
      `cargo metadata failed for ${request.workspaceManifestPath} ` +
        `(exit ${String(result.status)}): ${result.error?.message ?? tailOf(`${result.stdout ?? ""}\n${result.stderr ?? ""}`)}`,
    )
  }
  const stdout = String(result.stdout ?? "")
  if (!stdout.trim()) fail(`cargo metadata returned empty/truncated stdout for ${request.workspaceManifestPath}.`)
  try {
    return JSON.parse(stdout) as unknown
  } catch (error) {
    return fail(`cargo metadata returned invalid/truncated JSON for ${request.workspaceManifestPath}: ${(error as Error).message}`)
  }
}

/**
 * `cargo metadata --no-deps --offline` is a pure function of the workspace's own `Cargo.toml` files (no lockfile,
 * no registry, no network), and every satellite a test prepares re-asks it for every workspace of the fleet
 * (about a second each). Within one test process the answer is kept, keyed by the exact command and a
 * fingerprint (path, size, mtime) of every manifest under the workspace: an edited manifest asks Cargo again,
 * a failed run is never remembered, and a caller that injects its own reader is never wrapped.
 */
const cargoMetadataMemo = new Map<string, unknown>()

function memoizedDefaultCargoMetadataReader(request: CargoMetadataRequest): unknown {
  const manifests: string[] = []
  walkForCargoManifests(path.dirname(request.workspaceManifestPath), manifests)
  const fingerprint = manifests.sort().map((manifest) => {
    const stat = statSync(manifest)
    return `${manifest}|${stat.size}|${stat.mtimeMs}`
  }).join("\n")
  const key = `${request.args.join("\0")}\n${fingerprint}`
  if (!cargoMetadataMemo.has(key)) cargoMetadataMemo.set(key, defaultCargoMetadataReader(request))
  return structuredClone(cargoMetadataMemo.get(key))
}

interface CargoMetadataShape {
  readonly workspace_root: string
  readonly packages: readonly { readonly id: string; readonly name: string; readonly manifest_path: string }[]
  readonly workspace_members: readonly string[]
  readonly workspace_default_members: readonly string[]
}

function readMetadataShape(value: unknown, manifestPath: string): CargoMetadataShape {
  if (!value || typeof value !== "object") fail(`cargo metadata for ${manifestPath} returned no object.`)
  const metadata = value as Partial<CargoMetadataShape>
  if (
    typeof metadata.workspace_root !== "string"
    || !Array.isArray(metadata.packages)
    || !Array.isArray(metadata.workspace_members)
    || !Array.isArray(metadata.workspace_default_members)
  ) {
    fail(`cargo metadata for ${manifestPath} is missing workspace_root/packages/workspace_members/workspace_default_members.`)
  }
  return metadata as CargoMetadataShape
}

/** Every Cargo workspace and Rust package under the declared fleet roots. */
export function discoverRustFleet(options: RustFleetDiscoveryOptions = {}): DiscoveredRustFleet {
  const repoRoot = options.repoRoot ?? REPO_ROOT
  const discoveryRoots = options.discoveryRoots ?? RUST_SATELLITE_DISCOVERY_ROOTS
  const readCargoMetadata = options.readCargoMetadata ?? memoizedDefaultCargoMetadataReader
  const manifestPaths = new Set<string>()
  for (const root of discoveryRoots) {
    const absoluteRoot = path.join(repoRoot, root)
    if (!existsSync(absoluteRoot)) continue
    const manifests: string[] = []
    walkForCargoManifests(absoluteRoot, manifests)
    for (const manifest of manifests) manifestPaths.add(manifest)
  }

  const manifests = [...manifestPaths]
    .map((manifestPath) => ({ manifestPath, text: readFileSync(manifestPath, "utf8") }))
    .sort((left, right) => left.manifestPath.localeCompare(right.manifestPath))
  const workspaceRoots = manifests
    .filter((entry) => /^\s*\[workspace\]\s*$/mu.test(entry.text))
    .map((entry) => path.dirname(entry.manifestPath))
    .sort((left, right) => right.length - left.length || left.localeCompare(right))

  const manifestByCanonicalPath = new Map(manifests.map((entry) => [
    canonicalPath(entry.manifestPath, "discovered Cargo manifest"),
    entry,
  ]))
  const memberOwnerByManifest = new Map<string, { workspaceRoot: string; packageName: string }>()
  const workspaces: DiscoveredRustWorkspace[] = []
  for (const workspaceRoot of workspaceRoots) {
    const workspaceManifestPath = path.join(workspaceRoot, "Cargo.toml")
    const request: CargoMetadataRequest = Object.freeze({
      workspaceManifestPath,
      args: Object.freeze([
        "metadata", "--format-version", "1", "--no-deps", "--offline", "--manifest-path", workspaceManifestPath,
      ]),
      timeoutMs: CARGO_METADATA_TIMEOUT_MS,
    })
    let rawMetadata: unknown
    try {
      rawMetadata = readCargoMetadata(request)
    } catch (error) {
      fail(`cargo metadata failed for ${workspaceManifestPath}: ${(error as Error).message}`)
    }
    const metadata = readMetadataShape(rawMetadata, workspaceManifestPath)
    if (canonicalPath(metadata.workspace_root, "cargo metadata workspace_root") !== canonicalPath(workspaceRoot, "workspace root")) {
      fail(`cargo metadata workspace_root mismatch for ${workspaceManifestPath}: ${metadata.workspace_root}`)
    }
    const packageById = new Map<string, CargoMetadataShape["packages"][number]>()
    for (const rustPackage of metadata.packages) {
      if (!rustPackage || typeof rustPackage.id !== "string" || typeof rustPackage.name !== "string" || typeof rustPackage.manifest_path !== "string") {
        fail(`cargo metadata packages entry is malformed for ${workspaceManifestPath}.`)
      }
      if (packageById.has(rustPackage.id)) fail(`cargo metadata package id ${rustPackage.id} occurs more than once for ${workspaceManifestPath}.`)
      packageById.set(rustPackage.id, rustPackage)
    }
    const resolveMember = (memberId: string, field: string): CargoMetadataShape["packages"][number] => {
      const rustPackage = packageById.get(memberId)
      if (!rustPackage) fail(`cargo metadata ${field} id ${memberId} has no package record for ${workspaceManifestPath}.`)
      return rustPackage
    }
    const memberPackages = metadata.workspace_members.map((memberId) => resolveMember(memberId, "workspace_members"))
    const memberIds = new Set(metadata.workspace_members)
    const defaultPackages = metadata.workspace_default_members.map((memberId) => {
      if (!memberIds.has(memberId)) {
        fail(`cargo metadata workspace_default_members id ${memberId} is not in workspace_members for ${workspaceManifestPath}.`)
      }
      return resolveMember(memberId, "workspace_default_members")
    })
    for (const rustPackage of memberPackages) {
      const memberManifest = canonicalPath(rustPackage.manifest_path, `cargo metadata member ${rustPackage.name}`)
      if (!manifestByCanonicalPath.has(memberManifest)) {
        fail(`Cargo workspace member ${rustPackage.name} manifest ${rustPackage.manifest_path} was not physically discovered.`)
      }
      const existing = memberOwnerByManifest.get(memberManifest)
      if (existing) {
        fail(`Cargo manifest ${rustPackage.manifest_path} belongs to multiple metadata workspaces: ${existing.workspaceRoot}, ${workspaceRoot}.`)
      }
      memberOwnerByManifest.set(memberManifest, { workspaceRoot, packageName: rustPackage.name })
    }
    workspaces.push(Object.freeze({
      workspaceDir: path.relative(repoRoot, workspaceRoot).replace(/\\/gu, "/"),
      manifestPath: path.relative(repoRoot, workspaceManifestPath).replace(/\\/gu, "/"),
      members: Object.freeze(memberPackages.map((entry) => entry.name).sort()),
      defaultMembers: Object.freeze(defaultPackages.map((entry) => entry.name).sort()),
    }))
  }
  workspaces.sort((left, right) => left.workspaceDir.localeCompare(right.workspaceDir))
  const packages: DiscoveredRustPackage[] = []
  for (const manifest of manifests) {
    const repoRelative = path.relative(repoRoot, manifest.manifestPath).replace(/\\/gu, "/")
    const name = readCargoPackageName(manifest.manifestPath, repoRelative)
    if (!name) continue
    const crateDir = path.dirname(manifest.manifestPath)
    const owner = memberOwnerByManifest.get(canonicalPath(manifest.manifestPath, `package ${name}`))
    if (!owner) {
      fail(`${name} (${manifest.manifestPath}) is not a Cargo workspace member; excluded/nested packages are refused.`)
    }
    if (owner.packageName !== name) {
      fail(`${repoRelative} declares package ${name}, but cargo metadata names that canonical manifest ${owner.packageName}.`)
    }
    const binaries = crateBinaries(crateDir, name, manifest.text)
    packages.push({
      name,
      manifestPath: repoRelative,
      workspaceDir: path.relative(repoRoot, owner.workspaceRoot).replace(/\\/gu, "/"),
      producesBinary: binaries.length > 0,
      binaries,
    })
  }
  return Object.freeze({
    packages: Object.freeze(packages.sort((left, right) => left.name.localeCompare(right.name))),
    workspaces: Object.freeze(workspaces),
  })
}

/** Every Rust package that exists on disk under the declared fleet roots. */
export function discoverRustPackages(): readonly DiscoveredRustPackage[] {
  return discoverRustFleet().packages
}

function gradingAuthority(satellite: RustSatellite): string {
  if (satellite.contractModulePath) return `harness (${satellite.contractModulePath})`
  if (satellite.pendingHarnessMigration) return `suite (${satellite.pendingHarnessMigration.suitePath})`
  if (satellite.ledgerOnly) return "ledgerOnly (no binary to grade)"
  return "NOTHING"
}

interface NormalizedCargoBuildPolicy {
  readonly packageName: string | null
  readonly namedFeatures: readonly string[]
  readonly allFeatures: boolean
  readonly safetyFlags: readonly string[]
}

const CARGO_SAFETY_FLAG_ORDER = ["--offline", "--locked", "--frozen"] as const

function normalizeCargoBuildPolicy(satellite: RustSatellite): NormalizedCargoBuildPolicy {
  const packageScopes: string[] = []
  const namedFeatures = new Set<string>()
  const safetyFlags = new Set<string>()
  let allFeatures = false
  const args = satellite.cargoBuildArgs ?? []
  for (let index = 0; index < args.length; index += 1) {
    const argument = String(args[index])
    if ((CARGO_SAFETY_FLAG_ORDER as readonly string[]).includes(argument)) {
      safetyFlags.add(argument)
      continue
    }
    if (argument === "-p" || argument === "--package") {
      const value = args[index + 1]
      if (!value || String(value).startsWith("-")) {
        fail(`${satellite.id}: cargoBuildArgs ${argument} is missing its package value.`)
      }
      packageScopes.push(String(value))
      index += 1
      continue
    }
    if (argument === "--features" || argument === "-F") {
      const value = args[index + 1]
      if (!value || String(value).startsWith("-")) {
        fail(`${satellite.id}: cargoBuildArgs ${argument} is missing its feature value.`)
      }
      for (const feature of String(value).split(/[,\s]+/u)) if (feature) namedFeatures.add(feature)
      index += 1
      continue
    }
    if (argument === "--all-features") {
      allFeatures = true
      continue
    }
    if (argument === "--bin") {
      // Selects one binary of the package; it does not widen the package scope or its features.
      const value = args[index + 1]
      if (!value || String(value).startsWith("-")) {
        fail(`${satellite.id}: cargoBuildArgs ${argument} is missing its binary name.`)
      }
      index += 1
      continue
    }
    fail(`${satellite.id}: unsupported cargoBuildArgs argument ${JSON.stringify(argument)}.`)
  }
  if (packageScopes.length > 1) {
    fail(`${satellite.id}: cargoBuildArgs declares multiple package scopes: ${packageScopes.join(", ")}.`)
  }
  const packageName = packageScopes[0] ?? null
  if (packageName && !satellite.crates.includes(packageName)) {
    fail(`${satellite.id}: cargoBuildArgs package scope ${packageName} is not claimed by that satellite.`)
  }
  if (allFeatures && namedFeatures.size > 0) {
    fail(`${satellite.id}: cargoBuildArgs conflicts: --all-features cannot be combined with named --features.`)
  }
  if ((allFeatures || namedFeatures.size > 0) && !packageName) {
    fail(`${satellite.id}: feature policy has no unambiguous -p/--package scope.`)
  }
  return Object.freeze({
    packageName,
    namedFeatures: Object.freeze([...namedFeatures].sort()),
    allFeatures,
    safetyFlags: Object.freeze(CARGO_SAFETY_FLAG_ORDER.filter((flag) => safetyFlags.has(flag))),
  })
}

/** Deterministic, side-effect-free execution plan for the complete Rust fleet. */
export function planRustFleetExecution(
  discovered: DiscoveredRustFleet = discoverRustFleet(),
  satellites: readonly RustSatellite[] = RUST_SATELLITES,
): RustFleetExecutionPlan {
  const policyBySatellite = new Map(satellites.map((entry) => [entry.id, normalizeCargoBuildPolicy(entry)]))
  const ids = satellites.map((entry) => entry.id)
  const duplicateIds = ids.filter((id, index) => ids.indexOf(id) !== index)
  if (duplicateIds.length > 0) {
    fail(`Duplicate Rust satellite ids in the registry: ${[...new Set(duplicateIds)].join(", ")}`)
  }

  const discoveredPackageByName = new Map<string, DiscoveredRustPackage>()
  for (const rustPackage of discovered.packages) {
    const existing = discoveredPackageByName.get(rustPackage.name)
    if (existing) {
      fail(
        `Rust package discovered more than once: ${rustPackage.name} ` +
          `(${existing.manifestPath}, ${rustPackage.manifestPath}). Package identity must be unique fleet-wide.`,
      )
    }
    discoveredPackageByName.set(rustPackage.name, rustPackage)
  }

  const discoveredWorkspaceByDir = new Map<string, DiscoveredRustWorkspace>()
  for (const workspace of discovered.workspaces) {
    const existing = discoveredWorkspaceByDir.get(workspace.workspaceDir)
    if (existing) {
      fail(
        `Cargo workspace discovered more than once: ${workspace.workspaceDir} ` +
          `(${existing.manifestPath}, ${workspace.manifestPath}). Workspace identity must be unique fleet-wide.`,
      )
    }
    discoveredWorkspaceByDir.set(workspace.workspaceDir, workspace)
  }

  const satelliteByPackage = new Map<string, RustSatellite>()
  for (const satellite of satellites) {
    for (const packageName of satellite.crates) {
      const existing = satelliteByPackage.get(packageName)
      if (existing) {
        fail(
          `Crate ${JSON.stringify(packageName)} is claimed by two satellites (${existing.id} and ${satellite.id}).\n` +
            "Each crate belongs to exactly one satellite so that responsibility for grading it is unambiguous.",
        )
      }
      satelliteByPackage.set(packageName, satellite)
    }
  }

  const plannedPackages: RustFleetPlannedPackage[] = discovered.packages.map((rustPackage) => {
    const satellite = satelliteByPackage.get(rustPackage.name)
    if (!satellite) {
      fail(
        `Rust satellite registry is INCOMPLETE: package ${rustPackage.name} (${rustPackage.manifestPath}) is unregistered.\n` +
          "Fix: claim it exactly once in tests/helpers/rustSatelliteRegistry.mts.",
      )
    }
    if (
      satellite.workspaceDir !== rustPackage.workspaceDir
      && !satellite.workspaceDir.startsWith(`${rustPackage.workspaceDir}/`)
    ) {
      fail(
        `Package ${rustPackage.name} belongs to Cargo workspace ${rustPackage.workspaceDir}, but satellite ` +
          `${satellite.id} registers Cargo directory ${satellite.workspaceDir} outside that workspace.`,
      )
    }
    return Object.freeze({ ...rustPackage, satelliteId: satellite.id, gradingAuthority: gradingAuthority(satellite) })
  })

  const discoveredNames = new Set(discovered.packages.map((entry) => entry.name))
  const stale = [...satelliteByPackage.entries()].filter(([packageName]) => !discoveredNames.has(packageName))
  if (stale.length > 0) {
    fail(
      `Rust satellite registry is STALE: ${stale.map(([name, owner]) => `${name} (${owner.id})`).join(", ")}.`,
    )
  }

  const satellitesByWorkspace = new Map<string, RustSatellite[]>()
  for (const satellite of satellites) {
    const owningWorkspaces = new Set(
      plannedPackages.filter((entry) => entry.satelliteId === satellite.id).map((entry) => entry.workspaceDir),
    )
    if (owningWorkspaces.size !== 1) {
      fail(
        `Satellite ${satellite.id} must belong to exactly one discovered Cargo workspace; found ` +
          `${[...owningWorkspaces].join(", ") || "none"}.`,
      )
    }
    const owningWorkspace = [...owningWorkspaces][0] as string
    const entries = satellitesByWorkspace.get(owningWorkspace) ?? []
    entries.push(satellite)
    satellitesByWorkspace.set(owningWorkspace, entries)
  }
  const discoveredWorkspaceDirs = new Set(discovered.workspaces.map((entry) => entry.workspaceDir))
  const staleWorkspace = [...satellitesByWorkspace.keys()].find(
    (workspaceDir) => !discoveredWorkspaceDirs.has(workspaceDir),
  )
  if (staleWorkspace) fail(`Registry workspace ${staleWorkspace} has no discovered [workspace] Cargo.toml.`)

  const workspaces = discovered.workspaces.map((workspace) => {
    const workspaceSatellites = [...(satellitesByWorkspace.get(workspace.workspaceDir) ?? [])]
      .sort((left, right) => left.id.localeCompare(right.id))
    if (workspaceSatellites.length === 0) {
      fail(`UNCLAIMED WORKSPACE: ${workspace.workspaceDir} has no Rust satellite registry entry.`)
    }
    const alternateSatellites = workspaceSatellites.filter((entry) => entry.alternateZeroTest)
    if (alternateSatellites.length > 1) {
      fail(
        `${workspace.workspaceDir}: multiple alternateZeroTest declarations conflict: ` +
          alternateSatellites.map((entry) => entry.id).join(", "),
      )
    }
    const alternateTestPasses: RustFleetAlternateTestPass[] = alternateSatellites.map((satellite) => {
      const alternate = satellite.alternateZeroTest as NonNullable<RustSatellite["alternateZeroTest"]>
      const suitePath = alternate.suitePath.replace(/\\/gu, "/")
      const suiteAbsolute = path.join(REPO_ROOT, suitePath)
      if (!suitePath.startsWith("tests/") || !existsSync(suiteAbsolute)) {
        fail(`${satellite.id}: alternateZeroTest suite must exist under tests/: ${alternate.suitePath}`)
      }
      if (!alternate.testNamePattern.startsWith("^") || !alternate.testNamePattern.endsWith("$") || alternate.testNamePattern.length <= 2) {
        fail(`${satellite.id}: alternateZeroTest testNamePattern must be anchored: ${alternate.testNamePattern}`)
      }
      if (!Number.isFinite(alternate.timeoutMs) || alternate.timeoutMs <= 0) {
        fail(`${satellite.id}: alternateZeroTest timeoutMs must be positive and bounded.`)
      }
      return Object.freeze({
        satelliteId: satellite.id,
        workspaceDir: workspace.workspaceDir,
        suitePath,
        testNamePattern: alternate.testNamePattern,
        timeoutMs: alternate.timeoutMs,
        args: Object.freeze([
          "--experimental-strip-types",
          "--experimental-specifier-resolution=node",
          "--test",
          "--test-concurrency=1",
          "--test-reporter=tap",
          "--test-name-pattern",
          alternate.testNamePattern,
          suitePath,
        ]),
      })
    })
    const workspacePackages = plannedPackages.filter((entry) => entry.workspaceDir === workspace.workspaceDir)
    const workspaceSafetyFlags = CARGO_SAFETY_FLAG_ORDER.filter((flag) =>
      workspaceSatellites.some((entry) => policyBySatellite.get(entry.id)?.safetyFlags.includes(flag)))
    const featurePasses = new Map<string, RustFleetBuildPass>()
    for (const rustPackage of workspacePackages) {
      const satellite = satelliteByPackage.get(rustPackage.name) as RustSatellite
      const policy = policyBySatellite.get(satellite.id) as NormalizedCargoBuildPolicy
      for (const binary of rustPackage.binaries) {
        if (binary.requiredFeatures.length === 0) continue
        if (!(policy.allFeatures || binary.requiredFeatures.every((feature) => policy.namedFeatures.includes(feature)))) {
          fail(
            `${satellite.id} cannot build feature-gated binary ${binary.stem}; missing features ` +
              `${binary.requiredFeatures.join(", ")} in cargoBuildArgs.`,
          )
        }
        const requiredFeatures = [...binary.requiredFeatures].sort()
        const key = `${rustPackage.name}\0${requiredFeatures.join(",")}`
        if (featurePasses.has(key)) continue
        const featureArgs = policy.allFeatures
          ? ["--all-features"]
          : ["--features", requiredFeatures.join(",")]
        featurePasses.set(key, Object.freeze({
          kind: "feature",
          args: Object.freeze([
            "build", "--release", ...policy.safetyFlags, ...featureArgs, "-p", rustPackage.name,
          ]),
          packages: Object.freeze([rustPackage.name]),
          requiredFeatures: Object.freeze(requiredFeatures),
        }))
      }
    }
    const packageNames = workspacePackages.map((entry) => entry.name).sort()
    const defaultPass: RustFleetBuildPass = Object.freeze({
      kind: "default",
      args: Object.freeze(["build", "--release", "--workspace", ...workspaceSafetyFlags]),
      packages: Object.freeze(packageNames),
      requiredFeatures: Object.freeze([]),
    })
    return Object.freeze({
      ...workspace,
      packages: Object.freeze(packageNames),
      satelliteIds: Object.freeze(workspaceSatellites.map((entry) => entry.id)),
      buildPasses: Object.freeze([defaultPass, ...[...featurePasses.values()].sort((left, right) =>
        left.packages[0].localeCompare(right.packages[0]) || left.requiredFeatures.join(",").localeCompare(right.requiredFeatures.join(",")))]),
      testPasses: Object.freeze([{ args: Object.freeze(["test", "--release", "--workspace", "--no-fail-fast", ...workspaceSafetyFlags]) }]),
      alternateTestPasses: Object.freeze(alternateTestPasses),
    })
  })
  return Object.freeze({ packages: Object.freeze(plannedPackages), workspaces: Object.freeze(workspaces) })
}

/** Refuses a zero-test Cargo receipt unless one exact selected alternate test passed in this run. */
export function assertRustWorkspaceTestRunIsNonVacuous(
  workspace: RustFleetWorkspacePlan,
  cargoExecuted: number,
  receipt?: RustFleetAlternateTestReceipt,
): NodeTestRunSummary | null {
  if (cargoExecuted > 0) return null
  if (workspace.alternateTestPasses.length !== 1) {
    fail(
      `${workspace.workspaceDir} executed ZERO Cargo tests and has no single exact alternateZeroTest receipt authority.`,
    )
  }
  const planned = workspace.alternateTestPasses[0] as RustFleetAlternateTestPass
  if (!receipt) fail(`${workspace.workspaceDir} executed ZERO Cargo tests but its alternate test was not executed.`)
  if (receipt.workspaceDir !== planned.workspaceDir) {
    fail(`alternate receipt workspace ${receipt.workspaceDir} does not match ${planned.workspaceDir}.`)
  }
  if (receipt.suitePath !== planned.suitePath) {
    fail(`alternate receipt does not match registry suite ${planned.suitePath}.`)
  }
  if (receipt.testNamePattern !== planned.testNamePattern) {
    fail(`alternate receipt does not match registry test-name pattern ${planned.testNamePattern}.`)
  }
  if (receipt.exitCode !== 0) {
    fail(`${workspace.workspaceDir} alternate test exited ${String(receipt.exitCode)} instead of 0.`)
  }
  const summary = readNodeTestRunSummary(receipt.output)
  if (!summary || summary.pass !== 1 || summary.fail !== 0) {
    fail(
      `${workspace.workspaceDir} alternate test must record exactly one pass and zero failures; ` +
        `got ${summary ? `${summary.pass} pass/${summary.fail} fail` : "an unreadable summary"}.`,
    )
  }
  const selectedName = planned.testNamePattern.slice(1, -1)
  const selectedPasses = [...receipt.output.matchAll(/^ok\s+\d+\s+-\s+(.+?)\s*$/gmu)]
    .filter((match) => match[1] === selectedName).length
  if (selectedPasses !== 1) {
    fail(`${workspace.workspaceDir} alternate receipt did not show exactly one passing selected test ${selectedName}.`)
  }
  return summary
}

/**
 * THE COMPLETENESS PIN. A Rust crate present under the fleet roots but absent
 * from the registry makes this FAIL, so a new satellite cannot be added without
 * being graded. The message is written for the next agent who trips it: it names
 * the crate, the manifest, the file to edit, and a worked example.
 */
export function assertRustSatelliteRegistryIsComplete(): void {
  for (const satellite of RUST_SATELLITES) assertGradingAuthority(satellite)

  const ids = RUST_SATELLITES.map((entry) => entry.id)
  const duplicateIds = ids.filter((id, index) => ids.indexOf(id) !== index)
  if (duplicateIds.length > 0) {
    fail(`Duplicate Rust satellite ids in the registry: ${[...new Set(duplicateIds)].join(", ")}`)
  }

  const claimedBy = new Map<string, string>()
  for (const satellite of RUST_SATELLITES) {
    for (const crate of satellite.crates) {
      const existing = claimedBy.get(crate)
      if (existing) {
        fail(
          `Crate ${JSON.stringify(crate)} is claimed by two satellites (${existing} and ${satellite.id}).\n` +
            "Each crate belongs to exactly one satellite so that responsibility for grading it is unambiguous.",
        )
      }
      claimedBy.set(crate, satellite.id)
    }
  }

  const discovered = discoverRustPackages()
  const discoveredNames = new Set(discovered.map((entry) => entry.name))

  const ungraded = discovered.filter((entry) => !claimedBy.has(entry.name))
  if (ungraded.length > 0) {
    fail(
      `Rust satellite registry is INCOMPLETE: ${ungraded.length} crate(s) exist on disk but appear in no registry entry.\n\n` +
        ungraded.map((entry) => `  - ${entry.name}   (${entry.manifestPath})`).join("\n") +
        "\n\n" +
        "WHY THIS IS RED: an unregistered crate is never built by the harness, never run, and never " +
        "graded by TypeScript. It would be free to grade itself — which is the one thing this fleet's " +
        "conformance layer exists to prevent. Skipping it would read as a pass, so it fails instead.\n\n" +
        "HOW TO FIX (edit tests/helpers/rustSatelliteRegistry.mts):\n" +
        "  * If the crate is a new satellite, add an entry modelled on the existing ones:\n" +
        "        {\n" +
        '          id: "my-satellite",\n' +
        '          summary: "what it is, in one line",\n' +
        '          workspaceDir: "desktop/native/rust/my-satellite",\n' +
        '          crates: ["my-crate", "my-test-fixture-crate"],\n' +
        '          binaries: ["my-crate"],\n' +
        '          contractModulePath: "lib/ai/myContract.ts",   // MUST be under lib/\n' +
        "          contractModule: myContract,                   // import * as myContract\n" +
        '          graders: { identity: "readMyIdentity" },      // exported reader NAMES\n' +
        "          negativeControls: [ /* >= 1 per graded kind, corrupting the REAL sample */ ],\n" +
        "          buildTimeoutMs: 10 * 60_000,\n" +
        "        }\n" +
        "  * If the crate is a library or a test fixture that produces no gradeable binary, it still " +
        "must be NAMED: add it to the owning satellite's `crates` list and leave it out of `binaries`.\n\n" +
        "There is no exemption list on purpose. Naming a crate costs one line; not naming it costs the " +
        "guarantee that every Rust binary in this repo is graded by something other than itself.",
    )
  }

  const stale = [...claimedBy.entries()].filter(([crate]) => !discoveredNames.has(crate))
  if (stale.length > 0) {
    fail(
      `Rust satellite registry is STALE: ${stale.length} registered crate(s) no longer exist on disk.\n\n` +
        stale.map(([crate, id]) => `  - ${crate}   (claimed by satellite "${id}")`).join("\n") +
        "\n\nA registry that names crates which are gone cannot be trusted to name the crates which are " +
        "present. Remove the dead names from tests/helpers/rustSatelliteRegistry.mts, or restore the crate.\n" +
        `Fleet roots scanned: ${RUST_SATELLITE_DISCOVERY_ROOTS.join(", ")}`,
    )
  }

  assertSatelliteBinariesAreFullyDeclared(discovered)
}

/**
 * THE BINARY-DECLARATION PIN. `binaries` is the set of executables the harness
 * promises to build and then find; an entry that under-declares it gets the
 * build-or-fail guarantee over an empty set, which is the guarantee applied to
 * nothing.
 *
 * This existed as a hole for a measurable reason: `producesBinary` answered
 * "does this crate compile to an executable" and kept `ledgerOnly` honest, but
 * nothing compared that answer to what the entry actually WROTE DOWN. Five
 * entries carried `binaries: []` over seven real executables, and the suite for
 * one of them reported `pass 0 / fail 0`, exit 0, because the binary it needed
 * was never built by anything.
 *
 * Both directions fail:
 *   - UNDER-declared: an executable exists on disk that no entry promises. Its
 *     absence can then never be a failure.
 *   - OVER-declared: a promised executable no crate produces. The harness would
 *     wait for a file the build cannot emit, and the failure would name the
 *     wrong cause.
 *   - UNSATISFIABLE: a promised executable that Cargo only builds behind a
 *     feature no `cargoBuildArgs` enables. That reads as a build-or-fail
 *     guarantee while being impossible to keep.
 */
export function assertSatelliteBinariesAreFullyDeclared(
  discovered: readonly DiscoveredRustPackage[],
  satellites: readonly RustSatellite[] = RUST_SATELLITES,
): void {
  const byCrate = new Map(discovered.map((entry) => [entry.name, entry]))

  for (const satellite of satellites) {
    // A pendingHarnessMigration entry is REQUIRED by `assertGradingAuthority` to
    // declare no binaries at all: while its grading lives in a dedicated suite,
    // binary knowledge belongs to that suite and duplicating it here would let a
    // consumer prepare a satellite this harness refuses to prepare. So `binaries`
    // is not a contract for those entries and there is nothing here to compare.
    // Their executables are not therefore unguarded: `scripts/rust-fleet-gate.mjs`
    // discovers them from the manifests, which is the one source neither layer
    // can under-declare.
    if (satellite.pendingHarnessMigration) continue

    const real = new Map<string, DiscoveredRustBinary>()
    for (const crate of satellite.crates) {
      for (const binary of byCrate.get(crate)?.binaries ?? []) real.set(binary.stem, binary)
    }
    const declared = new Set(satellite.binaries)

    const missing = [...real.keys()].filter((stem) => !declared.has(stem)).sort()
    const phantom = [...declared].filter((stem) => !real.has(stem)).sort()
    const enabledFeatures = new Set<string>()
    const buildArgs = satellite.cargoBuildArgs ?? []
    for (let index = 0; index < buildArgs.length; index += 1) {
      if (buildArgs[index] === "--features" || buildArgs[index] === "-F") {
        for (const feature of (buildArgs[index + 1] ?? "").split(/[,\s]+/u)) {
          if (feature) enabledFeatures.add(feature)
        }
      } else if (buildArgs[index]?.startsWith("--features=")) {
        for (const feature of buildArgs[index].slice("--features=".length).split(/[,\s]+/u)) {
          if (feature) enabledFeatures.add(feature)
        }
      }
      if (buildArgs[index] === "--all-features") enabledFeatures.add("*")
    }
    const unsatisfiable = [...declared]
      .map((stem) => real.get(stem))
      .filter((binary): binary is DiscoveredRustBinary => Boolean(binary))
      .filter(
        (binary) =>
          binary.requiredFeatures.length > 0 &&
          !enabledFeatures.has("*") &&
          !binary.requiredFeatures.every((feature) => enabledFeatures.has(feature)),
      )

    if (missing.length === 0 && phantom.length === 0 && unsatisfiable.length === 0) continue

    const lines = [`Rust satellite ${JSON.stringify(satellite.id)} declares its binaries wrongly.`, ""]
    if (missing.length > 0) {
      lines.push(
        `  UNDER-DECLARED (${missing.length}): these executables are built from its crates but are not in \`binaries\`:`,
        ...missing.map((stem) => {
          const features = real.get(stem)?.requiredFeatures ?? []
          return `    - ${stem}${features.length > 0 ? `   (needs features: ${features.join(", ")})` : ""}`
        }),
        "",
        "  An undeclared binary is one the harness never waits for, so its absence cannot fail anything.",
        "  That is how a conformance suite reaches `pass 0 / fail 0` and still exits 0.",
        "",
      )
    }
    if (phantom.length > 0) {
      lines.push(
        `  OVER-DECLARED (${phantom.length}): \`binaries\` promises executables no claimed crate produces:`,
        ...phantom.map((stem) => `    - ${stem}`),
        "",
      )
    }
    if (unsatisfiable.length > 0) {
      lines.push(
        `  UNSATISFIABLE (${unsatisfiable.length}): declared, but Cargo only builds them behind a feature this entry never enables:`,
        ...unsatisfiable.map((binary) => `    - ${binary.stem}   (needs: ${binary.requiredFeatures.join(", ")})`),
        "",
        `  Add them to cargoBuildArgs, e.g. cargoBuildArgs: ["--features", ${JSON.stringify(
          unsatisfiable[0].requiredFeatures.join(","),
        )}].`,
        "  A feature-gated binary is a good posture — it keeps a probe CLI out of a default product build.",
        "  It just has to be built deliberately rather than promised and never produced.",
        "",
      )
    }
    lines.push("Fix tests/helpers/rustSatelliteRegistry.mts so `binaries` equals what the manifests actually build.")
    fail(lines.join("\n"))
  }
}

// ---------------------------------------------------------------------------
// cargo resolution + build (no skip path exists)
// ---------------------------------------------------------------------------

let cachedCargoExecutable: string | null = null

/**
 * cargo is not on PATH non-interactively on the Windows dev machines this fleet
 * is built on, so it is resolved explicitly. Absent cargo is a LOUD FAILURE with
 * the fix, never a skip: "the toolchain was missing" reading as green is how an
 * ungraded satellite ships.
 */
export function resolveCargoExecutable(): string {
  if (cachedCargoExecutable) return cachedCargoExecutable
  const candidates = [
    process.env.CODEVALANCHE_RUST_CARGO,
    "cargo",
    path.join(os.homedir(), ".cargo", "bin", process.platform === "win32" ? "cargo.exe" : "cargo"),
  ].filter((candidate): candidate is string => typeof candidate === "string" && candidate.length > 0)

  const attempts: string[] = []
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ["--version"], { encoding: "utf8", windowsHide: true })
    if (probe.status === 0) {
      cachedCargoExecutable = candidate
      return candidate
    }
    attempts.push(`  - ${candidate}: ${probe.error?.message ?? `exit ${String(probe.status)}`}`)
  }
  return fail(
    "cargo could not be resolved, so no Rust satellite can be built — and an unbuilt satellite is " +
      "an UNGRADED satellite, which fails rather than skips.\n\nTried:\n" +
      attempts.join("\n") +
      "\n\nFix: install the Rust toolchain, or point CODEVALANCHE_RUST_CARGO at a cargo executable. " +
      "On the Windows dev machines cargo lives at %USERPROFILE%\\.cargo\\bin\\cargo.exe but is not on " +
      "the non-interactive PATH.",
  )
}

/**
 * The env a spawned build/satellite receives. An allowlist, never a spread of
 * `process.env`: prime-directive A4 — spawned processes do not inherit secrets.
 */
export function satelliteSpawnEnvironment(): NodeJS.ProcessEnv {
  const allowed = [
    "PATH",
    "Path",
    "PATHEXT",
    "SystemRoot",
    "SystemDrive",
    "windir",
    "ComSpec",
    "TEMP",
    "TMP",
    "TMPDIR",
    "HOME",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "USERNAME",
    "LOGNAME",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "CARGO_HOME",
    "RUSTUP_HOME",
    "CARGO_TARGET_DIR",
    // Explicit test custody survives nested Node conformance runners; ambient
    // CARGO_TARGET_DIR alone never selects a prepared satellite's artifacts.
    "CODEVALANCHE_TEST_CARGO_TARGET_DIR",
    "CARGO_NET_OFFLINE",
    "CARGO_BUILD_JOBS",
    "CARGO_INCREMENTAL",
    "CARGO_PROFILE_RELEASE_DEBUG",
    "RUST_TEST_THREADS",
    "RUSTFLAGS",
    "LOCALAPPDATA",
    "APPDATA",
    "PROGRAMDATA",
    "ProgramFiles",
    "ProgramFiles(x86)",
  ]
  // Keep the reduced child environment explicit while satisfying the repo-wide
  // runtime contract that every spawned process states its mode. An undeclared
  // NODE_ENV must never be interpreted as a development bypass.
  const environment: NodeJS.ProcessEnv = {
    NODE_ENV: process.env.NODE_ENV || "production",
  }
  for (const key of allowed) {
    const value = process.env[key]
    if (typeof value === "string") environment[key] = value
  }
  return environment
}

/**
 * `extraEnv` is merge-only ON TOP of the allowlist, never a replacement: a test
 * may plant a DELIBERATE variable (e.g. a sentinel that must NOT reach a
 * grandchild, proving env containment), but no caller can reintroduce a
 * `process.env` spread through this seam.
 */
function spawnEnvironment(extraEnv?: Readonly<Record<string, string | undefined>>): NodeJS.ProcessEnv {
  const environment = satelliteSpawnEnvironment()
  for (const [key, value] of Object.entries(extraEnv ?? {})) {
    if (typeof value === "string") environment[key] = value
  }
  return environment
}

/** Kills a process and everything it spawned. A leaked engine outlives the test run otherwise. */
export function killProcessTree(pid: number | undefined): void {
  if (!pid) return
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" })
    return
  }
  try {
    process.kill(-pid, "SIGKILL")
  } catch {
    try {
      process.kill(pid, "SIGKILL")
    } catch {
      // Already gone.
    }
  }
}

/** The binaries a prepared satellite offers, keyed by bin stem. */
export type SatelliteBinaries = Readonly<Record<string, string>>

const preparedSatellites = new Map<string, SatelliteBinaries>()

/**
 * Per-checkout custody is the default even when a parent uses a shared Cargo
 * target. Tests may deliberately select an absolute private target; the same
 * value must govern the source build, binary lookup, and prepared-cache key.
 */
function satelliteTargetDirectory(satellite: RustSatellite): string {
  const optedIn = process.env.CODEVALANCHE_TEST_CARGO_TARGET_DIR
  if (optedIn === undefined) return path.join(REPO_ROOT, satellite.workspaceDir, "target")
  if (!path.isAbsolute(optedIn)) {
    fail(`CODEVALANCHE_TEST_CARGO_TARGET_DIR must be an absolute path, received ${JSON.stringify(optedIn)}.`)
  }
  return path.normalize(optedIn)
}

/**
 * Builds a satellite and returns its binaries.
 *
 * This is the ONLY way a consumer obtains a satellite executable, and it has no
 * failure mode that returns normally: cargo missing, build failed, build timed
 * out, or a declared binary absent afterwards all throw. There is deliberately
 * no `{ skip }` value for a caller to feed to `node:test` — a skipped
 * conformance suite is indistinguishable from a passing one in a summary line,
 * and this fleet has already been bitten by exactly that.
 */
export async function prepareRustSatellite(id: string): Promise<SatelliteBinaries> {
  const satellite = findRustSatellite(id)
  const targetDir = satelliteTargetDirectory(satellite)
  const cacheKey = JSON.stringify([id, targetDir])
  const cached = preparedSatellites.get(cacheKey)
  if (cached) return cached
  assertRustSatelliteRegistryIsComplete()
  if (satellite.pendingHarnessMigration) {
    fail(
      `Satellite ${satellite.id} is pendingHarnessMigration: its grading surface today is ` +
        `${satellite.pendingHarnessMigration.suitePath}, not this harness. Preparing it here would run ` +
        "its binaries without its graders — a satellite is either on the harness or visibly not on it. " +
        "Migrate the entry to a full graded one (contractModulePath under lib/, graders, negativeControls) " +
        "and move its suite onto prepareRustSatellite in the same slice.",
    )
  }
  const prepared = await prepareRustSatelliteInto(satellite, targetDir)
  preparedSatellites.set(cacheKey, prepared)
  return prepared
}

/**
 * `prepareRustSatellite` for an entry that is not (or not yet) in the registry.
 *
 * This exists so the harness's OWN self-tests can prove the failure paths —
 * "declared binary absent", "build failed" — against synthetic entries without
 * having to break the real fleet to do it. Product suites use
 * `prepareRustSatellite(id)`: going through the registry is what subjects a
 * satellite to the completeness pin.
 */
export async function prepareRustSatelliteEntry(satellite: RustSatellite): Promise<SatelliteBinaries> {
  return prepareRustSatelliteInto(satellite, satelliteTargetDirectory(satellite))
}

async function prepareRustSatelliteInto(satellite: RustSatellite, targetDir: string): Promise<SatelliteBinaries> {
  const workspaceDir = path.join(REPO_ROOT, satellite.workspaceDir)
  if (!existsSync(path.join(workspaceDir, "Cargo.toml"))) {
    fail(
      `Satellite ${satellite.id} declares workspaceDir ${satellite.workspaceDir}, which contains no Cargo.toml.\n` +
        `Looked in: ${workspaceDir}`,
    )
  }

  const cargo = resolveCargoExecutable()
  // Multi-package satellites (engine host and fake engine) share a workspace
  // with unrelated binaries. Only the fleet pass should build that whole tree.
  const scope = satellite.cargoBuildArgs ?? (satellite.crates.length > 1
    ? satellite.crates.flatMap(name => ["-p", name])
    : [])
  const jobs = satelliteSpawnEnvironment().CARGO_BUILD_JOBS === "1" ? ["-j", "1"] : []
  const buildArgs = ["build", "--release", ...jobs, ...scope]
  const build = await runProcessToCompletion(cargo, buildArgs, {
    cwd: workspaceDir,
    // Always build this checkout's source, including when tests explicitly
    // authorize a private artifact target. Never select a prebuilt executable.
    extraEnv: { CARGO_TARGET_DIR: targetDir },
    deadlineMs: satellite.buildTimeoutMs,
    label: `cargo ${buildArgs.join(" ")} (${satellite.id})`,
  })
  if (build.exitCode !== 0) {
    fail(
      `Satellite ${satellite.id} FAILED TO BUILD (cargo exit ${String(build.exitCode)}). This is a failure, not a skip: ` +
        "a satellite that cannot be built cannot be graded, and an ungraded satellite reading as green is " +
        "the outcome this harness exists to prevent.\n\n" +
        `Reproduce with:  cargo ${buildArgs.join(" ")}   (in ${satellite.workspaceDir})\n\n` +
        `Captured build log:\n${tailOf(build.log)}`,
    )
  }

  const releaseDir = path.join(targetDir, "release")
  const binaries: Record<string, string> = {}
  const missing: string[] = []
  for (const bin of satellite.binaries) {
    const exe = path.join(releaseDir, process.platform === "win32" ? `${bin}.exe` : bin)
    if (existsSync(exe)) binaries[bin] = exe
    else missing.push(exe)
  }
  if (missing.length > 0) {
    fail(
      `Satellite ${satellite.id} built successfully but ${missing.length} declared binary/binaries are ABSENT:\n` +
        missing.map((exe) => `  - ${exe}`).join("\n") +
        "\n\nEither the registry names a binary this workspace does not produce, or the build silently " +
        "skipped it. Both are failures: the harness will not report a satellite as conformant on the " +
        "strength of a binary it never ran.\n\n" +
        "IF THE BINARY IS FEATURE-GATED ON PURPOSE — a crate that ships no wireable CLI in a default " +
        "build is a GOOD posture and must not be punished for it — declare the features it needs in the " +
        'entry\'s cargoBuildArgs, e.g. cargoBuildArgs: ["--features", "probe-cli", "-p", "my-crate"]. ' +
        "Declaring no binary at all is also fine; declaring one that never gets built is not.\n\n" +
        `Registry entry: tests/helpers/rustSatelliteRegistry.mts -> id ${JSON.stringify(satellite.id)}, ` +
        `binaries ${JSON.stringify(satellite.binaries)}, cargoBuildArgs ${JSON.stringify(satellite.cargoBuildArgs ?? [])}\n` +
        `Build log:\n${tailOf(build.log)}`,
    )
  }

  return Object.freeze(binaries)
}

// ---------------------------------------------------------------------------
// Bounded process execution (a hang is a failure, never a stall)
// ---------------------------------------------------------------------------

interface RunOptions {
  readonly cwd?: string
  readonly deadlineMs: number
  readonly label: string
  /** Deliberate additions on top of the allowlist env. See `spawnEnvironment`. */
  readonly extraEnv?: Readonly<Record<string, string | undefined>>
}

/** Runs a process to completion under a deadline. On the deadline the tree is killed and this THROWS. */
export async function runProcessToCompletion(
  exe: string,
  args: readonly string[],
  options: RunOptions,
): Promise<CapturedSatelliteRun> {
  const startedAt = Date.now()
  const child = spawn(exe, [...args], {
    cwd: options.cwd,
    env: spawnEnvironment(options.extraEnv),
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  })
  let stdout = ""
  let stderr = ""
  let log = ""
  child.stdout?.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8")
    stdout += text
    log += text
  })
  child.stderr?.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8")
    stderr += text
    log += text
  })

  const exitCode = await new Promise<number | null>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      killProcessTree(child.pid)
      reject(
        new RustSatelliteHarnessError(
          `${options.label}: TIMED OUT after ${options.deadlineMs}ms and was killed. A hang is a FAILURE, ` +
            "not an inconclusive result — the process tree was terminated so the runner could report this " +
            `instead of stalling.\n\nCommand: ${exe} ${args.join(" ")}\n\nCaptured log up to the deadline:\n${tailOf(log) || "(the process wrote nothing)"}`,
        ),
      )
    }, options.deadlineMs)
    child.on("error", (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(
        new RustSatelliteHarnessError(
          `${options.label}: could not be spawned: ${error.message}\nCommand: ${exe} ${args.join(" ")}`,
        ),
      )
    })
    child.on("close", (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(code)
    })
  })

  return { exe, args, exitCode, stdout, stderr, log, durationMs: Date.now() - startedAt }
}

/**
 * Starts a long-lived satellite process. Every subsequent wait on the returned
 * handle is deadline-bounded, so no consumer can accidentally wait forever.
 */
export function startSatelliteProcess(
  exe: string,
  args: readonly string[],
  options: { readonly cwd?: string; readonly stdin?: "ignore" | "pipe"; readonly extraEnv?: Readonly<Record<string, string | undefined>> } = {},
): SatelliteProcess {
  const child = spawn(exe, [...args], {
    cwd: options.cwd,
    env: spawnEnvironment(options.extraEnv),
    stdio: [options.stdin ?? "ignore", "pipe", "pipe"],
    windowsHide: true,
  })

  let log = ""
  let stdoutAll = ""
  let stdoutBuffer = ""
  const pendingLines: string[] = []
  const waiters: Array<(line: string) => void> = []
  let exited = false
  let exitCode: number | null = null
  let spawnError: Error | null = null

  const pushLine = (line: string): void => {
    const waiter = waiters.shift()
    if (waiter) waiter(line)
    else pendingLines.push(line)
  }

  // Decode across chunk boundaries, including split UTF-8 CLI status lines.
  child.stdout?.setEncoding("utf8").on("data", (text: string) => {
    log += text
    stdoutAll += text
    stdoutBuffer += text
    for (;;) {
      const newline = stdoutBuffer.indexOf("\n")
      if (newline < 0) break
      const line = stdoutBuffer.slice(0, newline).trim()
      stdoutBuffer = stdoutBuffer.slice(newline + 1)
      if (line) pushLine(line)
    }
  })
  child.stderr?.on("data", (chunk: Buffer) => {
    log += chunk.toString("utf8")
  })
  child.on("error", (error) => {
    spawnError = error
    exited = true
  })
  child.on("exit", (code) => {
    exited = true
    exitCode = code
  })

  const describe = (): string => `${exe} ${args.join(" ")}`

  const handle: SatelliteProcess = {
    child,
    exe,
    args,
    log: () => log,
    stdoutText: () => stdoutAll,
    write: (text: string) => {
      if (!child.stdin) {
        fail(`${describe()}: stdin was not piped; start the process with { stdin: "pipe" } to write to it.`)
      }
      child.stdin.write(text)
    },
    closeStdin: () => child.stdin?.end(),
    stop: () => killProcessTree(child.pid),
    nextStdoutLine: (label: string, deadlineMs: number = DEFAULT_LINE_DEADLINE_MS) =>
      new Promise<string>((resolve, reject) => {
        const buffered = pendingLines.shift()
        if (buffered !== undefined) {
          resolve(buffered)
          return
        }
        let settled = false
        const finish = (): void => {
          settled = true
          clearTimeout(timer)
          clearInterval(poller)
        }
        const timer = setTimeout(() => {
          if (settled) return
          finish()
          killProcessTree(child.pid)
          reject(
            new RustSatelliteHarnessError(
              `${label}: no stdout line within ${deadlineMs}ms; the process tree was KILLED and this is reported ` +
                "as a failure rather than left to stall the runner.\n\n" +
                `Command: ${describe()}\n\nCaptured log up to the deadline:\n${tailOf(log) || "(the process wrote nothing)"}`,
            ),
          )
        }, deadlineMs)
        // Early exit must fail immediately rather than wait out the deadline.
        const poller = setInterval(() => {
          if (settled || !exited) return
          const buffered2 = pendingLines.shift()
          if (buffered2 !== undefined) {
            finish()
            resolve(buffered2)
            return
          }
          finish()
          const index = waiters.indexOf(deliver)
          if (index >= 0) waiters.splice(index, 1)
          reject(
            new RustSatelliteHarnessError(
              `${label}: the process exited before emitting a stdout line` +
                (spawnError ? ` (spawn error: ${spawnError.message})` : ` (exit code ${String(exitCode)})`) +
                `.\n\nCommand: ${describe()}\n\nCaptured log:\n${tailOf(log) || "(the process wrote nothing)"}`,
            ),
          )
        }, 25)
        const deliver = (line: string): void => {
          if (settled) return
          finish()
          resolve(line)
        }
        waiters.push(deliver)
      }),
    observeStdoutTextLine: async (label: string, deadlineMs?: number): Promise<SatelliteObservation> => {
      const line = await handle.nextStdoutLine(label, deadlineMs)
      return mintObservation(`${label} (stdout line)`, { line }, log)
    },
    observeStdoutJsonLine: async (label: string, deadlineMs?: number): Promise<SatelliteObservation> => {
      const line = await handle.nextStdoutLine(label, deadlineMs)
      let value: unknown
      try {
        value = JSON.parse(line)
      } catch (error) {
        fail(
          `${label}: the satellite's stdout line is not JSON, so nothing could be graded.\n` +
            `Line: ${JSON.stringify(line)}\nParse error: ${(error as Error).message}\n\n` +
            `Command: ${describe()}\n\nCaptured log:\n${tailOf(log)}`,
        )
      }
      return mintObservation(`${label} (stdout line)`, value, log)
    },
    waitForExit: (label: string, deadlineMs: number = DEFAULT_EXIT_DEADLINE_MS) =>
      new Promise<number | null>((resolve, reject) => {
        if (exited) {
          resolve(exitCode)
          return
        }
        const timer = setTimeout(() => {
          killProcessTree(child.pid)
          reject(
            new RustSatelliteHarnessError(
              `${label}: process did not exit within ${deadlineMs}ms; the tree was killed and this is a failure.\n\n` +
                `Command: ${describe()}\n\nCaptured log:\n${tailOf(log)}`,
            ),
          )
        }, deadlineMs)
        child.once("exit", (code) => {
          clearTimeout(timer)
          resolve(code)
        })
      }),
  }
  return handle
}

// ---------------------------------------------------------------------------
// "A suite that executed nothing is not a suite that passed"
// ---------------------------------------------------------------------------

/** The counts a `node --test` run reports, however it was reported. */
export interface NodeTestRunSummary {
  readonly tests: number
  readonly pass: number
  readonly fail: number
  readonly skipped: number
}

/**
 * Reads the counts out of a `node --test` run's output. Tolerates both the TAP
 * (`# pass 3`) and spec (`ℹ pass 3`) reporters, and strips ANSI first so a
 * coloured run does not parse as zero.
 */
export function readNodeTestRunSummary(output: string): NodeTestRunSummary | null {
  // eslint-disable-next-line no-control-regex -- stripping real ANSI CSI sequences
  const plain = output.replace(/\[[0-9;]*[A-Za-z]/gu, "")
  const readCount = (field: string): number | null => {
    const match = new RegExp(`^[#\\u2139\\s]*${field}\\s+(\\d+)\\s*$`, "mu").exec(plain)
    return match ? Number(match[1]) : null
  }
  const tests = readCount("tests")
  const pass = readCount("pass")
  const fail = readCount("fail")
  const skipped = readCount("skipped")
  if (tests === null || pass === null || fail === null || skipped === null) return null
  return { tests, pass, fail, skipped }
}

/**
 * The general guard the fleet was missing. A run that executed NOTHING —
 * `pass 0 / fail 0` — is not a run that passed, whatever the reason, and a run
 * with skips is a run whose green is partly imaginary.
 *
 * This is worth having independently of the build check because it catches the
 * whole class rather than one cause. Both shapes were MEASURED on this repo:
 * on origin/main the engine-host conformance reported `tests 24 / pass 1 /
 * fail 0 / skipped 23` with EXIT 0 and no binaries built, and on this very
 * branch, pre-migration, the beachhead reported `tests 10 / pass 0 / fail 0 /
 * skipped 10` with EXIT 0. Both are green to every CI summary that reads only
 * the exit code.
 */
export function assertTestRunExecutedSomething(output: string, label: string): NodeTestRunSummary {
  const summary = readNodeTestRunSummary(output)
  if (!summary) {
    fail(
      `${label}: could not read a test summary from the run's output, so there is no evidence it executed ` +
        `anything. Treating an unreadable summary as a pass is the failure mode this guard exists for.\n\n` +
        `Output:\n${tailOf(output)}`,
    )
  }
  if (summary.pass === 0 && summary.fail === 0) {
    fail(
      `${label} EXECUTED NOTHING: pass 0, fail 0 (tests ${summary.tests}, skipped ${summary.skipped}). ` +
        "A suite that ran no assertions is not a suite that passed — it is a suite whose exit code is " +
        "the only thing that was ever green.\n\n" +
        `Output:\n${tailOf(output)}`,
    )
  }
  if (summary.skipped > 0) {
    fail(
      `${label} SKIPPED ${summary.skipped} of ${summary.tests} tests. Skipped is not passed: a skip is ` +
        "indistinguishable from a pass in every summary line this project actually reads.\n\n" +
        `Output:\n${tailOf(output)}`,
    )
  }
  return summary
}

// ---------------------------------------------------------------------------
// Observations (the only gradeable values)
// ---------------------------------------------------------------------------

function mintObservation(source: string, value: unknown, log: string): SatelliteObservation {
  return { [OBSERVED]: true, source, value, log }
}

export interface CapturedSatelliteJsonFrame {
  readonly frame: string
  readonly observation: SatelliteObservation
}

export interface SatelliteNamedPipeConnection {
  write(data: string | Uint8Array): boolean
  end(): void
  destroy(error?: Error): void
  observeJsonFrame(prefix: string, label: string, deadlineMs?: number): Promise<CapturedSatelliteJsonFrame>
}

/**
 * Connects to a real Windows named pipe and mints observations only from complete
 * bounded JSON frames read from that kernel transport. The caller may write the
 * satellite's control protocol, but it cannot supply the value that gets branded.
 */
export async function connectSatelliteNamedPipe(
  pipeName: string,
  options: {
    readonly deadlineMs?: number
    readonly label?: string
    readonly logSource?: () => string
  } = {},
): Promise<SatelliteNamedPipeConnection> {
  const deadlineMs = options.deadlineMs ?? DEFAULT_LINE_DEADLINE_MS
  const label = options.label ?? "Rust satellite named pipe"
  if (process.platform !== "win32" || !pipeName.startsWith("\\\\.\\pipe\\")) {
    fail(`${label}: expected a Windows named-pipe path, got ${JSON.stringify(pipeName)}.`)
  }

  const socket = await new Promise<Socket>((resolve, reject) => {
    const candidate = connect(pipeName)
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      candidate.destroy()
      reject(new RustSatelliteHarnessError(`${label}: named-pipe connect timed out after ${deadlineMs}ms.`))
    }, deadlineMs)
    candidate.once("connect", () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(candidate)
    })
    candidate.once("error", (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new RustSatelliteHarnessError(`${label}: named-pipe connect failed: ${error.message}`))
    })
  })

  const maximumFrameBytes = 32 * 1024
  const maximumPendingFrames = 32
  let buffer = ""
  let transportFailure: RustSatelliteHarnessError | null = null
  let transportSettled = false
  const pendingFrames: string[] = []
  const waiters: Array<{
    readonly prefix: string
    readonly label: string
    readonly resolve: (value: CapturedSatelliteJsonFrame) => void
    readonly reject: (error: RustSatelliteHarnessError) => void
    readonly timer: NodeJS.Timeout
  }> = []

  const parseFrame = (frame: string, prefix: string, frameLabel: string): CapturedSatelliteJsonFrame => {
    if (frame.includes("\r") || !frame.endsWith("\n") || !frame.startsWith(prefix)) {
      fail(`${frameLabel}: named-pipe frame did not match its exact prefix/newline contract.`)
    }
    if (Buffer.byteLength(frame, "utf8") > maximumFrameBytes) {
      fail(`${frameLabel}: named-pipe frame exceeded ${maximumFrameBytes} bytes.`)
    }
    let value: unknown
    try {
      value = JSON.parse(frame.slice(prefix.length, -1))
    } catch (error) {
      fail(`${frameLabel}: named-pipe frame was not JSON: ${(error as Error).message}.`)
    }
    return {
      frame,
      observation: mintObservation(
        `${frameLabel} from ${pipeName}`,
        value,
        `${options.logSource?.() ?? ""}\n${frame}`,
      ),
    }
  }

  const rejectOutstanding = (error: RustSatelliteHarnessError): void => {
    transportFailure = error
    for (const waiter of waiters.splice(0)) {
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
  }

  const drainWaiters = (): void => {
    for (let waiterIndex = 0; waiterIndex < waiters.length;) {
      const waiter = waiters[waiterIndex] as (typeof waiters)[number]
      const frameIndex = pendingFrames.findIndex((frame) => frame.startsWith(waiter.prefix))
      if (frameIndex < 0) {
        waiterIndex += 1
        continue
      }
      const [frame] = pendingFrames.splice(frameIndex, 1)
      waiters.splice(waiterIndex, 1)
      clearTimeout(waiter.timer)
      try {
        waiter.resolve(parseFrame(frame as string, waiter.prefix, waiter.label))
      } catch (error) {
        waiter.reject(error instanceof RustSatelliteHarnessError
          ? error
          : new RustSatelliteHarnessError(`${waiter.label}: ${(error as Error).message}`))
      }
    }
  }

  socket.setEncoding("utf8")
  socket.on("data", (chunk: string) => {
    buffer += chunk
    for (;;) {
      const newline = buffer.indexOf("\n")
      if (newline < 0) break
      const frame = buffer.slice(0, newline + 1)
      buffer = buffer.slice(newline + 1)
      if (Buffer.byteLength(frame, "utf8") > maximumFrameBytes) {
        rejectOutstanding(new RustSatelliteHarnessError(
          `${label}: named-pipe frame exceeded ${maximumFrameBytes} bytes.`,
        ))
        socket.destroy()
        return
      }
      pendingFrames.push(frame)
      if (pendingFrames.length > maximumPendingFrames) {
        rejectOutstanding(new RustSatelliteHarnessError(
          `${label}: more than ${maximumPendingFrames} unconsumed named-pipe frames arrived.`,
        ))
        socket.destroy()
        return
      }
      drainWaiters()
    }
    if (Buffer.byteLength(buffer, "utf8") > maximumFrameBytes) {
      rejectOutstanding(new RustSatelliteHarnessError(
        `${label}: unterminated named-pipe frame exceeded ${maximumFrameBytes} bytes.`,
      ))
      socket.destroy()
    }
  })
  socket.on("error", (error) => rejectOutstanding(
    new RustSatelliteHarnessError(`${label}: named-pipe transport failed: ${error.message}`),
  ))
  const settleTransport = (): void => {
    transportSettled = true
    drainWaiters()
    if (waiters.length > 0) {
      rejectOutstanding(new RustSatelliteHarnessError(
        `${label}: named pipe closed before the requested frame arrived.\n${tailOf(options.logSource?.() ?? "")}`,
      ))
    }
  }
  socket.once("end", settleTransport)
  socket.once("close", settleTransport)

  return {
    write: (data) => socket.write(data),
    end: () => socket.end(),
    destroy: (error) => socket.destroy(error),
    observeJsonFrame: (prefix, frameLabel, frameDeadlineMs = DEFAULT_LINE_DEADLINE_MS) => {
      if (prefix.length === 0 || prefix.includes("\n") || prefix.includes("\r")) {
        return Promise.reject(new RustSatelliteHarnessError(`${frameLabel}: invalid named-pipe frame prefix.`))
      }
      const existingIndex = pendingFrames.findIndex((frame) => frame.startsWith(prefix))
      if (existingIndex >= 0) {
        const [frame] = pendingFrames.splice(existingIndex, 1)
        try {
          return Promise.resolve(parseFrame(frame as string, prefix, frameLabel))
        } catch (error) {
          return Promise.reject(error)
        }
      }
      if (transportFailure) return Promise.reject(transportFailure)
      if (transportSettled) {
        return Promise.reject(new RustSatelliteHarnessError(
          `${frameLabel}: named pipe closed before the requested frame arrived.`,
        ))
      }
      return new Promise<CapturedSatelliteJsonFrame>((resolve, reject) => {
        const waiter = {
          prefix,
          label: frameLabel,
          resolve,
          reject,
          timer: setTimeout(() => {
            const index = waiters.indexOf(waiter)
            if (index >= 0) waiters.splice(index, 1)
            reject(new RustSatelliteHarnessError(
              `${frameLabel}: no named-pipe frame within ${frameDeadlineMs}ms.\n` +
                `Satellite log:\n${tailOf(options.logSource?.() ?? "(none)")}`,
            ))
          }, frameDeadlineMs),
        }
        waiters.push(waiter)
        drainWaiters()
      })
    },
  }
}

/**
 * An HTTP request to a running satellite, under a deadline. A satellite that
 * accepts a connection and then never answers is the sneakiest hang of all —
 * `AbortSignal.timeout` turns it into a failure with the process's log.
 */
export async function satelliteFetch(
  url: string,
  init: RequestInit = {},
  options: { readonly deadlineMs?: number; readonly logSource?: () => string; readonly label?: string } = {},
): Promise<Response> {
  const deadlineMs = options.deadlineMs ?? DEFAULT_HTTP_DEADLINE_MS
  const label = options.label ?? `${init.method ?? "GET"} ${url}`
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(deadlineMs) })
  } catch (error) {
    const cause = error as Error
    if (cause.name === "TimeoutError" || cause.name === "AbortError") {
      fail(
        `${label}: no response within ${deadlineMs}ms. A satellite that accepts the connection and never ` +
          "answers is a hang; it is reported as a FAILURE with the process log, not left to stall.\n\n" +
          `Satellite log:\n${tailOf(options.logSource?.() ?? "(no process log was attached to this request)")}`,
      )
    }
    throw error
  }
}

/** Turns an already-fetched response body into a gradeable observation. */
export async function observeResponseJson(
  response: Response,
  source: string,
  logSource?: () => string,
): Promise<SatelliteObservation> {
  const raw = await response.text()
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch (error) {
    fail(
      `${source}: the satellite's response body is not JSON, so nothing could be graded.\n` +
        `Status: ${response.status}\nBody: ${JSON.stringify(raw.slice(0, 2000))}\n` +
        `Parse error: ${(error as Error).message}\n\n` +
        `Satellite log:\n${tailOf(logSource?.() ?? "(none)")}`,
    )
  }
  return mintObservation(source, value, logSource?.() ?? "")
}

/**
 * Observes a non-JSON body (an SSE stream, say) as a whole. The returned
 * observation carries the raw text, so individual frames a caller parses out of
 * it can be turned into gradeable observations with `deriveJsonFrame` — the
 * provenance chain back to the real process is preserved rather than broken by
 * a `JSON.parse` in the test.
 */
export async function observeResponseText(
  response: Response,
  source: string,
  logSource?: () => string,
): Promise<{ readonly text: string; readonly observation: SatelliteObservation }> {
  const text = await response.text()
  return { text, observation: mintObservation(source, text, logSource?.() ?? "") }
}

/** Fetches JSON from a running satellite under a deadline and mints an observation. */
export async function observeJsonOverHttp(
  url: string,
  init: RequestInit = {},
  options: { readonly deadlineMs?: number; readonly logSource?: () => string; readonly label?: string } = {},
): Promise<SatelliteObservation> {
  const label = options.label ?? `${init.method ?? "GET"} ${url}`
  const response = await satelliteFetch(url, init, options)
  return await observeResponseJson(response, label, options.logSource)
}

/**
 * Derives a gradeable observation from ONE FRAME of an already-observed body,
 * e.g. the terminal frame of an SSE stream.
 *
 * It deliberately takes the frame's TEXT rather than a parsed value, and checks
 * that the text really occurs inside the parent body before parsing it. An
 * earlier design accepted any value the caller had parsed, which quietly
 * reopened the hole the observation brand exists to close: a test could have
 * handed over a literal and called it derived. Here the caller can only point at
 * a slice of what the process actually sent.
 */
export function deriveJsonFrame(
  parent: SatelliteObservation,
  source: string,
  frameText: string,
): SatelliteObservation {
  assertIsObservation(parent, "deriveJsonFrame")
  const body = parent.value
  if (typeof body !== "string") {
    fail(
      `deriveJsonFrame expects an observed TEXT body to slice a frame out of, but ${parent.source} ` +
        `observed a ${typeof body}. Use observeResponseText for streamed bodies.`,
    )
  }
  if (!body.includes(frameText)) {
    fail(
      `deriveJsonFrame was given a frame that does not occur in ${parent.source}. Only a slice of what the ` +
        "satellite actually sent may be graded; anything else is a fabricated value wearing a real " +
        `observation's provenance.\n\nFrame: ${JSON.stringify(frameText.slice(0, 500))}`,
    )
  }
  let value: unknown
  try {
    value = JSON.parse(frameText)
  } catch (error) {
    fail(`${parent.source} -> ${source}: frame is not JSON: ${(error as Error).message}\nFrame: ${JSON.stringify(frameText.slice(0, 500))}`)
  }
  return mintObservation(`${parent.source} -> ${source}`, value, parent.log)
}

function assertIsObservation(candidate: unknown, caller: string): asserts candidate is SatelliteObservation {
  if (!candidate || typeof candidate !== "object" || (candidate as Record<symbol, unknown>)[OBSERVED] !== true) {
    fail(
      `${caller} was handed a value that did not come from a real satellite run.\n` +
        "Only observeStdoutJsonLine / observeResponseJson / observeJsonOverHttp / deriveJsonFrame can mint " +
        "an observation, and the brand they attach is module-private. This is deliberate: grading a " +
        "hand-written literal would certify the test author's imagination, not the satellite's behaviour.",
    )
  }
}

/** The real emitted record behind an observation, for building negative controls and reading fields. */
export function observedRecord(observation: SatelliteObservation): Record<string, unknown> {
  assertIsObservation(observation, "observedRecord")
  const value = observation.value
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail(`${observation.source}: expected a JSON object, got ${JSON.stringify(value)}`)
  }
  return value as Record<string, unknown>
}

// ---------------------------------------------------------------------------
// Grading
// ---------------------------------------------------------------------------

/**
 * Grades something a real satellite emitted, with the TypeScript contract reader
 * the registry nominates — and, in the SAME call, re-proves that the reader can
 * still say NO by running every negative control declared for this kind against
 * the real sample.
 *
 * That coupling is the point. A grader cannot be used without simultaneously
 * demonstrating it discriminates, so an always-passing reader fails on its first
 * use rather than silently certifying the fleet.
 */
export function gradeObservation<T>(
  satelliteId: string,
  kind: string,
  observation: SatelliteObservation,
  description: string,
): T {
  return gradeObservationWithEntry<T>(findRustSatellite(satelliteId), kind, observation, description)
}

/** `gradeObservation` for a synthetic entry. See `prepareRustSatelliteEntry` for why this seam exists. */
export function gradeObservationWithEntry<T>(
  satellite: RustSatellite,
  kind: string,
  observation: SatelliteObservation,
  description: string,
): T {
  const satelliteId = satellite.id
  assertIsObservation(observation, "gradeObservation")
  assertGradingAuthority(satellite)
  if (satellite.pendingHarnessMigration || satellite.ledgerOnly) {
    fail(
      `Satellite ${satelliteId} declares no graders (${satellite.ledgerOnly ? "ledgerOnly" : "pendingHarnessMigration"}), ` +
        "so nothing can be graded through the harness for it. Migrate the entry to a full graded one first.",
    )
  }

  const graders = satellite.graders ?? {}
  const exportName = graders[kind]
  if (!exportName) {
    fail(
      `Satellite ${satelliteId} declares no grader for kind ${JSON.stringify(kind)}. ` +
        `Known kinds: ${Object.keys(graders).join(", ") || "(none)"}.`,
    )
  }
  const grader = (satellite.contractModule ?? {})[exportName] as (value: unknown) => unknown
  const graderInput = (value: unknown): unknown =>
    satellite.graderInput?.[kind] === "jsonLine" ? JSON.stringify(value) : value

  // Negative controls FIRST: if the grader cannot reject a deliberately broken
  // variant of this very sample, its verdict on the real one is worthless.
  const controls = (satellite.negativeControls ?? []).filter((control) => control.kind === kind)
  if (controls.length === 0) {
    fail(`Satellite ${satelliteId} grades ${JSON.stringify(kind)} with no negative control declared.`)
  }
  const real = observedRecord(observation)
  for (const control of controls) {
    const broken = control.corrupt({ ...real })
    let verdict: unknown
    try {
      verdict = grader(graderInput(broken))
    } catch {
      // A grader that THROWS on the broken variant has still said NO.
      continue
    }
    if (verdict !== null && verdict !== undefined) {
      fail(
        `NEGATIVE CONTROL FAILED for satellite ${satelliteId}, kind ${JSON.stringify(kind)}: ` +
          `${exportName} ACCEPTED "${control.name}".\n\n` +
          "The grader cannot say NO, so its verdict on the real output proves nothing — an " +
          "always-passing reader is exactly the decorative gate this harness exists to catch.\n\n" +
          `Broken variant it accepted: ${JSON.stringify(broken)}\n` +
          `Real sample it was derived from: ${JSON.stringify(real)}\n` +
          `Grader: ${satellite.contractModulePath} -> ${exportName}`,
      )
    }
  }

  let graded: unknown
  try {
    graded = grader(graderInput(observation.value))
  } catch (error) {
    fail(
      `${description}: ${satellite.contractModulePath} -> ${exportName} REFUSED what ${satelliteId} emitted.\n` +
        `Reason: ${(error as Error).message}\n` +
        `Source: ${observation.source}\n` +
        `Emitted: ${JSON.stringify(observation.value)}\n\n` +
        `Satellite log:\n${tailOf(observation.log)}`,
    )
  }
  if (graded === null || graded === undefined) {
    fail(
      `${description}: ${satellite.contractModulePath} -> ${exportName} REJECTED what ${satelliteId} actually emitted.\n` +
        `Source: ${observation.source}\n` +
        `Emitted: ${JSON.stringify(observation.value)}\n\n` +
        "The satellite is not conformant (the same reader rejects every declared negative control derived " +
        "from real samples, so the reader is discriminating, not broken).\n\n" +
        `Satellite log:\n${tailOf(observation.log)}`,
    )
  }
  return graded as T
}

/**
 * Runs a satellite's negative controls for one kind explicitly, so a suite can
 * report them as their own visible test rather than only as a side effect of
 * grading. Returns the names of the controls that correctly said NO.
 */
export function runNegativeControls(
  satelliteId: string,
  kind: string,
  observation: SatelliteObservation,
): readonly string[] {
  assertIsObservation(observation, "runNegativeControls")
  const satellite = findRustSatellite(satelliteId)
  const graders = satellite.graders ?? {}
  const exportName = graders[kind]
  if (!exportName) fail(`Satellite ${satelliteId} declares no grader for kind ${JSON.stringify(kind)}.`)
  const grader = (satellite.contractModule ?? {})[exportName] as (value: unknown) => unknown
  const graderInput = (value: unknown): unknown =>
    satellite.graderInput?.[kind] === "jsonLine" ? JSON.stringify(value) : value
  const controls = (satellite.negativeControls ?? []).filter((control) => control.kind === kind)
  if (controls.length === 0) {
    fail(`Satellite ${satelliteId} declares no negative control for kind ${JSON.stringify(kind)}.`)
  }
  const real = observedRecord(observation)
  const rejected: string[] = []
  for (const control of controls) {
    const broken = control.corrupt({ ...real })
    let verdict: unknown
    try {
      verdict = grader(graderInput(broken))
    } catch {
      rejected.push(control.name)
      continue
    }
    if (verdict !== null && verdict !== undefined) {
      fail(
        `NEGATIVE CONTROL FAILED for ${satelliteId}/${kind}: ${exportName} accepted "${control.name}".\n` +
          `Broken variant: ${JSON.stringify(broken)}\nDerived from real sample: ${JSON.stringify(real)}`,
      )
    }
    rejected.push(control.name)
  }
  return rejected
}
