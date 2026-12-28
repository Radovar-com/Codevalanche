// The staged-install / update contract, RE-SOURCED after the Electron cutover.
//
// WHY THIS FILE EXISTS
// --------------------
// scripts/codevalanche-tauri-update-rehearsal.mjs used to `require`
// desktop/electron/staged-install.cjs for the frozen silent-install argv and the
// staging layout, on the principle "drive the SHIPPED contract, not a retyped
// one." The cutover (commit 34a76e934) deleted desktop/electron, so that require
// throws MODULE_NOT_FOUND and the rehearsal cannot load — the fail-closed
// casualty Agent D flagged. The tree's own verifier now REFUSES a
// ["desktop","electron"] resurrection, so re-adding that path is not an option.
//
// The contract did not disappear; it MOVED, and this module re-binds to where
// each piece landed, with a cross-check per piece so it fails loudly rather than
// drifting:
//
//   * STAGING LAYOUT (updates/, installer.part, download.json, update-audit.jsonl,
//     rollback.json) is carried by the Rust owners that write and read it:
//       - desktop/domains/updates/src/service.rs  (downloads and records)
//       - desktop/src-tauri/src/commands/authorities/update_handoff.rs  (installs)
//       - desktop/src-tauri/src/commands/authorities/update_receipts.rs  (receipts)
//     This module asserts its constants appear in those source files.
//
//   * PUBLIC UPDATE RESPONSES are admitted verification or bounded errors in
//     lib/desktop/host-contract/codevalancheDesktopHostUpdateSchemas.ts. Public
//     revert and its rollback verification projection were removed; neither is
//     a prerequisite for a forward-update rehearsal.
//   * PRIVATE ROLLBACK BYTE-CORROBORATION remains a verifier rehearsal helper,
//     backed by lib/desktop/codevalancheDesktopUpdaterVerificationGate.cjs.
//     Its detailed refusal law is cross-checked there, not in the public schema.
//
//   * THE SILENT ARGV ['/S','--force-run'] had no TS/JS home after the cutover:
//     the Tauri shell's install handoff is still INSTALL_HANDOFF_NOT_IMPLEMENTED
//     (desktop/src-tauri/src/commands/authorities/update.rs), so the only LIVE
//     authority for it is the installer that must ACCEPT it — my NSIS hooks,
//     which detect `--force-run` (desktop/src-tauri/installer-hooks.nsh). This
//     module cross-checks that the flag is still handled there. When the Tauri
//     shell implements install handoff, this should re-bind to whatever constant
//     that handoff freezes.
//
// A cross-check that cannot find its authority is a THROW, not a warning: a
// rehearsal driving a contract nothing in the tree still backs proves nothing.

const fs = require("node:fs")
const path = require("node:path")

const repoRoot = path.resolve(__dirname, "..")

// ---------------------------------------------------------------------------
// The constants, and the live authorities that must still back each one.
// ---------------------------------------------------------------------------
const STAGING_DIR = "updates"
const PART_NAME = "installer.part"
const METADATA_NAME = "download.json"
const AUDIT_NAME = "update-audit.jsonl"
const ROLLBACK_RECORD_NAME = "rollback.json"
// What the installed 0.1.37-0.1.39 fleet sends, and what the Tauri installer
// accepts (/S = NSIS silent; --force-run = relaunch after silent install).
const SILENT_INSTALL_ARGS = Object.freeze(["/S", "--force-run"])

const UPDATE_SERVICE_RS = "desktop/domains/updates/src/service.rs"
const UPDATE_HANDOFF_RS = "desktop/src-tauri/src/commands/authorities/update_handoff.rs"
const UPDATE_RECEIPTS_RS = "desktop/src-tauri/src/commands/authorities/update_receipts.rs"
const UPDATE_SCHEMAS_TS = "lib/desktop/host-contract/codevalancheDesktopHostUpdateSchemas.ts"
const UPDATE_VERIFICATION_GATE_CJS = "lib/desktop/codevalancheDesktopUpdaterVerificationGate.cjs"
const INSTALLER_HOOKS_NSH = "desktop/src-tauri/installer-hooks.nsh"
const ELECTRON_DIR = path.join(repoRoot, "desktop", "electron")

function readAuthority(relative) {
  const full = path.join(repoRoot, relative)
  if (!fs.existsSync(full)) {
    throw new Error(
      `[staged-install-contract] live authority missing: ${relative}. The staged-install `
      + "contract cannot be re-sourced — do not fall back to a retyped copy; find where it moved.",
    )
  }
  return fs.readFileSync(full, "utf8")
}

function assertContains(relative, source, needles) {
  const normalized = source.replace(/\r\n/gu, "\n")
  for (const needle of needles) {
    if (!normalized.includes(needle)) {
      throw new Error(
        `[staged-install-contract] authority ${relative} no longer contains ${JSON.stringify(needle)}; `
        + "the contract drifted. Re-bind this module before trusting the rehearsal.",
      )
    }
  }
}

/**
 * Verifies every constant against its live authority, and that the deleted
 * Electron tree has not come back. Throws on the first mismatch.
 */
function assertContractStillBound() {
  // The Electron tree must stay gone — re-sourcing from it would defeat the point.
  if (fs.existsSync(ELECTRON_DIR)) {
    throw new Error(
      "[staged-install-contract] desktop/electron exists again — the cutover was reverted or a "
      + "resurrection slipped in. This contract must be re-sourced from the post-cutover authorities, "
      + "not from desktop/electron.",
    )
  }

  const serviceRs = readAuthority(UPDATE_SERVICE_RS)
  assertContains(UPDATE_SERVICE_RS, serviceRs, [
    `let partial = dir.join("${PART_NAME}");`,
    `.join("${METADATA_NAME}")`,
  ])

  const handoffRs = readAuthority(UPDATE_HANDOFF_RS)
  assertContains(UPDATE_HANDOFF_RS, handoffRs, [
    `STAGING_DIR: &str = "${STAGING_DIR}"`,
    `METADATA_NAME: &str = "${METADATA_NAME}"`,
  ])

  const receiptsRs = readAuthority(UPDATE_RECEIPTS_RS)
  assertContains(UPDATE_RECEIPTS_RS, receiptsRs, [
    `STAGING_DIR: &str = "${STAGING_DIR}"`,
    `AUDIT_NAME: &str = "${AUDIT_NAME}"`,
    `ROLLBACK_NAME: &str = "${ROLLBACK_RECORD_NAME}"`,
  ])

  const schemasTs = readAuthority(UPDATE_SCHEMAS_TS)
  assertContains(UPDATE_SCHEMAS_TS, schemasTs, [
    'CodevalancheDesktopHostUpdateAdmittedVerificationSchema = exactRecord({',
    'state: z.literal("admitted")',
    'reason: z.literal("rust_gate_admitted")',
    'signerPolicyMode: z.literal("pinned-sha256")',
    'checks.size !== "pass"',
    'checks.sha512 !== "pass"',
    'checks.manifest_binding !== "pass"',
    'checks.version_anti_rollback !== "pass"',
    'checks.authenticode !== "pass"',
    'const CodevalancheDesktopHostUpdateSimpleFailureSchema = exactRecord({\n  ok: z.literal(false),\n  error: boundedError,\n} satisfies Members<DisplayRefusal>)',
  ])

  // Detailed private verifier refusals do not cross the public update door.
  const gateCjs = readAuthority(UPDATE_VERIFICATION_GATE_CJS)
  assertContains(UPDATE_VERIFICATION_GATE_CJS, gateCjs, [
    "'rust_gate_refused'",
    "version_not_newer: 'version_anti_rollback'",
    "refusalCode === 'version_not_newer' && checks.authenticode === 'pass'",
    "mode: 'pinned-sha256'",
  ])

  // The installer that must accept the frozen argv still handles --force-run.
  const hooks = readAuthority(INSTALLER_HOOKS_NSH)
  assertContains(INSTALLER_HOOKS_NSH, hooks, [
    "--force-run",
    "codevalancheDesktopDetectForceRun",
  ])

  return {
    boundTo: {
      stagingLayout: [UPDATE_SERVICE_RS, UPDATE_HANDOFF_RS, UPDATE_RECEIPTS_RS],
      updateResponses: UPDATE_SCHEMAS_TS,
      rollbackShape: UPDATE_VERIFICATION_GATE_CJS,
      silentArgv: INSTALLER_HOOKS_NSH,
    },
  }
}

// ---------------------------------------------------------------------------
// The pure helpers, reimplemented (path joins and one predicate — no logic that
// itself needs an authority beyond the constants above).
// ---------------------------------------------------------------------------
const VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/u

function resolveCodevalancheDesktopStagedInstallPaths(userDataPath, version) {
  if (typeof userDataPath !== "string" || !userDataPath) return null
  if (typeof version !== "string" || !VERSION_PATTERN.test(version)) return null
  const stagingRoot = path.join(userDataPath, STAGING_DIR)
  const versionDir = path.join(stagingRoot, version)
  return {
    stagingRoot,
    versionDir,
    partialPath: path.join(versionDir, PART_NAME),
    metadataPath: path.join(versionDir, METADATA_NAME),
  }
}

function resolveCodevalancheDesktopUpdateRollbackRecordPath(userDataPath) {
  if (typeof userDataPath !== "string" || !userDataPath) return null
  return path.join(userDataPath, STAGING_DIR, ROLLBACK_RECORD_NAME)
}

/**
 * A rollback is a downgrade, so the armed Rust gate refuses it with
 * `version_not_newer` BY DESIGN — but only after size, SHA-512 and manifest
 * binding all passed against the staged bytes. This accepts EXACTLY that shape,
 * cross-checked above against the private verifier gate. It grants no public
 * rollback/revert operation or update-response compatibility.
 */
function isCodevalancheDesktopRollbackByteCorroboration(decision) {
  if (!decision || typeof decision !== "object") return false
  const checks = decision.checks
  if (!checks || typeof checks !== "object" || Array.isArray(checks)) return false
  return decision.ok === false
    && decision.armed === true
    && decision.state === "refused"
    && decision.reason === "rust_gate_refused"
    && decision.refusalCode === "version_not_newer"
    && checks.size === "pass"
    && checks.sha512 === "pass"
    && checks.manifest_binding === "pass"
    && checks.version_anti_rollback === "fail"
    && checks.authenticode === "pass"
    && ["env", "packaged", "dev"].includes(decision.exeSource)
    && decision.signerPolicyMode === "pinned-sha256"
}

module.exports = {
  assertContractStillBound,
  CODEVALANCHE_DESKTOP_SILENT_INSTALL_ARGS: SILENT_INSTALL_ARGS,
  CODEVALANCHE_DESKTOP_UPDATE_STAGING_DIR: STAGING_DIR,
  CODEVALANCHE_DESKTOP_UPDATE_PART_NAME: PART_NAME,
  CODEVALANCHE_DESKTOP_UPDATE_METADATA_NAME: METADATA_NAME,
  CODEVALANCHE_DESKTOP_UPDATE_AUDIT_NAME: AUDIT_NAME,
  CODEVALANCHE_DESKTOP_UPDATE_ROLLBACK_RECORD_NAME: ROLLBACK_RECORD_NAME,
  resolveCodevalancheDesktopStagedInstallPaths,
  resolveCodevalancheDesktopUpdateRollbackRecordPath,
  isCodevalancheDesktopRollbackByteCorroboration,
}
