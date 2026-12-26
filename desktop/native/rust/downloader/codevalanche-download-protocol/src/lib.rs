//! codevalanche-download-protocol — the versioned wire contract for Codevalanche's
//! native downloader+integrity satellite (owner decision 2026-08-06, adoption
//! ladder Level 3).
//!
//! Transport: NDJSON over stdio, exactly as `codevalanche-native-protocol` does it —
//! one JSON object per line, UTF-8, bounded. This crate defines the shapes and
//! the refusal vocabulary; it performs no I/O.
//!
//! ## The one property this contract exists to make structural
//!
//! **An artifact that has not been verified must never be observable as a
//! usable artifact.** The TypeScript path Codevalanche ships today reaches that
//! property by policy (a staging directory plus an `if` that compares digests).
//! This contract reaches it by construction, in three places:
//!
//! 1. [`DownloadRequest::expected_sha256`] is NOT optional. There is no
//!    "download without a digest" request to send. The TypeScript store's
//!    `model.gguf.sha256 ? crypto.createHash("sha256") : null` branch — which
//!    publishes on a size check alone when a catalog entry carries no digest —
//!    has no representation here.
//! 2. [`Sha256Digest`] is parse-don't-validate: it can only be built from 64
//!    lowercase hex characters, so "the expected digest" is well-formed
//!    everywhere downstream, not "well-formed if someone remembered to check".
//! 3. Publication in `codevalanche-downloader` consumes a `VerifiedArtifact` witness
//!    whose only constructor is the verifier. Publishing unverified bytes is
//!    not a bug you can write; it is a program that does not compile.
//!
//! ## Fail-closed posture
//!
//! - protocol-version mismatch is a typed FATAL, never a best-effort continue;
//! - a frame longer than [`MAX_FRAME_BYTES`] is a typed FATAL, never a truncation;
//! - a malformed request (missing digest, missing size, unknown field shape) is
//!   a typed FATAL before any socket is opened or any file is touched;
//! - every non-fatal stop is a typed [`RefusalCode`] paired with a
//!   [`StagingDisposition`] saying exactly what was left on disk. There is no
//!   "failed, unclear what remains" outcome.

#![forbid(unsafe_code)]
#![cfg_attr(
    not(test),
    deny(
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::panic,
        clippy::todo,
        clippy::undocumented_unsafe_blocks
    )
)]

use std::fmt;

use serde::{Deserialize, Serialize};

/// Version of this wire contract. Bump on ANY change to message shapes.
pub const DOWNLOAD_PROTOCOL_VERSION: u32 = 3;

/// Hard upper bound for a single NDJSON control frame (bytes, including the
/// newline). Artifact bytes never travel on this wire — they go to disk — so a
/// megabyte of control plane is generous by design.
pub const MAX_FRAME_BYTES: usize = 1024 * 1024;

/// A well-formed SHA-256 digest. Parse-don't-validate: every value of this type
/// is 64 lowercase hex characters, so no downstream code has to re-check, and
/// no downstream code can accidentally accept `""` as "no digest required".
#[derive(Clone, PartialEq, Eq, Hash)]
pub struct Sha256Digest([u8; 32]);

impl Sha256Digest {
    /// The only fallible entry point. Uppercase hex is REFUSED rather than
    /// normalised: a catalog that renders digests inconsistently is a defect we
    /// want surfaced, and silent normalisation is how "equal" quietly stops
    /// meaning equal.
    pub fn parse(hex: &str) -> Result<Self, DigestParseError> {
        if hex.is_empty() {
            return Err(DigestParseError::Empty);
        }
        if hex.len() != 64 {
            return Err(DigestParseError::WrongLength { len: hex.len() });
        }
        let mut bytes = [0u8; 32];
        for (slot, pair) in bytes.iter_mut().zip(hex.as_bytes().chunks_exact(2)) {
            let high = decode_lowercase_hex_digit(pair[0])?;
            let low = decode_lowercase_hex_digit(pair[1])?;
            *slot = (high << 4) | low;
        }
        Ok(Self(bytes))
    }

    #[must_use]
    pub fn from_bytes(bytes: [u8; 32]) -> Self {
        Self(bytes)
    }

    #[must_use]
    pub fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }

    #[must_use]
    pub fn to_hex(&self) -> String {
        codevalanche_digest_contract::to_hex(&self.0)
    }
}

impl fmt::Display for Sha256Digest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.to_hex())
    }
}

/// Debug renders the digest in full: it is a public integrity value, never a
/// secret, and truncating it in logs is how mismatches become unreproducible.
impl fmt::Debug for Sha256Digest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Sha256Digest({})", self.to_hex())
    }
}

/// A well-formed electron-builder SHA-512 digest: standard base64, 86 data
/// characters and the required `==` padding for a 64-byte value.
#[derive(Clone, PartialEq, Eq, Hash)]
pub struct Sha512Digest(String);

impl Sha512Digest {
    pub fn parse(base64: &str) -> Result<Self, DigestParseError> {
        if base64.is_empty() {
            return Err(DigestParseError::Empty);
        }
        let bytes = base64.as_bytes();
        if bytes.len() != 88 {
            return Err(DigestParseError::WrongLength { len: bytes.len() });
        }
        if bytes[86..] != *b"=="
            || !bytes[..86]
                .iter()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/'))
        {
            return Err(DigestParseError::NotBase64Sha512);
        }
        Ok(Self(base64.to_string()))
    }

    #[must_use]
    pub fn from_bytes(bytes: [u8; 64]) -> Self {
        Self(codevalanche_digest_contract::to_base64(&bytes))
    }

    #[must_use]
    pub fn to_base64(&self) -> String {
        self.0.clone()
    }

    /// Filesystem-safe content key. Standard base64's `/` cannot be used as a
    /// path component, so the SHA-512 namespace uses its base64url spelling.
    #[must_use]
    pub fn staging_key(&self) -> String {
        format!(
            "sha512-{}",
            self.0
                .trim_end_matches('=')
                .replace('+', "-")
                .replace('/', "_")
        )
    }
}

impl fmt::Display for Sha512Digest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl fmt::Debug for Sha512Digest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Sha512Digest({})", self.0)
    }
}

fn decode_lowercase_hex_digit(byte: u8) -> Result<u8, DigestParseError> {
    match byte {
        b'0'..=b'9' => Ok(byte - b'0'),
        b'a'..=b'f' => Ok(byte - b'a' + 10),
        _ => Err(DigestParseError::NotLowercaseHex),
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum DigestParseError {
    Empty,
    WrongLength { len: usize },
    NotLowercaseHex,
    NotBase64Sha512,
}

impl DigestParseError {
    /// Every parse failure is fatal, but the codes stay distinct so an operator
    /// can tell "the catalog entry has no digest" from "the digest is garbage".
    #[must_use]
    pub fn fatal_code(&self) -> FatalCode {
        match self {
            Self::Empty => FatalCode::DigestMissing,
            Self::WrongLength { .. } | Self::NotLowercaseHex | Self::NotBase64Sha512 => {
                FatalCode::DigestMalformed
            }
        }
    }
}

impl fmt::Display for DigestParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Empty => f.write_str("expected sha256 digest is empty"),
            Self::WrongLength { len } => {
                write!(f, "expected sha256 digest must be 64 hex chars, got {len}")
            }
            Self::NotLowercaseHex => {
                f.write_str("expected sha256 digest must be lowercase hex [0-9a-f]")
            }
            Self::NotBase64Sha512 => {
                f.write_str("expected sha512 digest must be canonical padded base64")
            }
        }
    }
}

/// The SHA-256 model-artifact request carried by protocol version 3.
///
/// Note what is absent: any flag that turns verification off, any "trust the
/// bytes already on disk" hint, any digest-optional shape.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DownloadRequest {
    #[serde(rename = "protocolVersion")]
    pub protocol_version: u32,
    /// Source URL. See `codevalanche-downloader`'s scheme policy: unsupported
    /// schemes are refused typed, never attempted.
    pub url: String,
    /// REQUIRED. Serde rejects the frame outright if it is absent.
    #[serde(rename = "expectedSha256")]
    pub expected_sha256: String,
    /// REQUIRED, and must be > 0. Belt to the digest's braces: it lets a
    /// truncation be named as a truncation instead of surfacing as a confusing
    /// digest mismatch.
    #[serde(rename = "expectedSizeBytes")]
    pub expected_size_bytes: u64,
    /// Directory holding in-progress `.part` files. Never the destination
    /// directory's published namespace.
    #[serde(rename = "stagingDir")]
    pub staging_dir: String,
    /// Where the artifact becomes observable — and only ever by atomic rename
    /// of an already-verified staged file.
    #[serde(rename = "destinationPath")]
    pub destination_path: String,
}

/// Update-artifact transfer. Separate from [`DownloadRequest`] so SHA-256
/// model callers cannot accidentally widen their contract and update callers
/// cannot smuggle a digest-free or wrong-algorithm request through an option.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DownloadSha512Request {
    #[serde(rename = "protocolVersion")]
    pub protocol_version: u32,
    pub url: String,
    #[serde(rename = "expectedSha512")]
    pub expected_sha512: String,
    #[serde(rename = "ifRange", default)]
    pub if_range: Option<String>,
    #[serde(rename = "expectedSizeBytes")]
    pub expected_size_bytes: u64,
    #[serde(rename = "stagingDir")]
    pub staging_dir: String,
    #[serde(rename = "destinationPath")]
    pub destination_path: String,
}

/// Filesystem-only lifecycle request for an already admitted SHA-512 update.
/// It carries no URL because inspect/clear must never open a socket.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Sha512StagingRequest {
    #[serde(rename = "protocolVersion")]
    pub protocol_version: u32,
    #[serde(rename = "expectedSha512")]
    pub expected_sha512: String,
    #[serde(rename = "expectedSizeBytes")]
    pub expected_size_bytes: u64,
    #[serde(rename = "stagingDir")]
    pub staging_dir: String,
    #[serde(rename = "destinationPath")]
    pub destination_path: String,
}

/// Directory-level eviction of the update staging root.
///
/// [`Sha512StagingRequest`] addresses ONE job's two paths, so `clear_sha512` can
/// never reclaim the version directory of a candidate the caller no longer
/// holds. That is how `<userData>/updates` grew to 2.27 GB of dead installers
/// for 15 superseded versions on the reference profile (2026-09-10).
///
/// This is the only request in the contract whose host ENUMERATES. It carries
/// no removable path of its own: every name it may remove is read from the
/// filesystem and must pass the product's version shape, and every removal is
/// contained under `stagingRoot`.
///
/// The protocol version is NOT bumped for it. Bumping is for a change to a
/// shape a peer already speaks; this adds a request older hosts have never
/// seen, and an older host meeting it answers `request_malformed` and exits
/// non-zero — fail-closed, which is the property the version gate protects.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UpdateStagingSweepRequest {
    #[serde(rename = "protocolVersion")]
    pub protocol_version: u32,
    /// `<userData>/updates`. Nothing outside this directory is removable.
    #[serde(rename = "stagingRoot")]
    pub staging_root: String,
    /// The single version directory to keep. The empty string keeps NONE — an
    /// up-to-date check wants nothing staged at all. Deliberately not an
    /// `Option`: "the caller omitted the field" must be a parse failure, not a
    /// silent instruction to evict the candidate the caller meant to protect.
    #[serde(rename = "keepVersion")]
    pub keep_version: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum DownloadClientMessage {
    Download(DownloadRequest),
    DownloadSha512(DownloadSha512Request),
    InspectSha512(Sha512StagingRequest),
    ClearSha512(Sha512StagingRequest),
    SweepUpdateStaging(UpdateStagingSweepRequest),
}

/// One entry the sweep looked at and did NOT remove, with the rule that stopped
/// it. A refusal nobody can read is indistinguishable from a sweep that found
/// nothing, and these are exactly the entries an operator needs named.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StagingSweepSkip {
    pub name: String,
    pub reason: StagingSweepSkipReason,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StagingSweepSkipReason {
    /// The name is not one the product's `VERSION_PATTERN` would accept, so it
    /// was never treated as a version directory.
    NotAVersionName,
    /// A symlink or reparse point: the door out of the staging root. Refused,
    /// never followed, never removed.
    ReparsePoint,
    /// A file. The update audit receipts are siblings of the version
    /// directories and this authority removes directories only.
    NotADirectory,
    /// The entry resolves to a parent that is not the staging root.
    OutsideStagingRoot,
    /// The entry could not be inspected at all.
    Unreadable,
    /// Inspection passed and the removal itself failed.
    RemoveFailed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Sha512InspectionState {
    Absent,
    Partial,
    Published,
}

/// What the downloader emits. Exactly one of `published` / `refused` / `fatal`
/// is terminal; `progress` frames may precede it.
#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum DownloaderMessage {
    Progress {
        completed: u64,
        total: u64,
    },
    /// The artifact is now observable at `path`, and these bytes were read back
    /// FROM DISK and hashed after the last write — `sha256` is what a reader
    /// will find there, not what the transfer believed it wrote.
    Published {
        path: String,
        sha256: String,
        bytes: u64,
        /// True when this transfer continued an existing `.part` file. The
        /// digest above covers the resumed prefix too.
        resumed: bool,
    },
    Inspected {
        state: Sha512InspectionState,
        bytes: u64,
    },
    Cleared {
        staging: StagingDisposition,
    },
    /// The terminal frame of a staging sweep. Field names are renamed one by
    /// one on purpose: `rename_all` on the enum renames VARIANTS, not the
    /// fields inside a struct variant, and a silently snake_case `removed_versions`
    /// would be dropped by the TypeScript reader's exact-key check.
    Swept {
        #[serde(rename = "removedVersions")]
        removed_versions: Vec<String>,
        #[serde(rename = "reclaimedBytes")]
        reclaimed_bytes: u64,
        #[serde(rename = "skippedEntries")]
        skipped_entries: Vec<StagingSweepSkip>,
    },
    Refused {
        code: RefusalCode,
        detail: String,
        staging: StagingDisposition,
    },
    Fatal {
        code: FatalCode,
        detail: String,
    },
}

/// Non-fatal stops. Every one of them leaves the destination path untouched.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RefusalCode {
    /// The transfer ended before `expectedSizeBytes` bytes had been written.
    TruncatedTransfer,
    /// The staged bytes, re-read from disk, do not hash to the expected digest.
    DigestMismatch,
    /// The server sent more bytes than the artifact is declared to have.
    OversizeBody,
    /// The server's own size declaration disagrees with the expected size.
    SizeDeclarationMismatch,
    /// A resume was requested and the server did not honour the byte range.
    RangeNotSatisfied,
    /// A 206 arrived whose Content-Range is missing, malformed, or lying.
    ContentRangeInvalid,
    /// The existing `.part` file cannot be resumed from (too large, not a
    /// regular file, unreadable).
    StagingArtifactInvalid,
    /// Something already exists at the destination. Refused, never overwritten.
    DestinationOccupied,
    /// The response used a transfer/content encoding this downloader will not
    /// account for byte-exactly.
    UnsupportedEncoding,
    /// HTTP status the downloader will not treat as a body.
    HttpStatusUnexpected,
    /// Connect / read / write failure against the origin.
    TransportFailed,
    /// Verification passed but the artifact could not be moved into place.
    PublishFailed,
    /// Local filesystem operation failed (staging dir, open, sync).
    StorageFailed,
}

/// Session-terminal refusals. The process exits non-zero right after emitting
/// one, having touched nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FatalCode {
    ProtocolVersionUnsupported,
    RequestMalformed,
    /// The expected digest was empty. There is no digest-free download.
    DigestMissing,
    /// The expected digest was present but not 64 lowercase hex characters.
    DigestMalformed,
    ExpectedSizeInvalid,
    /// URL scheme this build will not fetch. Refused before any socket.
    SchemeUnsupported,
    FrameTooLarge,
    /// The first frame was not a `download` request.
    HandshakeRequired,
}

/// What the refusal left behind. There is no "unknown" variant: a caller can
/// always act on this without inspecting the filesystem itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StagingDisposition {
    /// Nothing was staged.
    Absent,
    /// The partial file was kept, deliberately, so the transfer can resume.
    /// Safe because resumption re-hashes those bytes from disk and the final
    /// digest covers them — a tampered prefix cannot survive it.
    Retained,
    /// The staged bytes failed verification and were moved aside under a
    /// `.rejected-*` name so the next attempt starts clean and the evidence
    /// survives for diagnosis.
    Quarantined,
    /// The staged bytes were deleted.
    Removed,
}

/// Fail-closed version gate. A caller that forgets to call this cannot get a
/// `DownloadJob` built either — the downloader's entry point calls it — but it
/// is public so the TypeScript-facing conformance surface can exercise it.
pub fn check_protocol_version(version: u32) -> Result<(), FatalCode> {
    if version == DOWNLOAD_PROTOCOL_VERSION {
        Ok(())
    } else {
        Err(FatalCode::ProtocolVersionUnsupported)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_request_without_a_digest_field_does_not_parse() {
        let json = r#"{"type":"download","protocolVersion":1,"url":"http://x/y",
            "expectedSizeBytes":10,"stagingDir":"s","destinationPath":"d"}"#;
        let parsed = serde_json::from_str::<DownloadClientMessage>(json);
        assert!(
            parsed.is_err(),
            "digest-free request must not be representable"
        );
    }

    #[test]
    fn an_update_request_carries_a_required_base64_sha512_without_weakening_sha256_downloads() {
        let expected = format!("{}==", "A".repeat(86));
        let json = format!(
            r#"{{"type":"download_sha512","protocolVersion":2,"url":"http://x/update.exe",
                "expectedSha512":"{expected}","expectedSizeBytes":10,
                "stagingDir":"s","destinationPath":"d"}}"#
        );
        let parsed = serde_json::from_str::<DownloadClientMessage>(&json)
            .expect("a strict SHA-512 update request must parse");
        match parsed {
            DownloadClientMessage::DownloadSha512(request) => {
                assert_eq!(request.expected_sha512, expected);
                assert_eq!(request.protocol_version, 2);
            }
            DownloadClientMessage::Download(_)
            | DownloadClientMessage::InspectSha512(_)
            | DownloadClientMessage::ClearSha512(_)
            | DownloadClientMessage::SweepUpdateStaging(_) => {
                panic!("SHA-512 request was weakened into the SHA-256 request shape")
            }
        }

        let missing = r#"{"type":"download_sha512","protocolVersion":2,"url":"http://x/update.exe",
            "expectedSizeBytes":10,"stagingDir":"s","destinationPath":"d"}"#;
        assert!(
            serde_json::from_str::<DownloadClientMessage>(missing).is_err(),
            "a digest-free update transfer must not be representable"
        );
    }

    #[test]
    fn sha512_inspect_and_clear_are_strict_versioned_commands() {
        let expected = format!("{}==", "A".repeat(86));
        let inspect = format!(
            r#"{{"type":"inspect_sha512","protocolVersion":3,
                "expectedSha512":"{expected}","expectedSizeBytes":10,
                "stagingDir":"s","destinationPath":"d"}}"#
        );
        assert!(matches!(
            serde_json::from_str::<DownloadClientMessage>(&inspect).expect("inspect parses"),
            DownloadClientMessage::InspectSha512(_)
        ));

        let clear = format!(
            r#"{{"type":"clear_sha512","protocolVersion":3,
                "expectedSha512":"{expected}","expectedSizeBytes":10,
                "stagingDir":"s","destinationPath":"d"}}"#
        );
        assert!(matches!(
            serde_json::from_str::<DownloadClientMessage>(&clear).expect("clear parses"),
            DownloadClientMessage::ClearSha512(_)
        ));

        let widened = clear.replace("}", ",\"skipContainment\":true}");
        assert!(serde_json::from_str::<DownloadClientMessage>(&widened).is_err());
    }

    #[test]
    fn the_staging_sweep_request_is_strict_and_cannot_omit_what_it_must_keep() {
        let swept = r#"{"type":"sweep_update_staging","protocolVersion":3,
            "stagingRoot":"C:/u/updates","keepVersion":"0.1.99"}"#;
        match serde_json::from_str::<DownloadClientMessage>(swept).expect("sweep parses") {
            DownloadClientMessage::SweepUpdateStaging(request) => {
                assert_eq!(request.keep_version, "0.1.99");
                assert_eq!(request.staging_root, "C:/u/updates");
            }
            _ => panic!("the sweep request parsed as some other command"),
        }

        // Keeping nothing is said explicitly, never by omission.
        let omitted = r#"{"type":"sweep_update_staging","protocolVersion":3,
            "stagingRoot":"C:/u/updates"}"#;
        assert!(
            serde_json::from_str::<DownloadClientMessage>(omitted).is_err(),
            "a sweep that forgot which version to keep must not parse as keep-nothing"
        );

        let widened = swept.replace("}", ",\"followLinks\":true}");
        assert!(serde_json::from_str::<DownloadClientMessage>(&widened).is_err());
    }

    #[test]
    fn the_sweep_report_reaches_the_typescript_reader_in_camel_case() {
        let frame = serde_json::to_string(&DownloaderMessage::Swept {
            removed_versions: vec!["0.1.97".into()],
            reclaimed_bytes: 42,
            skipped_entries: vec![StagingSweepSkip {
                name: "0.1.90".into(),
                reason: StagingSweepSkipReason::ReparsePoint,
            }],
        })
        .expect("serializable");
        assert!(frame.contains(r#""removedVersions":["0.1.97"]"#), "{frame}");
        assert!(frame.contains(r#""reclaimedBytes":42"#), "{frame}");
        assert!(frame.contains(r#""reason":"reparse_point""#), "{frame}");
    }

    #[test]
    fn an_unknown_field_is_refused_rather_than_ignored() {
        let json = r#"{"type":"download","protocolVersion":1,"url":"http://x/y",
            "expectedSha256":"aa","expectedSizeBytes":10,"stagingDir":"s",
            "destinationPath":"d","skipVerification":true}"#;
        assert!(serde_json::from_str::<DownloadClientMessage>(json).is_err());
    }

    #[test]
    fn proxy_configuration_is_not_a_silent_v1_transport_override() {
        let json = r#"{"type":"download","protocolVersion":1,"url":"https://origin.example/model",
            "expectedSha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "expectedSizeBytes":10,"stagingDir":"s","destinationPath":"d",
            "proxyUrl":"http://proxy.example:8080"}"#;
        assert!(
            serde_json::from_str::<DownloadClientMessage>(json).is_err(),
            "v3 has no authenticated proxy/TLS contract, so a proxy field must fail closed"
        );
    }

    #[test]
    fn version_mismatch_is_a_typed_fatal_in_both_directions() {
        assert_eq!(check_protocol_version(DOWNLOAD_PROTOCOL_VERSION), Ok(()));
        assert_eq!(
            check_protocol_version(DOWNLOAD_PROTOCOL_VERSION + 1),
            Err(FatalCode::ProtocolVersionUnsupported)
        );
        assert_eq!(
            check_protocol_version(0),
            Err(FatalCode::ProtocolVersionUnsupported)
        );
    }

    #[test]
    fn digest_parsing_refuses_empty_wrong_length_and_uppercase() {
        assert_eq!(
            Sha256Digest::parse("").unwrap_err(),
            DigestParseError::Empty
        );
        assert_eq!(
            Sha256Digest::parse("").unwrap_err().fatal_code(),
            FatalCode::DigestMissing
        );
        assert_eq!(
            Sha256Digest::parse("abc").unwrap_err(),
            DigestParseError::WrongLength { len: 3 }
        );
        let upper = "E3B0C44298FC1C149AFBF4C8996FB92427AE41E4649B934CA495991B7852B855";
        assert_eq!(
            Sha256Digest::parse(upper).unwrap_err(),
            DigestParseError::NotLowercaseHex
        );
        assert_eq!(
            Sha256Digest::parse(upper).unwrap_err().fatal_code(),
            FatalCode::DigestMalformed
        );
        // 64 chars, but one of them is not hex.
        let non_hex = "g3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
        assert_eq!(
            Sha256Digest::parse(non_hex).unwrap_err(),
            DigestParseError::NotLowercaseHex
        );
        assert_eq!(
            Sha512Digest::parse(&format!("{}!=", "A".repeat(86))).unwrap_err(),
            DigestParseError::NotBase64Sha512
        );
    }

    #[test]
    fn digest_round_trips_through_hex() {
        let hex = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
        let digest = Sha256Digest::parse(hex).expect("valid");
        assert_eq!(digest.to_hex(), hex);
        assert_eq!(Sha256Digest::from_bytes(*digest.as_bytes()), digest);
    }

    #[test]
    fn sha512_digest_round_trips_and_has_a_filesystem_safe_namespace() {
        let base64 = format!("{}==", "A".repeat(86));
        let digest = Sha512Digest::parse(&base64).expect("valid");
        assert_eq!(digest.to_base64(), base64);
        assert_eq!(digest.staging_key(), format!("sha512-{}", "A".repeat(86)));
        assert!(!digest.staging_key().contains(['/', '+', '=']));
    }

    #[test]
    fn refusal_and_fatal_codes_serialize_snake_case_for_the_typescript_reader() {
        let refused = serde_json::to_string(&DownloaderMessage::Refused {
            code: RefusalCode::DigestMismatch,
            detail: "x".into(),
            staging: StagingDisposition::Quarantined,
        })
        .expect("serializable");
        assert!(refused.contains(r#""code":"digest_mismatch""#), "{refused}");
        assert!(refused.contains(r#""staging":"quarantined""#), "{refused}");

        let fatal = serde_json::to_string(&DownloaderMessage::Fatal {
            code: FatalCode::ProtocolVersionUnsupported,
            detail: "x".into(),
        })
        .expect("serializable");
        assert!(
            fatal.contains(r#""code":"protocol_version_unsupported""#),
            "{fatal}"
        );
    }

    /// The contract must not grow a way to say "skip verification", and no
    /// field of it may become optional. This reads the DECLARATIONS only —
    /// doc comments and attributes are stripped first, so prose about
    /// verification cannot trip it and a real `Option<...>` field cannot hide
    /// behind prose either.
    #[test]
    fn the_request_shape_carries_no_verification_opt_out() {
        let source = include_str!("lib.rs");
        let body = source
            .split("pub struct DownloadRequest {")
            .nth(1)
            .and_then(|rest| rest.split("\n}").next())
            .expect("DownloadRequest struct present");
        let declarations: String = body
            .lines()
            .map(str::trim)
            .filter(|line| !line.starts_with("///") && !line.starts_with("#[") && !line.is_empty())
            .collect::<Vec<_>>()
            .join("\n")
            .to_lowercase();
        assert!(
            declarations.contains("expected_sha256: string"),
            "the digest field vanished from the contract: {declarations}"
        );
        for forbidden in [
            "option<",
            "skip",
            "verify",
            "insecure",
            "trust",
            "unchecked",
        ] {
            assert!(
                !declarations.contains(forbidden),
                "DownloadRequest gained a {forbidden:?}-shaped field: {declarations}"
            );
        }
    }
}
