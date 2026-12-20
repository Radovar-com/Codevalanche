import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
// The Authenticode probe lives in lib/desktop so the native shell and build host
// share one verifier. Re-exported below so this module's public surface stays
// unchanged for existing importers.
import {
  readCodevalancheProcessSupervisorAuthenticodeIdentity,
} from "../lib/desktop/codevalancheDesktopAuthenticodeIdentity.cjs"

export { readCodevalancheProcessSupervisorAuthenticodeIdentity }

const PACKAGE_MANIFEST = "creator-process-supervisor-package.json"
const PACKAGE_HELPER = `codevalanche-process-supervisor${process.platform === "win32" ? ".exe" : ""}`
const RUST_SOURCE_PATH = path.join("desktop", "native", "rust", "process-supervisor", "src", "main.rs")
const SHA256 = /^[0-9a-f]{64}$/u
const GIT_SHA = /^[0-9a-f]{40}$/u
const RECEIPT_KEYS = [
  "compilerSha256", "evidenceClass", "executableSha256", "fail", "gitSha", "manifestSha256",
  "pass", "receiptSha256", "resultsSha256", "schema", "skipped", "sourceSha256", "tests", "todo",
]

function fail(code) {
  throw new Error(`codevalanche-process-supervisor-package: ${code}`)
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex")
}

function canonicalBytes(value) {
  return Buffer.from(`${JSON.stringify(value)}\n`, "utf8")
}

function freshSupervisorManifest(gitSha, rustSourceSha256, helperSha256) {
  return {
    schema: "codevalanche.process-supervisor.package@2",
    available: true,
    gitSha,
    sourceSha256: rustSourceSha256,
    helperFile: PACKAGE_HELPER,
    helperSha256,
    evidenceClass: "DEV_FRESH_BUILD",
    evidenceReceiptSha256: helperSha256,
    signatureStatus: "unsigned_ci",
    signerSubjectSha256: null,
    signerThumbprintSha256: null,
    implementation: "native_rust",
    fallback: null,
  }

}

// Only a full build may claim the freshly staged package. A rehearsal can reuse
// artifacts from another tree and must not infer their identity from this checkout.
export function readStagedDevSupervisorBinding(repositoryRoot, gitSha) {
  const folder = path.join(repositoryRoot, ".creator", "process-supervisor-package")
  const expected = freshSupervisorManifest(
    gitSha,
    sha256(readFileSync(path.join(repositoryRoot, RUST_SOURCE_PATH))),
    sha256(readFileSync(path.join(folder, PACKAGE_HELPER))),
  )
  const { bytes } = readCanonicalJson(path.join(folder, PACKAGE_MANIFEST), "dev_manifest")
  if (!bytes.equals(canonicalBytes(expected))) fail("dev_staging_mismatch")
  return buildPackageBinding(expected, sha256(bytes))
}

function buildPackageBinding(manifest, manifestSha256) {
  return Object.freeze({
    schema: "codevalanche.process-supervisor.build-binding@2",
    available: manifest.available,
    gitSha: manifest.gitSha,
    manifestSha256,
    sourceSha256: manifest.sourceSha256,
    helperSha256: manifest.helperSha256,
    evidenceReceiptSha256: manifest.evidenceReceiptSha256,
    signatureStatus: manifest.signatureStatus,
    signerSubjectSha256: manifest.signerSubjectSha256,
    signerThumbprintSha256: manifest.signerThumbprintSha256,
    implementation: manifest.implementation,
    fallback: manifest.fallback,
  })
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function hasExactKeys(value, expected) {
  return isRecord(value)
    && JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...expected].sort())
}

function canonicalFile(filePath, code) {
  if (typeof filePath !== "string" || !path.isAbsolute(filePath)) fail(`${code}_path_invalid`)
  let canonical
  try {
    canonical = realpathSync(filePath)
  } catch {
    fail(`${code}_missing`)
  }
  if (!statSync(canonical).isFile()) fail(`${code}_not_file`)
  return canonical
}

function readCanonicalJson(filePath, code) {
  const bytes = readFileSync(canonicalFile(filePath, code))
  if (bytes.byteLength === 0 || bytes.byteLength > 64 * 1024) fail(`${code}_size_invalid`)
  let value
  try {
    value = JSON.parse(bytes.toString("utf8"))
  } catch {
    fail(`${code}_json_invalid`)
  }
  if (!bytes.equals(canonicalBytes(value))) fail(`${code}_not_canonical`)
  return { bytes, value }
}

function receiptProjection(receipt) {
  return {
    schema: receipt.schema,
    gitSha: receipt.gitSha,
    evidenceClass: receipt.evidenceClass,
    manifestSha256: receipt.manifestSha256,
    resultsSha256: receipt.resultsSha256,
    sourceSha256: receipt.sourceSha256,
    compilerSha256: receipt.compilerSha256,
    executableSha256: receipt.executableSha256,
    tests: receipt.tests,
    pass: receipt.pass,
    fail: receipt.fail,
    skipped: receipt.skipped,
    todo: receipt.todo,
  }
}

function validatePortableEvidenceReceipt(receipt, expected) {
  if (!hasExactKeys(receipt, RECEIPT_KEYS)) fail("evidence_receipt_keys_invalid")
  if (
    receipt.schema !== "codevalanche.process-supervisor.native-evidence-receipt@1"
    || receipt.evidenceClass !== expected.evidenceClass
    || !GIT_SHA.test(receipt.gitSha)
    || receipt.gitSha !== expected.gitSha
  ) fail("evidence_receipt_identity_invalid")
  for (const key of [
    "manifestSha256", "resultsSha256", "sourceSha256", "compilerSha256", "executableSha256", "receiptSha256",
  ]) {
    if (!SHA256.test(receipt[key])) fail(`evidence_${key}_invalid`)
  }
  for (const key of ["tests", "pass", "fail", "skipped", "todo"]) {
    if (!Number.isSafeInteger(receipt[key]) || receipt[key] < 0) fail(`evidence_${key}_invalid`)
  }
  if (
    receipt.tests === 0
    || receipt.pass !== receipt.tests
    || receipt.fail !== 0
    || receipt.skipped !== 0
    || receipt.todo !== 0
  ) fail("evidence_results_incomplete")
  if (receipt.receiptSha256 !== sha256(canonicalBytes(receiptProjection(receipt)))) {
    fail("evidence_receipt_self_hash_mismatch")
  }
  if (receipt.receiptSha256 !== expected.receiptSha256) fail("evidence_receipt_pin_mismatch")
  if (receipt.sourceSha256 !== expected.sourceSha256) fail("source_hash_mismatch")
  if (receipt.executableSha256 !== expected.executableSha256) fail("helper_hash_mismatch")
}

function validateSignatureIdentity(identity, signedBuild, expected = {}) {
  const subjectPin = expected.subjectSha256 ?? null
  const thumbprintPin = expected.thumbprintSha256 ?? null
  const pinConfigured = subjectPin !== null || thumbprintPin !== null
  const pinComplete = SHA256.test(subjectPin) && SHA256.test(thumbprintPin)
  if (pinConfigured && !pinComplete) fail("signer_pin_invalid")
  if (!hasExactKeys(identity, ["status", "subjectSha256", "thumbprintSha256"])) {
    fail("signature_identity_invalid")
  }
  if (identity.status === "unsigned_ci") {
    if (identity.subjectSha256 !== null || identity.thumbprintSha256 !== null) {
      fail("signature_identity_invalid")
    }
    if (signedBuild) fail("signed_helper_required")
    if (pinConfigured) fail("signer_identity_mismatch")
    return identity
  }
  if (
    identity.status !== "valid"
    || !SHA256.test(identity.subjectSha256)
    || !SHA256.test(identity.thumbprintSha256)
  ) fail("signature_identity_invalid")
  if (signedBuild && !pinComplete) fail("signer_pin_required")
  if (
    pinComplete
    && (identity.subjectSha256 !== subjectPin || identity.thumbprintSha256 !== thumbprintPin)
  ) fail("signer_identity_mismatch")
  return identity
}

export function prepareCodevalancheDesktopProcessSupervisorPackage(input = {}) {
  const repositoryRoot = realpathSync(input.repositoryRoot)
  const expectedOutput = path.join(repositoryRoot, ".creator", "process-supervisor-package")
  const outputRoot = path.resolve(input.outputRoot)
  if (outputRoot !== path.resolve(expectedOutput)) fail("output_root_invalid")
  if (!GIT_SHA.test(input.gitSha)) fail("git_sha_invalid")
  const implementation = input.implementation ?? "native_rust"
  if (implementation !== "native_rust") fail("implementation_invalid")
  const sourcePath = canonicalFile(path.join(repositoryRoot, RUST_SOURCE_PATH), "source")
  const sourceSha256 = sha256(readFileSync(sourcePath))
  const candidateExecutablePath = input.candidateExecutablePath || null
  const evidenceReceiptPath = input.evidenceReceiptPath || null
  const expectedEvidenceReceiptSha256 = input.expectedEvidenceReceiptSha256 || null
  const candidateConfigured = [
    candidateExecutablePath,
    evidenceReceiptPath,
    expectedEvidenceReceiptSha256,
  ].some((value) => value !== null)
  const candidateComplete = [
    candidateExecutablePath,
    evidenceReceiptPath,
    expectedEvidenceReceiptSha256,
  ].every((value) => typeof value === "string" && value.length > 0)
  mkdirSync(path.dirname(outputRoot), { recursive: true })
  rmSync(outputRoot, { recursive: true, force: true })
  if (candidateConfigured && !candidateComplete) fail("candidate_input_incomplete")

  let helperPath = null
  let manifest
  if (!candidateConfigured) {
    manifest = {
      schema: "codevalanche.process-supervisor.package@2",
      available: false,
      gitSha: input.gitSha,
      sourceSha256,
      helperFile: null,
      helperSha256: null,
      evidenceClass: null,
      evidenceReceiptSha256: null,
      signatureStatus: "unavailable",
      signerSubjectSha256: null,
      signerThumbprintSha256: null,
      implementation: "native_rust",
      fallback: null,
    }
  } else {
    if (!SHA256.test(expectedEvidenceReceiptSha256)) fail("evidence_receipt_pin_invalid")
    helperPath = canonicalFile(candidateExecutablePath, "helper")
    const helperSha256 = sha256(readFileSync(helperPath))
    const receiptFile = readCanonicalJson(evidenceReceiptPath, "evidence_receipt")
    validatePortableEvidenceReceipt(receiptFile.value, {
      gitSha: input.gitSha,
      receiptSha256: expectedEvidenceReceiptSha256,
      sourceSha256,
      executableSha256: helperSha256,
      evidenceClass: process.platform === "win32" ? "CI_MSVC_CANDIDATE" : "CI_UNIX_CANDIDATE",
    })
    // @2 retains the Windows Authenticode policy. Unix candidates are unsigned;
    // a signed Unix release needs its native signature verifier before admission.
    if (process.platform !== "win32" && input.signedBuild === true) fail("signed_unix_helper_unsupported")
    const signatureReader = input.readSignatureIdentity || (process.platform === "win32"
      ? readCodevalancheProcessSupervisorAuthenticodeIdentity
      : () => ({ status: "unsigned_ci", subjectSha256: null, thumbprintSha256: null }))
    if (typeof signatureReader !== "function") fail("signature_reader_invalid")
    const signature = validateSignatureIdentity(signatureReader(helperPath), input.signedBuild === true, {
      subjectSha256: input.expectedSignerSubjectSha256,
      thumbprintSha256: input.expectedSignerThumbprintSha256,
    })
    manifest = {
      schema: "codevalanche.process-supervisor.package@2",
      available: true,
      gitSha: input.gitSha,
      sourceSha256,
      helperFile: PACKAGE_HELPER,
      helperSha256,
      evidenceClass: receiptFile.value.evidenceClass,
      evidenceReceiptSha256: receiptFile.value.receiptSha256,
      signatureStatus: signature.status,
      signerSubjectSha256: signature.subjectSha256,
      signerThumbprintSha256: signature.thumbprintSha256,
      implementation,
      fallback: null,
    }
  }

  const temporaryRoot = `${outputRoot}.tmp-${process.pid}-${Date.now()}`
  try {
    mkdirSync(temporaryRoot, { recursive: false })
    if (helperPath) {
      const stagedHelperPath = path.join(temporaryRoot, PACKAGE_HELPER)
      copyFileSync(helperPath, stagedHelperPath)
      if (sha256(readFileSync(stagedHelperPath)) !== manifest.helperSha256) {
        fail("helper_changed_during_staging")
      }
    }
    writeFileSync(path.join(temporaryRoot, PACKAGE_MANIFEST), canonicalBytes(manifest), { flag: "wx" })
    if (sha256(readFileSync(sourcePath)) !== sourceSha256) fail("source_changed_during_staging")
    renameSync(temporaryRoot, outputRoot)
  } catch (error) {
    rmSync(temporaryRoot, { recursive: true, force: true })
    rmSync(outputRoot, { recursive: true, force: true })
    throw error
  }
  const manifestSha256 = sha256(canonicalBytes(manifest))
  return Object.freeze({
    status: manifest.available ? "ADMIT" : "DISABLED",
    manifestSha256,
    helperSha256: manifest.helperSha256,
    buildBinding: buildPackageBinding(manifest, manifestSha256),
  })
}

// Dev builds (unsigned, no external receipt environment): build the Rust supervisor
// fresh from the checked-out source and stage it directly. The packaged bytes
// come from this checkout by construction; the manifest labels the evidence class
// honestly as DEV_FRESH_BUILD instead of requiring the CI receipt ceremony.
export function prepareCodevalancheDesktopProcessSupervisorDevPackage(input = {}) {
  const repositoryRoot = realpathSync(input.repositoryRoot)
  const outputRoot = path.join(repositoryRoot, ".creator", "process-supervisor-package")
  if (!GIT_SHA.test(input.gitSha)) fail("git_sha_invalid")

  const rustBuild = spawnSync(process.execPath, [
    path.join(repositoryRoot, "scripts", "build-codevalanche-process-supervisor-rust.mjs"),
  ], { cwd: repositoryRoot, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 })
  if (rustBuild.status !== 0) {
    process.stderr.write(`${rustBuild.stdout ?? ""}\n${rustBuild.stderr ?? ""}\n`)
    fail("dev_rust_build_failed")
  }
  const rustReceipt = JSON.parse(rustBuild.stdout)

  const rustSourceSha256 = sha256(readFileSync(path.join(repositoryRoot, RUST_SOURCE_PATH)))
  const helperSha256 = sha256(readFileSync(rustReceipt.executablePath))
  const manifest = freshSupervisorManifest(input.gitSha, rustSourceSha256, helperSha256)
  const temporaryRoot = `${outputRoot}.tmp-dev-${process.pid}`
  try {
    rmSync(outputRoot, { recursive: true, force: true })
    rmSync(temporaryRoot, { recursive: true, force: true })
    mkdirSync(temporaryRoot, { recursive: true })
    const stagedHelper = path.join(temporaryRoot, PACKAGE_HELPER)
    copyFileSync(rustReceipt.executablePath, stagedHelper)
    if (sha256(readFileSync(stagedHelper)) !== helperSha256) fail("helper_changed_during_staging")
    if (sha256(readFileSync(path.join(repositoryRoot, RUST_SOURCE_PATH))) !== rustSourceSha256) fail("source_changed_during_staging")
    writeFileSync(path.join(temporaryRoot, PACKAGE_MANIFEST), canonicalBytes(manifest), { flag: "wx" })
    renameSync(temporaryRoot, outputRoot)
  } catch (error) {
    rmSync(temporaryRoot, { recursive: true, force: true })
    rmSync(outputRoot, { recursive: true, force: true })
    throw error
  }
  const manifestSha256 = sha256(canonicalBytes(manifest))
  return Object.freeze({
    status: "ADMIT",
    manifestSha256,
    helperSha256: manifest.helperSha256,
    buildBinding: buildPackageBinding(manifest, manifestSha256),
  })
}

function runCli() {
  const allowed = new Set(["--signed", "--dev"])
  if (process.argv.slice(2).some((entry) => !allowed.has(entry))) fail("argument_invalid")
  if (process.argv.includes("--signed") && process.argv.includes("--dev")) fail("argument_invalid")
  const repositoryRoot = fileURLToPath(new URL("..", import.meta.url))
  const result = process.argv.includes("--dev")
    ? prepareCodevalancheDesktopProcessSupervisorDevPackage({
        repositoryRoot,
        gitSha: process.env.CODEVALANCHE_DESKTOP_COMMIT,
      })
    : prepareCodevalancheDesktopProcessSupervisorPackage({
        repositoryRoot,
        outputRoot: path.join(repositoryRoot, ".creator", "process-supervisor-package"),
        gitSha: process.env.CODEVALANCHE_DESKTOP_COMMIT,
        candidateExecutablePath: process.env.CODEVALANCHE_DESKTOP_PROCESS_SUPERVISOR_RUST_EXE || null,
        evidenceReceiptPath: process.env.CODEVALANCHE_DESKTOP_PROCESS_SUPERVISOR_RUST_EVIDENCE_RECEIPT || null,
        expectedEvidenceReceiptSha256:
          process.env.CODEVALANCHE_DESKTOP_PROCESS_SUPERVISOR_RUST_RECEIPT_SHA256 || null,
        expectedSignerSubjectSha256:
          process.env.CODEVALANCHE_DESKTOP_PROCESS_SUPERVISOR_SIGNER_SUBJECT_SHA256 || null,
        expectedSignerThumbprintSha256:
          process.env.CODEVALANCHE_DESKTOP_PROCESS_SUPERVISOR_SIGNER_THUMBPRINT_SHA256 || null,
        signedBuild: process.argv.includes("--signed"),
      })
  process.stdout.write(canonicalBytes({
    schema: "codevalanche.process-supervisor.package-preparation@1",
    status: result.status,
    manifestSha256: result.manifestSha256,
    helperSha256: result.helperSha256,
  }))
}

const isMain = typeof process.argv[1] === "string"
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  try {
    runCli()
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "codevalanche-process-supervisor-package: failure"}\n`)
    process.exitCode = 1
  }
}
