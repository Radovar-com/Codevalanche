/**
 * THE RUST SATELLITE REGISTRY — the completeness ledger for Codevalanche's Rust fleet.
 *
 * Every Rust crate that exists under `RUST_SATELLITE_DISCOVERY_ROOTS` must appear
 * in exactly one entry below. That is enforced, not requested:
 * `assertRustSatelliteRegistryIsComplete()` in `./rustSatelliteHarness.mts` walks
 * the fleet roots on disk and FAILS when it finds a crate no entry claims.
 *
 * WHY THIS FILE EXISTS. A Rust satellite that grades itself proves nothing — the
 * claimant supplying its own evidence is the disease this codebase was built to
 * kill, and a new language is a fresh place for it to hide. So each graded entry
 * names a TypeScript contract module and the READER NAMES inside it that grade
 * what the satellite emits: under `lib/` while TypeScript reads that output in the
 * product, under `tests/helpers/satelliteContracts/` (the frozen reader) once the
 * product reads it in Rust. The harness resolves graders by name from
 * that module; an inline lambda in a test file is not accepted, because a lambda
 * can assert anything, including nothing.
 *
 * NEGATIVE CONTROLS ARE NOT OPTIONAL. Every graded kind must declare at least one
 * deliberately-broken variant that the reader MUST reject, derived from the real
 * emitted sample so only the defect is synthetic. The harness runs them on every
 * single grade, so an always-passing reader fails the first time it is used.
 *
 * THREE ENTRY STATES, checked rather than believed (see `assertGradingAuthority`):
 *   - GRADED: contractModulePath + graders + negativeControls. The
 *     end state for every satellite that produces a binary.
 *   - ledgerOnly: for entries ALL of whose crates produce no binary; the claim
 *     is verified against the manifests.
 *   - pendingHarnessMigration: TRANSITIONAL — the satellite is graded by a
 *     dedicated pre-harness suite, named by path; the suite must exist and
 *     mention the satellite. These entries keep the completeness pin airtight
 *     TODAY without pretending their suites already have the harness's
 *     build-or-fail and bounded-wait guarantees. Migrating each one onto the
 *     harness is that satellite's own lane slice; do not add NEW satellites in
 *     this state — new satellites arrive graded.
 *
 * IF YOU ARE HERE BECAUSE A TEST TOLD YOU TO BE: you added a Rust crate. Add it
 * to the entry for its satellite (`crates`), and if it produces a binary, add a
 * full graded entry. There is no exemption list.
 */

import { createRequire } from "node:module"

import * as nativeToolContracts from "./satelliteContracts/nativeTools.ts"
import * as engineHostContract from "./satelliteContracts/engineHost.ts"
import * as codevalancheDesktopAutomationDeliveryContract from "./satelliteContracts/automationDelivery.ts"
import * as codevalancheDesktopBridgeTlsContract from "./satelliteContracts/bridgeTls.ts"
import * as codevalancheAccountCredentialAuthorityContract from "./satelliteContracts/accountCredentialAuthority.ts"
import * as codevalancheDesktopCliUpdateContract from "../../lib/desktop/codevalancheDesktopCliUpdateContract.ts"
import * as codevalancheDesktopComputerUseProtocol from "../../lib/desktop/codevalancheDesktopComputerUseProtocol.ts"
import * as codevalancheDesktopFileContainmentContract from "./satelliteContracts/fileContainment.ts"
import * as engineControlContract from "./satelliteContracts/engineControl.ts"
import * as codevalancheDesktopRustDownloaderClient from "../../lib/desktop/codevalancheDesktopRustDownloaderClient.ts"
import * as codevalancheDesktopRustPtyClient from "./satelliteContracts/ptyHost.ts"
import * as codevalancheDesktopProcessSupervisorReceipt from "./satelliteContracts/processSupervisor.ts"
import * as codevalancheDesktopSafeResetContract from "./satelliteContracts/safeReset.ts"
import * as codevalancheDesktopWindowsPowerContract from "./satelliteContracts/windowsPower.ts"
import * as codevalancheNativeHostClient from "./satelliteContracts/nativeHost.ts"
import * as portableProfileContract from "../../lib/desktop/codevalanchePortableProfileContract.ts"

import type { RustSatellite } from "./rustSatelliteHarness.mts"

const require = createRequire(import.meta.url)
const codevalancheDesktopUpdaterVerificationGate = require(
  "../../lib/desktop/codevalancheDesktopUpdaterVerificationGate.cjs",
) as Readonly<Record<string, unknown>>

/**
 * Where the fleet lives. Every Cargo manifest found below these roots (minus
 * build output) is checked against the registry. Adding a root widens the pin;
 * removing one narrows it, so a removal is a deliberate, reviewable weakening.
 */
export const RUST_SATELLITE_DISCOVERY_ROOTS: readonly string[] = ["desktop/native/rust", "desktop/domains"]

export const RUST_SATELLITES: readonly RustSatellite[] = [
  {
    id: "store-restore",
    summary: "Lists pre-migration SQLite copies and restores a checked copy with the application closed.",
    workspaceDir: "desktop/native/rust",
    crates: ["codevalanche-store"],
    binaries: ["codevalanche-store-restore"],
    cargoBuildArgs: ["--offline", "-p", "codevalanche-store", "--bin", "codevalanche-store-restore"],
    contractModulePath: "tests/helpers/satelliteContracts/nativeTools.ts",
    contractModule: nativeToolContracts,
    graders: { receipt: "readStoreRestoreReceipt", list: "readStoreCopyList", error: "readStoreRestoreError" },
    negativeControls: [
      { kind: "receipt", name: "text for the success flag", corrupt: (real) => ({ ...real, ok: "true" }) },
      { kind: "receipt", name: "empty copy identity", corrupt: (real) => ({ ...real, copies: [""] }) },
      { kind: "receipt", name: "restore without a preserved database", corrupt: (real) => ({ ...real, report: { restored_from: "copy", replaced: [] } }) },
      { name: "invalid copy path", kind: "list", corrupt: (real) => ({ ...real, copies: [null] }) },
      { name: "refusal declared successful", kind: "error", corrupt: (real) => ({ ...real, ok: true }) },
    ],
    // The longest limit here also bounds the build of the whole workspace (rust-fleet-gate), which took 674 to 1195 s in CI and was once ended at 1200 s.
    buildTimeoutMs: 30 * 60_000,
  },
  {
    id: "desktop-domain-libraries",
    summary: "The six desktop domain libraries compiled through the native workspace.",
    workspaceDir: "desktop/native/rust",
    crates: [
      "codevalanche-automations-domain",
      "codevalanche-computer-use-domain",
      "codevalanche-desktop-domain-api",
      "codevalanche-local-host-domain",
      "codevalanche-settings-domain",
      "creator-native-updates",
    ],
    binaries: [],
    ledgerOnly: {
      reason: "These existing domain crates are libraries. Their consumers own the executable boundaries.",
    },
    buildTimeoutMs: 10 * 60_000,
  },
  {
    id: "desktop-host-domain",
    summary: "The existing desktop host domain and its terminal command.",
    workspaceDir: "desktop/native/rust",
    crates: ["codevalanche-desktop-host-domain"],
    binaries: ["codevalanche-terminal"],
    cargoBuildArgs: ["--offline", "-p", "codevalanche-desktop-host-domain"],
    contractModulePath: "tests/helpers/satelliteContracts/nativeTools.ts",
    contractModule: nativeToolContracts,
    graders: { status: "readTerminalStatus" },
    negativeControls: [
      { name: "status with trailing data", kind: "status", corrupt: (real) => ({ ...real, line: String(real.line) + " extra" }) },
    ],
    buildTimeoutMs: 10 * 60_000,
  },
  {
    id: "account-credential-authority",
    summary:
      "The native account credential authority: platform secure-storage compatibility, binding, migration, and atomic credential persistence.",
    workspaceDir: "desktop/native/rust",
    crates: ["codevalanche-account-credential-authority"],
    binaries: ["codevalanche-account-credential-authority"],
    cargoBuildArgs: ["--offline", "-p", "codevalanche-account-credential-authority"],
    contractModulePath: "tests/helpers/satelliteContracts/accountCredentialAuthority.ts",
    contractModule: codevalancheAccountCredentialAuthorityContract,
    graders: { refusal: "readCodevalancheAccountCredentialAuthorityRefusal" },
    negativeControls: [
      {
        name: "a refusal that claims success while retaining an error code",
        kind: "refusal",
        corrupt: (real) => ({ ...real, ok: true }),
      },
      {
        name: "a refusal carrying an undeclared credential field",
        kind: "refusal",
        corrupt: (real) => ({ ...real, credential: "must-never-project" }),
      },
    ],
    buildTimeoutMs: 10 * 60_000,
  },
  {
    id: "engine-host",
    summary:
      "The Rust EngineHost: a self-managed inference host that spawns, supervises and schedules backing engines over M slots.",
    workspaceDir: "desktop/native/rust",
    crates: ["codevalanche-engine-host", "codevalanche-loopback-http", "fake-engine"],
    binaries: ["codevalanche-engine-host", "fake-engine"],
    contractModulePath: "tests/helpers/satelliteContracts/engineHost.ts",
    contractModule: engineHostContract,
    graders: {
      identity: "readEngineHostIdentity",
      health: "readEngineHostHealthDocument",
      failure: "readEngineHostFailureEnvelope",
    },
    negativeControls: [
      {
        name: "identity whose baseUrl addresses a different port than the `port` it reports",
        kind: "identity",
        // Not one host but two: this is exactly how settings, status and
        // invocation end up talking to separate instances.
        corrupt: (real) => ({ ...real, baseUrl: `http://127.0.0.1:${Number(real.port) + 1}` }),
      },
      {
        name: "identity claiming a dialect this build does not know",
        kind: "identity",
        corrupt: (real) => ({ ...real, dialect: "definitely-not-a-dialect" }),
      },
      {
        name: "health document reporting a pid that is not a process id",
        kind: "health",
        corrupt: (real) => ({ ...real, pid: 0 }),
      },
      {
        name: "failure envelope that is retryable but names no delay (would spin the caller forever)",
        kind: "failure",
        corrupt: (real) => ({ ...real, retryable: true, retryAfterMs: null }),
      },
      {
        name: "failure envelope with no error string",
        kind: "failure",
        corrupt: (real) => ({ ...real, error: "   " }),
      },
    ],
    // A cold build pulls tiny_http and serde: minutes on a loaded machine.
    buildTimeoutMs: 15 * 60_000,
  },
  {
    id: "engine-control",
    summary:
      "The Rust managed-engine control plane: loopback trust, model-store reads, lifecycle and runtime proxying through the product protocol.",
    workspaceDir: "desktop/native/rust",
    crates: ["codevalanche-engine-control"],
    binaries: ["codevalanche-engine-control"],
    cargoBuildArgs: ["--offline", "-p", "codevalanche-engine-control"],
    contractModulePath: "tests/helpers/satelliteContracts/engineControl.ts",
    contractModule: engineControlContract,
    graders: {
      health: "readCodevalancheManagedLocalEngineHealthDocument",
    },
    negativeControls: [
      {
        name: "health document reporting a pid that is not a process id",
        kind: "health",
        corrupt: (real) => ({ ...real, pid: 0 }),
      },
      {
        name: "health document claiming a different managed-engine family",
        kind: "health",
        corrupt: (real) => ({ ...real, engineName: "untrusted-engine" }),
      },
    ],
    buildTimeoutMs: 15 * 60_000,
  },
  {
    id: "native-host-beachhead",
    summary:
      "The Level 1 native host beachhead: versioned stdio handshake, bounded frames, and the invariant that the host never outlives its client.",
    workspaceDir: "desktop/native/rust",
    // codevalanche-native-protocol is a library crate with no binary of its own; it
    // is still NAMED here, because the completeness pin is about crates, not
    // about which of them happen to be interesting.
    crates: [
      "codevalanche-cli-discovery",
      // Library only: the HTTP route domains this host serves, also linked
      // into the desktop shell.
      "codevalanche-desktop-route-domains",
      "codevalanche-host-runtime",
      "codevalanche-native-host",
      "codevalanche-native-protocol",
      // Library only: the borrow offer's birth stamp, shared by the addon
      // (sender) and the host (receiver) so the two strings cannot drift.
      "codevalanche-process-birth",
      "codevalanche-share-lease-addon",
    ],
    binaries: ["codevalanche-native-host"],
    // The shared root workspace also contains other lanes' crates; build only
    // this satellite's binary so preparing the beachhead cannot fail on a
    // sibling satellite's build breakage.
    cargoBuildArgs: ["-p", "codevalanche-native-host"],
    contractModulePath: "tests/helpers/satelliteContracts/nativeHost.ts",
    contractModule: codevalancheNativeHostClient,
    graders: {
      helloAck: "readCodevalancheNativeHostHelloAck",
    },
    negativeControls: [
      {
        name: "handshake announcing a protocol version this build does not speak",
        kind: "helloAck",
        corrupt: (real) => ({ ...real, protocolVersion: 99 }),
      },
      {
        name: "handshake from a host that cannot name itself",
        kind: "helloAck",
        corrupt: (real) => ({ ...real, host: "   " }),
      },
      {
        name: "handshake reporting a pid that is not a process id",
        kind: "helloAck",
        corrupt: (real) => ({ ...real, pid: 0 }),
      },
      {
        name: "handshake whose capability grants are not readable strings",
        kind: "helloAck",
        // A grant list the client cannot read is a grant list it must not honour.
        corrupt: (real) => ({ ...real, capabilities: [{ grant: "everything" }] }),
      },
    ],
    buildTimeoutMs: 15 * 60_000,
  },
  {
    id: "automation-delivery",
    summary:
      "The native automation delivery authority: bounded IANA schedule admission, monotonic high-water, fenced leases, retries, terminals and expiry reconciliation.",
    workspaceDir: "desktop/native/rust",
    crates: ["codevalanche-automation-delivery"],
    binaries: ["codevalanche-automation-delivery-host"],
    cargoBuildArgs: ["--offline", "-p", "codevalanche-automation-delivery"],
    contractModulePath: "tests/helpers/satelliteContracts/automationDelivery.ts",
    contractModule: codevalancheDesktopAutomationDeliveryContract,
    graders: {
      response: "readCodevalancheDesktopAutomationDeliveryResponse",
    },
    negativeControls: [
      {
        name: "response announcing a protocol version the product does not read",
        kind: "response",
        corrupt: (real) => ({ ...real, protocolVersion: 99 }),
      },
      {
        name: "response whose request fence is blank",
        kind: "response",
        corrupt: (real) => ({ ...real, requestId: "   " }),
      },
      {
        name: "response carrying a result outside the closed product vocabulary",
        kind: "response",
        corrupt: (real) => ({ ...real, type: "result", result: { kind: "probably_delivered" } }),
      },
    ],
    buildTimeoutMs: 15 * 60_000,
  },
  {
    id: "bridge-tls",
    summary:
      "The mobile-bridge TLS identity authority: a per-installation self-signed key+certificate pair whose SPKI-SHA256 fingerprint is the pairing-payload-v2 pin a phone verifies every connection against.",
    workspaceDir: "desktop/native/rust",
    crates: ["codevalanche-bridge-tls"],
    binaries: ["codevalanche-bridge-tls-host"],
    cargoBuildArgs: ["--offline", "-p", "codevalanche-bridge-tls"],
    contractModulePath: "tests/helpers/satelliteContracts/bridgeTls.ts",
    contractModule: codevalancheDesktopBridgeTlsContract,
    graders: {
      response: "readCodevalancheDesktopBridgeTlsResponse",
    },
    // The reader takes the raw JSON line (it is the same validator the
    // Electron runner consumes), so the harness hands it text, not a value.
    graderInput: { response: "jsonLine" },
    // Every control corrupts the REAL emitted envelope in a way that is
    // illegal for ANY legal envelope — a result or a refusal alike.
    negativeControls: [
      {
        name: "result envelope whose kind is outside the closed product vocabulary",
        kind: "response",
        corrupt: (real) => {
          const record = real as { result?: Record<string, unknown> }
          return { ...real, result: { ...(record.result ?? {}), kind: "probably_ensured" } }
        },
      },
      {
        name: "refusal envelope with no code",
        kind: "response",
        corrupt: () => ({ type: "refusal", code: "   " }),
      },
      {
        name: "fingerprint that is not 32 base64 bytes (nothing a phone could pin)",
        kind: "response",
        corrupt: (real) => {
          const record = real as { result?: Record<string, unknown> }
          if (!record.result) return { type: "refusal", code: "not_a_known_code" }
          return { ...real, result: { ...record.result, spkiSha256Base64: "abc" } }
        },
      },
      {
        name: "certificate path that is not absolute (a pair main could never hand the https server)",
        kind: "response",
        corrupt: (real) => {
          const record = real as { result?: Record<string, unknown> }
          if (!record.result) return { type: "refusal", code: "not_a_known_code" }
          return { ...real, result: { ...record.result, certPemPath: "relative/cert.pem" } }
        },
      },
    ],
    buildTimeoutMs: 15 * 60_000,
  },
  {
    id: "harness-probe",
    summary:
      "The harness's own subject: a real Rust binary that deliberately hangs, dies, and emits non-conforming output, so the harness's three guarantees are proven rather than asserted.",
    workspaceDir: "desktop/native/rust",
    crates: ["codevalanche-harness-probe"],
    binaries: ["codevalanche-harness-probe"],
    cargoBuildArgs: ["--offline", "-p", "codevalanche-harness-probe"],
    // The probe emits an EngineHost identity line, so it is graded by the very
    // same product reader as the engine host — no bespoke grading surface
    // exists for the harness to flatter itself with.
    contractModulePath: "tests/helpers/satelliteContracts/engineHost.ts",
    contractModule: engineHostContract,
    graders: {
      identity: "readEngineHostIdentity",
    },
    negativeControls: [
      {
        name: "identity whose baseUrl addresses a different port than the `port` it reports",
        kind: "identity",
        corrupt: (real) => ({ ...real, baseUrl: `http://127.0.0.1:${Number(real.port) + 1}` }),
      },
      {
        name: "identity with no engineVersion",
        kind: "identity",
        corrupt: (real) => ({ ...real, engineVersion: "" }),
      },
    ],
    alternateZeroTest: {
      suitePath: "tests/codevalanche-rust-satellite-harness.test.mts",
      testNamePattern: "^the harness grades what a REAL Rust binary emitted, with the product reader$",
      timeoutMs: 6 * 60_000,
    },
    // Zero dependencies on purpose: a cold build is about a second.
    buildTimeoutMs: 5 * 60_000,
  },
  {
    id: "contained-fs",
    summary:
      "Contained file operations: a path-containment kernel whose probe binary is graded against an escape corpus (junctions, 8.3 names, ADS, device names).",
    // The crate is a MEMBER of the root workspace, so cargo writes its binaries
    // to `desktop/native/rust/target/release`, not to a target directory beside
    // the crate. Building from the crate directory would leave the harness
    // hunting for executables in a folder Cargo never writes to.
    workspaceDir: "desktop/native/rust",
    crates: ["codevalanche-contained-fs"],
    binaries: ["codevalanche-contained-fs-crash-probe", "codevalanche-contained-fs-probe"],
    // Feature-gated ON PURPOSE (a default build ships no wireable CLI), so the
    // features are declared here rather than left to the suite. Declaring the
    // binaries without them would be a build-or-fail promise Cargo could never
    // keep, which the registry pin now refuses as UNSATISFIABLE.
    cargoBuildArgs: ["--offline", "--features", "probe-cli", "-p", "codevalanche-contained-fs"],
    // The probe emits ONE typed verdict line per operation, which is exactly the
    // shape the desktop's containment door reads. Grading it with that door
    // means the crate is judged by the code that would have to live with its
    // answers, not by a shape written next to the crate.
    contractModulePath: "tests/helpers/satelliteContracts/fileContainment.ts",
    contractModule: codevalancheDesktopFileContainmentContract,
    graders: {
      verdict: "readCodevalancheDesktopFileContainmentVerdict",
      taxonomy: "readCodevalancheDesktopFileContainmentTaxonomy",
    },
    // Every control corrupts the REAL emitted line in a way that is illegal for
    // ANY legal line, so they discriminate whichever sample they are derived
    // from — an allowed verdict, a refusal, or a usage answer.
    negativeControls: [
      {
        name: "verdict whose outcome is outside the broker vocabulary",
        kind: "verdict",
        corrupt: (real) => ({ ...real, outcome: "probably" }),
      },
      {
        name: "a permission that also carries a denial reason (its two halves disagree)",
        kind: "verdict",
        corrupt: (real) => ({
          ...real,
          outcome: "allowed",
          code: typeof real.code === "string" ? real.code : "path.escapes_root",
        }),
      },
      {
        name: "a denial that names no reason",
        kind: "verdict",
        corrupt: (real) => ({ ...real, outcome: "refused", code: null }),
      },
      {
        name: "a denial whose reason is outside the published vocabulary",
        kind: "verdict",
        corrupt: (real) => ({ ...real, outcome: "refused", code: "path.i_felt_like_it" }),
      },
      {
        name: "a denial that cannot say why in words",
        kind: "verdict",
        corrupt: (real) => ({
          ...real,
          outcome: "refused",
          code: typeof real.code === "string" ? real.code : "path.escapes_root",
          detail: "   ",
        }),
      },
      {
        name: "a verdict whose detail is not readable text",
        kind: "verdict",
        corrupt: (real) => ({ ...real, detail: 7 }),
      },
      {
        name: "a vocabulary missing a reason the product renders (a defence that silently stopped existing)",
        kind: "taxonomy",
        corrupt: (real) => ({ ...real, refusalCodes: (real.refusalCodes as string[]).slice(0, -1) }),
      },
      {
        name: "a vocabulary declaring a reason the product cannot render",
        kind: "taxonomy",
        corrupt: (real) => ({ ...real, refusalCodes: [...(real.refusalCodes as string[]), "path.trust_me"] }),
      },
      {
        name: "a vocabulary that repeats itself, so it is not an enumeration of anything",
        kind: "taxonomy",
        corrupt: (real) => {
          const codes = real.refusalCodes as string[]
          return { ...real, refusalCodes: [...codes, codes[0]] }
        },
      },
    ],
    buildTimeoutMs: 10 * 60_000,
  },
  {
    id: "updater-verification",
    summary:
      "Updater verification: one-shot admit/refuse verdicts over a staged update package — size, sha512, manifest binding, version anti-rollback, Authenticode (owner directive step 11 foundation; wiring into staged-install is a later ordered step).",
    workspaceDir: "desktop/native/rust",
    crates: ["codevalanche-updater-verification"],
    binaries: ["codevalanche-updater-verification"],
    cargoBuildArgs: ["-p", "codevalanche-updater-verification"],
    contractModulePath: "lib/desktop/codevalancheDesktopUpdaterVerificationGate.cjs",
    contractModule: codevalancheDesktopUpdaterVerificationGate,
    graders: {
      verdict: "readCodevalancheDesktopUpdaterVerificationVerdict",
      taxonomy: "readCodevalancheDesktopUpdaterVerificationTaxonomy",
    },
    // Every control corrupts the REAL emitted line in a way that is illegal for
    // ANY legal line — an admission, a refusal, or a malformed-job verdict — so
    // they discriminate whichever sample they are derived from.
    negativeControls: [
      {
        name: "a verdict whose word is outside the vocabulary",
        kind: "verdict",
        corrupt: (real) => ({ ...real, verdict: "probably" }),
      },
      {
        name: "an admission that also carries a refusal code (its two halves disagree)",
        kind: "verdict",
        corrupt: (real) => ({ ...real, verdict: "admit", refusalCode: "sha512_mismatch" }),
      },
      {
        name: "a refusal that names no reason",
        kind: "verdict",
        corrupt: (real) => ({ ...real, verdict: "refuse", refusalCode: null }),
      },
      {
        name: "a refusal with a code outside the vocabulary",
        kind: "verdict",
        corrupt: (real) => ({ ...real, verdict: "refuse", refusalCode: "because_i_said_so" }),
      },
      {
        name: "a verdict missing its authenticode check (a defence that silently stopped existing)",
        kind: "verdict",
        corrupt: (real) => {
          const { authenticode: _dropped, ...rest } = real.checks as Record<string, unknown>
          return { ...real, checks: rest }
        },
      },
      {
        name: "a check reporting a state outside the vocabulary",
        kind: "verdict",
        corrupt: (real) => ({
          ...real,
          checks: { ...(real.checks as Record<string, unknown>), size: "maybe" },
        }),
      },
      {
        name: "a size check claiming it was policy-skipped (only authenticode may skip)",
        kind: "verdict",
        corrupt: (real) => ({
          ...real,
          checks: { ...(real.checks as Record<string, unknown>), size: "skipped_unsigned_policy" },
        }),
      },
      {
        name: "a vocabulary missing a refusal code the product renders",
        kind: "taxonomy",
        corrupt: (real) => ({ ...real, refusalCodes: (real.refusalCodes as string[]).slice(0, -1) }),
      },
      {
        name: "a vocabulary declaring a refusal code the product cannot render",
        kind: "taxonomy",
        corrupt: (real) => ({
          ...real,
          refusalCodes: [...(real.refusalCodes as string[]), "trust_me"],
        }),
      },
      {
        name: "a vocabulary that repeats itself, so it is not an enumeration of anything",
        kind: "taxonomy",
        corrupt: (real) => {
          const codes = real.refusalCodes as string[]
          return { ...real, refusalCodes: [...codes, codes[0]] }
        },
      },
      {
        name: "a vocabulary that lost the honest skip state (a skip would then read as something else)",
        kind: "taxonomy",
        corrupt: (real) => ({
          ...real,
          checkStates: (real.checkStates as string[]).filter((state) => state !== "skipped_unsigned_policy"),
        }),
      },
    ],
    buildTimeoutMs: 10 * 60_000,
  },
  {
    id: "cli-update",
    summary:
      "The closed native Claude updater: one provider id, one fixed upstream update operation, bounded execution, and post-update version verification.",
    workspaceDir: "desktop/native/rust",
    crates: ["codevalanche-cli-update"],
    binaries: ["codevalanche-cli-update-host"],
    cargoBuildArgs: ["--offline", "-p", "codevalanche-cli-update"],
    contractModulePath: "lib/desktop/codevalancheDesktopCliUpdateContract.ts",
    contractModule: codevalancheDesktopCliUpdateContract,
    graders: { envelope: "readCodevalancheDesktopCliUpdateHostEnvelope" },
    negativeControls: [
      {
        name: "update response carrying an undeclared arbitrary command",
        kind: "envelope",
        corrupt: (real) => ({ ...real, command: "anything" }),
      },
    ],
    buildTimeoutMs: 10 * 60_000,
  },
  {
    id: "computer-use",
    summary:
      "The native computer-use host: a versioned request/response protocol over stdio for observing and "
      + "driving desktop applications, with app approval and confirmation refusals in the envelope itself.",
    workspaceDir: "desktop/native/rust",
    crates: ["codevalanche-computer-use-host", "codevalanche-computer-use-protocol"],
    binaries: ["codevalanche-computer-use-host"],
    cargoBuildArgs: ["--offline", "-p", "codevalanche-computer-use-host"],
    contractModulePath: "lib/desktop/codevalancheDesktopComputerUseProtocol.ts",
    contractModule: codevalancheDesktopComputerUseProtocol,
    graders: { response: "parseCodevalancheComputerUseResponse" },
    negativeControls: [
      {
        name: "envelope whose protocol version is not the one this client speaks",
        kind: "response",
        corrupt: (real) => ({ ...real, protocolVersion: "codevalanche.computer-use@0" }),
      },
      {
        name: "envelope with no request to correlate the answer to",
        kind: "response",
        corrupt: (real) => ({ ...real, requestId: "   " }),
      },
      {
        name: "response whose type is outside the closed vocabulary",
        kind: "response",
        corrupt: (real) => {
          const record = real as { response?: Record<string, unknown> }
          if (!record.response) return { ...real, response: { type: "probably_observed" } }
          return { ...real, response: { ...record.response, type: "probably_observed" } }
        },
      },
    ],
    buildTimeoutMs: 15 * 60_000,
  },
  {
    id: "safe-reset",
    summary:
      "The native reset authority: read-only previews, exact plan confirmation, registered-project identity checks, and fail-closed Commsuite/reparse protection.",
    workspaceDir: "desktop/native/rust",
    crates: ["codevalanche-safe-reset"],
    binaries: ["codevalanche-safe-reset-host"],
    cargoBuildArgs: ["--offline", "-p", "codevalanche-safe-reset"],
    contractModulePath: "tests/helpers/satelliteContracts/safeReset.ts",
    contractModule: codevalancheDesktopSafeResetContract,
    graders: { envelope: "readCodevalancheDesktopSafeResetHostEnvelope" },
    negativeControls: [
      {
        name: "response carrying an undeclared reset bypass",
        kind: "envelope",
        corrupt: (real) => ({ ...real, bypassCommsuite: true }),
      },
    ],
    buildTimeoutMs: 10 * 60_000,
  },
  {
    id: "windows-power",
    summary:
      "The native Windows power authority: one scoped PowerRequestSystemRequired held only while qualifying work runs, a lid-close policy read, and a durable suspend ledger that reconciles an interrupted run after wake.",
    workspaceDir: "desktop/native/rust",
    crates: ["codevalanche-windows-power"],
    binaries: ["codevalanche-windows-power-host"],
    cargoBuildArgs: ["--offline", "-p", "codevalanche-windows-power"],
    contractModulePath: "tests/helpers/satelliteContracts/windowsPower.ts",
    contractModule: codevalancheDesktopWindowsPowerContract,
    graders: {
      frame: "readCodevalancheDesktopWindowsPowerEnvelope",
      taxonomy: "readCodevalancheDesktopWindowsPowerTaxonomy",
    },
    graderInput: { frame: "jsonLine" },
    // Every control corrupts the REAL emitted frame in a way that is illegal for
    // ANY legal frame — a ready, a hold, a status or a refusal alike — so they
    // discriminate whichever sample they are derived from. The first five are
    // the whole point of this satellite: they are the OVERCLAIMS. A reader that
    // accepts one of them is a reader that would let the product tell a user
    // their laptop can be closed mid-run.
    negativeControls: [
      {
        name: "a frame claiming the request overrides the lid-close action",
        kind: "frame",
        corrupt: (real) => ({ ...real, overridesLidClose: true }),
      },
      {
        name: "a frame claiming the request overrides a manual Sleep",
        kind: "frame",
        corrupt: (real) => ({ ...real, overridesManualSleep: true }),
      },
      {
        name: "a frame claiming the request survives enterprise power policy",
        kind: "frame",
        corrupt: (real) => ({ ...real, overridesPolicy: true }),
      },
      {
        name: "a frame claiming work executed while the machine was suspended",
        kind: "frame",
        corrupt: (real) => ({ ...real, executesWhileSuspended: true }),
      },
      {
        name: "a request scope wider than the one this authority may issue",
        kind: "frame",
        corrupt: (real) => ({ ...real, scope: "display_and_system_required" }),
      },
      {
        name: "a lid-close action outside the closed vocabulary",
        kind: "frame",
        corrupt: (real) => ({ ...real, lidCloseAction: "probably_sleep" }),
      },
      {
        name: "a held request with no work left to hold it for",
        kind: "frame",
        corrupt: (real) => ({ ...real, type: "status", held: true, activeTaskCount: 0 }),
      },
      {
        name: "a vocabulary missing the honest unreadable answer",
        kind: "taxonomy",
        corrupt: (real) => ({
          ...real,
          lidCloseActions: (real.lidCloseActions as string[]).filter((entry) => entry !== "unreadable"),
        }),
      },
      {
        name: "a vocabulary declaring a lid action the product cannot render",
        kind: "taxonomy",
        corrupt: (real) => ({
          ...real,
          lidCloseActions: [...(real.lidCloseActions as string[]), "trust_me"],
        }),
      },
    ],
    buildTimeoutMs: 10 * 60_000,
  },
  {
    id: "process-supervisor",
    summary:
      "The Windows process supervisor: native job-object supervision parity with the sidecar supervisor.",
    workspaceDir: "desktop/native/rust",
    crates: ["codevalanche-process-supervisor"],
    binaries: ["codevalanche-process-supervisor"],
    cargoBuildArgs: ["--offline", "-p", "codevalanche-process-supervisor"],
    contractModulePath: "tests/helpers/satelliteContracts/processSupervisor.ts",
    contractModule: codevalancheDesktopProcessSupervisorReceipt,
    graders: {
      prepared: "readCodevalancheDesktopProcessSupervisorPreparedReceipt",
      cleanup: "readCodevalancheDesktopProcessSupervisorCleanupReceipt",
    },
    negativeControls: [
      {
        name: "prepared receipt announcing a protocol the product does not read",
        kind: "prepared",
        corrupt: (real) => ({ ...real, protocol: 99 }),
      },
      {
        name: "prepared receipt with an undeclared field",
        kind: "prepared",
        corrupt: (real) => ({ ...real, inventedAuthority: true }),
      },
      {
        name: "cleanup receipt that did not close its job",
        kind: "cleanup",
        corrupt: (real) => ({ ...real, jobClosed: false }),
      },
      {
        name: "cleanup receipt with an undeclared field",
        kind: "cleanup",
        corrupt: (real) => ({ ...real, inventedAuthority: true }),
      },
    ],
    buildTimeoutMs: 10 * 60_000,
  },
  {
    id: "downloader",
    summary:
      "The Rust downloader: resumable, integrity-checked artifact downloads (sha256, protocol and downloader crates).",
    workspaceDir: "desktop/native/rust",
    crates: ["codevalanche-downloader", "codevalanche-download-protocol", "codevalanche-sha256", "codevalanche-digest-contract"],
    binaries: ["codevalanche-downloader"],
    cargoBuildArgs: ["--offline", "-p", "codevalanche-downloader"],
    contractModulePath: "lib/desktop/codevalancheDesktopRustDownloaderClient.ts",
    contractModule: codevalancheDesktopRustDownloaderClient,
    graders: { outcome: "readCodevalancheRustDownloadOutcome" },
    negativeControls: [
      {
        name: "terminal outcome with a type outside the downloader protocol",
        kind: "outcome",
        corrupt: (real) => ({ ...real, type: "probably_finished" }),
      },
      {
        name: "terminal outcome carrying an undeclared field",
        kind: "outcome",
        corrupt: (real) => ({ ...real, inventedAuthority: true }),
      },
    ],
    buildTimeoutMs: 10 * 60_000,
  },
  {
    id: "pty-host",
    summary:
      "The PTY host: ConPTY-backed terminal sessions over a framed stdio protocol (host and protocol crates).",
    workspaceDir: "desktop/native/rust",
    crates: ["codevalanche-pty-host", "codevalanche-pty-protocol"],
    binaries: ["codevalanche-pty-host"],
    cargoBuildArgs: ["--offline", "-p", "codevalanche-pty-host"],
    contractModulePath: "tests/helpers/satelliteContracts/ptyHost.ts",
    contractModule: codevalancheDesktopRustPtyClient,
    graders: { frame: "readCodevalancheDesktopRustPtyHostFrame" },
    graderInput: { frame: "jsonLine" },
    negativeControls: [
      {
        name: "host frame whose type is blank",
        kind: "frame",
        corrupt: (real) => ({ ...real, type: "   " }),
      },
      {
        name: "host frame that is not a JSON object",
        kind: "frame",
        corrupt: () => [],
      },
    ],
    buildTimeoutMs: 10 * 60_000,
  },
  {
    id: "browser-bridge",
    summary: "The connected browser's local link: the broker the shell owns, the native messaging relay and the per-user browser registration.",
    workspaceDir: "desktop/native/rust",
    crates: ["codevalanche-browser-bridge"],
    binaries: [],
    ledgerOnly: {
      reason:
        "A library with no executable of its own: the browser starts codevalanche-claude-permission-bridge, whose entry is graded, and the relay runs inside it. Its replies to the interface are read by lib/generated/contracts/studio-decision-replies.ts.",
    },
    buildTimeoutMs: 10 * 60_000,
  },
  {
    id: "kernel",
    summary:
      "The Codevalanche kernel workspace: portable mechanism libraries. The host API vocabulary is the first member; the text, durable-write (fs-journal), mutation and index cores serve their verticals. The durable-state core was deleted 2026-08-16 (North Star Phase 2.1): zero consumers, and the incumbent HMAC-keyed TypeScript event log stays the authority.",
    workspaceDir: "desktop/native/rust",
    crates: [
      "codevalanche-host-api",
      "codevalanche-text-core",
      "codevalanche-text-core-glob",
      "codevalanche-fs-journal-atomic",
      "codevalanche-fs-journal",
      "codevalanche-index-core",
      "codevalanche-workspace-kernel",
    ],
    binaries: [],
    ledgerOnly: {
      reason:
        "Every crate here is a library. The wire vocabulary it defines is graded through codevalanche-native-host, which owns the binary and the GRADED entry; there is no artefact of its own for a reader to observe.",
    },
    buildTimeoutMs: 10 * 60_000,
  },
  {
    id: "portable-profile",
    summary: "Offline profile export and restore into a new or empty directory.",
    workspaceDir: "desktop/native/rust",
    crates: ["codevalanche-portable"],
    binaries: ["codevalanche-portable"],
    cargoBuildArgs: ["--offline", "-p", "codevalanche-portable"],
    contractModulePath: "lib/desktop/codevalanchePortableProfileContract.ts",
    contractModule: portableProfileContract,
    graders: { receipt: "readPortableProfileReceipt" },
    negativeControls: [
      { kind: "receipt", name: "unknown archive format", corrupt: (real) => ({ ...real, format: 0 }) },
      { kind: "receipt", name: "leaked profile details", corrupt: (real) => ({ ...real, path: "private" }) },
      { kind: "receipt", name: "ambiguous result", corrupt: (real) => ({ ...real, ok: "false" }) },
    ],
    buildTimeoutMs: 20 * 60_000,
  },
  // Registered 2026-11-07. These crates came in with the FN merge (28-29 Oct) and
  // were never named here, so the completeness pin has been RED since then and
  // every suite that prepares a satellite (test:local-engine-repairs) failed on it.
  {
    id: "shell-libraries",
    summary:
      "The native libraries the Tauri shell links (agents, browser, conversations import, projects, workspace web and publishing, voice, device preview, secrets, missions). The shell owns the process; these crates own no executable.",
    workspaceDir: "desktop/native/rust",
    crates: [
      "browser-bootstrap",
      "codevalanche-acp-client",
      "codevalanche-agent-control",
      "codevalanche-agent-durable-writer",
      "codevalanche-agent-runtime",
      "codevalanche-ai-connections",
      "codevalanche-ai-transport",
      "codevalanche-local-ai",
      "codevalanche-browser-cdp",
      "codevalanche-browser-data",
      "codevalanche-browser-runtime",
      "codevalanche-claude-adapter",
      "codevalanche-codex-adapter",
      "codevalanche-conversation-import",
      "codevalanche-deepseek-launcher",
      "codevalanche-device-preview",
      "codevalanche-fs-journal-platform",
      "codevalanche-github",
      "codevalanche-harness-registry",
      "codevalanche-host-load",
      "codevalanche-missions",
      "codevalanche-native-secret-store",
      "codevalanche-own-processes",
      "codevalanche-phone-bridge",
      "codevalanche-platform",
      "codevalanche-platform-core",
      "codevalanche-preview-node",
      "codevalanche-projects",
      "codevalanche-projects-core",
      "codevalanche-projects-lead",
      "codevalanche-redaction",
      "codevalanche-remote-pc",
      "codevalanche-repo-key",
      "codevalanche-static-pages",
      "codevalanche-voice",
      "codevalanche-workspace-github",
      "codevalanche-workspace-preview",
      "codevalanche-workspace-publishing",
      "codevalanche-workspace-web",
      "codevalanche-workspace-web-core",
    ],
    binaries: [],
    ledgerOnly: {
      reason:
        "Every crate here is a library linked into desktop/src-tauri (cargo metadata, Windows target) and none builds an executable, which assertGradingAuthority re-checks against the manifests. They cross no process boundary of their own: what they do reaches a reader through the shell's native routes, not through an artefact of theirs.",
    },
    buildTimeoutMs: 10 * 60_000,
  },
  {
    id: "browser-consent",
    summary: "The browser consent contract: normalized browser settings, remembered per-site decisions and the consent routes.",
    workspaceDir: "desktop/native/rust",
    crates: ["codevalanche-browser-consent"],
    binaries: ["consent-contract-probe"],
    cargoBuildArgs: ["--offline", "-p", "codevalanche-browser-consent"],
    contractModulePath: "tests/helpers/satelliteContracts/nativeTools.ts",
    contractModule: nativeToolContracts,
    graders: { settings: "readBrowserConsentSettings" },
    negativeControls: [
      { name: "unknown policy", kind: "settings", corrupt: (real) => ({ ...real, downloads: "yes" }) },
      { name: "invalid remembered origin", kind: "settings", corrupt: (real) => ({ ...real, siteOverrides: [{ origin: "file:///", openWebsites: "allow", downloads: "block" }] }) },
    ],
    buildTimeoutMs: 10 * 60_000,
  },
  {
    id: "conversations",
    summary: "The native conversations service and its two test-only probe binaries (ChatGPT export import and the stand-in speech engine).",
    workspaceDir: "desktop/native/rust",
    crates: ["codevalanche-conversations"],
    binaries: ["fn4-import-probe", "fn4-voice-engine-probe"],
    cargoBuildArgs: ["--offline", "-p", "codevalanche-conversations"],
    contractModulePath: "tests/helpers/satelliteContracts/nativeTools.ts",
    contractModule: nativeToolContracts,
    graders: { importReport: "readConversationImportReport", transcript: "readSpeechTranscript" },
    negativeControls: [
      { name: "counts disagree with import record", kind: "importReport", corrupt: (real) => ({ ...real, messages: Number(real.messages) + 1 }) },
      { name: "fractional count", kind: "importReport", corrupt: (real) => ({ ...real, messages: 0.5 }) },
      { name: "missing transcript", kind: "transcript", corrupt: (real) => ({ ...real, text: null }) },
    ],
    buildTimeoutMs: 10 * 60_000,
  },
  {
    id: "static-preview",
    summary: "The static preview server and its opt-in probe binary (feature probe-cli).",
    workspaceDir: "desktop/native/rust",
    crates: ["codevalanche-static-preview"],
    binaries: ["codevalanche-static-preview-probe"],
    cargoBuildArgs: ["--offline", "--features", "probe-cli", "-p", "codevalanche-static-preview"],
    contractModulePath: "tests/helpers/satelliteContracts/nativeTools.ts",
    contractModule: nativeToolContracts,
    graders: { ready: "readStaticPreviewReady" },
    negativeControls: [
      { name: "preview bound outside loopback", kind: "ready", corrupt: (real) => ({ ...real, line: String(real.line).replace("127.0.0.1", "0.0.0.0") }) },
      { name: "invalid port", kind: "ready", corrupt: (real) => ({ ...real, line: String(real.line).replace(/:[0-9]+$/u, ":65536") }) },
    ],
    buildTimeoutMs: 10 * 60_000,
  },
  {
    id: "agent-process",
    summary:
      "The owned agent process host: launches a provider CLI under Codevalanche's ownership, decodes its stream, and closes the process tree on result, deadline, fatal identity or Stop.",
    workspaceDir: "desktop/native/rust",
    crates: ["codevalanche-agent-process"],
    binaries: ["codevalanche-agent-process-host"],
    cargoBuildArgs: ["--offline", "-p", "codevalanche-agent-process"],
    contractModulePath: "tests/helpers/satelliteContracts/nativeTools.ts",
    contractModule: nativeToolContracts,
    graders: { completed: "readClosedAgentTurn" },
    negativeControls: [
      { name: "unconfirmed process closure", kind: "completed", corrupt: (real) => ({ ...real, closureConfirmed: false }) },
      { name: "unsuccessful CLI exit", kind: "completed", corrupt: (real) => ({ ...real, exitCode: 1 }) },
    ],
    buildTimeoutMs: 10 * 60_000,
  },
  {
    id: "claude-permission-bridge",
    summary:
      "The Claude permission bridge: the MCP stdio server Claude Code calls for permission and Codevalanche tools, compiled from the TypeScript tool catalog.",
    workspaceDir: "desktop/native/rust",
    crates: ["codevalanche-claude-permission-bridge"],
    binaries: ["codevalanche-claude-permission-bridge"],
    cargoBuildArgs: ["--offline", "-p", "codevalanche-claude-permission-bridge"],
    contractModulePath: "tests/helpers/satelliteContracts/nativeTools.ts",
    contractModule: nativeToolContracts,
    graders: { initialize: "readPermissionBridgeInitialization" },
    negativeControls: [
      { name: "wrong JSON-RPC protocol", kind: "initialize", corrupt: (real) => ({ ...real, jsonrpc: "1.0" }) },
      { name: "competing error envelope", kind: "initialize", corrupt: (real) => ({ ...real, error: { code: -1 } }) },
    ],
    buildTimeoutMs: 10 * 60_000,
  },
]
