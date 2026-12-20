/**
 * TypeScript grader for the Rust updater-verification satellite
 * (`desktop/native/rust/updater-verification`, owner directive step 11
 * FOUNDATION, docs/decisions/2026-08-07-owner-directive-rust-heavy-completion.md).
 *
 * This suite exists because the Rust crate's own tests and the Rust crate
 * share an author. Here the fixture bytes, the SHA-512, and the verdict reader
 * are all independent second opinions:
 *
 *  1. `node:crypto` computes every expected digest over FRESH RANDOM bytes on
 *     every run. If the hand-written Rust SHA-512 disagreed with it on a
 *     single byte, the admit test could not pass.
 *  2. The verdict line is graded by the shipped product door
 *     (`lib/desktop/codevalancheDesktopUpdaterVerificationGate.cjs`), resolved
 *     BY NAME through the satellite registry — and the harness re-proves on
 *     every grade that the door can still say NO, by running the registry's
 *     negative controls against the real emitted line.
 *  3. The anti-rollback comparison is cross-graded against the PRODUCT's own
 *     comparator (`compareCodevalancheDesktopVersions`), pair by pair, through real
 *     one-shot runs of the real binary.
 *
 * The satellite is built through `prepareRustSatellite` — build-or-fail, no
 * skip path exists. A missing toolchain or a failed build is a RED suite.
 *
 * SCOPE: nothing here touches `desktop/electron/staged-install.cjs` or any
 * shipped update-path file. That is still true, and now deliberate rather than
 * pending: the satellite is wired into the live update path as of 2026-08-07
 * (owner directive step 11 WIRING), and the wiring — arming, fail-closed
 * branches, the CommonJS reader port's parity with the door imported below, and
 * the pin that staged-install consults the gate before the handoff — is graded
 * by `tests/codevalanche-desktop-updater-verification-gate.test.mts`. This suite
 * stays what it is: the satellite's own conformance, judged by the product
 * door, with no product wiring in the way.
 */

import assert from "node:assert/strict"
import { createHash, randomBytes } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"

import { compareCodevalancheDesktopVersions } from "../lib/desktop/updates/codevalancheDesktopUpdateStatus.ts"

import {
  assertGradersAreTheRealProductReaders,
  findRustSatellite,
  gradeObservation,
  prepareRustSatellite,
  startSatelliteProcess,
  type SatelliteObservation,
} from "./helpers/rustSatelliteHarness.mts"

const SATELLITE_ID = "updater-verification"
const BINARY_NAME = "codevalanche-updater-verification"
const gate = createRequire(import.meta.url)(
  "../lib/desktop/codevalancheDesktopUpdaterVerificationGate.cjs",
) as {
  codevalancheDesktopUpdaterVerificationAdmitted(value: unknown): boolean
  readCodevalancheDesktopUpdaterVerificationVerdict(value: unknown): Readonly<Record<string, unknown>> | null
  readCodevalancheDesktopUpdaterVerificationTaxonomy(value: unknown): Readonly<Record<string, readonly string[]>> | null
  CODEVALANCHE_DESKTOP_UPDATER_VERIFICATION_REFUSAL_CODES: readonly string[]
}
const {
  codevalancheDesktopUpdaterVerificationAdmitted,
  readCodevalancheDesktopUpdaterVerificationVerdict,
  CODEVALANCHE_DESKTOP_UPDATER_VERIFICATION_REFUSAL_CODES,
} = gate
type CodevalancheDesktopUpdaterVerificationVerdict = NonNullable<ReturnType<
  typeof readCodevalancheDesktopUpdaterVerificationVerdict
>>
type CodevalancheDesktopUpdaterVerificationTaxonomy = NonNullable<ReturnType<
  typeof gate.readCodevalancheDesktopUpdaterVerificationTaxonomy
>>

// Build-or-fail. There is no skip path: a missing toolchain is a red suite.
const binaries = await prepareRustSatellite(SATELLITE_ID)
const verifierExe = binaries[BINARY_NAME]
assert.ok(verifierExe, `prepareRustSatellite returned no ${BINARY_NAME} binary`)

const tempDirs: string[] = []
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

type Fixture = {
  dir: string
  packagePath: string
  fileName: string
  bytes: Buffer
  /** Computed by node:crypto — the independent implementation grading the Rust SHA-512. */
  sha512Base64: string
}

function makeFixture(tag: string, size = 256 * 1024): Fixture {
  const dir = mkdtempSync(path.join(tmpdir(), `codevalanche-rust-updater-verification-${tag}-`))
  tempDirs.push(dir)
  const fileName = "Codevalanche-Desktop-Setup-9.9.9.exe"
  const packagePath = path.join(dir, fileName)
  // Random, so the digest is genuinely computed rather than a constant either
  // side could know.
  const bytes = randomBytes(size)
  writeFileSync(packagePath, bytes)
  return {
    dir,
    packagePath,
    fileName,
    bytes,
    sha512Base64: createHash("sha512").update(bytes).digest("base64"),
  }
}

function jobFor(fixture: Fixture, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    packagePath: fixture.packagePath,
    expectedPackagePath: fixture.packagePath,
    artifactUrl: "https://updates.example.test/Codevalanche-Desktop-Setup-9.9.9.exe",
    expectedSizeBytes: fixture.bytes.length,
    expectedSha512: fixture.sha512Base64,
    manifest: {
      version: "9.9.9",
      files: [
        {
          fileName: fixture.fileName,
          sizeBytes: fixture.bytes.length,
          sha512: fixture.sha512Base64,
          artifactUrl: "https://updates.example.test/Codevalanche-Desktop-Setup-9.9.9.exe",
        },
      ],
    },
    currentVersion: "9.9.8",
    signerPolicy: { mode: "unsigned-accepted" },
    ...overrides,
  }
}

type VerifierRun = {
  observation: SatelliteObservation
  exitCode: number | null
}

/**
 * One real one-shot run of the real binary: the job line goes in on stdin, the
 * single verdict line comes back as a harness observation (the only gradeable
 * currency), and the exit code is part of the contract.
 */
async function runVerifier(line: string, args: readonly string[] = []): Promise<VerifierRun> {
  const child = startSatelliteProcess(verifierExe, args, { stdin: "pipe" })
  try {
    child.write(`${line}\n`)
    child.closeStdin()
    const observation = await child.observeStdoutJsonLine(`${BINARY_NAME} verdict line`)
    const exitCode = await child.waitForExit(`${BINARY_NAME} exit`)
    return { observation, exitCode }
  } finally {
    child.stop()
  }
}

function gradeVerdict(run: VerifierRun, description: string): CodevalancheDesktopUpdaterVerificationVerdict {
  // Grading also runs every registered negative control against this very
  // sample, so an always-yes door cannot survive one call.
  return gradeObservation<CodevalancheDesktopUpdaterVerificationVerdict>(
    SATELLITE_ID,
    "verdict",
    run.observation,
    description,
  )
}

test("the registry's graders are the real product readers, not stand-ins", async () => {
  await assert.doesNotReject(() => assertGradersAreTheRealProductReaders(findRustSatellite(SATELLITE_ID)))
})

test("a real staged package with node:crypto-verified size+sha512 and a newer version is admitted", async () => {
  const fixture = makeFixture("admit")
  const run = await runVerifier(JSON.stringify(jobFor(fixture)))
  const verdict = gradeVerdict(run, "admit on an exact package")

  assert.equal(verdict.verdict, "admit")
  assert.equal(run.exitCode, 0)
  assert.equal(verdict.checks.size, "pass")
  assert.equal(verdict.checks.sha512, "pass")
  assert.equal(verdict.checks.manifest_binding, "pass")
  assert.equal(verdict.checks.version_anti_rollback, "pass")
  // The honest non-verdict — unsigned-accepted NEVER reads as "pass".
  assert.equal(verdict.checks.authenticode, "skipped_unsigned_policy")
  assert.notEqual(verdict.checks.authenticode, "pass")

  // The permission door, on the RAW untrusted value.
  assert.equal(codevalancheDesktopUpdaterVerificationAdmitted(run.observation.value), true)
})

test("TAMPER DRILL: one flipped byte in the staged package is a sha512 refusal", async () => {
  const fixture = makeFixture("tamper")
  // The drill happens INSIDE the grader: flip exactly one byte of the real
  // staged file, after the expectations were computed from the honest bytes.
  const tampered = Buffer.from(fixture.bytes)
  const flippedIndex = 131_072
  tampered[flippedIndex] ^= 0x01
  writeFileSync(fixture.packagePath, tampered)
  assert.notDeepEqual(readFileSync(fixture.packagePath), fixture.bytes, "the tamper must be real")

  const run = await runVerifier(JSON.stringify(jobFor(fixture)))
  const verdict = gradeVerdict(run, "refuse on a one-byte tamper")

  assert.equal(verdict.verdict, "refuse")
  assert.equal(verdict.refusalCode, "sha512_mismatch")
  assert.equal(verdict.checks.size, "pass")
  assert.equal(verdict.checks.sha512, "fail")
  assert.equal(verdict.checks.manifest_binding, "not_evaluated")
  assert.equal(run.exitCode, 1)
  assert.equal(codevalancheDesktopUpdaterVerificationAdmitted(run.observation.value), false)
})

test("a truncated package is a size refusal, before any hashing", async () => {
  const fixture = makeFixture("truncate")
  writeFileSync(fixture.packagePath, fixture.bytes.subarray(0, fixture.bytes.length - 1))

  const run = await runVerifier(JSON.stringify(jobFor(fixture)))
  const verdict = gradeVerdict(run, "refuse on a truncated package")

  assert.equal(verdict.verdict, "refuse")
  assert.equal(verdict.refusalCode, "size_mismatch")
  assert.equal(verdict.checks.size, "fail")
  assert.equal(verdict.checks.sha512, "not_evaluated")
  assert.equal(run.exitCode, 1)
})

test("a manifest that names a different artifact does not bind, even over perfect bytes", async () => {
  const fixture = makeFixture("manifest")
  const foreignDigest = createHash("sha512").update(Buffer.from("some other release")).digest("base64")
  const run = await runVerifier(
    JSON.stringify(
      jobFor(fixture, {
        manifest: {
          version: "9.9.9",
          files: [
            {
              fileName: fixture.fileName,
              sizeBytes: fixture.bytes.length,
              sha512: foreignDigest,
              artifactUrl: "https://updates.example.test/Codevalanche-Desktop-Setup-9.9.9.exe",
            },
          ],
        },
      }),
    ),
  )
  const verdict = gradeVerdict(run, "refuse on a manifest that names different bytes")

  assert.equal(verdict.verdict, "refuse")
  assert.equal(verdict.refusalCode, "manifest_binding_mismatch")
  assert.equal(verdict.checks.sha512, "pass", "the bytes themselves were perfect")
  assert.equal(verdict.checks.manifest_binding, "fail")
  assert.equal(run.exitCode, 1)
})

test("anti-rollback: an equal version is refused", async () => {
  const fixture = makeFixture("version-equal")
  const run = await runVerifier(JSON.stringify(jobFor(fixture, { currentVersion: "9.9.9" })))
  const verdict = gradeVerdict(run, "refuse on an equal version")
  assert.equal(verdict.refusalCode, "version_not_newer")
  assert.equal(verdict.checks.version_anti_rollback, "fail")
  assert.equal(verdict.checks.authenticode, "not_evaluated")
  assert.equal(run.exitCode, 1)
})

test("anti-rollback: a downgrade is refused", async () => {
  const fixture = makeFixture("version-downgrade")
  const run = await runVerifier(JSON.stringify(jobFor(fixture, { currentVersion: "10.0.0" })))
  const verdict = gradeVerdict(run, "refuse on a downgrade")
  assert.equal(verdict.refusalCode, "version_not_newer")
  assert.equal(run.exitCode, 1)
})

test("anti-rollback agrees with the product's own comparator, pair by pair, through the real binary", async () => {
  const fixture = makeFixture("version-parity")
  const pairs: Array<[current: string, target: string]> = [
    ["0.1.32", "0.1.33"],
    ["0.1.9", "0.1.10"],
    ["0.1.32", "0.1.32"],
    ["0.2.0", "0.1.9"],
    // The dev-suffix shape the local feed actually publishes. The product
    // comparator answers through its digit-run semantics; the crate must
    // agree WHATEVER that answer is — the oracle is the product, not memory.
    ["0.1.32", "0.1.32-dev.20260806"],
    ["1.2", "1.2.0"],
    ["v1.2.3", "1.2.4"],
  ]
  for (const [current, target] of pairs) {
    const run = await runVerifier(
      JSON.stringify(
        jobFor(fixture, {
          currentVersion: current,
          manifest: {
            version: target,
            files: [
              {
                fileName: fixture.fileName,
                sizeBytes: fixture.bytes.length,
                sha512: fixture.sha512Base64,
                artifactUrl: "https://updates.example.test/Codevalanche-Desktop-Setup-9.9.9.exe",
              },
            ],
          },
        }),
      ),
    )
    const verdict = gradeVerdict(run, `parity for ${current} -> ${target}`)
    const productSaysNewer = compareCodevalancheDesktopVersions(current, target) > 0
    if (productSaysNewer) {
      assert.equal(verdict.verdict, "admit", `${current} -> ${target}: product says newer`)
    } else {
      assert.equal(verdict.verdict, "refuse", `${current} -> ${target}: product says not newer`)
      assert.equal(verdict.refusalCode, "version_not_newer")
    }
  }
})

test("a pinned signer policy refuses today's unsigned package, and the shipped PowerShell leaf agrees it is unsigned", async () => {
  // The package here is a REAL unsigned PE — the freshly built verifier binary
  // itself — because that is the shape of today's unsigned dev installers.
  // (Random bytes are not: measured on this machine, Get-AuthenticodeSignature
  // reports them as unreadable rather than NotSigned, so they cannot anchor a
  // cross-implementation agreement about "unsigned".)
  const fixture = makeFixture("pinned")
  const realPe = readFileSync(verifierExe)
  writeFileSync(fixture.packagePath, realPe)
  fixture.bytes = realPe
  fixture.sha512Base64 = createHash("sha512").update(realPe).digest("base64")
  const run = await runVerifier(
    JSON.stringify(
      jobFor(fixture, {
        signerPolicy: { mode: "pinned", subjectContains: ["CN=Codevalanche Signing"] },
      }),
    ),
  )
  const verdict = gradeVerdict(run, "refuse an unsigned package under a pinned policy")
  assert.equal(verdict.verdict, "refuse")
  assert.equal(verdict.refusalCode, "authenticode_unsigned")
  assert.equal(verdict.checks.version_anti_rollback, "pass")
  assert.equal(verdict.checks.authenticode, "fail")
  assert.equal(run.exitCode, 1)

  // Cross-implementation agreement: the SAME file, probed by the shipped
  // PowerShell leaf that staged-install uses today, must also read unsigned.
  const require = createRequire(import.meta.url)
  const leaf = require("../lib/desktop/codevalancheDesktopAuthenticodeIdentity.cjs") as {
    readCodevalancheProcessSupervisorAuthenticodeIdentity: (p: string) => { status: string }
  }
  const identity = leaf.readCodevalancheProcessSupervisorAuthenticodeIdentity(fixture.packagePath)
  assert.equal(identity.status, "unsigned_ci")
})

test("a malformed job refuses with job_malformed and evaluates NOTHING", async () => {
  const fixture = makeFixture("malformed")
  // Hex where base64 is required — a shape the TS update feed could never emit.
  const hexJob = jobFor(fixture, {
    expectedSha512: createHash("sha512").update(fixture.bytes).digest("hex"),
  })
  const hexRun = await runVerifier(JSON.stringify(hexJob))
  const hexVerdict = gradeVerdict(hexRun, "refuse a hex digest as malformed")
  assert.equal(hexVerdict.refusalCode, "job_malformed")
  for (const state of Object.values(hexVerdict.checks)) {
    assert.equal(state, "not_evaluated")
  }
  assert.equal(hexRun.exitCode, 1)

  const garbageRun = await runVerifier("this is not a json job")
  const garbageVerdict = gradeVerdict(garbageRun, "refuse a non-JSON frame as malformed")
  assert.equal(garbageVerdict.refusalCode, "job_malformed")
  assert.equal(garbageRun.exitCode, 1)
})

test("the taxonomy the binary publishes equals the contract vocabulary, both directions", async () => {
  const child = startSatelliteProcess(verifierExe, ["--taxonomy"], { stdin: "pipe" })
  try {
    child.closeStdin()
    const observation = await child.observeStdoutJsonLine("taxonomy line")
    const exitCode = await child.waitForExit("taxonomy exit")
    assert.equal(exitCode, 0)
    const taxonomy = gradeObservation<CodevalancheDesktopUpdaterVerificationTaxonomy>(
      SATELLITE_ID,
      "taxonomy",
      observation,
      "the published vocabulary",
    )
    // The grader already enforces exact set equality in both directions; the
    // counts pin the size of the vocabulary against silent growth.
    assert.equal(taxonomy.refusalCodes.length, CODEVALANCHE_DESKTOP_UPDATER_VERIFICATION_REFUSAL_CODES.length)
    assert.equal(taxonomy.checkKeys.length, 5)
    assert.equal(taxonomy.checkStates.length, 4)
    assert.deepEqual([...taxonomy.verdicts].sort(), ["admit", "refuse"])
  } finally {
    child.stop()
  }
})

test("the contract door fails closed on everything that is not provably a verdict", () => {
  // Not JSON objects at all.
  assert.equal(codevalancheDesktopUpdaterVerificationAdmitted(undefined), false)
  assert.equal(codevalancheDesktopUpdaterVerificationAdmitted(null), false)
  assert.equal(codevalancheDesktopUpdaterVerificationAdmitted("admit"), false)
  assert.equal(codevalancheDesktopUpdaterVerificationAdmitted(["admit"]), false)
  // A verdict word with the wrong case is outside the vocabulary.
  assert.equal(codevalancheDesktopUpdaterVerificationAdmitted({ verdict: "Admit" }), false)
  // An admit with no checks shows no work.
  assert.equal(codevalancheDesktopUpdaterVerificationAdmitted({ verdict: "admit" }), false)
  // An admit whose authenticode never ran is not an admission.
  assert.equal(
    codevalancheDesktopUpdaterVerificationAdmitted({
      verdict: "admit",
      checks: {
        size: "pass",
        sha512: "pass",
        manifest_binding: "pass",
        version_anti_rollback: "pass",
        authenticode: "not_evaluated",
      },
    }),
    false,
  )
  // A refusal whose code is outside the vocabulary is unreadable, not a refusal
  // with a footnote.
  assert.equal(
    readCodevalancheDesktopUpdaterVerificationVerdict({
      verdict: "refuse",
      refusalCode: "because_i_said_so",
      detail: "x",
      checks: {
        size: "fail",
        sha512: "not_evaluated",
        manifest_binding: "not_evaluated",
        version_anti_rollback: "not_evaluated",
        authenticode: "not_evaluated",
      },
    }),
    null,
  )
})
