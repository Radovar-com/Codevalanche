/**
 * Codevalanche Desktop - canonical Windows Authenticode signer probe.
 *
 * CommonJS on purpose, and it lives here rather than under `scripts/` because
 * two very different callers need the SAME probe:
 *
 *   * the build host, through `scripts/prepare-codevalanche-process-supervisor-package.mjs`,
 *     which re-exports this function unchanged; and
 *   * the shipped sidecar, through the runtime-pack publisher check
 *     (`lib/ai/runtimePackRegistry.ts`, `lib/ai/runtimePackActivation.ts`).
 *     Until the Tauri cutover this caller was the Electron `staged-install.cjs`
 *     (deleted with the shell), which read the Authenticode leaf of a
 *     downloaded installer before it was handed to the user.
 *
 * The second caller is why the module moved. `scripts/` is not packaged into
 * `app.asar` (electron-builder `files:` never includes it), so a staged-install
 * that reached for `../../scripts/...` threw MODULE_NOT_FOUND inside every
 * packaged build and the signature check could only ever end "invalid" - a
 * correctly signed installer with correct pins would still have been refused.
 * `lib/desktop/**` IS packaged, which makes this the honest home for a leaf the
 * runtime depends on. Pinned by tests/codevalanche-desktop-staged-install.test.mts.
 *
 * It imports only Node builtins so it carries no dependency closure into the
 * package.
 */

const { createHash } = require('node:crypto');
const { execFile, spawnSync } = require('node:child_process');

function fail(code) {
  // Prefix preserved verbatim from the script this was extracted out of: callers
  // and tests match on these messages.
  throw new Error(`codevalanche-process-supervisor-package: ${code}`);
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function hashIdentity(value) {
  return sha256(Buffer.from(String(value || '').trim(), 'utf8'));
}

// `powershell.exe -Command <script> <value>` does not bind trailing values to
// $args, so the probe target travels through the child environment instead:
// it needs no quoting and cannot be parsed as part of the script.
const AUTHENTICODE_PROBE_ARGS = Object.freeze([
  '-NoProfile', '-NonInteractive', '-Command', [
    "$ErrorActionPreference='Stop'",
    '$target=$env:CODEVALANCHE_PROCESS_SUPERVISOR_SIGNATURE_TARGET',
    '$signature=Get-AuthenticodeSignature -LiteralPath $target',
    '$subject=if($null -ne $signature.SignerCertificate){$signature.SignerCertificate.Subject}else{$null}',
    '$thumbprint=if($null -ne $signature.SignerCertificate){$signature.SignerCertificate.Thumbprint}else{$null}',
    '[pscustomobject]@{status=[string]$signature.Status;subject=$subject;thumbprint=$thumbprint}|ConvertTo-Json -Compress',
  ].join(';'),
]);

/** The child's options, shared by both readers below; refuses off Windows. */
function authenticodeProbeOptions(executablePath, timeoutMs) {
  if (process.platform !== 'win32') fail('signature_platform_invalid');
  // A parent hosted by PowerShell 7 can publish a PSModulePath whose first
  // entries contain Core-only modules. Windows PowerShell then sees the
  // inherited override and can find-but-not-load Microsoft.PowerShell.Security,
  // making a readable signature look like a probe failure. Let powershell.exe
  // construct its own edition-correct module path instead.
  const childEnv = { ...process.env };
  for (const key of Object.keys(childEnv)) {
    if (key.toLowerCase() === 'psmodulepath') delete childEnv[key];
  }
  childEnv.CODEVALANCHE_PROCESS_SUPERVISOR_SIGNATURE_TARGET = executablePath;
  return {
    encoding: 'utf8',
    windowsHide: true,
    timeout: Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : 30_000,
    env: childEnv,
  };
}

/** The probe's answer, shared by both readers below: `exitedCleanly` is exit code 0. */
function readAuthenticodeProbeOutput(exitedCleanly, stdout) {
  if (!exitedCleanly || typeof stdout !== 'string') fail('signature_probe_failed');
  let identity;
  try {
    identity = JSON.parse(stdout.trim());
  } catch {
    fail('signature_probe_failed');
  }
  if (identity.status === 'NotSigned' && identity.subject === null && identity.thumbprint === null) {
    return { status: 'unsigned_ci', subjectSha256: null, thumbprintSha256: null };
  }
  if (
    identity.status !== 'Valid'
    || typeof identity.subject !== 'string'
    || !identity.subject.trim()
    || typeof identity.thumbprint !== 'string'
    || !/^[0-9a-f]{40,128}$/iu.test(identity.thumbprint)
  ) fail('signature_invalid');
  return {
    status: 'valid',
    subjectSha256: hashIdentity(identity.subject),
    thumbprintSha256: hashIdentity(identity.thumbprint.toUpperCase()),
  };
}

/**
 * Reads the Authenticode signer identity of `executablePath`.
 *
 * Returns `{ status: 'valid', subjectSha256, thumbprintSha256 }` for a signed
 * binary, `{ status: 'unsigned_ci', subjectSha256: null, thumbprintSha256: null }`
 * for an unambiguously unsigned one, and THROWS on anything it cannot read
 * cleanly. Never returns a permissive default: an unreadable probe is a refusal,
 * not an approval. `timeoutMs` bounds powershell.exe (30 s by default); the
 * robot's Codex qualifier raises it for a first start in an empty profile.
 */
function readCodevalancheProcessSupervisorAuthenticodeIdentity(executablePath, timeoutMs = 30_000) {
  const result = spawnSync('powershell.exe', [...AUTHENTICODE_PROBE_ARGS], authenticodeProbeOptions(executablePath, timeoutMs));
  return readAuthenticodeProbeOutput(result.status === 0, result.stdout);
}

/**
 * #167: the same probe, the same child and the same answer, without holding
 * the caller's thread. powershell.exe needs 2-3 s to start and read the
 * signature of a 333 MB codex.exe; the synchronous reader above spends all of
 * it with the sidecar's event loop stopped. Resolves to what the synchronous
 * reader returns and rejects with what it throws.
 */
function readCodevalancheProcessSupervisorAuthenticodeIdentityAsync(executablePath, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    let options;
    try {
      options = authenticodeProbeOptions(executablePath, timeoutMs);
    } catch (error) {
      reject(error);
      return;
    }
    execFile('powershell.exe', [...AUTHENTICODE_PROBE_ARGS], options, (error, stdout) => {
      try {
        resolve(readAuthenticodeProbeOutput(!error, stdout));
      } catch (failure) {
        reject(failure);
      }
    });
  });
}

module.exports = {
  readCodevalancheProcessSupervisorAuthenticodeIdentity,
  readCodevalancheProcessSupervisorAuthenticodeIdentityAsync,
};
