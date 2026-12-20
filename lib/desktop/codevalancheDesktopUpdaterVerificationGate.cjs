/**
 * Codevalanche Desktop - main-process leaf of the Rust updater-verification gate
 * (owner directive step 11 WIRING).
 *
 * The Electron `staged-install.cjs` (deleted with the shell) gated the
 * staged-update handoff on the Rust updater-verification satellite's verdict,
 * IN SERIES with its own checks, and this module was the piece of that gate
 * that had to live where the main process could require it. The Tauri shell
 * now asks the satellite the same way from Rust
 * (desktop/src-tauri/src/commands/authorities/update_handoff.rs), and this
 * module stays the grader the Rust satellite registry names. Why it lived here:
 *
 *   * it launches `codevalanche-updater-verification.exe` (staged-install.cjs itself
 *     is pinned by tests/codevalanche-desktop-staged-install.test.mts to never
 *     contain a process-spawning call - the handoff must not be able to launch
 *     the installer, and that pin stays intact by keeping the ONLY such call
 *     here, aimed at the fixed verifier binary, never at the artifact);
 *   * it lives in `lib/desktop/**` because that is packaged into app.asar
 *     (same reasoning, same precedent: codevalancheDesktopAuthenticodeIdentity.cjs)
 *     - a require into `scripts/` or a non-packaged path would make the gate
 *     permanently unavailable inside every packaged build, which with an armed
 *     gate means permanently refused updates.
 *
 * THE VERDICT READER IS THE PRODUCT DOOR. This CommonJS leaf is the sole
 * product reader for the Rust verifier's verdict and taxonomy, with the four
 * cross-field laws and closed vocabulary pinned by hostile-input tests.
 *
 * ARMING IS A POSTURE, NOT A FILE PROBE. The gate is armed when
 *   1. `CODEVALANCHE_DESKTOP_UPDATER_VERIFICATION_EXE` explicitly names a verifier
 *      (someone asked for one), or
 *   2. this is a packaged Codevalanche build - `<resourcesPath>/native` exists,
 *      which is the directory electron-builder creates for the Rust satellites
 *      and which Electron's own dev `resources` directory does not have.
 * Deciding on the POSTURE rather than on "is the exe there" is what makes
 * deleting the verifier out of a packaged build a REFUSAL instead of a silent
 * disarm. A stray `cargo build --release` output in a developer checkout does
 * NOT arm anything: an artifact nobody asked for must never change what the
 * shipped handoff does. That rung exists behind an explicit `allowDevTarget`
 * for the suites that need to drive a real binary.
 *
 * Disarmed is never silent: the decision carries a stated reason and the
 * caller records it. The `CODEVALANCHE_DESKTOP_UPDATER_RUST_VERIFICATION=off` kill
 * switch is honoured - it is the rollback door - and it is recorded by name.
 *
 * Fail-closed, all the way down: once armed, anything unreadable, half-written,
 * timed out, unspawnable, or contradicting its own exit code is a refusal,
 * never an admission.
 */

const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { existsSync, readFileSync } = require('node:fs');
const path = require('node:path');

/** Kill switch: `off` disarms the gate FOR ROLLBACK ONLY - the caller must
 * record the disarming (with this env var named) in its install decision. */
const CODEVALANCHE_DESKTOP_UPDATER_RUST_VERIFICATION_ENV = 'CODEVALANCHE_DESKTOP_UPDATER_RUST_VERIFICATION';
/** Explicit exe override, highest resolution priority (dev/test harness). */
const CODEVALANCHE_DESKTOP_UPDATER_VERIFICATION_EXE_ENV = 'CODEVALANCHE_DESKTOP_UPDATER_VERIFICATION_EXE';
const CODEVALANCHE_DESKTOP_UPDATER_VERIFICATION_EXE_STEM = 'codevalanche-updater-verification';
/**
 * The satellite's basename ON A GIVEN PLATFORM.
 *
 * This used to be the bare Windows spelling with no branch anywhere in the
 * file, while `staged-install.cjs` loads on macOS too. The gate arms on the
 * mere EXISTENCE of `<resourcesPath>/native`, and four shared payloads create
 * that directory on every platform — so a packaged Mac armed the gate, looked
 * for a `.exe` an .app bundle cannot contain, and refused
 * `rust_gate_verifier_missing`: the reason reserved for someone DELETING the
 * satellite out of a build. Every macOS staged install was permanently
 * reported as tampered.
 *
 * The producer already stages the platform-correct name
 * (`prepare-codevalanche-engine-host-package.mjs` writes
 * `codevalanche-updater-verification${EXE}`), so this only makes the consumer agree.
 */
function codevalancheDesktopUpdaterVerificationExeName(platform) {
  return platform === 'win32'
    ? `${CODEVALANCHE_DESKTOP_UPDATER_VERIFICATION_EXE_STEM}.exe`
    : CODEVALANCHE_DESKTOP_UPDATER_VERIFICATION_EXE_STEM;
}
const CODEVALANCHE_DESKTOP_UPDATER_VERIFICATION_EXE_NAME =
  codevalancheDesktopUpdaterVerificationExeName('win32');
const CODEVALANCHE_DESKTOP_UPDATER_VERIFICATION_MANIFEST_NAME = 'creator-updater-verification-package.json';
const CODEVALANCHE_DESKTOP_UPDATER_VERIFICATION_MANIFEST_SCHEMA = 'codevalanche.updater-verification.package@1';
/** The packaged directory electron-builder fills with the Rust satellites. */
const CODEVALANCHE_DESKTOP_PACKAGED_NATIVE_DIR = 'native';

// The product vocabulary for the Rust verifier wire.
const REFUSAL_CODES = [
  'job_malformed',
  'package_unreadable',
  'size_mismatch',
  'sha512_mismatch',
  'manifest_binding_mismatch',
  'version_not_newer',
  'authenticode_unsigned',
  'authenticode_invalid',
  'signer_policy_unsatisfied',
];
const CHECK_KEYS = ['size', 'sha512', 'manifest_binding', 'version_anti_rollback', 'authenticode'];
const CHECK_STATES = ['pass', 'fail', 'skipped_unsigned_policy', 'not_evaluated'];
const VERDICTS = ['admit', 'refuse'];
const REFUSAL_CODE_FAILED_CHECK = {
  job_malformed: null,
  package_unreadable: null,
  size_mismatch: 'size',
  sha512_mismatch: 'sha512',
  manifest_binding_mismatch: 'manifest_binding',
  version_not_newer: 'version_anti_rollback',
  authenticode_unsigned: 'authenticode',
  authenticode_invalid: 'authenticode',
  signer_policy_unsatisfied: 'authenticode',
};
const SHA1_THUMBPRINT_PATTERN = /^[0-9A-F]{40}$/u;
/** staged-install's own `HEX_SHA256`: lowercase only, the shape hashIdentity mints. */
const HEX_SHA256_PATTERN = /^[a-f0-9]{64}$/u;

function readRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

/**
 * Checks consistency between the packaged verifier and its canonical sibling
 * manifest before those verifier bytes may execute. This detects a missing or
 * malformed manifest and a single-file byte change; it is NOT authenticity or
 * a signed trust root. A coordinated replacement of both executable and
 * manifest is deliberately outside this proof.
 */
function packagedVerifierMatchesSiblingManifest(exePath, platform = process.platform) {
  let manifestBytes;
  let manifest;
  try {
    manifestBytes = readFileSync(path.join(
      path.dirname(exePath),
      CODEVALANCHE_DESKTOP_UPDATER_VERIFICATION_MANIFEST_NAME,
    ));
    manifest = JSON.parse(manifestBytes.toString('utf8'));
  } catch {
    return false;
  }
  const record = readRecord(manifest);
  if (!record) return false;
  const canonicalBytes = Buffer.from(`${JSON.stringify(manifest)}\n`, 'utf8');
  if (!manifestBytes.equals(canonicalBytes)) return false;
  if (
    record.schema !== CODEVALANCHE_DESKTOP_UPDATER_VERIFICATION_MANIFEST_SCHEMA
    || record.exeFile !== codevalancheDesktopUpdaterVerificationExeName(platform)
    || typeof record.exeSha256 !== 'string'
    || !HEX_SHA256_PATTERN.test(record.exeSha256)
  ) return false;
  try {
    const actualSha256 = createHash('sha256').update(readFileSync(exePath)).digest('hex');
    return actualSha256 === record.exeSha256;
  } catch {
    return false;
  }
}

function readChecks(value) {
  const record = readRecord(value);
  if (!record) return null;
  if (Object.keys(record).length !== CHECK_KEYS.length) return null;
  const checks = {};
  for (const key of CHECK_KEYS) {
    const state = record[key];
    if (typeof state !== 'string' || !CHECK_STATES.includes(state)) return null;
    if (state === 'skipped_unsigned_policy' && key !== 'authenticode') return null;
    checks[key] = state;
  }
  return checks;
}

function readSigner(value) {
  const record = readRecord(value);
  if (!record) return null;
  const { subject, thumbprint } = record;
  if (typeof subject !== 'string' || subject.trim() === '') return null;
  if (typeof thumbprint !== 'string' || !SHA1_THUMBPRINT_PATTERN.test(thumbprint)) return null;
  if (Object.keys(record).length !== 2) return null;
  return { subject, thumbprint };
}

/**
 * CommonJS port of readCodevalancheDesktopUpdaterVerificationVerdict - the four
 * cross-field laws included. `null` means "no verdict was read", which every
 * caller must treat as refusal.
 */
function readCodevalancheDesktopUpdaterVerificationVerdict(value) {
  const record = readRecord(value);
  if (!record) return null;
  const verdict = record.verdict;
  if (verdict !== 'admit' && verdict !== 'refuse') return null;
  const checks = readChecks(record.checks);
  if (!checks) return null;

  let signer = null;
  if (record.signer !== undefined && record.signer !== null) {
    signer = readSigner(record.signer);
    if (!signer) return null;
  }

  if (verdict === 'admit') {
    // Law 1: an admission shows its work.
    if (record.refusalCode !== undefined && record.refusalCode !== null) return null;
    if (record.detail !== undefined && record.detail !== null) return null;
    for (const key of CHECK_KEYS) {
      const state = checks[key];
      if (state === 'pass') continue;
      if (key === 'authenticode' && state === 'skipped_unsigned_policy') continue;
      return null;
    }
    // Law 4: a signer can only come from a signature that was read and passed.
    if (signer && checks.authenticode !== 'pass') return null;
    return { verdict: 'admit', checks, refusalCode: null, detail: null, signer };
  }

  const refusalCode = record.refusalCode;
  if (typeof refusalCode !== 'string' || !REFUSAL_CODES.includes(refusalCode)) return null;
  const detail = record.detail;
  if (typeof detail !== 'string' || detail.trim() === '') return null;
  // Law 2: the checks must corroborate the refusal.
  const mustFail = REFUSAL_CODE_FAILED_CHECK[refusalCode];
  if (mustFail !== null && checks[mustFail] !== 'fail') return null;
  if (refusalCode === 'job_malformed') {
    for (const key of CHECK_KEYS) {
      if (checks[key] !== 'not_evaluated') return null;
    }
  }
  if (refusalCode === 'package_unreadable' && checks.size !== 'fail' && checks.sha512 !== 'fail') {
    return null;
  }
  const anyNotGreen = CHECK_KEYS.some((key) => checks[key] === 'fail' || checks[key] === 'not_evaluated');
  if (!anyNotGreen) return null;
  // Law 4 on refusals: a signer only where a valid signature was read.
  if (
    signer
    && refusalCode !== 'signer_policy_unsatisfied'
    && !(refusalCode === 'version_not_newer' && checks.authenticode === 'pass')
  ) return null;
  return { verdict: 'refuse', checks, refusalCode, detail, signer };
}

const HANDOFF_HEX_IDENTITY = /^[0-9A-F]{16}$/u;
const FILE_ATTRIBUTE_REPARSE_POINT = 0x400;
const HANDOFF_FAILURE_CODES = new Set([
  'installer_name_untrusted',
  'package_identity_untrusted',
  'verification_refused',
  'elevation_required',
  'elevation_cancelled',
  'process_image_mismatch',
  'handoff_process_creation_failed',
  'handoff_receipt_write_failed',
  'handoff_receipt_unreadable',
  'handoff_receipt_identity_mismatch',
  'handoff_process_image_unverified',
]);

function readCodevalancheDesktopUpdaterHandoffIdentity(value) {
  const identity = readRecord(value);
  if (!identity || Object.keys(identity).length !== 5) return null;
  if (
    typeof identity.volumeSerialNumber !== 'string'
    || !HANDOFF_HEX_IDENTITY.test(identity.volumeSerialNumber)
    || typeof identity.fileId !== 'string'
    || !HANDOFF_HEX_IDENTITY.test(identity.fileId)
    || !Number.isSafeInteger(identity.sizeBytes)
    || identity.sizeBytes <= 0
    || identity.linkCount !== 1
    || !Number.isSafeInteger(identity.attributes)
    || identity.attributes < 0
    || (identity.attributes & FILE_ATTRIBUTE_REPARSE_POINT) !== 0
  ) return null;
  return {
    volumeSerialNumber: identity.volumeSerialNumber,
    fileId: identity.fileId,
    sizeBytes: identity.sizeBytes,
    linkCount: identity.linkCount,
    attributes: identity.attributes,
  };
}

function readCodevalancheDesktopUpdaterHandoffLine(value) {
  const record = readRecord(value);
  if (!record || Object.keys(record).length !== 2) return null;
  const verification = readCodevalancheDesktopUpdaterVerificationVerdict(record.verification);
  const handoff = readRecord(record.handoff);
  if (!verification || !handoff) return null;
  if (handoff.status !== 'spawned' || !['open', 'install'].includes(handoff.action)) return null;
  if (Object.keys(handoff).length !== 4) return null;
  const identity = readCodevalancheDesktopUpdaterHandoffIdentity(handoff.identity);
  if (!identity) return null;
  if (
    !Number.isSafeInteger(handoff.processId)
    || handoff.processId <= 0
  ) return null;
  return {
    verification,
    handoff: {
      status: handoff.status,
      action: handoff.action,
      identity,
      processId: handoff.processId,
    },
  };
}

/** True for exactly one shape: a raw value that parsed AND said `admit`. */
function codevalancheDesktopUpdaterVerificationAdmitted(value) {
  const verdict = readCodevalancheDesktopUpdaterVerificationVerdict(value);
  return verdict !== null && verdict.verdict === 'admit';
}

function readExactVocabulary(value, expected) {
  if (!Array.isArray(value) || value.length !== expected.length) return null;
  if (new Set(value).size !== value.length) return null;
  if (!value.every((entry) => typeof entry === 'string' && expected.includes(entry))) return null;
  return [...value];
}

/** Exact reader for the Rust satellite's self-published closed vocabulary. */
function readCodevalancheDesktopUpdaterVerificationTaxonomy(value) {
  const record = readRecord(value);
  if (!record || Object.keys(record).length !== 4) return null;
  const refusalCodes = readExactVocabulary(record.refusalCodes, REFUSAL_CODES);
  const checkKeys = readExactVocabulary(record.checkKeys, CHECK_KEYS);
  const checkStates = readExactVocabulary(record.checkStates, CHECK_STATES);
  const verdicts = readExactVocabulary(record.verdicts, VERDICTS);
  if (!refusalCodes || !checkKeys || !checkStates || !verdicts) return null;
  return { refusalCodes, checkKeys, checkStates, verdicts };
}

/** One raw stdout line -> parsed JSON value, or null (which reads as refusal). */
function parseCodevalancheDesktopUpdaterVerificationLine(line) {
  if (typeof line !== 'string' || line.trim() === '') return null;
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Arming posture
// ---------------------------------------------------------------------------

/** Every state one gate decision can be in. Pinned; the caller records it. */
const CODEVALANCHE_DESKTOP_UPDATER_VERIFICATION_GATE_STATES = [
  'admitted',
  'refused',
  'disarmed_kill_switch',
  'disarmed_no_packaged_verifier',
  // A packaged build on a platform this satellite is not staged for. It MUST be
  // here as well as in the resolver: `staged-install.cjs` names the disarmed
  // states it accepts, so a posture the enum does not carry falls through to
  // `rust_gate_no_decision` — swapping one refusal for another.
  'disarmed_unsupported_platform',
];

/**
 * Decides whether the gate is armed, and with which verifier. See the module
 * header for why this is a POSTURE decision and not "does the exe exist".
 * Returns `{ armed, state, reason, detail, exeSource, exePath }`; `exePath` on
 * an armed posture is where the verifier MUST be, existing or not - an armed
 * gate whose verifier is missing refuses, it does not disarm itself.
 */
function resolveCodevalancheDesktopUpdaterVerificationPosture(options = {}) {
  const env = options.env || process.env;
  // Injectable so a test can simulate a packaged WINDOWS build on whatever host
  // runs it — otherwise those tests would pass vacuously on macOS, for a reason
  // unrelated to what they check.
  const platform = typeof options.platform === 'string' ? options.platform : process.platform;

  const killSwitch = env[CODEVALANCHE_DESKTOP_UPDATER_RUST_VERIFICATION_ENV];
  // Exactly `off`, case-insensitively, after trimming. A typo is not a disarm:
  // anything else leaves the gate armed rather than guessing what was meant.
  if (typeof killSwitch === 'string' && killSwitch.trim().toLowerCase() === 'off') {
    return {
      armed: false,
      state: 'disarmed_kill_switch',
      reason: 'rust_gate_disarmed_kill_switch',
      detail: `${CODEVALANCHE_DESKTOP_UPDATER_RUST_VERIFICATION_ENV}=off disarmed the Rust updater `
        + 'verification gate for this install decision',
      exeSource: null,
      exePath: null,
    };
  }

  const override = env[CODEVALANCHE_DESKTOP_UPDATER_VERIFICATION_EXE_ENV];
  if (typeof override === 'string' && override.trim().length > 0) {
    return {
      armed: true,
      state: null,
      reason: null,
      detail: null,
      exeSource: 'env',
      exePath: override.trim(),
    };
  }

  const resourcesPath = options.resourcesPath;
  if (typeof resourcesPath === 'string' && resourcesPath.length > 0) {
    const nativeDir = path.join(resourcesPath, CODEVALANCHE_DESKTOP_PACKAGED_NATIVE_DIR);
    if (existsSync(nativeDir)) {
      const packagedExe = path.join(nativeDir, codevalancheDesktopUpdaterVerificationExeName(platform));
      // NARROW ON PURPOSE, and the narrowness is the design. This disarms ONLY
      // when the satellite is genuinely absent AND the host is not Windows, so:
      // a build that DOES carry a verifier still arms and is still verified,
      // and a Windows build whose verifier was deleted still refuses
      // `rust_gate_verifier_missing`. Broadening it to "not win32" would turn
      // off a real byte check on any platform that later ships one.
      if (platform !== 'win32' && !existsSync(packagedExe)) {
        return {
          armed: false,
          state: 'disarmed_unsupported_platform',
          reason: 'rust_gate_disarmed_unsupported_platform',
          detail: 'the Rust updater verification satellite is not staged for '
            + `${platform} (looked for ${codevalancheDesktopUpdaterVerificationExeName(platform)} in `
            + `<resourcesPath>/${CODEVALANCHE_DESKTOP_PACKAGED_NATIVE_DIR}), so the gate did not run `
            + `for this install decision; name a verifier with `
            + `${CODEVALANCHE_DESKTOP_UPDATER_VERIFICATION_EXE_ENV} to arm it anyway`,
          exeSource: null,
          exePath: null,
        };
      }
      return {
        armed: true,
        state: null,
        reason: null,
        detail: null,
        exeSource: 'packaged',
        exePath: packagedExe,
      };
    }
  }

  // Explicit opt-in only. A cargo target directory that happens to exist in a
  // developer checkout must not change what the shipped handoff does.
  if (options.allowDevTarget === true) {
    const devExe = path.join(
      __dirname, '..', '..',
      'desktop', 'native', 'rust', 'updater-verification', 'target', 'release',
      codevalancheDesktopUpdaterVerificationExeName(platform),
    );
    if (existsSync(devExe)) {
      return { armed: true, state: null, reason: null, detail: null, exeSource: 'dev', exePath: devExe };
    }
  }

  return {
    armed: false,
    state: 'disarmed_no_packaged_verifier',
    reason: 'rust_gate_disarmed_no_packaged_verifier',
    detail: 'this is not a packaged Codevalanche build (no <resourcesPath>/'
      + `${CODEVALANCHE_DESKTOP_PACKAGED_NATIVE_DIR}) and no verifier was named by `
      + `${CODEVALANCHE_DESKTOP_UPDATER_VERIFICATION_EXE_ENV}, so the Rust updater verification gate `
      + 'did not run for this install decision',
    exeSource: null,
    exePath: null,
  };
}

// ---------------------------------------------------------------------------
// The job
// ---------------------------------------------------------------------------

/**
 * Builds the one JSON job the satellite reads, from what the staged-install
 * record already knows. Returns `{ ok: true, job, signerPolicyMode }` or
 * `{ ok: false, detail }` - and an unbuildable job is a REFUSAL upstream, not a
 * skipped check.
 *
 * The signer policy is chosen EXPLICITLY and can only be one of two things:
 *   * `pinned-sha256` when both of staged-install's own hashed pins are present
 *     and well shaped - the crate's bridge mode, which applies exactly the AND
 *     semantics `validateStagedSignerIdentity` applies to the same two pins;
 *   * `unsigned-accepted` otherwise, which is how today's unsigned, unpinned
 *     builds are verified: the crate then answers `skipped_unsigned_policy` on
 *     the authenticode check and NEVER `pass`. Silence is not an option here -
 *     there is no third policy that means "do not look".
 */
function buildCodevalancheDesktopUpdaterVerificationJob(input = {}) {
  const packagePath = input.packagePath;
  if (typeof packagePath !== 'string' || packagePath.trim() === '') {
    return { ok: false, detail: 'packagePath is missing' };
  }
  const expectedPackagePath = input.expectedPackagePath;
  if (typeof expectedPackagePath !== 'string' || expectedPackagePath.trim() === '') {
    return { ok: false, detail: 'expectedPackagePath is missing' };
  }
  const artifactUrl = input.artifactUrl;
  if (typeof artifactUrl !== 'string' || !/^https:\/\/[^/]/iu.test(artifactUrl)) {
    return { ok: false, detail: 'artifactUrl is not an absolute HTTPS artifact URL' };
  }
  const fileName = input.fileName;
  if (typeof fileName !== 'string' || fileName.trim() === '') {
    return { ok: false, detail: 'fileName is missing' };
  }
  const expectedSizeBytes = input.expectedSizeBytes;
  if (!Number.isSafeInteger(expectedSizeBytes) || expectedSizeBytes <= 0) {
    return { ok: false, detail: 'expectedSizeBytes is not a positive safe integer' };
  }
  const sha512 = input.sha512;
  if (typeof sha512 !== 'string' || sha512.trim() === '') {
    return { ok: false, detail: 'sha512 is missing' };
  }
  const targetVersion = input.targetVersion;
  if (typeof targetVersion !== 'string' || targetVersion.trim() === '') {
    return { ok: false, detail: 'targetVersion is missing' };
  }
  const currentVersion = input.currentVersion;
  if (typeof currentVersion !== 'string' || currentVersion.trim() === '') {
    // Without the running version there is no anti-rollback check to make, and
    // a verification that quietly drops a check is worse than no verification.
    return { ok: false, detail: 'currentVersion is unknown, so anti-rollback cannot be judged' };
  }

  const pins = input.signerPins || {};
  const subjectSha256 = pins.subjectSha256;
  const thumbprintSha256 = pins.thumbprintSha256;
  const pinned = typeof subjectSha256 === 'string' && HEX_SHA256_PATTERN.test(subjectSha256)
    && typeof thumbprintSha256 === 'string' && HEX_SHA256_PATTERN.test(thumbprintSha256);
  const signerPolicy = pinned
    ? { mode: 'pinned-sha256', subjectSha256, thumbprintSha256 }
    : { mode: 'unsigned-accepted' };

  return {
    ok: true,
    signerPolicyMode: signerPolicy.mode,
    job: {
      packagePath,
      expectedPackagePath,
      artifactUrl,
      expectedSizeBytes,
      expectedSha512: sha512,
      manifest: {
        version: targetVersion,
        files: [{ fileName, sizeBytes: expectedSizeBytes, sha512, artifactUrl }],
      },
      currentVersion,
      signerPolicy,
    },
  };
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

function runUpdaterVerifier(exePath, args, frame, timeoutMs) {
  return spawnSync(exePath, args, {
    input: frame,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: typeof timeoutMs === 'number' ? timeoutMs : 120_000,
    maxBuffer: 1024 * 1024,
  });
}

/**
 * One real one-shot run: the job goes in on stdin, ONE verdict line comes back,
 * and the exit code is part of the contract (0 admit / 1 refuse). Everything
 * unexpected returns `{ ok: false, detail }`, which the caller must turn into
 * a refusal - there is no "could not verify, proceed" shape to return.
 *
 * Synchronous on purpose: it runs at the "Open installer" click, on the exact
 * flow where the Authenticode probe already blocks synchronously, and a
 * blocking verifier cannot be raced by a file swap mid-decision.
 */
function runCodevalancheDesktopUpdaterVerification(options = {}) {
  const exePath = options.exePath;
  if (typeof exePath !== 'string' || exePath.length === 0) {
    return { ok: false, detail: 'rust_gate_exe_path_missing' };
  }
  let frame;
  try {
    frame = `${JSON.stringify(options.job)}\n`;
  } catch {
    return { ok: false, detail: 'rust_gate_job_unserializable' };
  }
  let result;
  try {
    result = runUpdaterVerifier(exePath, [], frame, options.timeoutMs);
  } catch {
    return { ok: false, detail: 'rust_gate_spawn_failed' };
  }
  if (result.error) {
    return { ok: false, detail: `rust_gate_spawn_failed:${result.error.code || 'unknown'}` };
  }
  if (typeof result.status !== 'number') {
    // Killed by timeout or signal: no exit code, no verdict, no admission.
    return { ok: false, detail: 'rust_gate_no_exit_code' };
  }
  const stdout = typeof result.stdout === 'string' ? result.stdout : '';
  const verdictLine = stdout.split(/\r?\n/u).find((line) => line.trim().length > 0) || '';
  return { ok: true, exitCode: result.status, verdictLine };
}

function runCodevalancheDesktopUpdaterHandoff(options = {}) {
  const exePath = options.exePath;
  const action = options.action;
  if (typeof exePath !== 'string' || exePath.length === 0) {
    return { ok: false, detail: 'rust_handoff_exe_path_missing' };
  }
  if (action !== 'open' && action !== 'install') {
    return { ok: false, detail: 'rust_handoff_action_invalid' };
  }
  let frame;
  try {
    frame = `${JSON.stringify(options.job)}\n`;
  } catch {
    return { ok: false, detail: 'rust_handoff_job_unserializable' };
  }
  const args = ['--handoff', action];
  if (options.allowRecordedRollback === true) args.push('--allow-recorded-rollback');
  if (typeof options.receiptPath === 'string' && typeof options.operationId === 'string') {
    args.push('--receipt', options.receiptPath, '--operation-id', options.operationId);
  }
  if (options.reconcile === true) args.push('--reconcile-handoff');
  let result;
  try {
    result = runUpdaterVerifier(exePath, args, frame, options.timeoutMs);
  } catch {
    return { ok: false, detail: 'rust_handoff_spawn_failed' };
  }
  const stdout = typeof result.stdout === 'string' ? result.stdout : '';
  const handoffLine = stdout.split(/\r?\n/u).find((line) => line.trim().length > 0) || '';
  if (result.error || typeof result.status !== 'number') {
    return { ok: false, detail: 'rust_handoff_spawn_failed', handoffLine };
  }
  return { ok: true, exitCode: result.status, handoffLine };
}

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------

function refusedDecision(posture, reason, detail, extra = {}) {
  return {
    state: 'refused',
    armed: true,
    ok: false,
    reason,
    detail,
    exeSource: posture.exeSource,
    exePath: posture.exePath,
    signerPolicyMode: extra.signerPolicyMode || null,
    refusalCode: extra.refusalCode || null,
    checks: extra.checks || null,
    signer: extra.signer || null,
    exitCode: typeof extra.exitCode === 'number' ? extra.exitCode : null,
  };
}

/**
 * THE GATE. Returns the install decision this satellite contributes - always a
 * recorded one. `ok: false` means the caller must refuse the install; `ok: true`
 * means this gate did not object, which is NOT the same as "the package is
 * good": every check the caller performs itself still has to pass. The gate can
 * only ever ADD a refusal.
 *
 * A disarmed gate answers `ok: true` with a stated reason - the two disarmed
 * states are the ONLY way an armed-shaped call passes without a verdict, and
 * both name themselves in the decision the caller records.
 */
function decideCodevalancheDesktopUpdaterVerification(input = {}) {
  const posture = resolveCodevalancheDesktopUpdaterVerificationPosture(input);
  if (!posture.armed) {
    return {
      state: posture.state,
      armed: false,
      ok: true,
      reason: posture.reason,
      detail: posture.detail,
      exeSource: null,
      exePath: null,
      signerPolicyMode: null,
      refusalCode: null,
      checks: null,
      signer: null,
      exitCode: null,
    };
  }

  const built = buildCodevalancheDesktopUpdaterVerificationJob(input);
  if (!built.ok) {
    return refusedDecision(posture, 'rust_gate_job_unbuildable', built.detail);
  }
  const signerPolicyMode = built.signerPolicyMode;

  if (!existsSync(posture.exePath)) {
    // Armed and the verifier is gone. Deleting the satellite out of a packaged
    // build must not be a way to switch the check off.
    return refusedDecision(
      posture,
      'rust_gate_verifier_missing',
      `the gate is armed (${posture.exeSource}) but ${posture.exePath} does not exist`,
      { signerPolicyMode },
    );
  }
  if (
    posture.exeSource === 'packaged'
    && !packagedVerifierMatchesSiblingManifest(
      posture.exePath,
      // The SAME platform decision that chose the basename. Defaulting to
      // process.platform here would compare a manifest staged for the packaged
      // target against the basename of whatever host is running the check.
      typeof input.platform === 'string' ? input.platform : process.platform,
    )
  ) {
    return refusedDecision(
      posture,
      'rust_gate_verifier_integrity_invalid',
      'packaged verifier failed sibling-manifest consistency verification',
      { signerPolicyMode },
    );
  }

  const dependencies = input.dependencies || {};
  const run = typeof dependencies.runUpdaterVerification === 'function'
    ? dependencies.runUpdaterVerification({ exePath: posture.exePath, job: built.job, timeoutMs: input.timeoutMs })
    : runCodevalancheDesktopUpdaterVerification({
      exePath: posture.exePath,
      job: built.job,
      timeoutMs: input.timeoutMs,
    });

  if (!run || run.ok !== true) {
    const detail = (run && typeof run.detail === 'string') ? run.detail : 'rust_gate_run_returned_nothing';
    const reason = detail.startsWith('rust_gate_no_exit_code')
      ? 'rust_gate_no_exit_code'
      : (detail.startsWith('rust_gate_job_unserializable') ? 'rust_gate_job_unbuildable' : 'rust_gate_spawn_failed');
    return refusedDecision(posture, reason, detail, { signerPolicyMode });
  }

  const exitCode = typeof run.exitCode === 'number' ? run.exitCode : null;
  const verdict = readCodevalancheDesktopUpdaterVerificationVerdict(
    parseCodevalancheDesktopUpdaterVerificationLine(run.verdictLine),
  );
  if (!verdict) {
    return refusedDecision(
      posture,
      'rust_gate_verdict_unreadable',
      'the verifier produced no line this build can positively read as a verdict',
      { signerPolicyMode, exitCode },
    );
  }

  if (verdict.verdict === 'refuse') {
    return refusedDecision(
      posture,
      'rust_gate_refused',
      verdict.detail,
      {
        signerPolicyMode,
        exitCode,
        refusalCode: verdict.refusalCode,
        checks: verdict.checks,
        signer: verdict.signer,
      },
    );
  }

  if (exitCode !== 0) {
    // The line says admit and the process says otherwise. An answer whose
    // halves disagree is not an admission.
    return refusedDecision(
      posture,
      'rust_gate_exit_code_disagrees',
      `the verdict line says admit and the verifier exited ${String(exitCode)}`,
      { signerPolicyMode, exitCode, checks: verdict.checks, signer: verdict.signer },
    );
  }

  return {
    state: 'admitted',
    armed: true,
    ok: true,
    reason: 'rust_gate_admitted',
    // The authenticode state is reported exactly as the satellite answered it.
    // `skipped_unsigned_policy` is recorded as itself and never rewritten as a
    // pass - the caller's own signer check is what decides an unsigned build.
    detail: `all five checks answered; authenticode: ${verdict.checks.authenticode}`,
    exeSource: posture.exeSource,
    exePath: posture.exePath,
    signerPolicyMode,
    refusalCode: null,
    checks: verdict.checks,
    signer: verdict.signer,
    exitCode,
  };
}

function handoffCodevalancheDesktopUpdaterVerification(input = {}) {
  const action = input.action;
  if (action !== 'open' && action !== 'install') {
    return { ok: false, state: 'refused', error: 'rust_handoff_action_invalid' };
  }
  const posture = resolveCodevalancheDesktopUpdaterVerificationPosture(input);
  if (!posture.armed) {
    return { ok: false, state: 'refused', error: 'rust_handoff_verifier_disarmed' };
  }
  const built = buildCodevalancheDesktopUpdaterVerificationJob(input);
  if (!built.ok) {
    return { ok: false, state: 'refused', error: 'rust_handoff_job_unbuildable' };
  }
  if (!existsSync(posture.exePath)) {
    return { ok: false, state: 'refused', error: 'rust_handoff_verifier_missing' };
  }
  if (
    posture.exeSource === 'packaged'
    && !packagedVerifierMatchesSiblingManifest(
      posture.exePath,
      typeof input.platform === 'string' ? input.platform : process.platform,
    )
  ) {
    return { ok: false, state: 'refused', error: 'rust_handoff_verifier_integrity_invalid' };
  }
  const operationId = createHash('sha256').update(JSON.stringify({
    job: built.job,
    action,
    rollback: input.rollback === true,
  })).digest('hex');
  const receiptPath = path.join(
    path.dirname(built.job.packagePath),
    `.codevalanche-handoff-${operationId}.json`,
  );
  const reconcile = existsSync(receiptPath);
  const runnerInput = {
    exePath: posture.exePath,
    job: built.job,
    action,
    allowRecordedRollback: input.rollback === true,
    timeoutMs: input.timeoutMs,
    operationId,
    receiptPath,
    reconcile,
  };
  const dependencies = input.dependencies || {};
  const injectedRunner = reconcile
    ? dependencies.runUpdaterHandoffReconcile
    : dependencies.runUpdaterHandoff;
  let run = typeof injectedRunner === 'function'
    ? injectedRunner(runnerInput)
    : runCodevalancheDesktopUpdaterHandoff(runnerInput);
  let parsed;
  try { parsed = JSON.parse(run && run.handoffLine); } catch {
    // An unreadable native reply proves no handoff. Keep it absent so receipt
    // reconciliation below can recover an operation already started; without a
    // valid reconciled outcome the closed reader returns rust_handoff_refused.
  }
  let line = readCodevalancheDesktopUpdaterHandoffLine(parsed);
  let reconciled = reconcile;
  const initialVerification = readCodevalancheDesktopUpdaterVerificationVerdict(
    parsed && parsed.verification,
  );
  const initialHandoff = readRecord(parsed && parsed.handoff);
  const hasReadableNativeOutcome = Boolean(
    initialVerification
    && initialHandoff
    && initialHandoff.action === action
    && ['refused', 'pending'].includes(initialHandoff.status)
    && typeof initialHandoff.error === 'string',
  );
  if (!line && !hasReadableNativeOutcome && !reconcile && existsSync(receiptPath)) {
    const reconciliationInput = { ...runnerInput, reconcile: true };
    const reconcileRunner = dependencies.runUpdaterHandoffReconcile;
    run = typeof reconcileRunner === 'function'
      ? reconcileRunner(reconciliationInput)
      : runCodevalancheDesktopUpdaterHandoff(reconciliationInput);
    try { parsed = JSON.parse(run && run.handoffLine); } catch { parsed = null; }
    line = readCodevalancheDesktopUpdaterHandoffLine(parsed);
    reconciled = true;
  }
  const rawHandoff = readRecord(parsed && parsed.handoff);
  if (!line && rawHandoff?.status === 'pending' && rawHandoff.error === 'handoff_pending') {
    return { ok: false, state: 'pending', error: 'rust_handoff_pending', operationId };
  }
  const nativeError = readRecord(parsed && parsed.handoff)?.error;
  if (!line && typeof nativeError === 'string' && HANDOFF_FAILURE_CODES.has(nativeError)) {
    return { ok: false, state: 'refused', error: `rust_handoff_${nativeError}` };
  }
  if (
    !line
    || run.exitCode !== 0
    || line.handoff.action !== action
    || line.handoff.identity.sizeBytes !== input.expectedSizeBytes
  ) {
    return { ok: false, state: 'refused', error: 'rust_handoff_refused' };
  }
  return {
    ok: true,
    state: 'handed_off',
    action,
    processId: line.handoff.processId,
    identity: line.handoff.identity,
    verification: line.verification,
    reconciledFromReceipt: reconciled,
    operationId,
  };
}

module.exports = {
  CODEVALANCHE_DESKTOP_UPDATER_RUST_VERIFICATION_ENV,
  CODEVALANCHE_DESKTOP_UPDATER_VERIFICATION_EXE_ENV,
  CODEVALANCHE_DESKTOP_UPDATER_VERIFICATION_EXE_NAME,
  codevalancheDesktopUpdaterVerificationExeName,
  CODEVALANCHE_DESKTOP_PACKAGED_NATIVE_DIR,
  CODEVALANCHE_DESKTOP_UPDATER_VERIFICATION_GATE_STATES,
  CODEVALANCHE_DESKTOP_UPDATER_VERIFICATION_REFUSAL_CODES: REFUSAL_CODES,
  CODEVALANCHE_DESKTOP_UPDATER_VERIFICATION_CHECK_KEYS: CHECK_KEYS,
  CODEVALANCHE_DESKTOP_UPDATER_VERIFICATION_CHECK_STATES: CHECK_STATES,
  readCodevalancheDesktopUpdaterVerificationVerdict,
  readCodevalancheDesktopUpdaterVerificationTaxonomy,
  codevalancheDesktopUpdaterVerificationAdmitted,
  parseCodevalancheDesktopUpdaterVerificationLine,
  readCodevalancheDesktopUpdaterHandoffLine,
  resolveCodevalancheDesktopUpdaterVerificationPosture,
  buildCodevalancheDesktopUpdaterVerificationJob,
  runCodevalancheDesktopUpdaterVerification,
  runCodevalancheDesktopUpdaterHandoff,
  decideCodevalancheDesktopUpdaterVerification,
  handoffCodevalancheDesktopUpdaterVerification,
};
