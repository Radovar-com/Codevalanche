//! The verification gate, and the witness that makes it unbypassable.
//!
//! This module exists as a module — rather than as two functions next to each
//! other in `lib.rs` — for one reason: [`VerifiedArtifact`] has private fields
//! and no public constructor, so the ONLY way any other module in this crate
//! can obtain one is by calling [`verify_staged_artifact`] and getting `Ok`.
//! `publish` in `lib.rs` takes a `VerifiedArtifact` by value. Publishing
//! unverified bytes is therefore not a mistake a future edit can make by
//! forgetting an `if`; it is a program that does not compile.
//!
//! The second property, which is where this differs from the TypeScript path
//! Codevalanche ships today: verification RE-READS THE FILE FROM DISK. The
//! TypeScript store computes the digest incrementally while streaming and then
//! passes that value into `validateCodevalancheManagedLocalEngineArtifact` as
//! `verifiedSha256`, which short-circuits the re-read. That proves "the bytes I
//! believed I wrote hash to X". This proves "the bytes a reader will find at
//! this path hash to X" — which is the claim the guarantee actually needs, and
//! it costs one sequential read of a file we just wrote (warm in page cache).

use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};

use codevalanche_download_protocol::{RefusalCode, Sha256Digest, Sha512Digest};
use codevalanche_sha256::{sha512::Sha512, Sha256};

use crate::ExpectedDigest;

const VERIFY_CHUNK_BYTES: usize = 256 * 1024;

/// Proof that the bytes currently on disk at `staging_path` were read back and
/// hashed to the expected digest, and that there were exactly `bytes` of them.
///
/// Constructible only by [`verify_staged_artifact`]. Do not add a public
/// constructor, a `Default`, or a `Clone`-from-parts to this type: doing so
/// would convert the whole guarantee from structural back into conventional.
pub struct VerifiedArtifact {
    staging_path: PathBuf,
    sha256_digest: Sha256Digest,
    bytes: u64,
}

impl VerifiedArtifact {
    #[must_use]
    pub fn staging_path(&self) -> &Path {
        &self.staging_path
    }

    #[must_use]
    pub fn digest(&self) -> &Sha256Digest {
        &self.sha256_digest
    }

    #[must_use]
    pub fn bytes(&self) -> u64 {
        self.bytes
    }
}

#[derive(Debug)]
pub struct VerifyRefusal {
    pub code: RefusalCode,
    pub detail: String,
}

/// Read the staged file back from disk, hash it, and refuse unless BOTH the
/// length and the digest are exactly what was expected.
///
/// Order matters and is deliberate: the length check runs first so a truncated
/// or overlong staged file is named as such instead of surfacing as a
/// mystifying digest mismatch. Both are refusals — neither is a warning.
pub fn verify_staged_artifact(
    staging_path: &Path,
    expected_digest: &ExpectedDigest,
    expected_size_bytes: u64,
) -> Result<VerifiedArtifact, VerifyRefusal> {
    let metadata = staging_path
        .symlink_metadata()
        .map_err(|error| VerifyRefusal {
            code: RefusalCode::StagingArtifactInvalid,
            detail: format!("staged artifact cannot be stat'd: {error}"),
        })?;
    if !metadata.is_file() {
        return Err(VerifyRefusal {
            code: RefusalCode::StagingArtifactInvalid,
            detail: "staged artifact is not a regular file (symlink or directory)".to_string(),
        });
    }

    let mut file = File::open(staging_path).map_err(|error| VerifyRefusal {
        code: RefusalCode::StagingArtifactInvalid,
        detail: format!("staged artifact cannot be opened: {error}"),
    })?;

    let mut sha256 = Sha256::new();
    let mut sha512 = matches!(expected_digest, ExpectedDigest::Sha512(_)).then(Sha512::new);
    let mut buffer = vec![0u8; VERIFY_CHUNK_BYTES];
    let mut observed_bytes: u64 = 0;
    loop {
        let read = file.read(&mut buffer).map_err(|error| VerifyRefusal {
            code: RefusalCode::StagingArtifactInvalid,
            detail: format!("staged artifact cannot be read: {error}"),
        })?;
        if read == 0 {
            break;
        }
        observed_bytes = observed_bytes.saturating_add(read as u64);
        // Never hash more than the artifact is declared to be: a file that grew
        // under us is refused, not silently accepted at its new length.
        if observed_bytes > expected_size_bytes {
            return Err(VerifyRefusal {
                code: RefusalCode::StagingArtifactInvalid,
                detail: format!(
                    "staged artifact is longer than expected: expected={expected_size_bytes}"
                ),
            });
        }
        sha256.update(&buffer[..read]);
        if let Some(hasher) = sha512.as_mut() {
            hasher.update(&buffer[..read]);
        }
    }

    if observed_bytes != expected_size_bytes {
        return Err(VerifyRefusal {
            code: RefusalCode::TruncatedTransfer,
            detail: format!(
                "staged artifact length mismatch: expected={expected_size_bytes} observed={observed_bytes}"
            ),
        });
    }

    let observed_sha256 = Sha256Digest::from_bytes(sha256.finalize());
    match expected_digest {
        ExpectedDigest::Sha256(expected) if observed_sha256 != *expected => {
            return Err(VerifyRefusal {
                code: RefusalCode::DigestMismatch,
                detail: format!("sha256 mismatch: expected={expected} observed={observed_sha256}"),
            });
        }
        ExpectedDigest::Sha512(expected) => {
            let observed = Sha512Digest::from_bytes(
                sha512
                    .expect("SHA-512 state exists for a SHA-512 job")
                    .finalize(),
            );
            if observed != *expected {
                return Err(VerifyRefusal {
                    code: RefusalCode::DigestMismatch,
                    detail: format!("sha512 mismatch: expected={expected} observed={observed}"),
                });
            }
        }
        ExpectedDigest::Sha256(_) => {}
    }

    Ok(VerifiedArtifact {
        staging_path: staging_path.to_path_buf(),
        sha256_digest: observed_sha256,
        bytes: observed_bytes,
    })
}
