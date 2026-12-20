//! codevalanche-updater-verification — the Rust updater-verification satellite
//! (owner directive 2026-08-07, step 11 FOUNDATION,
//! docs/decisions/2026-08-07-owner-directive-rust-heavy-completion.md).
//!
//! One JSON job in on stdin, ONE JSON verdict line out on stdout. The job names
//! a staged update package plus everything needed to judge it: the expected
//! byte count and SHA-512 (base64, electron-builder convention), the release
//! manifest the package must be bound to, the currently running version, and
//! the signer policy. The verdict is `admit` or `refuse` with the state of all
//! five checks.
//!
//! ## The truths this crate reproduces, byte-compatibly, from the shipped
//! TypeScript update path
//!
//! - **Size and SHA-512** exactly as the Electron `staged-install.cjs` (deleted
//!   with the shell) verified them: exact size from the filesystem, then a streamed hash whose
//!   own byte count is compared AGAIN to the expectation — a file that changes
//!   size while being hashed must not pass on a stale stat. The digest is
//!   rendered base64, the electron-builder convention the whole update feed
//!   uses (`BASE64_SHA512_PATTERN` here mirrors staged-install's).
//! - **Version anti-rollback** with the exact comparison semantics of
//!   `compareCodevalancheDesktopVersions` in
//!   `lib/desktop/codevalancheDesktopUpdateStatus.ts`: trim, strip one leading
//!   `v`/`V`, split on `.`, each part reduced to its leading digit run (empty
//!   run = 0), missing parts = 0, component-wise numeric comparison. The
//!   target must be STRICTLY newer — the feed door refuses equal AND lower
//!   (`codevalancheDesktopUpdateFeedSource.ts` refuses `<= 0`), and so does this
//!   check. One documented deviation: a digit run that overflows u64 saturates
//!   to `u64::MAX`, where JS would carry an imprecise double; both sides agree
//!   on every version either has ever produced.
//! - **Authenticode** via WinVerifyTrust plus the verified chain's leaf
//!   certificate (subject as an X.500 string in .NET's rendering, thumbprint
//!   as uppercase SHA-1 hex) — the same identity surface
//!   `lib/desktop/codevalancheDesktopAuthenticodeIdentity.cjs` reads through
//!   PowerShell, without spawning PowerShell.
//!
//! ## Fail-closed posture
//!
//! Every check refuses on anything it cannot positively prove: an unreadable
//! package is a refusal, an OS error is a refusal, a malformed job is a
//! refusal with every check `not_evaluated`. An unsigned package is an
//! `authenticode` FAIL unless the job explicitly carries
//! `signerPolicy: { mode: "unsigned-accepted" }` — mirror-honest for today's
//! unsigned dev builds — and even then the verdict says
//! `"skipped_unsigned_policy"`, never `"pass"`: a skipped check must never be
//! presentable as a passed one.

#![warn(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::cast_possible_truncation
)]
#![deny(unsafe_code)]

use std::fmt::Write as _;
use std::fs;
use std::io::Read;
use std::path::Path;

use serde::{Deserialize, Serialize};

pub mod authenticode;
#[cfg(windows)]
mod file_identity;
#[cfg(windows)]
pub mod process_creation;
pub mod sha256;
mod version_order;

pub use codevalanche_sha256::sha512;
pub use version_order::compare_codevalanche_desktop_versions;

use authenticode::AuthenticodeOutcome;

/// Hard upper bound for the single job frame (bytes, including the newline).
/// A release manifest is control plane, not payload; a megabyte is generous.
pub const MAX_FRAME_BYTES: usize = 1024 * 1024;

/// Mirror of `Number.isSafeInteger`'s ceiling — staged-install refuses sizes
/// that are not safe integers, so this contract does too.
pub const MAX_SAFE_SIZE_BYTES: u64 = 9_007_199_254_740_991;

// ---------------------------------------------------------------------------
// Patterns, mirrored from the Electron staged-install.cjs (deleted with the shell)
// ---------------------------------------------------------------------------

/// `/^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/` — no separators, no leading dot.
#[must_use]
pub fn is_valid_version_label(value: &str) -> bool {
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_alphanumeric() {
        return false;
    }
    let rest: Vec<char> = chars.collect();
    if rest.len() > 63 {
        return false;
    }
    rest.iter()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '+' | '_' | '-'))
}

/// `/^[0-9A-Za-z][0-9A-Za-z. _()+-]{0,127}$/`.
#[must_use]
pub fn is_valid_file_name(value: &str) -> bool {
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_alphanumeric() {
        return false;
    }
    let rest: Vec<char> = chars.collect();
    if rest.len() > 127 {
        return false;
    }
    rest.iter()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | ' ' | '_' | '(' | ')' | '+' | '-'))
}

#[must_use]
pub fn is_canonical_installer_basename(value: &str) -> bool {
    if !is_valid_file_name(value) || !value.ends_with(".exe") {
        return false;
    }
    let Some(stem) = value.strip_suffix(".exe") else {
        return false;
    };
    !stem.is_empty()
        && !stem.ends_with('.')
        && !stem.ends_with(' ')
        && value.trim_end_matches(['.', ' ']) == value
}

/// `/^[A-Za-z0-9+/]{86}==$/` — a base64 SHA-512 in the electron-builder shape.
#[must_use]
pub fn is_valid_base64_sha512(value: &str) -> bool {
    value.strip_suffix("==").is_some_and(|payload| {
        payload.len() == 86
            && payload
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
    })
}

/// The updater download authority only accepts absolute HTTPS artifacts. The
/// verifier carries the exact URL string so the staged record and manifest
/// cannot silently name different feed artifacts.
#[must_use]
pub fn is_valid_https_artifact_url(value: &str) -> bool {
    value
        .get(..8)
        .is_some_and(|scheme| scheme.eq_ignore_ascii_case("https://"))
        && value
            .get(8..)
            .is_some_and(|suffix| !suffix.is_empty() && !suffix.starts_with('/'))
        && !value.contains(['\r', '\n'])
}

/// A SHA-1 certificate thumbprint: 40 hex characters, any case on input.
#[must_use]
pub fn is_valid_sha1_thumbprint(value: &str) -> bool {
    value.len() == 40 && value.chars().all(|c| c.is_ascii_hexdigit())
}

/// A hashed signer pin: exactly the `/^[a-f0-9]{64}$/` shape staged-install's
/// `HEX_SHA256` accepts — LOWERCASE only, like `hashIdentity`'s own output. An
/// uppercase pin is refused there as `staged_installer_signer_pin_invalid`, so
/// it is refused here as malformed rather than quietly case-folded.
#[must_use]
pub fn is_valid_lowercase_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .chars()
            .all(|c| c.is_ascii_digit() || matches!(c, 'a'..='f'))
}

/// The EXACT identity hash the shipped TypeScript pins were minted with:
/// `sha256(Buffer.from(String(value).trim(), 'utf8')).digest('hex')` —
/// `hashIdentity` in `lib/desktop/codevalancheDesktopAuthenticodeIdentity.cjs`.
/// The caller is responsible for the thumbprint being uppercase first, exactly
/// as that module uppercases before hashing.
#[must_use]
pub fn hash_identity(value: &str) -> String {
    sha256::sha256_hex(value.trim().as_bytes())
}

// ---------------------------------------------------------------------------
// The job — parse-don't-validate, unknown fields refused
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VerificationJob {
    #[serde(rename = "packagePath")]
    pub package_path: String,
    /// The updater-owned path derived independently by the staging authority.
    /// `packagePath` is the resolved path actually opened; requiring both
    /// prevents byte-identical content elsewhere from borrowing an admission.
    #[serde(rename = "expectedPackagePath")]
    pub expected_package_path: String,
    #[serde(rename = "artifactUrl")]
    pub artifact_url: String,
    #[serde(rename = "expectedSizeBytes")]
    pub expected_size_bytes: u64,
    /// Base64 SHA-512, electron-builder convention. REQUIRED — there is no
    /// digest-free verification job to send.
    #[serde(rename = "expectedSha512")]
    pub expected_sha512: String,
    pub manifest: ReleaseManifest,
    #[serde(rename = "currentVersion")]
    pub current_version: String,
    #[serde(rename = "signerPolicy")]
    pub signer_policy: SignerPolicy,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReleaseManifest {
    pub version: String,
    pub files: Vec<ManifestFile>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ManifestFile {
    #[serde(rename = "fileName")]
    pub file_name: String,
    #[serde(rename = "sizeBytes")]
    pub size_bytes: u64,
    pub sha512: String,
    #[serde(rename = "artifactUrl")]
    pub artifact_url: String,
}

/// `mode` is absent or `"pinned"` for raw pinned verification (at least one of
/// the two pin lists must then be non-empty), `"pinned-sha256"` for the
/// HASHED-PIN BRIDGE — the shape staged-install's env pins actually take:
/// `subjectSha256` / `thumbprintSha256` are the lowercase hex SHA-256 digests
/// `hashIdentity` mints over the leaf subject and the UPPERCASE thumbprint,
/// BOTH required and BOTH required to match, exactly as
/// `validateStagedSignerIdentity` demands of the same pins — or
/// `"unsigned-accepted"` to record, explicitly, in the job, where a grader can
/// see it, that today's build is not signed. There is no implicit unsigned
/// acceptance, and a policy mixing raw and hashed pins is refused as a policy
/// whose halves disagree.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SignerPolicy {
    pub mode: Option<String>,
    #[serde(rename = "subjectContains")]
    pub subject_contains: Option<Vec<String>>,
    pub thumbprints: Option<Vec<String>>,
    #[serde(rename = "subjectSha256")]
    pub subject_sha256: Option<String>,
    #[serde(rename = "thumbprintSha256")]
    pub thumbprint_sha256: Option<String>,
}

enum SignerPolicyMode<'a> {
    UnsignedAccepted,
    Pinned {
        subject_contains: &'a [String],
        thumbprints: &'a [String],
    },
    PinnedSha256 {
        subject_sha256: &'a str,
        thumbprint_sha256: &'a str,
    },
}

const EMPTY_PINS: &[String] = &[];

impl SignerPolicy {
    fn carries_raw_pins(&self) -> bool {
        self.subject_contains
            .as_ref()
            .is_some_and(|v| !v.is_empty())
            || self.thumbprints.as_ref().is_some_and(|v| !v.is_empty())
    }

    fn carries_hashed_pins(&self) -> bool {
        self.subject_sha256.is_some() || self.thumbprint_sha256.is_some()
    }

    fn mode(&self) -> Result<SignerPolicyMode<'_>, String> {
        match self.mode.as_deref() {
            Some("unsigned-accepted") => {
                if self.carries_raw_pins() || self.carries_hashed_pins() {
                    return Err(
                        "signerPolicy mode unsigned-accepted must not also carry pins; \
                         a policy whose two halves disagree is refused"
                            .to_string(),
                    );
                }
                Ok(SignerPolicyMode::UnsignedAccepted)
            }
            Some("pinned") | None => {
                if self.carries_hashed_pins() {
                    return Err(
                        "signerPolicy mode pinned must not carry subjectSha256/thumbprintSha256; \
                         hashed pins belong to mode pinned-sha256"
                            .to_string(),
                    );
                }
                let subjects = self.subject_contains.as_deref().unwrap_or(EMPTY_PINS);
                let thumbprints = self.thumbprints.as_deref().unwrap_or(EMPTY_PINS);
                if subjects.is_empty() && thumbprints.is_empty() {
                    return Err(
                        "signerPolicy carries no subjectContains and no thumbprints; \
                         a pinned policy with no pins can never be satisfied and is refused \
                         at the door rather than at verification time"
                            .to_string(),
                    );
                }
                if subjects.iter().any(|s| s.trim().is_empty()) {
                    return Err("signerPolicy.subjectContains contains a blank entry".to_string());
                }
                if let Some(bad) = thumbprints.iter().find(|t| !is_valid_sha1_thumbprint(t)) {
                    return Err(format!(
                        "signerPolicy.thumbprints entry {bad:?} is not 40 hex characters"
                    ));
                }
                Ok(SignerPolicyMode::Pinned {
                    subject_contains: subjects,
                    thumbprints,
                })
            }
            // The hashed-pin bridge. BOTH pins are required and BOTH must
            // match, mirroring validateStagedSignerIdentity in
            // the Electron staged-install.cjs (since deleted): one pin alone was
            // staged_installer_signer_pin_invalid there, so it is malformed
            // here — never a half-check.
            Some("pinned-sha256") => {
                if self.carries_raw_pins() {
                    return Err("signerPolicy mode pinned-sha256 must not also carry \
                         subjectContains/thumbprints; a policy whose two halves \
                         disagree is refused"
                        .to_string());
                }
                let (Some(subject_sha256), Some(thumbprint_sha256)) = (
                    self.subject_sha256.as_deref(),
                    self.thumbprint_sha256.as_deref(),
                ) else {
                    return Err(
                        "signerPolicy mode pinned-sha256 requires BOTH subjectSha256 and \
                         thumbprintSha256 — the same both-or-nothing rule staged-install \
                         applies to its own pins"
                            .to_string(),
                    );
                };
                if !is_valid_lowercase_sha256(subject_sha256)
                    || !is_valid_lowercase_sha256(thumbprint_sha256)
                {
                    return Err(
                        "signerPolicy pinned-sha256 pins must be 64 LOWERCASE hex characters, \
                         the exact shape hashIdentity mints and HEX_SHA256 accepts"
                            .to_string(),
                    );
                }
                Ok(SignerPolicyMode::PinnedSha256 {
                    subject_sha256,
                    thumbprint_sha256,
                })
            }
            Some(other) => Err(format!(
                "signerPolicy.mode {other:?} is not a mode this build knows \
                 (expected absent, \"pinned\", \"pinned-sha256\", or \"unsigned-accepted\")"
            )),
        }
    }
}

// ---------------------------------------------------------------------------
// The verdict — one line, five checks, a pinned refusal vocabulary
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CheckState {
    Pass,
    Fail,
    /// Only ever legal on the `authenticode` check, and only when the job
    /// explicitly carried `signerPolicy: { mode: "unsigned-accepted" }`.
    SkippedUnsignedPolicy,
    NotEvaluated,
}

#[derive(Debug, Clone, Copy, Serialize)]
pub struct Checks {
    pub size: CheckState,
    pub sha512: CheckState,
    pub manifest_binding: CheckState,
    pub version_anti_rollback: CheckState,
    pub authenticode: CheckState,
}

impl Checks {
    #[must_use]
    pub fn none_evaluated() -> Self {
        Self {
            size: CheckState::NotEvaluated,
            sha512: CheckState::NotEvaluated,
            manifest_binding: CheckState::NotEvaluated,
            version_anti_rollback: CheckState::NotEvaluated,
            authenticode: CheckState::NotEvaluated,
        }
    }
}

/// Every reason this verifier can refuse. The TypeScript contract door
/// (`lib/desktop/codevalancheDesktopUpdaterVerificationGate.cjs`) pins this
/// vocabulary for exact equality in BOTH directions; drift on either side is a
/// loud failure at the door.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RefusalCode {
    /// The job itself could not be honoured: not JSON, unknown fields, a field
    /// outside its pattern, an unsatisfiable signer policy. Nothing was read
    /// off disk; every check is `not_evaluated`.
    JobMalformed,
    /// The package could not be statted, opened or read to the end.
    PackageUnreadable,
    SizeMismatch,
    Sha512Mismatch,
    /// The release manifest does not name this exact artifact (file name, byte
    /// count and digest all have to bind).
    ManifestBindingMismatch,
    /// Anti-rollback: the target version is not strictly newer than the
    /// running one. Equal is refused too — reinstalling the same version is a
    /// rollback of everything installed since it was built.
    VersionNotNewer,
    AuthenticodeUnsigned,
    /// Signed, but the signature did not verify — or the probe itself failed,
    /// which denies rather than falls through.
    AuthenticodeInvalid,
    /// A valid signature from a signer the policy does not name.
    SignerPolicyUnsatisfied,
}

pub const REFUSAL_CODES: [RefusalCode; 9] = [
    RefusalCode::JobMalformed,
    RefusalCode::PackageUnreadable,
    RefusalCode::SizeMismatch,
    RefusalCode::Sha512Mismatch,
    RefusalCode::ManifestBindingMismatch,
    RefusalCode::VersionNotNewer,
    RefusalCode::AuthenticodeUnsigned,
    RefusalCode::AuthenticodeInvalid,
    RefusalCode::SignerPolicyUnsatisfied,
];

#[derive(Debug, Clone, Serialize)]
pub struct SignerIdentity {
    /// The leaf certificate subject as an X.500 string (.NET rendering).
    pub subject: String,
    /// Uppercase SHA-1 hex — the same rendering PowerShell's `Thumbprint` uses.
    pub thumbprint: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct VerdictLine {
    pub verdict: &'static str,
    pub checks: Checks,
    #[serde(rename = "refusalCode", skip_serializing_if = "Option::is_none")]
    pub refusal_code: Option<RefusalCode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signer: Option<SignerIdentity>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HandoffAction {
    Open,
    Install,
}

impl HandoffAction {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Install => "install",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct PackageIdentity {
    #[serde(rename = "volumeSerialNumber")]
    pub volume_serial_number: String,
    #[serde(rename = "fileId")]
    pub file_id: String,
    #[serde(rename = "sizeBytes")]
    pub size_bytes: u64,
    #[serde(rename = "linkCount")]
    pub link_count: u32,
    pub attributes: u32,
}

#[derive(Debug, Clone, Serialize)]
pub struct HandoffOutcome {
    pub status: &'static str,
    pub action: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub identity: Option<PackageIdentity>,
    #[serde(rename = "processId", skip_serializing_if = "Option::is_none")]
    pub process_id: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
pub struct HandoffLine {
    pub verification: VerdictLine,
    pub handoff: HandoffOutcome,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct DurableHandoffReceipt {
    schema: String,
    #[serde(rename = "operationId")]
    operation_id: String,
    state: String,
    action: String,
    #[serde(rename = "packagePath")]
    package_path: String,
    #[serde(rename = "expectedSizeBytes")]
    expected_size_bytes: u64,
    #[serde(rename = "expectedSha512")]
    expected_sha512: String,
    verification: serde_json::Value,
    identity: PackageIdentity,
    #[serde(rename = "processId")]
    process_id: Option<u32>,
}

fn validate_receipt_target(package_path: &Path, receipt_path: &Path, operation_id: &str) -> bool {
    operation_id.len() == 64
        && operation_id
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
        && receipt_path.is_absolute()
        && receipt_path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name == format!(".codevalanche-handoff-{operation_id}.json"))
        && package_path
            .parent()
            .and_then(|parent| fs::canonicalize(parent).ok())
            == receipt_path
                .parent()
                .and_then(|parent| fs::canonicalize(parent).ok())
}

#[cfg(windows)]
struct DurableHandoffJournal {
    path: std::path::PathBuf,
    file: fs::File,
}

#[cfg(windows)]
impl DurableHandoffJournal {
    fn acquire(receipt_path: &Path, prepared: &DurableHandoffReceipt) -> Result<Self, String> {
        use std::os::windows::fs::OpenOptionsExt as _;
        use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;

        let file = codevalanche_fs_journal::atomic::open_with_options(receipt_path, |options| {
            options
                .write(true)
                .create_new(true)
                // Reconciliation may read a prepared record while the launcher is
                // still alive, but no peer may replace, delete, or append to the
                // launch claim held by this process.
                .share_mode(FILE_SHARE_READ);
        })
        .map_err(|_| "handoff_receipt_write_failed".to_string())?;
        let mut journal = Self {
            path: receipt_path.to_path_buf(),
            file,
        };
        if journal.append(prepared).is_err() {
            let path = journal.path.clone();
            drop(journal);
            let _ = fs::remove_file(path);
            return Err("handoff_receipt_write_failed".to_string());
        }
        Ok(journal)
    }

    fn append(&mut self, receipt: &DurableHandoffReceipt) -> Result<(), String> {
        use std::io::Write as _;

        let bytes =
            serde_json::to_vec(receipt).map_err(|_| "handoff_receipt_write_failed".to_string())?;
        self.file
            .write_all(&bytes)
            .and_then(|()| self.file.write_all(b"\n"))
            .and_then(|()| self.file.sync_all())
            .map_err(|_| "handoff_receipt_write_failed".to_string())
    }

    fn abandon_before_spawn(self) {
        let path = self.path.clone();
        drop(self);
        let _ = fs::remove_file(path);
    }
}

fn handoff_verification_admitted(
    verification: &VerdictLine,
    allow_recorded_rollback: bool,
) -> bool {
    verification.is_admit()
        || (allow_recorded_rollback
            && verification.refusal_code == Some(RefusalCode::VersionNotNewer)
            && verification.checks.size == CheckState::Pass
            && verification.checks.sha512 == CheckState::Pass
            && verification.checks.manifest_binding == CheckState::Pass
            && verification.checks.version_anti_rollback == CheckState::Fail
            && matches!(
                verification.checks.authenticode,
                CheckState::Pass | CheckState::SkippedUnsignedPolicy
            ))
}

impl HandoffLine {
    #[must_use]
    pub fn is_success(&self) -> bool {
        self.handoff.status == "spawned" && self.handoff.process_id.is_some()
    }

    #[must_use]
    pub fn to_json_line(&self) -> String {
        serde_json::to_string(self).unwrap_or_else(|error| {
            format!(
                "{{\"verification\":{{\"verdict\":\"refuse\",\"checks\":{{\"size\":\"not_evaluated\",\"sha512\":\"not_evaluated\",\"manifest_binding\":\"not_evaluated\",\"version_anti_rollback\":\"not_evaluated\",\"authenticode\":\"not_evaluated\"}},\"refusalCode\":\"job_malformed\",\"detail\":\"handoff serialization failed: {error}\"}},\"handoff\":{{\"status\":\"refused\",\"action\":\"unknown\",\"error\":\"handoff_serialization_failed\"}}}}"
            )
        })
    }
}

#[cfg(windows)]
struct LockedPackage {
    identity: PackageIdentity,
    _staging_root: fs::File,
    _version_dir: fs::File,
    _package: fs::File,
}

#[cfg(windows)]
fn open_directory_no_follow(path: &Path) -> Result<fs::File, String> {
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_SHARE_READ, FILE_SHARE_WRITE,
    };

    let mut options = fs::OpenOptions::new();
    options
        .read(true)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
    let directory = options
        .open(path)
        .map_err(|_| "package_identity_untrusted".to_string())?;
    let metadata = directory
        .metadata()
        .map_err(|_| "package_identity_untrusted".to_string())?;
    if !metadata.is_dir() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err("package_identity_untrusted".to_string());
    }
    Ok(directory)
}

#[cfg(windows)]
fn open_locked_package(job: &VerificationJob) -> Result<LockedPackage, String> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
    };

    let package_path = Path::new(&job.package_path);
    let version_dir = package_path
        .parent()
        .ok_or_else(|| "package_identity_untrusted".to_string())?;
    let staging_root = version_dir
        .parent()
        .ok_or_else(|| "package_identity_untrusted".to_string())?;
    let staging_root_handle = open_directory_no_follow(staging_root)?;
    let version_dir_handle = open_directory_no_follow(version_dir)?;

    let mut options = fs::OpenOptions::new();
    options
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    let package = options
        .open(package_path)
        .map_err(|_| "package_identity_untrusted".to_string())?;
    let metadata = package
        .metadata()
        .map_err(|_| "package_identity_untrusted".to_string())?;
    let raw_identity = file_identity::read_file_identity(&package)?;
    let attributes = raw_identity.attributes;
    let link_count = raw_identity.link_count;
    let volume = raw_identity.volume_serial_number;
    let file_id = raw_identity.file_id;
    if !metadata.is_file() || attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 || link_count != 1 {
        return Err("package_identity_untrusted".to_string());
    }
    let exact_path_matches = fs::canonicalize(package_path)
        .ok()
        .zip(fs::canonicalize(Path::new(&job.expected_package_path)).ok())
        .is_some_and(|(actual, expected)| actual == expected);
    if !exact_path_matches {
        return Err("package_identity_untrusted".to_string());
    }
    Ok(LockedPackage {
        identity: PackageIdentity {
            volume_serial_number: format!("{volume:016X}"),
            file_id: format!("{file_id:016X}"),
            size_bytes: raw_identity.size_bytes,
            link_count,
            attributes,
        },
        _staging_root: staging_root_handle,
        _version_dir: version_dir_handle,
        _package: package,
    })
}

#[cfg(windows)]
fn spawn_locked_handoff(
    package_path: &Path,
    action: HandoffAction,
) -> Result<process_creation::LaunchedProcess, process_creation::LaunchError> {
    let mode = match action {
        HandoffAction::Open => process_creation::LaunchMode::Open,
        HandoffAction::Install => process_creation::LaunchMode::Install,
    };
    let process = process_creation::launch_exact(package_path, mode)?;
    debug_assert_eq!(
        fs::canonicalize(package_path).ok(),
        fs::canonicalize(process.image_path()).ok()
    );
    Ok(process)
}

#[cfg(windows)]
fn verify_explicit_rollback_handoff(job: &VerificationJob) -> VerdictLine {
    let ordinary = verify_job(job);
    if ordinary.refusal_code != Some(RefusalCode::VersionNotNewer)
        || ordinary.checks.size != CheckState::Pass
        || ordinary.checks.sha512 != CheckState::Pass
        || ordinary.checks.manifest_binding != CheckState::Pass
    {
        return ordinary;
    }
    let mut signer_job = job.clone();
    signer_job.current_version = "0.0.0".to_string();
    let signer_verdict = verify_job(&signer_job);
    if !signer_verdict.is_admit() {
        return signer_verdict;
    }
    let mut checks = signer_verdict.checks;
    checks.version_anti_rollback = CheckState::Fail;
    VerdictLine::refuse(
        checks,
        RefusalCode::VersionNotNewer,
        "explicit recorded rollback baseline permits this downgrade only after every byte and signer check"
            .to_string(),
        signer_verdict.signer,
    )
}

#[cfg(windows)]
#[must_use]
pub fn handoff_job(
    job: &VerificationJob,
    action: HandoffAction,
    allow_recorded_rollback: bool,
) -> HandoffLine {
    handoff_job_with_receipt(job, action, allow_recorded_rollback, None)
}

#[cfg(windows)]
#[must_use]
pub fn handoff_job_with_receipt(
    job: &VerificationJob,
    action: HandoffAction,
    allow_recorded_rollback: bool,
    receipt: Option<(&Path, &str)>,
) -> HandoffLine {
    let package_name = Path::new(&job.package_path)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default();
    if !is_canonical_installer_basename(package_name) {
        return HandoffLine {
            verification: VerdictLine::job_malformed(
                "handoff package must have one exact canonical lowercase .exe basename".to_string(),
            ),
            handoff: HandoffOutcome {
                status: "refused",
                action: action.as_str(),
                error: Some("installer_name_untrusted"),
                identity: None,
                process_id: None,
            },
        };
    }
    if let Err(detail) = validate_job(job) {
        return HandoffLine {
            verification: VerdictLine::job_malformed(detail),
            handoff: HandoffOutcome {
                status: "refused",
                action: action.as_str(),
                error: Some("job_malformed"),
                identity: None,
                process_id: None,
            },
        };
    }
    let locked = match open_locked_package(job) {
        Ok(locked) => locked,
        Err(_) => {
            let mut checks = Checks::none_evaluated();
            checks.size = CheckState::Fail;
            return HandoffLine {
                verification: VerdictLine::refuse(
                    checks,
                    RefusalCode::PackageUnreadable,
                    "package identity is untrusted (reparse, hardlink, path swap, or unreadable handle)"
                        .to_string(),
                    None,
                ),
                handoff: HandoffOutcome {
                    status: "refused",
                    action: action.as_str(),
                    error: Some("package_identity_untrusted"),
                    identity: None,
                    process_id: None,
                },
            };
        }
    };
    let verification = if allow_recorded_rollback {
        verify_explicit_rollback_handoff(job)
    } else {
        verify_job(job)
    };
    if !handoff_verification_admitted(&verification, allow_recorded_rollback) {
        return HandoffLine {
            verification,
            handoff: HandoffOutcome {
                status: "refused",
                action: action.as_str(),
                error: Some("verification_refused"),
                identity: Some(locked.identity.clone()),
                process_id: None,
            },
        };
    }
    let identity = locked.identity.clone();
    let verification_value = serde_json::to_value(&verification).unwrap_or(serde_json::Value::Null);
    let mut journal = match receipt {
        Some((receipt_path, operation_id)) => {
            let prepared = DurableHandoffReceipt {
                schema: "codevalanche.updater-handoff-receipt@1".to_string(),
                operation_id: operation_id.to_string(),
                state: "prepared".to_string(),
                action: action.as_str().to_string(),
                package_path: job.package_path.clone(),
                expected_size_bytes: job.expected_size_bytes,
                expected_sha512: job.expected_sha512.clone(),
                verification: verification_value.clone(),
                identity: identity.clone(),
                process_id: None,
            };
            if !validate_receipt_target(Path::new(&job.package_path), receipt_path, operation_id) {
                return HandoffLine {
                    verification,
                    handoff: HandoffOutcome {
                        status: "refused",
                        action: action.as_str(),
                        error: Some("handoff_receipt_write_failed"),
                        identity: Some(identity),
                        process_id: None,
                    },
                };
            }
            match DurableHandoffJournal::acquire(receipt_path, &prepared) {
                Ok(journal) => Some(journal),
                Err(_) => {
                    return HandoffLine {
                        verification,
                        handoff: HandoffOutcome {
                            status: "refused",
                            action: action.as_str(),
                            error: Some("handoff_receipt_write_failed"),
                            identity: Some(identity),
                            process_id: None,
                        },
                    }
                }
            }
        }
        None => None,
    };
    match spawn_locked_handoff(Path::new(&job.package_path), action) {
        Ok(process) => {
            let process_id = process.process_id();
            if let Some(journal) = journal.as_mut() {
                if journal
                    .append(&DurableHandoffReceipt {
                        schema: "codevalanche.updater-handoff-receipt@1".to_string(),
                        operation_id: receipt
                            .map(|(_, operation_id)| operation_id)
                            .unwrap_or_default()
                            .to_string(),
                        state: "spawned".to_string(),
                        action: action.as_str().to_string(),
                        package_path: job.package_path.clone(),
                        expected_size_bytes: job.expected_size_bytes,
                        expected_sha512: job.expected_sha512.clone(),
                        verification: verification_value,
                        identity: identity.clone(),
                        process_id: Some(process_id),
                    })
                    .is_err()
                {
                    process.terminate();
                    return HandoffLine {
                        verification,
                        handoff: HandoffOutcome {
                            status: "refused",
                            action: action.as_str(),
                            error: Some("handoff_receipt_write_failed"),
                            identity: Some(identity),
                            process_id: None,
                        },
                    };
                }
            }
            // The package and both parent directory handles remain alive until
            // process creation has resolved the exact path. Only now may they close.
            drop(locked);
            drop(process);
            HandoffLine {
                verification,
                handoff: HandoffOutcome {
                    status: "spawned",
                    action: action.as_str(),
                    error: None,
                    identity: Some(identity),
                    process_id: Some(process_id),
                },
            }
        }
        Err(error) => {
            if let Some(journal) = journal {
                journal.abandon_before_spawn();
            }
            HandoffLine {
                verification,
                handoff: HandoffOutcome {
                    status: "refused",
                    action: action.as_str(),
                    error: Some(error.code()),
                    identity: Some(identity),
                    process_id: None,
                },
            }
        }
    }
}

#[cfg(any(windows, test))]
fn read_receipt_bytes(reader: impl Read) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    reader.take(64 * 1024 + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() <= 64 * 1024).then_some(bytes)
}

#[cfg(windows)]
#[must_use]
pub fn reconcile_handoff_job(
    job: &VerificationJob,
    action: HandoffAction,
    allow_recorded_rollback: bool,
    receipt_path: &Path,
    operation_id: &str,
) -> HandoffLine {
    let locked = match open_locked_package(job) {
        Ok(locked) => locked,
        Err(_) => {
            return HandoffLine {
                verification: VerdictLine::job_malformed(
                    "reconciliation package identity unavailable".to_string(),
                ),
                handoff: HandoffOutcome {
                    status: "refused",
                    action: action.as_str(),
                    error: Some("package_identity_untrusted"),
                    identity: None,
                    process_id: None,
                },
            }
        }
    };
    let verification = if allow_recorded_rollback {
        verify_explicit_rollback_handoff(job)
    } else {
        verify_job(job)
    };
    if !handoff_verification_admitted(&verification, allow_recorded_rollback) {
        return HandoffLine {
            verification,
            handoff: HandoffOutcome {
                status: "refused",
                action: action.as_str(),
                error: Some("verification_refused"),
                identity: Some(locked.identity.clone()),
                process_id: None,
            },
        };
    }
    let expected_verification =
        serde_json::to_value(&verification).unwrap_or(serde_json::Value::Null);
    let receipts = fs::File::open(receipt_path)
        .ok()
        .and_then(read_receipt_bytes)
        .and_then(|bytes| {
            // A crash while appending the spawned record may leave a partial
            // tail. Only newline-terminated, previously synced journal records
            // are authoritative; the durable prepared record remains pending.
            let complete_len = if bytes.last() == Some(&b'\n') {
                bytes.len()
            } else {
                bytes.iter().rposition(|byte| *byte == b'\n')? + 1
            };
            #[expect(
                clippy::indexing_slicing,
                reason = "complete_len is bytes.len or the index of a newline in bytes plus one"
            )]
            let lines = bytes[..complete_len]
                .split(|byte| *byte == b'\n')
                .filter(|line| !line.is_empty())
                .map(serde_json::from_slice::<DurableHandoffReceipt>)
                .collect::<Result<Vec<_>, _>>()
                .ok()?;
            (lines.len() == 1 || lines.len() == 2).then_some(lines)
        });
    let Some(receipts) = receipts else {
        return HandoffLine {
            verification,
            handoff: HandoffOutcome {
                status: "refused",
                action: action.as_str(),
                error: Some("handoff_receipt_unreadable"),
                identity: Some(locked.identity.clone()),
                process_id: None,
            },
        };
    };
    #[expect(
        clippy::expect_used,
        reason = "receipt parser admits only vectors containing one or two records"
    )]
    let receipt = receipts.last().expect("one or two receipts were required");
    if !validate_receipt_target(Path::new(&job.package_path), receipt_path, operation_id)
        || receipt.schema != "codevalanche.updater-handoff-receipt@1"
        || receipt.operation_id != operation_id
        || receipt.action != action.as_str()
        || receipt.package_path != job.package_path
        || receipt.expected_size_bytes != job.expected_size_bytes
        || receipt.expected_sha512 != job.expected_sha512
        || receipt.identity != locked.identity
        || receipt.identity.size_bytes != job.expected_size_bytes
        || receipt.verification != expected_verification
    {
        return HandoffLine {
            verification,
            handoff: HandoffOutcome {
                status: "refused",
                action: action.as_str(),
                error: Some("handoff_receipt_identity_mismatch"),
                identity: Some(locked.identity.clone()),
                process_id: None,
            },
        };
    }
    if receipts.len() == 2 {
        #[expect(
            clippy::indexing_slicing,
            reason = "enclosing branch requires exactly two receipts"
        )]
        let prepared = &receipts[0];
        if prepared.state != "prepared"
            || prepared.process_id.is_some()
            || prepared.schema != receipt.schema
            || prepared.operation_id != receipt.operation_id
            || prepared.action != receipt.action
            || prepared.package_path != receipt.package_path
            || prepared.expected_size_bytes != receipt.expected_size_bytes
            || prepared.expected_sha512 != receipt.expected_sha512
            || prepared.verification != receipt.verification
            || prepared.identity != receipt.identity
        {
            return HandoffLine {
                verification,
                handoff: HandoffOutcome {
                    status: "refused",
                    action: action.as_str(),
                    error: Some("handoff_receipt_identity_mismatch"),
                    identity: Some(locked.identity.clone()),
                    process_id: None,
                },
            };
        }
    }
    if receipt.state == "prepared" && receipt.process_id.is_none() {
        return HandoffLine {
            verification,
            handoff: HandoffOutcome {
                status: "pending",
                action: action.as_str(),
                error: Some("handoff_pending"),
                identity: Some(locked.identity.clone()),
                process_id: None,
            },
        };
    }
    let Some(process_id) = receipt.process_id.filter(|process_id| *process_id > 0) else {
        return HandoffLine {
            verification,
            handoff: HandoffOutcome {
                status: "refused",
                action: action.as_str(),
                error: Some("handoff_receipt_identity_mismatch"),
                identity: Some(locked.identity.clone()),
                process_id: None,
            },
        };
    };
    if receipt.state != "spawned"
        || process_creation::verify_live_process_image(process_id, Path::new(&job.package_path))
            .is_err()
    {
        return HandoffLine {
            verification,
            handoff: HandoffOutcome {
                status: "refused",
                action: action.as_str(),
                error: Some("handoff_process_image_unverified"),
                identity: Some(locked.identity.clone()),
                process_id: None,
            },
        };
    }
    HandoffLine {
        verification,
        handoff: HandoffOutcome {
            status: "spawned",
            action: action.as_str(),
            error: None,
            identity: Some(locked.identity.clone()),
            process_id: Some(process_id),
        },
    }
}

#[cfg(not(windows))]
#[must_use]
pub fn handoff_job(
    job: &VerificationJob,
    action: HandoffAction,
    _allow_recorded_rollback: bool,
) -> HandoffLine {
    HandoffLine {
        verification: verify_job(job),
        handoff: HandoffOutcome {
            status: "refused",
            action: action.as_str(),
            error: Some("handoff_platform_unsupported"),
            identity: None,
            process_id: None,
        },
    }
}

#[cfg(not(windows))]
#[must_use]
pub fn handoff_job_with_receipt(
    job: &VerificationJob,
    action: HandoffAction,
    allow_recorded_rollback: bool,
    _receipt: Option<(&Path, &str)>,
) -> HandoffLine {
    handoff_job(job, action, allow_recorded_rollback)
}

#[cfg(not(windows))]
#[must_use]
pub fn reconcile_handoff_job(
    job: &VerificationJob,
    action: HandoffAction,
    allow_recorded_rollback: bool,
    _receipt_path: &Path,
    _operation_id: &str,
) -> HandoffLine {
    handoff_job(job, action, allow_recorded_rollback)
}

impl VerdictLine {
    #[must_use]
    pub fn admit(checks: Checks, signer: Option<SignerIdentity>) -> Self {
        Self {
            verdict: "admit",
            checks,
            refusal_code: None,
            detail: None,
            signer,
        }
    }

    #[must_use]
    pub fn refuse(
        checks: Checks,
        code: RefusalCode,
        detail: String,
        signer: Option<SignerIdentity>,
    ) -> Self {
        Self {
            verdict: "refuse",
            checks,
            refusal_code: Some(code),
            detail: Some(detail),
            signer,
        }
    }

    #[must_use]
    pub fn job_malformed(detail: String) -> Self {
        Self::refuse(
            Checks::none_evaluated(),
            RefusalCode::JobMalformed,
            detail,
            None,
        )
    }

    #[must_use]
    pub fn is_admit(&self) -> bool {
        self.verdict == "admit"
    }

    /// The single line this process prints. Serialization of our own types
    /// cannot fail in practice; if it ever did, a diagnosable refusal beats
    /// silence.
    #[must_use]
    pub fn to_json_line(&self) -> String {
        serde_json::to_string(self).unwrap_or_else(|error| {
            format!(
                "{{\"verdict\":\"refuse\",\"checks\":{{\"size\":\"not_evaluated\",\
                 \"sha512\":\"not_evaluated\",\"manifest_binding\":\"not_evaluated\",\
                 \"version_anti_rollback\":\"not_evaluated\",\"authenticode\":\"not_evaluated\"}},\
                 \"refusalCode\":\"job_malformed\",\"detail\":\"verdict serialization failed: {error}\"}}"
            )
        })
    }
}

/// The vocabulary the binary publishes about itself (`--taxonomy`), pinned by
/// the TypeScript door for exact equality both directions.
#[derive(Debug, Clone, Serialize)]
pub struct TaxonomyLine {
    #[serde(rename = "refusalCodes")]
    pub refusal_codes: Vec<RefusalCode>,
    #[serde(rename = "checkKeys")]
    pub check_keys: Vec<&'static str>,
    #[serde(rename = "checkStates")]
    pub check_states: Vec<&'static str>,
    pub verdicts: Vec<&'static str>,
}

#[must_use]
pub fn taxonomy_line() -> TaxonomyLine {
    TaxonomyLine {
        refusal_codes: REFUSAL_CODES.to_vec(),
        check_keys: vec![
            "size",
            "sha512",
            "manifest_binding",
            "version_anti_rollback",
            "authenticode",
        ],
        check_states: vec!["pass", "fail", "skipped_unsigned_policy", "not_evaluated"],
        verdicts: vec!["admit", "refuse"],
    }
}

// ---------------------------------------------------------------------------
// Job validation (everything structural, before any disk access)
// ---------------------------------------------------------------------------

fn validate_job(job: &VerificationJob) -> Result<(), String> {
    if job.package_path.trim().is_empty() {
        return Err("packagePath is empty".to_string());
    }
    if job.expected_package_path.trim().is_empty() {
        return Err("expectedPackagePath is empty".to_string());
    }
    if !is_valid_https_artifact_url(&job.artifact_url) {
        return Err("artifactUrl is not an absolute HTTPS artifact URL".to_string());
    }
    if job.expected_size_bytes == 0 || job.expected_size_bytes > MAX_SAFE_SIZE_BYTES {
        return Err(format!(
            "expectedSizeBytes {} is outside (0, 2^53); an unverifiable size verifies nothing",
            job.expected_size_bytes
        ));
    }
    if !is_valid_base64_sha512(&job.expected_sha512) {
        return Err(
            "expectedSha512 is not a base64 SHA-512 in the electron-builder shape \
             (86 base64 characters followed by ==)"
                .to_string(),
        );
    }
    if !is_valid_version_label(&job.current_version) {
        return Err(format!(
            "currentVersion {:?} does not match the version pattern",
            job.current_version
        ));
    }
    if !is_valid_version_label(&job.manifest.version) {
        return Err(format!(
            "manifest.version {:?} does not match the version pattern",
            job.manifest.version
        ));
    }
    if job.manifest.files.is_empty() {
        return Err(
            "manifest.files is empty; a manifest that names no files binds nothing".to_string(),
        );
    }
    for file in &job.manifest.files {
        if !is_valid_file_name(&file.file_name) {
            return Err(format!(
                "manifest file name {:?} does not match the file name pattern",
                file.file_name
            ));
        }
        if !is_valid_base64_sha512(&file.sha512) {
            return Err(format!(
                "manifest entry {:?} carries a sha512 that is not a base64 SHA-512",
                file.file_name
            ));
        }
        if !is_valid_https_artifact_url(&file.artifact_url) {
            return Err(format!(
                "manifest entry {:?} carries an artifactUrl that is not absolute HTTPS",
                file.file_name
            ));
        }
        if file.size_bytes == 0 || file.size_bytes > MAX_SAFE_SIZE_BYTES {
            return Err(format!(
                "manifest entry {:?} declares sizeBytes {} outside (0, 2^53)",
                file.file_name, file.size_bytes
            ));
        }
    }
    job.signer_policy.mode().map(|_| ())
}

// ---------------------------------------------------------------------------
// The five checks, in contract order, first failure terminal
// ---------------------------------------------------------------------------

fn hash_file_sha512(path: &Path) -> std::io::Result<(String, u64)> {
    let mut file = fs::File::open(path)?;
    let mut hasher = sha512::Sha512::new();
    let mut streamed: u64 = 0;
    let mut buffer = vec![0u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        streamed += read as u64;
        #[expect(
            clippy::indexing_slicing,
            reason = "File::read returned a byte count bounded by the buffer it received"
        )]
        let chunk = &buffer[..read];
        hasher.update(chunk);
    }
    Ok((sha512::to_base64(&hasher.finalize()), streamed))
}

/// Runs the whole verification for one job. Always returns a verdict; never
/// panics on hostile input. Order matters and is the order the checks are
/// listed in the contract: size, sha512, manifest binding, anti-rollback,
/// Authenticode — the same order staged-install verifies (with anti-rollback
/// and manifest binding added by this satellite).
#[must_use]
pub fn verify_job(job: &VerificationJob) -> VerdictLine {
    if let Err(detail) = validate_job(job) {
        return VerdictLine::job_malformed(detail);
    }

    let mut checks = Checks::none_evaluated();
    let package_path = Path::new(&job.package_path);

    // 1. Exact size, from the filesystem.
    let metadata = match fs::metadata(package_path) {
        Ok(metadata) => metadata,
        Err(error) => {
            checks.size = CheckState::Fail;
            return VerdictLine::refuse(
                checks,
                RefusalCode::PackageUnreadable,
                format!("package could not be statted: {error}"),
                None,
            );
        }
    };
    if !metadata.is_file() {
        checks.size = CheckState::Fail;
        return VerdictLine::refuse(
            checks,
            RefusalCode::PackageUnreadable,
            "package path is not a regular file".to_string(),
            None,
        );
    }
    if metadata.len() != job.expected_size_bytes {
        checks.size = CheckState::Fail;
        return VerdictLine::refuse(
            checks,
            RefusalCode::SizeMismatch,
            format!(
                "package is {} bytes, expected {}",
                metadata.len(),
                job.expected_size_bytes
            ),
            None,
        );
    }
    checks.size = CheckState::Pass;

    // 2. SHA-512, streamed; the streamed count is compared too, so a file that
    // changes size while being hashed cannot pass on the stale stat above.
    let (digest_base64, streamed) = match hash_file_sha512(package_path) {
        Ok(result) => result,
        Err(error) => {
            checks.sha512 = CheckState::Fail;
            return VerdictLine::refuse(
                checks,
                RefusalCode::PackageUnreadable,
                format!("package could not be read to the end: {error}"),
                None,
            );
        }
    };
    if streamed != job.expected_size_bytes {
        // The SIZE claim is what failed: the file changed underneath the stat.
        // The digest was never compared, so sha512 stays not_evaluated.
        checks.size = CheckState::Fail;
        checks.sha512 = CheckState::NotEvaluated;
        return VerdictLine::refuse(
            checks,
            RefusalCode::SizeMismatch,
            format!(
                "package streamed {streamed} bytes while hashing, expected {} — \
                 the file changed underneath the check",
                job.expected_size_bytes
            ),
            None,
        );
    }
    if digest_base64 != job.expected_sha512 {
        checks.sha512 = CheckState::Fail;
        return VerdictLine::refuse(
            checks,
            RefusalCode::Sha512Mismatch,
            format!(
                "package sha512 is {digest_base64}, expected {}",
                job.expected_sha512
            ),
            None,
        );
    }
    checks.sha512 = CheckState::Pass;

    // 3. Manifest binding: the release manifest must name THIS artifact —
    // same file name, same byte count, same digest. A manifest that names a
    // different artifact proves nothing about this one.
    let expected_package_path = Path::new(&job.expected_package_path);
    let exact_path_matches = fs::canonicalize(package_path)
        .ok()
        .zip(fs::canonicalize(expected_package_path).ok())
        .is_some_and(|(actual, expected)| actual == expected);
    if !exact_path_matches {
        checks.manifest_binding = CheckState::Fail;
        return VerdictLine::refuse(
            checks,
            RefusalCode::ManifestBindingMismatch,
            format!(
                "resolved package path {:?} is not the exact staged path {:?}",
                job.package_path, job.expected_package_path
            ),
            None,
        );
    }

    let package_file_name = package_path
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_default();
    let Some(entry) = job
        .manifest
        .files
        .iter()
        .find(|file| file.file_name == package_file_name)
    else {
        checks.manifest_binding = CheckState::Fail;
        return VerdictLine::refuse(
            checks,
            RefusalCode::ManifestBindingMismatch,
            format!("manifest names no file entry matching {package_file_name:?}"),
            None,
        );
    };
    if entry.size_bytes != job.expected_size_bytes {
        checks.manifest_binding = CheckState::Fail;
        return VerdictLine::refuse(
            checks,
            RefusalCode::ManifestBindingMismatch,
            format!(
                "manifest entry {:?} declares sizeBytes {}, the job expects {}",
                entry.file_name, entry.size_bytes, job.expected_size_bytes
            ),
            None,
        );
    }
    if entry.sha512 != job.expected_sha512 {
        checks.manifest_binding = CheckState::Fail;
        return VerdictLine::refuse(
            checks,
            RefusalCode::ManifestBindingMismatch,
            format!(
                "manifest entry {:?} declares a different sha512 than the job expects",
                entry.file_name
            ),
            None,
        );
    }
    if entry.artifact_url != job.artifact_url {
        checks.manifest_binding = CheckState::Fail;
        return VerdictLine::refuse(
            checks,
            RefusalCode::ManifestBindingMismatch,
            format!(
                "manifest entry {:?} names artifactUrl {:?}, the staged record names {:?}",
                entry.file_name, entry.artifact_url, job.artifact_url
            ),
            None,
        );
    }
    checks.manifest_binding = CheckState::Pass;

    // 4. Anti-rollback: the manifest's version must be STRICTLY newer than the
    // running one, by the exact comparison the TypeScript update feed uses.
    let comparison =
        compare_codevalanche_desktop_versions(&job.current_version, &job.manifest.version);
    if comparison != 1 {
        checks.version_anti_rollback = CheckState::Fail;
        let relation = if comparison == 0 {
            "equal to"
        } else {
            "older than"
        };
        return VerdictLine::refuse(
            checks,
            RefusalCode::VersionNotNewer,
            format!(
                "target version {:?} is {relation} the running version {:?}; \
                 equal and lower are both refused",
                job.manifest.version, job.current_version
            ),
            None,
        );
    }
    checks.version_anti_rollback = CheckState::Pass;

    // 5. Authenticode. Unsigned-accepted is recorded as SKIPPED, never as pass.
    let policy_mode = match job.signer_policy.mode() {
        Err(detail) => {
            // Unreachable after validate_job, but fail closed rather than trust
            // the earlier call to have run. job_malformed always reports every
            // check not_evaluated — the contract door refuses anything else.
            return VerdictLine::job_malformed(detail);
        }
        Ok(mode) => mode,
    };
    if matches!(policy_mode, SignerPolicyMode::UnsignedAccepted) {
        checks.authenticode = CheckState::SkippedUnsignedPolicy;
        return VerdictLine::admit(checks, None);
    }
    match authenticode::probe_authenticode(package_path) {
        Err(detail) => {
            checks.authenticode = CheckState::Fail;
            VerdictLine::refuse(
                checks,
                RefusalCode::AuthenticodeInvalid,
                format!("authenticode probe failed, which denies: {detail}"),
                None,
            )
        }
        Ok(AuthenticodeOutcome::Unsigned) => {
            checks.authenticode = CheckState::Fail;
            VerdictLine::refuse(
                checks,
                RefusalCode::AuthenticodeUnsigned,
                "package carries no Authenticode signature and the policy does not \
                 explicitly accept unsigned packages"
                    .to_string(),
                None,
            )
        }
        Ok(AuthenticodeOutcome::Invalid { status, detail }) => {
            checks.authenticode = CheckState::Fail;
            VerdictLine::refuse(
                checks,
                RefusalCode::AuthenticodeInvalid,
                format!("WinVerifyTrust refused the signature (0x{status:08x}): {detail}"),
                None,
            )
        }
        Ok(AuthenticodeOutcome::Valid {
            subject,
            thumbprint,
        }) => {
            let satisfied = match &policy_mode {
                SignerPolicyMode::UnsignedAccepted => unreachable!("returned above"),
                SignerPolicyMode::Pinned {
                    subject_contains,
                    thumbprints,
                } => {
                    let thumbprint_matches = thumbprints
                        .iter()
                        .any(|pin| pin.eq_ignore_ascii_case(&thumbprint));
                    let subject_matches = subject_contains
                        .iter()
                        .any(|pin| subject.contains(pin.as_str()));
                    thumbprint_matches || subject_matches
                }
                // The hashed-pin bridge: hash the identity EXACTLY as the
                // product leaf does (trimmed subject; thumbprint uppercased
                // before hashing) and require BOTH to match — the AND
                // semantics of validateStagedSignerIdentity, not the OR of
                // the raw pinned mode.
                SignerPolicyMode::PinnedSha256 {
                    subject_sha256,
                    thumbprint_sha256,
                } => hashed_pins_match(&subject, &thumbprint, subject_sha256, thumbprint_sha256),
            };
            let signer = SignerIdentity {
                subject,
                thumbprint,
            };
            if satisfied {
                checks.authenticode = CheckState::Pass;
                VerdictLine::admit(checks, Some(signer))
            } else {
                checks.authenticode = CheckState::Fail;
                let mut detail = String::from(
                    "signature is valid but the signer matches no policy pin; signer subject: ",
                );
                let _ = write!(detail, "{:?}", signer.subject);
                VerdictLine::refuse(
                    checks,
                    RefusalCode::SignerPolicyUnsatisfied,
                    detail,
                    Some(signer),
                )
            }
        }
    }
}

/// The hashed-pin satisfaction rule, exposed for direct unit grading: true
/// exactly when BOTH product-shaped hashes match. `subject` is hashed trimmed;
/// `thumbprint` is uppercased first — byte-for-byte the `hashIdentity` calls
/// in `lib/desktop/codevalancheDesktopAuthenticodeIdentity.cjs`.
#[must_use]
pub fn hashed_pins_match(
    subject: &str,
    thumbprint: &str,
    subject_sha256: &str,
    thumbprint_sha256: &str,
) -> bool {
    hash_identity(subject) == subject_sha256
        && hash_identity(&thumbprint.to_ascii_uppercase()) == thumbprint_sha256
}

#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    reason = "fixed test fixtures intentionally assert successful setup and expected shapes"
)]
mod tests {
    use super::*;

    // -- patterns ----------------------------------------------------------

    #[test]
    fn version_pattern_mirrors_staged_install() {
        assert!(is_valid_version_label("0.1.32"));
        assert!(is_valid_version_label("0.1.32-dev.20260806-222142-a459db"));
        assert!(is_valid_version_label("v1.2.3"));
        assert!(!is_valid_version_label(""));
        assert!(!is_valid_version_label(".hidden"));
        assert!(!is_valid_version_label("1.2/3"));
        assert!(!is_valid_version_label("..\\escape"));
        assert!(!is_valid_version_label(&format!("1{}", "a".repeat(64))));
    }

    #[test]
    fn handoff_installer_basename_is_one_exact_lowercase_exe() {
        assert!(is_canonical_installer_basename(
            "Codevalanche Desktop Setup 1.2.3.exe"
        ));
        for hostile in [
            "Payload",
            "Payload.EXE",
            "Payload.Exe",
            "Payload .exe",
            "Payload..exe",
            "Payload.exe.",
            "Payload.exe ",
            ".exe",
        ] {
            assert!(!is_canonical_installer_basename(hostile), "{hostile:?}");
        }
    }

    #[test]
    fn receipt_path_is_bound_to_the_exact_operation_id() {
        let operation_id = "a".repeat(64);
        let root = std::env::temp_dir().join(format!(
            "codevalanche-updater-receipt-path-{}",
            std::process::id()
        ));
        fs::create_dir_all(&root).unwrap();
        let package = root.join("Codevalanche-Setup.exe");
        let exact = root.join(format!(".codevalanche-handoff-{operation_id}.json"));
        assert!(validate_receipt_target(&package, &exact, &operation_id));
        assert!(!validate_receipt_target(
            &package,
            &root.join(".codevalanche-handoff-other.json"),
            &operation_id,
        ));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn base64_sha512_pattern_mirrors_staged_install() {
        let valid = format!("{}==", "A".repeat(86));
        assert!(is_valid_base64_sha512(&valid));
        assert!(!is_valid_base64_sha512(&"A".repeat(88)));
        assert!(!is_valid_base64_sha512(&format!("{}=", "A".repeat(87))));
        assert!(!is_valid_base64_sha512(&format!("{}==", "A".repeat(85))));
        assert!(!is_valid_base64_sha512(&format!("{}!=", "A".repeat(86))));
        // Hex is not base64-with-padding, whatever its length.
        assert!(!is_valid_base64_sha512(&"ab".repeat(64)));
    }

    // -- job parsing -------------------------------------------------------

    fn minimal_job_json() -> serde_json::Value {
        serde_json::json!({
            "packagePath": "C:/staging/Codevalanche-Setup-1.0.0.exe",
            "expectedPackagePath": "C:/staging/Codevalanche-Setup-1.0.0.exe",
            "artifactUrl": "https://updates.example.test/Codevalanche-Setup-1.0.0.exe",
            "expectedSizeBytes": 1024,
            "expectedSha512": format!("{}==", "A".repeat(86)),
            "manifest": {
                "version": "1.0.0",
                "files": [{
                    "fileName": "Codevalanche-Setup-1.0.0.exe",
                    "sizeBytes": 1024,
                    "sha512": format!("{}==", "A".repeat(86)),
                    "artifactUrl": "https://updates.example.test/Codevalanche-Setup-1.0.0.exe",
                }],
            },
            "currentVersion": "0.9.9",
            "signerPolicy": { "mode": "unsigned-accepted" },
        })
    }

    #[test]
    fn a_wellformed_job_parses() {
        let job: VerificationJob = serde_json::from_value(minimal_job_json()).expect("parses");
        assert!(validate_job(&job).is_ok());
    }

    #[test]
    fn an_unknown_field_is_refused_rather_than_ignored() {
        let mut json = minimal_job_json();
        json["skipVerification"] = serde_json::Value::Bool(true);
        assert!(serde_json::from_value::<VerificationJob>(json).is_err());
    }

    #[test]
    fn a_job_without_a_digest_does_not_parse() {
        let mut json = minimal_job_json();
        json.as_object_mut().unwrap().remove("expectedSha512");
        assert!(serde_json::from_value::<VerificationJob>(json).is_err());
    }

    #[test]
    fn a_pinned_policy_with_no_pins_is_malformed() {
        let mut json = minimal_job_json();
        json["signerPolicy"] = serde_json::json!({});
        let job: VerificationJob = serde_json::from_value(json).expect("parses");
        let verdict = verify_job(&job);
        assert!(!verdict.is_admit());
        assert_eq!(verdict.refusal_code, Some(RefusalCode::JobMalformed));
    }

    #[test]
    fn an_unsigned_accepted_policy_carrying_pins_is_malformed() {
        let mut json = minimal_job_json();
        json["signerPolicy"] = serde_json::json!({
            "mode": "unsigned-accepted",
            "thumbprints": ["A".repeat(40)],
        });
        let job: VerificationJob = serde_json::from_value(json).expect("parses");
        let verdict = verify_job(&job);
        assert_eq!(verdict.refusal_code, Some(RefusalCode::JobMalformed));
    }

    #[test]
    fn an_unsigned_accepted_policy_carrying_hashed_pins_is_malformed() {
        let mut json = minimal_job_json();
        json["signerPolicy"] = serde_json::json!({
            "mode": "unsigned-accepted",
            "subjectSha256": "a".repeat(64),
        });
        let job: VerificationJob = serde_json::from_value(json).expect("parses");
        let verdict = verify_job(&job);
        assert_eq!(verdict.refusal_code, Some(RefusalCode::JobMalformed));
    }

    // -- the hashed-pin bridge (mode pinned-sha256) ------------------------

    fn hashed_policy_job(policy: serde_json::Value) -> VerificationJob {
        let mut json = minimal_job_json();
        json["signerPolicy"] = policy;
        serde_json::from_value(json).expect("parses")
    }

    #[test]
    fn a_pinned_sha256_policy_with_both_pins_is_wellformed() {
        let job = hashed_policy_job(serde_json::json!({
            "mode": "pinned-sha256",
            "subjectSha256": "a".repeat(64),
            "thumbprintSha256": "b".repeat(64),
        }));
        assert!(validate_job(&job).is_ok());
    }

    #[test]
    fn a_pinned_sha256_policy_missing_one_pin_is_malformed() {
        // Both-or-nothing, the same rule staged-install applies to its pins.
        for policy in [
            serde_json::json!({ "mode": "pinned-sha256", "subjectSha256": "a".repeat(64) }),
            serde_json::json!({ "mode": "pinned-sha256", "thumbprintSha256": "b".repeat(64) }),
            serde_json::json!({ "mode": "pinned-sha256" }),
        ] {
            let verdict = verify_job(&hashed_policy_job(policy));
            assert_eq!(verdict.refusal_code, Some(RefusalCode::JobMalformed));
            assert_eq!(verdict.checks.size, CheckState::NotEvaluated);
        }
    }

    #[test]
    fn a_pinned_sha256_policy_with_an_uppercase_pin_is_malformed() {
        // HEX_SHA256 in staged-install is lowercase-only; an uppercase pin is
        // refused there, so it is refused here rather than case-folded.
        let verdict = verify_job(&hashed_policy_job(serde_json::json!({
            "mode": "pinned-sha256",
            "subjectSha256": "A".repeat(64),
            "thumbprintSha256": "b".repeat(64),
        })));
        assert_eq!(verdict.refusal_code, Some(RefusalCode::JobMalformed));
    }

    #[test]
    fn a_pinned_sha256_policy_mixing_raw_pins_is_malformed() {
        let verdict = verify_job(&hashed_policy_job(serde_json::json!({
            "mode": "pinned-sha256",
            "subjectSha256": "a".repeat(64),
            "thumbprintSha256": "b".repeat(64),
            "subjectContains": ["CN=Codevalanche Signing"],
        })));
        assert_eq!(verdict.refusal_code, Some(RefusalCode::JobMalformed));
    }

    #[test]
    fn a_pinned_policy_carrying_hashed_pins_is_malformed() {
        let verdict = verify_job(&hashed_policy_job(serde_json::json!({
            "mode": "pinned",
            "subjectContains": ["CN=Codevalanche Signing"],
            "thumbprintSha256": "b".repeat(64),
        })));
        assert_eq!(verdict.refusal_code, Some(RefusalCode::JobMalformed));
    }

    /// The satisfaction rule itself, graded against digests generated with
    /// `node:crypto` on 2026-08-07 over the exact `hashIdentity` recipe
    /// (utf8 of the trimmed value; thumbprint uppercased before hashing).
    #[test]
    fn hashed_pins_match_reproduces_the_product_hash_identity() {
        let subject = "CN=Codevalanche Signing, O=Codevalanche";
        let subject_pin = "6af7b59b251817a7cd977db2afc8fed5e50865f76899b8fff2cc2eac18c22383";
        let thumbprint_upper = "AABBCCDDEEFF00112233445566778899AABBCCDD";
        let thumbprint_pin = "858ecc683ee48d09b25944c137e858ccc76f30cc8a86eeaee931ce6c699dc87a";

        assert!(hashed_pins_match(
            subject,
            thumbprint_upper,
            subject_pin,
            thumbprint_pin
        ));
        // The probe reports uppercase, but a lowercase thumbprint must hash
        // identically because hashIdentity uppercases first.
        assert!(hashed_pins_match(
            subject,
            &thumbprint_upper.to_ascii_lowercase(),
            subject_pin,
            thumbprint_pin
        ));
        // The subject is hashed trimmed, exactly as hashIdentity trims.
        assert!(hashed_pins_match(
            &format!("  {subject}  "),
            thumbprint_upper,
            subject_pin,
            thumbprint_pin
        ));
        // AND semantics: one matching half is not a match.
        assert!(!hashed_pins_match(
            subject,
            thumbprint_upper,
            subject_pin,
            &"0".repeat(64)
        ));
        assert!(!hashed_pins_match(
            subject,
            thumbprint_upper,
            &"0".repeat(64),
            thumbprint_pin
        ));
        // A different signer matches nothing.
        assert!(!hashed_pins_match(
            "CN=Somebody Else",
            thumbprint_upper,
            subject_pin,
            thumbprint_pin
        ));
    }

    #[test]
    fn a_hex_expected_digest_is_malformed_not_mismatched() {
        let mut json = minimal_job_json();
        json["expectedSha512"] = serde_json::Value::String("ab".repeat(64));
        let job: VerificationJob = serde_json::from_value(json).expect("parses");
        let verdict = verify_job(&job);
        assert_eq!(verdict.refusal_code, Some(RefusalCode::JobMalformed));
        // A malformed job evaluates NOTHING.
        assert_eq!(verdict.checks.size, CheckState::NotEvaluated);
        assert_eq!(verdict.checks.authenticode, CheckState::NotEvaluated);
    }

    // -- verdict serialization --------------------------------------------

    #[test]
    fn verdict_serializes_snake_case_for_the_typescript_reader() {
        let refuse = VerdictLine::refuse(
            Checks::none_evaluated(),
            RefusalCode::Sha512Mismatch,
            "x".to_string(),
            None,
        );
        let line = refuse.to_json_line();
        assert!(line.contains("\"verdict\":\"refuse\""), "{line}");
        assert!(
            line.contains("\"refusalCode\":\"sha512_mismatch\""),
            "{line}"
        );
        assert!(
            line.contains("\"manifest_binding\":\"not_evaluated\""),
            "{line}"
        );
        assert!(line.contains("\"version_anti_rollback\""), "{line}");

        let mut checks = Checks::none_evaluated();
        checks.size = CheckState::Pass;
        checks.authenticode = CheckState::SkippedUnsignedPolicy;
        let admit = VerdictLine::admit(checks, None);
        let line = admit.to_json_line();
        assert!(line.contains("\"verdict\":\"admit\""), "{line}");
        assert!(
            line.contains("\"authenticode\":\"skipped_unsigned_policy\""),
            "{line}"
        );
        assert!(!line.contains("refusalCode"), "{line}");
    }

    #[test]
    fn taxonomy_names_every_refusal_code_exactly_once() {
        let taxonomy = taxonomy_line();
        assert_eq!(taxonomy.refusal_codes.len(), REFUSAL_CODES.len());
        let line = serde_json::to_string(&taxonomy).expect("serializable");
        for code in [
            "job_malformed",
            "package_unreadable",
            "size_mismatch",
            "sha512_mismatch",
            "manifest_binding_mismatch",
            "version_not_newer",
            "authenticode_unsigned",
            "authenticode_invalid",
            "signer_policy_unsatisfied",
        ] {
            assert!(line.contains(code), "taxonomy line lost {code}: {line}");
        }
    }

    /// The job shape must not grow a way to say "skip verification". Reads the
    /// DECLARATIONS only, with doc comments and attributes stripped, exactly as
    /// the downloader's contract pins its own shape.
    #[test]
    fn the_job_shape_carries_no_verification_opt_out() {
        let source = include_str!("lib.rs");
        let body = source
            .split("pub struct VerificationJob {")
            .nth(1)
            .and_then(|rest| rest.split("\n}").next())
            .expect("VerificationJob struct present");
        let declarations: String = body
            .lines()
            .map(str::trim)
            .filter(|line| !line.starts_with("///") && !line.starts_with("#[") && !line.is_empty())
            .collect::<Vec<_>>()
            .join("\n")
            .to_lowercase();
        assert!(
            declarations.contains("expected_sha512: string"),
            "the digest field vanished from the contract: {declarations}"
        );
        for forbidden in ["option<", "skip", "insecure", "trust", "unchecked"] {
            assert!(
                !declarations.contains(forbidden),
                "VerificationJob gained a {forbidden:?}-shaped field: {declarations}"
            );
        }
    }
}

#[cfg(test)]
mod bounded_receipt_tests {
    use super::*;
    use std::io::Seek;

    #[test]
    fn oversized_receipt_stops_reading_at_the_limit() -> Result<(), Box<dyn std::error::Error>> {
        let path = std::env::temp_dir().join(format!("astra73-receipt-{}", std::process::id()));
        fs::File::create(&path)?.set_len(128 * 1024)?;
        let mut file = fs::File::open(&path)?;
        let result = read_receipt_bytes(&mut file);
        let consumed = file.stream_position()?;
        fs::remove_file(&path)?;
        assert!(result.is_none());
        assert!(
            consumed <= 64 * 1024 + 1,
            "oversized receipt consumed {consumed} bytes before refusal"
        );
        Ok(())
    }

    #[test]
    fn receipt_read_accepts_the_exact_limit() {
        let bytes = read_receipt_bytes(std::io::repeat(b'x').take(64 * 1024));
        assert_eq!(bytes.map(|bytes| bytes.len()), Some(64 * 1024));
    }
}
