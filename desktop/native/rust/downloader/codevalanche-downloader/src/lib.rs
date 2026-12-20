//! codevalanche-downloader — Codevalanche's native downloader+integrity satellite.
//!
//! Owner decision `docs/decisions/2026-08-06-rust-adoption-owner-decision.md`,
//! adoption ladder **Level 3 — Systems Kernel**, responsibility
//! "downloader+integrity".
//!
//! ## Product authority
//!
//! Codevalanche's model store owns admission and promotion; this crate is the sole
//! authority that transfers, resumes, verifies, stages, and publishes bytes.
//! It is graded from outside by Rust integration tests and by
//! `tests/codevalanche-rust-downloader-integrity.test.mts`, which drives the real
//! binary from Node.
//!
//! ## The guarantee
//!
//! **A file that has not been verified is never observable as a usable
//! artifact.** Concretely:
//!
//! - in-progress bytes live in a staging directory, in a file named after the
//!   EXPECTED digest (`<sha256>.part`), never at the destination path;
//! - the destination is written exactly once, by an atomic non-replacing rename of an
//!   already-verified staged file — an atomic metadata operation, so a reader
//!   sees either nothing or the complete verified artifact, never a prefix;
//! - the only function that can move a file to the destination takes a
//!   [`verify::VerifiedArtifact`], whose sole constructor is the verifier;
//! - verification re-reads the staged bytes FROM DISK. It certifies the bytes a
//!   reader will find, not the bytes the transfer believed it wrote;
//! - a resume re-hashes the existing prefix from disk. There is no stored
//!   hasher state and no "these bytes were fine last time" shortcut, so a
//!   prefix tampered with between runs is caught by the final digest;
//! - a digest mismatch QUARANTINES the staged bytes (`<sha256>.rejected-<n>`)
//!   so the next attempt starts clean instead of re-failing forever, and the
//!   evidence survives for diagnosis.
//!
//! ## What this build deliberately does not do
//!
//! No TLS. `https://` is a typed fatal (`SchemeUnsupported`) before any socket
//! is opened — never a silent downgrade to cleartext. The end-to-end digest
//! means transport confidentiality is not what protects the BYTES here, but it
//! is still what protects the request, and shipping TLS is a prerequisite for
//! wiring this to a real origin. Named as the lane's headline residual rather
//! than papered over.

#![deny(unsafe_code)]

pub mod http;
pub mod verify;
pub use codevalanche_download_protocol::DOWNLOAD_PROTOCOL_VERSION;

// Only this OS boundary may call native publication and file-identity APIs.
#[allow(unsafe_code)]
mod publication;

use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use codevalanche_download_protocol::{
    check_protocol_version, DownloadRequest, DownloadSha512Request, FatalCode, RefusalCode,
    Sha256Digest, Sha512Digest, Sha512StagingRequest, StagingDisposition, StagingSweepSkip,
    StagingSweepSkipReason, UpdateStagingSweepRequest,
};

use crate::verify::{verify_staged_artifact, VerifiedArtifact};

const TRANSFER_CHUNK_BYTES: usize = 64 * 1024;

/// Test-only crash injection point, read in exactly one place.
///
/// CRASH-ONLY BY CONSTRUCTION. The only effect this environment variable can
/// have is `std::process::abort()`. It has no branch that skips a check,
/// relaxes a comparison, widens an acceptance, or publishes anything — so a
/// build that ships it cannot be made LESS safe by setting it, only killed. It
/// exists because "an interrupted publication leaves nothing half-written" is
/// only provable if the interruption can be aimed at the publication window.
///
/// Pinned by `the_fault_injection_hook_can_do_nothing_but_abort` in
/// `tests/negative_cases.rs`.
const TEST_CRASH_BEFORE_PUBLISH_ENV: &str = "CODEVALANCHE_DOWNLOADER_TEST_CRASH_BEFORE_PUBLISH";

/// A validated download job. Constructing one has already enforced the
/// protocol version, the presence and shape of the digest, a positive expected
/// size, and a supported scheme — so nothing downstream re-checks them, and
/// nothing downstream can skip them.
#[derive(Debug, Clone)]
pub struct DownloadJob {
    pub url: String,
    pub expected_digest: ExpectedDigest,
    pub if_range: Option<String>,
    pub expected_size_bytes: u64,
    pub staging_dir: PathBuf,
    pub destination_path: PathBuf,
}

#[derive(Debug, Clone)]
pub struct Sha512StagingJob {
    pub expected_digest: ExpectedDigest,
    pub expected_size_bytes: u64,
    pub staging_dir: PathBuf,
    pub destination_path: PathBuf,
}

/// A validated staging-eviction job. Constructing one has enforced the protocol
/// version, a non-empty root, and that `keep_version` — when present — is a name
/// this authority would itself have been willing to enumerate. A `keep_version`
/// that could never match an enumerated entry would silently degrade to "keep
/// nothing", so it is a fatal instead.
#[derive(Debug, Clone)]
pub struct UpdateStagingSweepJob {
    pub staging_root: PathBuf,
    pub keep_version: Option<String>,
}

/// What one sweep did. `reclaimed_bytes` is a best-effort accounting of the
/// bytes that were under the removed directories; it is a report, never an
/// input to a decision.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct UpdateStagingSweep {
    pub removed_versions: Vec<String>,
    pub reclaimed_bytes: u64,
    pub skipped_entries: Vec<StagingSweepSkip>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sha512Inspection {
    Absent,
    Partial { bytes: u64 },
    Published { bytes: u64 },
}

/// A typed fatal: the process emits it and exits non-zero, having touched
/// nothing on disk and opened no socket.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FatalRefusal {
    pub code: FatalCode,
    pub detail: String,
}

impl DownloadJob {
    /// The single door from wire request to executable job. Fail-closed: every
    /// branch below refuses BEFORE any side effect.
    pub fn from_request(request: &DownloadRequest) -> Result<Self, FatalRefusal> {
        check_protocol_version(request.protocol_version).map_err(|code| FatalRefusal {
            code,
            detail: format!(
                "client protocol version {} is not supported by this host",
                request.protocol_version
            ),
        })?;

        // No digest, no download. This is the branch the TypeScript store makes
        // optional (`model.gguf.sha256 ? createHash("sha256") : null`); here it
        // has no permissive side.
        let expected_digest = ExpectedDigest::Sha256(
            Sha256Digest::parse(&request.expected_sha256).map_err(|error| FatalRefusal {
                code: error.fatal_code(),
                detail: error.to_string(),
            })?,
        );

        Self::from_validated_parts(
            request.protocol_version,
            &request.url,
            expected_digest,
            None,
            request.expected_size_bytes,
            &request.staging_dir,
            &request.destination_path,
        )
    }

    pub fn from_sha512_request(request: &DownloadSha512Request) -> Result<Self, FatalRefusal> {
        let expected_digest = ExpectedDigest::Sha512(
            Sha512Digest::parse(&request.expected_sha512).map_err(|error| FatalRefusal {
                code: error.fatal_code(),
                detail: error.to_string(),
            })?,
        );

        Self::from_validated_parts(
            request.protocol_version,
            &request.url,
            expected_digest,
            request.if_range.clone(),
            request.expected_size_bytes,
            &request.staging_dir,
            &request.destination_path,
        )
    }

    fn from_validated_parts(
        protocol_version: u32,
        url: &str,
        expected_digest: ExpectedDigest,
        if_range: Option<String>,
        expected_size_bytes: u64,
        staging_dir: &str,
        destination_path: &str,
    ) -> Result<Self, FatalRefusal> {
        check_protocol_version(protocol_version).map_err(|code| FatalRefusal {
            code,
            detail: format!(
                "client protocol version {protocol_version} is not supported by this host"
            ),
        })?;

        if expected_size_bytes == 0 {
            return Err(FatalRefusal {
                code: FatalCode::ExpectedSizeInvalid,
                detail: "expectedSizeBytes must be greater than zero".to_string(),
            });
        }

        if staging_dir.is_empty() || destination_path.is_empty() {
            return Err(FatalRefusal {
                code: FatalCode::RequestMalformed,
                detail: "stagingDir and destinationPath must be non-empty".to_string(),
            });
        }

        if if_range.as_ref().is_some_and(|value| {
            value.is_empty() || value.bytes().any(|byte| byte < 0x20 || byte == 0x7f)
        }) {
            return Err(FatalRefusal {
                code: FatalCode::RequestMalformed,
                detail: "ifRange must be a non-empty HTTP field value without control bytes"
                    .to_string(),
            });
        }

        match http::url_scheme(url) {
            Some("http") => {}
            Some(other) => {
                return Err(FatalRefusal {
                    code: FatalCode::SchemeUnsupported,
                    detail: format!(
                        "url scheme {other:?} is not supported by this build \
                         (no TLS is linked in); refusing rather than downgrading"
                    ),
                })
            }
            None => {
                return Err(FatalRefusal {
                    code: FatalCode::RequestMalformed,
                    detail: "url has no scheme".to_string(),
                })
            }
        }

        Ok(Self {
            url: url.to_string(),
            expected_digest,
            if_range,
            expected_size_bytes,
            staging_dir: PathBuf::from(staging_dir),
            destination_path: PathBuf::from(destination_path),
        })
    }

    /// The staging file for this job. Content-addressed by the EXPECTED digest,
    /// so two jobs for different artifacts can never collide on a partial file,
    /// and a partial file can never be mistaken for a different artifact's.
    #[must_use]
    pub fn staging_path(&self) -> PathBuf {
        self.staging_dir
            .join(format!("{}.part", self.expected_digest.staging_key()))
    }
}

impl Sha512StagingJob {
    pub fn from_request(request: &Sha512StagingRequest) -> Result<Self, FatalRefusal> {
        Self::from_request_parts(
            request.protocol_version,
            &request.expected_sha512,
            request.expected_size_bytes,
            &request.staging_dir,
            &request.destination_path,
        )
    }

    pub fn from_request_parts(
        protocol_version: u32,
        expected_sha512: &str,
        expected_size_bytes: u64,
        staging_dir: &str,
        destination_path: &str,
    ) -> Result<Self, FatalRefusal> {
        check_protocol_version(protocol_version).map_err(|code| FatalRefusal {
            code,
            detail: format!(
                "client protocol version {protocol_version} is not supported by this host"
            ),
        })?;
        let expected_digest =
            ExpectedDigest::Sha512(Sha512Digest::parse(expected_sha512).map_err(|error| {
                FatalRefusal {
                    code: error.fatal_code(),
                    detail: error.to_string(),
                }
            })?);
        if expected_size_bytes == 0 {
            return Err(FatalRefusal {
                code: FatalCode::ExpectedSizeInvalid,
                detail: "expectedSizeBytes must be greater than zero".to_string(),
            });
        }
        if staging_dir.is_empty() || destination_path.is_empty() {
            return Err(FatalRefusal {
                code: FatalCode::RequestMalformed,
                detail: "stagingDir and destinationPath must be non-empty".to_string(),
            });
        }
        Ok(Self {
            expected_digest,
            expected_size_bytes,
            staging_dir: PathBuf::from(staging_dir),
            destination_path: PathBuf::from(destination_path),
        })
    }

    #[must_use]
    pub fn staging_path(&self) -> PathBuf {
        self.staging_dir
            .join(format!("{}.part", self.expected_digest.staging_key()))
    }
}

pub fn inspect_sha512_staging(job: &Sha512StagingJob) -> Result<Sha512Inspection, DownloadOutcome> {
    match job.destination_path.symlink_metadata() {
        Ok(metadata) if metadata.is_file() => {
            return match verify_staged_artifact(
                &job.destination_path,
                &job.expected_digest,
                job.expected_size_bytes,
            ) {
                Ok(verified) => Ok(Sha512Inspection::Published {
                    bytes: verified.bytes(),
                }),
                Err(refusal) => Err(DownloadOutcome::refuse(
                    refusal.code,
                    refusal.detail,
                    StagingDisposition::Retained,
                )),
            };
        }
        Ok(_) => {
            return Err(DownloadOutcome::refuse(
                RefusalCode::StagingArtifactInvalid,
                "published destination is not a regular file",
                StagingDisposition::Retained,
            ));
        }
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            return Err(storage_refusal(
                "published destination could not be inspected",
                error,
                &job.staging_path(),
            ));
        }
        Err(_) => {}
    }

    let staging_path = job.staging_path();
    match staging_path.symlink_metadata() {
        Ok(metadata) if metadata.is_file() && metadata.len() <= job.expected_size_bytes => {
            Ok(Sha512Inspection::Partial {
                bytes: metadata.len(),
            })
        }
        Ok(_) => Err(DownloadOutcome::refuse(
            RefusalCode::StagingArtifactInvalid,
            "staged SHA-512 artifact is not a valid resumable regular file",
            staging_disposition_of(&staging_path),
        )),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Sha512Inspection::Absent),
        Err(error) => Err(storage_refusal(
            "staged SHA-512 artifact could not be inspected",
            error,
            &staging_path,
        )),
    }
}

pub fn clear_sha512_staging(job: &Sha512StagingJob) -> Result<StagingDisposition, DownloadOutcome> {
    let mut removed = false;
    for target in [job.staging_path(), job.destination_path.clone()] {
        match target.symlink_metadata() {
            Ok(metadata) if metadata.is_file() => {
                fs::remove_file(&target).map_err(|error| {
                    storage_refusal("SHA-512 staging clear failed", error, &job.staging_path())
                })?;
                removed = true;
            }
            Ok(_) => {
                return Err(DownloadOutcome::refuse(
                    RefusalCode::StagingArtifactInvalid,
                    format!("refusing to clear non-regular path: {}", target.display()),
                    staging_disposition_of(&job.staging_path()),
                ));
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(storage_refusal(
                    "SHA-512 staging clear inspection failed",
                    error,
                    &job.staging_path(),
                ));
            }
        }
    }
    Ok(if removed {
        StagingDisposition::Removed
    } else {
        StagingDisposition::Absent
    })
}

/// The product's `VERSION_PATTERN`, in the one place that is allowed to turn a
/// name read off the filesystem into a deletion target:
/// `^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$`. No separator, no `.`, no `..`, nothing
/// that can climb — so an enumerated name cannot leave the directory it was
/// read from even before containment is checked.
#[must_use]
pub fn is_update_staging_version_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    if !bytes[0].is_ascii_alphanumeric() {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'+' | b'_' | b'-'))
}

impl UpdateStagingSweepJob {
    pub fn from_request(request: &UpdateStagingSweepRequest) -> Result<Self, FatalRefusal> {
        check_protocol_version(request.protocol_version).map_err(|code| FatalRefusal {
            code,
            detail: format!(
                "client protocol version {} is not supported by this host",
                request.protocol_version
            ),
        })?;
        if request.staging_root.is_empty() {
            return Err(FatalRefusal {
                code: FatalCode::RequestMalformed,
                detail: "stagingRoot must be non-empty".to_string(),
            });
        }
        let keep_version = if request.keep_version.is_empty() {
            None
        } else {
            if !is_update_staging_version_name(&request.keep_version) {
                return Err(FatalRefusal {
                    code: FatalCode::RequestMalformed,
                    detail: format!(
                        "keepVersion {:?} is not a staging version name; refusing rather than \
                         sweeping the directory it was meant to protect",
                        request.keep_version
                    ),
                });
            }
            Some(request.keep_version.clone())
        };
        Ok(Self {
            staging_root: PathBuf::from(&request.staging_root),
            keep_version,
        })
    }
}

#[cfg(test)]
thread_local! {
    static SWEEP_ENTRY_IO_FAILURE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Evict every staged update version except the one the caller still holds.
///
/// WHY THIS EXISTS AND WHY IT IS HERE. [`clear_sha512_staging`] addresses the
/// two paths of a job it is handed, so nothing could reclaim the version
/// directory of a candidate the service no longer holds; the reference profile
/// carried 2.27 GB of exactly those (15 superseded versions, one stored twice,
/// 2026-09-10). Enumeration and recursive removal over `<userData>/updates` are
/// this crate's authority, not TypeScript's — the sidecar can only ASK.
///
/// The deletion discipline is `codevalanche-safe-reset`'s, deliberately:
///
///  - `symlink_metadata`, never `metadata`: a symlink or reparse point is a
///    door out of the staging root and is reported, never followed, never
///    removed;
///  - containment is proved on the CANONICAL paths — an entry whose resolved
///    parent is not the resolved staging root is refused;
///  - only a name the product's version shape already accepts is enumerated;
///  - only a DIRECTORY is ever removed. The update audit receipts are files
///    sitting beside these directories and some of their names pass the version
///    shape, so "directory" is what separates them, not the name;
///  - the metadata is re-read immediately before the removal, so a directory
///    that became a link between inspection and deletion is refused rather than
///    followed.
///
/// A known hostile entry is skipped so the other directories can be reclaimed.
/// An enumeration I/O error refuses the sweep: callers must not mistake an
/// incomplete enumeration for proof that withdrawn installers were removed.
pub fn sweep_update_staging(
    job: &UpdateStagingSweepJob,
) -> Result<UpdateStagingSweep, DownloadOutcome> {
    let mut sweep = UpdateStagingSweep::default();

    let root_metadata = match fs::symlink_metadata(&job.staging_root) {
        Ok(metadata) => metadata,
        // No staging root yet is the ordinary state of a fresh profile, not a
        // failure: there is nothing to reclaim.
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(sweep),
        Err(error) => {
            return Err(storage_refusal(
                "update staging root could not be inspected",
                error,
                &job.staging_root,
            ))
        }
    };
    if is_reparse_or_symlink(&root_metadata) || !root_metadata.is_dir() {
        return Err(DownloadOutcome::refuse(
            RefusalCode::StagingArtifactInvalid,
            format!(
                "update staging root is not a physical directory: {}",
                job.staging_root.display()
            ),
            StagingDisposition::Retained,
        ));
    }
    let physical_root = fs::canonicalize(&job.staging_root).map_err(|error| {
        storage_refusal(
            "update staging root could not be resolved",
            error,
            &job.staging_root,
        )
    })?;

    let entries = fs::read_dir(&job.staging_root).map_err(|error| {
        storage_refusal(
            "update staging root could not be enumerated",
            error,
            &job.staging_root,
        )
    })?;

    for entry in entries {
        #[cfg(test)]
        let entry = if SWEEP_ENTRY_IO_FAILURE.with(std::cell::Cell::get) {
            Err(std::io::Error::other("injected staging entry I/O failure"))
        } else { entry };
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => return Err(storage_refusal(
                "update staging entry could not be enumerated", error, &job.staging_root,
            )),
        };
        let name = match entry.file_name().into_string() {
            Ok(name) => name,
            // A name that is not UTF-8 cannot be a version this product wrote.
            Err(raw) => {
                sweep.skipped_entries.push(StagingSweepSkip {
                    name: raw.to_string_lossy().to_string(),
                    reason: StagingSweepSkipReason::NotAVersionName,
                });
                continue;
            }
        };
        if job.keep_version.as_deref() == Some(name.as_str()) {
            continue;
        }
        if !is_update_staging_version_name(&name) {
            sweep.skipped_entries.push(StagingSweepSkip {
                name,
                reason: StagingSweepSkipReason::NotAVersionName,
            });
            continue;
        }
        let target = job.staging_root.join(&name);
        let metadata = match fs::symlink_metadata(&target) {
            Ok(metadata) => metadata,
            Err(_) => {
                sweep.skipped_entries.push(StagingSweepSkip {
                    name,
                    reason: StagingSweepSkipReason::Unreadable,
                });
                continue;
            }
        };
        if is_reparse_or_symlink(&metadata) {
            sweep.skipped_entries.push(StagingSweepSkip {
                name,
                reason: StagingSweepSkipReason::ReparsePoint,
            });
            continue;
        }
        if !metadata.is_dir() {
            sweep.skipped_entries.push(StagingSweepSkip {
                name,
                reason: StagingSweepSkipReason::NotADirectory,
            });
            continue;
        }
        let physical = match fs::canonicalize(&target) {
            Ok(physical) => physical,
            Err(_) => {
                sweep.skipped_entries.push(StagingSweepSkip {
                    name,
                    reason: StagingSweepSkipReason::Unreadable,
                });
                continue;
            }
        };
        if physical.parent() != Some(physical_root.as_path()) {
            sweep.skipped_entries.push(StagingSweepSkip {
                name,
                reason: StagingSweepSkipReason::OutsideStagingRoot,
            });
            continue;
        }
        let bytes = measure_staged_directory_bytes(&target, 0);
        // Re-read right before the delete. Everything above described the
        // directory as it was; this is the state it is removed in.
        match fs::symlink_metadata(&target) {
            Ok(current) if current.is_dir() && !is_reparse_or_symlink(&current) => {}
            Ok(_) => {
                sweep.skipped_entries.push(StagingSweepSkip {
                    name,
                    reason: StagingSweepSkipReason::ReparsePoint,
                });
                continue;
            }
            Err(_) => {
                sweep.skipped_entries.push(StagingSweepSkip {
                    name,
                    reason: StagingSweepSkipReason::Unreadable,
                });
                continue;
            }
        }
        match fs::remove_dir_all(&target) {
            Ok(()) => {
                sweep.removed_versions.push(name);
                sweep.reclaimed_bytes = sweep.reclaimed_bytes.saturating_add(bytes);
            }
            Err(_) => sweep.skipped_entries.push(StagingSweepSkip {
                name,
                reason: StagingSweepSkipReason::RemoveFailed,
            }),
        }
    }

    sweep.removed_versions.sort();
    Ok(sweep)
}

/// Best-effort byte accounting for the sweep report. Bounded in depth, never
/// follows a link, and never fails the sweep: an unreadable subtree costs the
/// report accuracy, not the reclamation.
fn measure_staged_directory_bytes(directory: &Path, depth: u32) -> u64 {
    const MAX_MEASURED_DEPTH: u32 = 4;
    if depth > MAX_MEASURED_DEPTH {
        return 0;
    }
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(_) => return 0,
    };
    let mut total: u64 = 0;
    for entry in entries.flatten() {
        let metadata = match entry.path().symlink_metadata() {
            Ok(metadata) => metadata,
            Err(_) => continue,
        };
        if is_reparse_or_symlink(&metadata) {
            continue;
        }
        if metadata.is_dir() {
            total = total.saturating_add(measure_staged_directory_bytes(&entry.path(), depth + 1));
        } else if metadata.is_file() {
            total = total.saturating_add(metadata.len());
        }
    }
    total
}

/// Windows junctions are not symlinks to `FileType::is_symlink`, and a junction
/// planted under the staging root is precisely how a contained delete becomes an
/// uncontained one. The reparse attribute is what names both.
#[cfg(windows)]
fn is_reparse_or_symlink(metadata: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    metadata.file_type().is_symlink()
        || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
fn is_reparse_or_symlink(metadata: &fs::Metadata) -> bool {
    metadata.file_type().is_symlink()
}

#[derive(Debug)]
pub enum DownloadOutcome {
    Published {
        path: PathBuf,
        digest: Sha256Digest,
        bytes: u64,
        resumed: bool,
    },
    Refused {
        code: RefusalCode,
        detail: String,
        staging: StagingDisposition,
    },
}

impl DownloadOutcome {
    fn refuse(code: RefusalCode, detail: impl Into<String>, staging: StagingDisposition) -> Self {
        Self::Refused {
            code,
            detail: detail.into(),
            staging,
        }
    }
}

/// Run a validated job to completion. Never panics on a hostile origin; every
/// stop is a typed outcome.
pub fn run_download(job: &DownloadJob, progress: &mut dyn FnMut(u64, u64)) -> DownloadOutcome {
    run_download_with_source(job, progress, &HttpDownloadSource)
}

/// The byte writer, resume planner, verifier and atomic publisher are shared
/// with the native governed HTTPS client. A source changes only how the
/// response stream is obtained; it grants no integrity or publication bypass.
pub struct SourceResponse {
    pub status:u16,
    pub content_length:u64,
    pub content_range:Option<String>,
    pub body:Box<dyn Read+Send>,
}
pub trait DownloadSource:Send+Sync {
    fn open(&self,url:&str,range_start:Option<u64>,if_range:Option<&str>)->Result<SourceResponse,http::HttpError>;
}
struct HttpDownloadSource;
impl DownloadSource for HttpDownloadSource {
    fn open(&self,url:&str,range_start:Option<u64>,if_range:Option<&str>)->Result<SourceResponse,http::HttpError>{let response=http::get(url,range_start,if_range)?;Ok(SourceResponse{status:response.status,content_length:response.content_length,content_range:response.content_range,body:Box::new(response.body)})}
}
pub fn run_download_with_source(job:&DownloadJob,progress:&mut dyn FnMut(u64,u64),source:&dyn DownloadSource)->DownloadOutcome {
    let staging_path = job.staging_path();

    // Fail-closed on an occupied destination. This downloader never overwrites
    // an artifact that is already published: deciding that the new bytes should
    // replace the old ones is the caller's policy, not the transport's.
    if job.destination_path.symlink_metadata().is_ok() {
        return DownloadOutcome::refuse(
            RefusalCode::DestinationOccupied,
            format!(
                "destination already exists: {}",
                job.destination_path.display()
            ),
            staging_disposition_of(&staging_path),
        );
    }

    if let Err(error) = fs::create_dir_all(&job.staging_dir) {
        return storage_refusal(
            "staging directory could not be created",
            error,
            &staging_path,
        );
    }

    // An OS lock survives for exactly this handle's lifetime, including a crash.
    // Keep its inode stable: unlinking a lock while a waiter holds it permits
    // two independent locks for the same partial.
    let lock_path = staging_path.with_extension("lock");
    let _lock = match lock_staging(&lock_path) {
        Ok(lock) => lock,
        Err(StagingLockError::Open(error)) => return storage_refusal("download lock could not be opened", error, &staging_path),
        Err(StagingLockError::Held(error)) => {
            return DownloadOutcome::refuse(
                RefusalCode::StorageFailed,
                format!("Download already in progress or its lock is unavailable: {error}. Wait for the active download, then retry."),
                staging_disposition_of(&staging_path),
            );
        }
    };

    let existing_bytes = match staging_path.symlink_metadata() {
        Ok(metadata) if metadata.is_file() => metadata.len(),
        Ok(_) => {
            return DownloadOutcome::refuse(
                RefusalCode::StagingArtifactInvalid,
                "staging path exists but is not a regular file",
                StagingDisposition::Retained,
            )
        }
        Err(_) => 0,
    };

    if existing_bytes > job.expected_size_bytes {
        // Longer than the artifact can possibly be: it is not this artifact's
        // prefix. Quarantine rather than truncate — truncating would be this
        // code deciding which bytes to trust, which is exactly what it must
        // never do.
        let disposition = quarantine(&staging_path);
        return DownloadOutcome::refuse(
            RefusalCode::StagingArtifactInvalid,
            format!(
                "staged partial is larger than the artifact: staged={existing_bytes} expected={}",
                job.expected_size_bytes
            ),
            disposition,
        );
    }

    let outstanding = job.expected_size_bytes.saturating_sub(existing_bytes);
    if outstanding > 0 {
        let reserve = (job.expected_size_bytes / 50).max(256 * 1024 * 1024);
        let needed = outstanding.saturating_add(reserve);
        let free = match fs2::available_space(&job.staging_dir) {
            Ok(free) => free,
            Err(error) => return storage_refusal("free disk space could not be checked; check storage permissions and retry", error, &staging_path),
        };
        if free < needed {
            return DownloadOutcome::refuse(
                RefusalCode::StorageFailed,
                format!("disk_full: needed={needed} free={free} (includes reserve={reserve}). Free up disk space or choose another storage location, then retry."),
                staging_disposition_of(&staging_path),
            );
        }
    }

    let mut resumed = false;
    if existing_bytes < job.expected_size_bytes {
        match transfer(job, &staging_path, existing_bytes, progress,source) {
            Ok(was_resumed) => resumed = was_resumed,
            Err(outcome) => return outcome,
        }
    }

    // ---- The gate. Nothing below this line can be reached without it. ----
    let verified = match verify_staged_artifact(
        &staging_path,
        &job.expected_digest,
        job.expected_size_bytes,
    ) {
        Ok(verified) => verified,
        Err(refusal) => {
            // A truncated staged file stays put: it is a legitimate resume
            // point and re-fetching it wholesale would punish the user for a
            // dropped connection. Anything else FAILED VERIFICATION and is
            // moved aside, so the next attempt starts clean instead of
            // re-failing forever on the same poisoned bytes.
            let disposition = if refusal.code == RefusalCode::TruncatedTransfer {
                staging_disposition_of(&staging_path)
            } else {
                quarantine(&staging_path)
            };
            return DownloadOutcome::refuse(refusal.code, refusal.detail, disposition);
        }
    };

    let digest = verified.digest().clone();
    let bytes = verified.bytes();
    match publish(verified, &job.destination_path) {
        Ok(()) => DownloadOutcome::Published {
            path: job.destination_path.clone(),
            digest,
            bytes,
            resumed,
        },
        Err((code, detail)) => {
            DownloadOutcome::refuse(code, detail, staging_disposition_of(&staging_path))
        }
    }
}

/// Move verified bytes into their published location.
///
/// Takes the witness BY VALUE. There is no other way to call this function, and
/// the witness has no constructor outside `verify`. A non-replacing rename within a
/// volume is a metadata operation: a concurrent reader observes the destination
/// as either absent or complete, never as a prefix. Across volumes it fails,
/// and the refusal is typed. An unavailable no-replace primitive also refuses;
/// a copy-based fallback would not preserve atomic publication.
fn publish(verified: VerifiedArtifact, destination: &Path) -> Result<(), (RefusalCode, String)> {
    if let Some(parent) = destination.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|error| {
                (
                    RefusalCode::PublishFailed,
                    format!("destination directory could not be created: {error}"),
                )
            })?;
        }
    }

    // Keep the early, clear refusal, but the publication operation below must
    // also refuse an occupied destination atomically against racing publishers.
    if destination.symlink_metadata().is_ok() {
        return Err((
            RefusalCode::DestinationOccupied,
            format!(
                "destination appeared before publication: {}",
                destination.display()
            ),
        ));
    }

    test_only_crash_before_publish();

    #[cfg(test)]
    BEFORE_PUBLISH.with(|hook| {
        if let Some((ready, completed)) = hook.borrow_mut().take() {
            ready.send(()).expect("racing publisher remains alive");
            completed.recv_timeout(std::time::Duration::from_secs(5))
                .expect("racing publisher completed");
        }
    });

    publication::rename_no_replace(verified.staging_path(), destination).map_err(|error| {
        (
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                RefusalCode::DestinationOccupied
            } else {
                RefusalCode::PublishFailed
            },
            format!(
                "verified artifact could not be published without replacing the destination \
                 (staging and destination need atomic no-replace rename on the same volume): {error}"
            ),
        )
    })
}

#[cfg(test)]
thread_local! {
    static BEFORE_PUBLISH: std::cell::RefCell<Option<(
        std::sync::mpsc::Sender<()>, std::sync::mpsc::Receiver<()>
    )>> = const { std::cell::RefCell::new(None) };
}

fn test_only_crash_before_publish() {
    if std::env::var_os(TEST_CRASH_BEFORE_PUBLISH_ENV).is_some() {
        std::process::abort();
    }
}

/// Returns `Ok(resumed)`.
fn transfer(
    job: &DownloadJob,
    staging_path: &Path,
    existing_bytes: u64,
    progress: &mut dyn FnMut(u64, u64),
    source:&dyn DownloadSource,
) -> Result<bool, DownloadOutcome> {
    let range_start = if existing_bytes > 0 {
        Some(existing_bytes)
    } else {
        None
    };

    let response =
        source.open(&job.url, range_start, job.if_range.as_deref()).map_err(|error| match error {
            http::HttpError::UnsupportedScheme(scheme) => DownloadOutcome::refuse(
                RefusalCode::TransportFailed,
                format!("unsupported scheme {scheme:?}"),
                staging_disposition_of(staging_path),
            ),
            http::HttpError::UnsupportedEncoding(detail) => DownloadOutcome::refuse(
                RefusalCode::UnsupportedEncoding,
                detail,
                staging_disposition_of(staging_path),
            ),
            http::HttpError::MissingContentLength => DownloadOutcome::refuse(
                RefusalCode::SizeDeclarationMismatch,
                "origin did not declare a Content-Length; byte accounting would be a guess",
                staging_disposition_of(staging_path),
            ),
            other => DownloadOutcome::refuse(
                RefusalCode::TransportFailed,
                format!("{other:?}"),
                staging_disposition_of(staging_path),
            ),
        })?;

    // On refusal `response` is dropped at the end of this scope, which closes
    // the socket: we never keep reading a body we have already refused.
    let plan = plan_transfer(&response, existing_bytes, job.expected_size_bytes).map_err(
        |(code, detail)| {
            DownloadOutcome::refuse(code, detail, staging_disposition_of(staging_path))
        },
    )?;

    let mut file = open_staging_for_write(staging_path, plan.write_offset).map_err(|detail| {
        DownloadOutcome::refuse(
            RefusalCode::StorageFailed,
            detail,
            staging_disposition_of(staging_path),
        )
    })?;

    let mut written = plan.write_offset;
    let mut body = response.body;
    let mut buffer = vec![0u8; TRANSFER_CHUNK_BYTES];
    let mut body_read: u64 = 0;
    // A connection dropped mid-body is a TRUNCATION, not a mysterious transport
    // failure — and whether the origin closes gracefully (FIN, read returns 0)
    // or abortively (RST, read returns an error) is not something the caller
    // should have to care about. Both end the loop; the byte count below decides
    // what happened, and this string only enriches the detail. Note the
    // consequence for the other direction too: a reset that arrives AFTER every
    // declared byte has been written is not fatal, because the digest — not the
    // socket's manner of dying — is what certifies the artifact.
    let mut transport_note: Option<String> = None;

    progress(written, job.expected_size_bytes);

    loop {
        let read = match body.read(&mut buffer) {
            Ok(read) => read,
            Err(error) => {
                transport_note = Some(format!("connection ended abortively: {error}"));
                break;
            }
        };
        if read == 0 {
            break;
        }
        body_read = body_read.saturating_add(read as u64);
        if body_read > plan.body_bytes
            || written.saturating_add(read as u64) > job.expected_size_bytes
        {
            // The origin is sending more than it declared, or more than the
            // artifact can hold. Stop before writing the excess.
            let _ = file.flush();
            return Err(DownloadOutcome::refuse(
                RefusalCode::OversizeBody,
                format!(
                    "origin sent more bytes than declared: declared_body={} written={written}",
                    plan.body_bytes
                ),
                staging_disposition_of(staging_path),
            ));
        }
        if let Err(error) = file.write_all(&buffer[..read]) {
            return Err(storage_refusal("staging write failed", error, staging_path));
        }
        written = written.saturating_add(read as u64);
        progress(written, job.expected_size_bytes);
    }

    if let Err(error) = file.flush() {
        return Err(storage_refusal("staging flush failed", error, staging_path));
    }
    // Durability before verification: verification reads the file back, and a
    // read that is answered out of a dirty page cache would certify bytes that
    // a crash could still lose.
    if let Err(error) = file.sync_all() {
        return Err(storage_refusal("staging fsync failed", error, staging_path));
    }
    drop(file);

    if written != job.expected_size_bytes {
        // The connection ended early. The partial file is KEPT on purpose: it
        // is a valid resume point, and resuming re-hashes it from disk, so
        // keeping it grants no trust to its contents.
        return Err(DownloadOutcome::refuse(
            RefusalCode::TruncatedTransfer,
            format!(
                "transfer ended early: written={written} expected={}{}",
                job.expected_size_bytes,
                transport_note
                    .map(|note| format!(" ({note})"))
                    .unwrap_or_default()
            ),
            staging_disposition_of(staging_path),
        ));
    }

    Ok(plan.resumed)
}

struct TransferPlan {
    resumed: bool,
    write_offset: u64,
    body_bytes: u64,
}

/// Decide, from the response alone, where the incoming bytes belong. Every
/// disagreement between what we asked for and what the origin answered is a
/// refusal — an origin that ignores a range in a way we did not anticipate must
/// never end up appending its bytes at the wrong offset.
fn plan_transfer(
    response: &SourceResponse,
    existing_bytes: u64,
    expected_size_bytes: u64,
) -> Result<TransferPlan, (RefusalCode, String)> {
    if existing_bytes == 0 {
        if response.status == 206 {
            return Err((
                RefusalCode::ContentRangeInvalid,
                "origin answered 206 to a request that carried no Range header".to_string(),
            ));
        }
        if response.status != 200 {
            return Err((
                RefusalCode::HttpStatusUnexpected,
                format!("origin answered HTTP {}", response.status),
            ));
        }
        if response.content_length != expected_size_bytes {
            return Err((
                RefusalCode::SizeDeclarationMismatch,
                format!(
                    "Content-Length {} does not match the expected size {expected_size_bytes}",
                    response.content_length
                ),
            ));
        }
        return Ok(TransferPlan {
            resumed: false,
            write_offset: 0,
            body_bytes: response.content_length,
        });
    }

    match response.status {
        // The origin ignored the Range and is sending the whole artifact. Legal,
        // and handled by restarting from zero — never by appending a full body
        // onto a partial file.
        200 => {
            if response.content_length != expected_size_bytes {
                return Err((
                    RefusalCode::SizeDeclarationMismatch,
                    format!(
                        "origin ignored the range and declared Content-Length {} != {expected_size_bytes}",
                        response.content_length
                    ),
                ));
            }
            Ok(TransferPlan {
                resumed: false,
                write_offset: 0,
                body_bytes: response.content_length,
            })
        }
        206 => {
            let raw = response.content_range.as_deref().ok_or((
                RefusalCode::ContentRangeInvalid,
                "206 response without a Content-Range header".to_string(),
            ))?;
            let (start, end, total) = http::parse_content_range(raw).ok_or((
                RefusalCode::ContentRangeInvalid,
                format!("Content-Range is not a complete byte range: {raw:?}"),
            ))?;
            if start != existing_bytes {
                return Err((
                    RefusalCode::ContentRangeInvalid,
                    format!("Content-Range starts at {start}, requested {existing_bytes}"),
                ));
            }
            if total != expected_size_bytes {
                return Err((
                    RefusalCode::ContentRangeInvalid,
                    format!("Content-Range total {total} != expected size {expected_size_bytes}"),
                ));
            }
            if end < start || end != total - 1 {
                return Err((
                    RefusalCode::ContentRangeInvalid,
                    format!("Content-Range bounds {start}-{end}/{total} are not the artifact tail"),
                ));
            }
            if response.content_length != end - start + 1 {
                return Err((
                    RefusalCode::ContentRangeInvalid,
                    format!(
                        "Content-Length {} disagrees with Content-Range {start}-{end}",
                        response.content_length
                    ),
                ));
            }
            Ok(TransferPlan {
                resumed: true,
                write_offset: start,
                body_bytes: response.content_length,
            })
        }
        416 => Err((
            RefusalCode::RangeNotSatisfied,
            "origin refused the requested byte range (HTTP 416)".to_string(),
        )),
        other => Err((
            RefusalCode::HttpStatusUnexpected,
            format!("origin answered HTTP {other} to a range request"),
        )),
    }
}

fn open_staging_for_write(staging_path: &Path, write_offset: u64) -> Result<File, String> {
    // HTTP may have waited since the initial inspection. Refuse a substituted
    // link detected here; the metadata check and open are not atomic.
    match staging_path.symlink_metadata() {
        Ok(metadata) if metadata.is_file() && !is_reparse_or_symlink(&metadata) => {}
        Ok(_) => return Err("staging path is no longer a regular file".to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound && write_offset == 0 => {}
        Err(error) => return Err(format!("staging file could not be inspected: {error}")),
    }

    let open = |create_new: bool| {
        codevalanche_fs_journal::atomic::open_with_options(staging_path, |options| {
            options.write(true);
            publication::configure_staging_open(options);
            options.create_new(create_new);
        })
    };
    let mut file = if write_offset == 0 {
        match open(true) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                open(false)
                    .map_err(|error| format!("staging file could not be opened: {error}"))?
            }
            Err(error) => return Err(format!("staging file could not be created: {error}")),
        }
    } else {
        open(false)
            .map_err(|error| format!("staging file could not be opened for resume: {error}"))?
    };
    // Validate the handle we will actually mutate, before truncating or writing.
    // A hard link looks like a normal file in the path inspection above, but
    // its writes would also change every other name for the same file data.
    let metadata = file.metadata()
        .map_err(|error| format!("opened staging file could not be inspected: {error}"))?;
    if !metadata.is_file() || is_reparse_or_symlink(&metadata) {
        return Err("opened staging file is not a regular file".to_string());
    }
    publication::ensure_single_link(&file)
        .map_err(|error| format!("opened staging file is not exclusively named: {error}"))?;
    // Pin the length to exactly the offset we planned against, so bytes cannot
    // land past a prefix that grew between the stat and this open.
    file.set_len(write_offset).map_err(|error| {
        format!("staging file could not be truncated to the write offset: {error}")
    })?;
    file.seek(SeekFrom::Start(write_offset)).map_err(|error| {
        format!("staging file could not be positioned at the resume offset: {error}")
    })?;
    Ok(file)
}

fn staging_disposition_of(staging_path: &Path) -> StagingDisposition {
    if staging_path.symlink_metadata().is_ok() {
        StagingDisposition::Retained
    } else {
        StagingDisposition::Absent
    }
}

/// Move failed bytes aside. Never silently deletes evidence unless the move
/// itself is impossible.
fn quarantine(staging_path: &Path) -> StagingDisposition {
    if staging_path.symlink_metadata().is_err() {
        return StagingDisposition::Absent;
    }
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let name = format!(
        "{}.rejected-{stamp}",
        staging_path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "artifact".to_string())
    );
    let target = staging_path.with_file_name(name);
    if codevalanche_fs_journal::atomic::move_entry(staging_path, &target).is_ok() {
        return StagingDisposition::Quarantined;
    }
    if fs::remove_file(staging_path).is_ok() {
        return StagingDisposition::Removed;
    }
    StagingDisposition::Retained
}

enum StagingLockError {
    Open(std::io::Error),
    Held(fs::TryLockError),
}

/// The exclusive lock of one staging download, released when dropped.
/// It deliberately exposes no `File` (no Deref, no try_clone): a copied
/// descriptor would keep the lock after this value is dropped.
struct StagingLock(File);

impl Drop for StagingLock {
    fn drop(&mut self) {
        // A child forked by another thread holds a copy of this descriptor
        // until it execs; closing ours alone would leave the lock held by that
        // copy. Unlock explicitly so a retry is not refused as in progress.
        let _ = self.0.unlock();
    }
}

/// Takes the exclusive lock of one staging download.
fn lock_staging(lock_path: &Path) -> Result<StagingLock, StagingLockError> {
    let lock = codevalanche_fs_journal::atomic::open_lock_file(lock_path)
        .map_err(StagingLockError::Open)?;
    lock.try_lock().map_err(StagingLockError::Held)?;
    Ok(StagingLock(lock))
}

fn storage_refusal(operation: &str, error: std::io::Error, staging_path: &Path) -> DownloadOutcome {
    let kind = error.kind();
    let recovery = if kind == std::io::ErrorKind::StorageFull {
        "; disk_full: Free up disk space or choose another storage location, then retry. The partial download can be resumed."
    } else { "" };
    DownloadOutcome::refuse(
        RefusalCode::StorageFailed,
        format!("{operation}: {error} ({kind:?}){recovery}"),
        staging_disposition_of(staging_path),
    )
}

#[cfg(test)]
#[path = "lib_tests.rs"]
mod tests;
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExpectedDigest {
    Sha256(Sha256Digest),
    Sha512(Sha512Digest),
}

impl ExpectedDigest {
    #[must_use]
    fn staging_key(&self) -> String {
        match self {
            Self::Sha256(digest) => digest.to_hex(),
            Self::Sha512(digest) => digest.staging_key(),
        }
    }
}
