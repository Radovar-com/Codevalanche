//! The operation vocabulary a transaction speaks, and the identity a
//! transaction is known by.
//!
//! These types are the wire contract between the TypeScript cockpit and the
//! Rust kernel. The cockpit decides *what* should change and whether the user
//! permitted it; this vocabulary is how that decision is expressed. Nothing
//! here carries a policy field — no grant, no mode, no approval token —
//! because a mechanism that can be handed its own authorization is a mechanism
//! whose authorization can be forged.

use std::fmt;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::meta::FileMeta;

/// A transaction identifier.
///
/// Opaque and caller-supplied. The kernel never invents one, because a kernel
/// that generates its own ids cannot be replayed deterministically in a test,
/// and the id has to survive a process restart to be useful in recovery.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct TransactionId(pub String);

impl TransactionId {
    /// Accepts only ids that are safe as a filesystem component: 1..=64 chars
    /// from `[A-Za-z0-9._-]`, not starting with a dot.
    ///
    /// The id becomes a directory name in the staging area, so an id that can
    /// contain a separator is a path-traversal primitive.
    pub fn parse(raw: &str) -> Option<Self> {
        if raw.is_empty() || raw.len() > 64 || raw.starts_with('.') {
            return None;
        }
        let valid = raw
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'));
        valid.then(|| Self(raw.to_owned()))
    }

    #[inline]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for TransactionId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// What the caller expects to be true of a target before the operation runs.
///
/// This is optimistic concurrency, and it is mandatory rather than optional for
/// replacements: an agent that read a file, thought for ten seconds, and then
/// wrote it back must not silently clobber an edit the user made in between.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Precondition {
    /// No expectation. Used for genuinely unconditional writes such as
    /// first-time scaffolding.
    None,
    /// The path must not exist.
    Absent,
    /// The path must exist, with any content.
    Present,
    /// The path must exist and its content must hash to exactly this digest.
    ContentHash { sha256: String },
    /// The path must exist and its size and modification time must match.
    /// Weaker than a hash and much cheaper on large files; the caller chooses.
    Metadata { size: u64, modified_ms: i64 },
}

impl Precondition {
    #[inline]
    pub const fn requires_existing(&self) -> bool {
        matches!(self, Self::Present | Self::ContentHash { .. } | Self::Metadata { .. })
    }
}

/// One filesystem mutation.
///
/// Paths are always **relative to the transaction root** and are validated
/// before use; an absolute path or one that escapes the root is refused, not
/// normalized into obedience.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum FileOp {
    /// Create or replace a file with exactly these bytes.
    WriteFile {
        path: PathBuf,
        #[serde(with = "crate::ops::base64_bytes")]
        content: Vec<u8>,
        precondition: Precondition,
        /// Create parent directories when missing.
        create_parents: bool,
    },
    /// Remove a file. A missing file with `Precondition::None` is a no-op, not
    /// an error, because a delete that races another delete succeeded either
    /// way.
    DeleteFile { path: PathBuf, precondition: Precondition },
    /// Create a directory, and its parents when asked.
    CreateDir { path: PathBuf, create_parents: bool },
    /// Remove a directory. `recursive` is bounded by the walk limits.
    DeleteDir { path: PathBuf, recursive: bool },
    /// Move a file or directory within the root.
    Move { from: PathBuf, to: PathBuf, overwrite: bool, precondition: Precondition },
    /// Copy a file within the root.
    Copy { from: PathBuf, to: PathBuf, overwrite: bool },
    /// Replace `target` with exact `content` through handles retained by the
    /// caller. The journal owns validation, pre-images, ordering and recovery;
    /// the caller owns the platform handle operation.
    CustodiedReplace {
        staging: PathBuf,
        target: PathBuf,
        /// Internal name that temporarily owns the replaced target while its
        /// retained handle remains open. It must be absent at prepare time.
        replaced: PathBuf,
        #[serde(with = "crate::ops::base64_bytes")]
        content: Vec<u8>,
        precondition: Precondition,
    },
    /// Change only the executable bit (POSIX) or read-only flag (Windows).
    SetPermissions { path: PathBuf, read_only: bool, executable: bool },
}

impl FileOp {
    /// Every path this operation touches, for conflict detection and for the
    /// pre-image capture that makes undo possible.
    pub fn touched_paths(&self) -> Vec<&PathBuf> {
        match self {
            Self::WriteFile { path, .. }
            | Self::DeleteFile { path, .. }
            | Self::CreateDir { path, .. }
            | Self::DeleteDir { path, .. }
            | Self::SetPermissions { path, .. } => vec![path],
            Self::Move { from, to, .. } | Self::Copy { from, to, .. } => vec![from, to],
            Self::CustodiedReplace { staging, target, replaced, .. } => {
                vec![staging, target, replaced]
            }
        }
    }

    /// The path whose prior content must be captured before this runs, if any.
    pub fn undo_source(&self) -> Option<&PathBuf> {
        match self {
            Self::WriteFile { path, .. }
            | Self::DeleteFile { path, .. }
            | Self::SetPermissions { path, .. } => Some(path),
            Self::Move { from, .. } => Some(from),
            Self::Copy { to, .. } => Some(to),
            Self::CustodiedReplace { target, .. } => Some(target),
            Self::CreateDir { .. } | Self::DeleteDir { .. } => None,
        }
    }

    /// Bytes this operation contributes to the transaction payload budget.
    pub fn payload_bytes(&self) -> u64 {
        match self {
            Self::WriteFile { content, .. } | Self::CustodiedReplace { content, .. } => {
                content.len() as u64
            }
            _ => 0,
        }
    }

    /// A short stable label for receipts and logs.
    pub const fn label(&self) -> &'static str {
        match self {
            Self::WriteFile { .. } => "writeFile",
            Self::DeleteFile { .. } => "deleteFile",
            Self::CreateDir { .. } => "createDir",
            Self::DeleteDir { .. } => "deleteDir",
            Self::Move { .. } => "move",
            Self::Copy { .. } => "copy",
            Self::CustodiedReplace { .. } => "custodiedReplace",
            Self::SetPermissions { .. } => "setPermissions",
        }
    }
}

/// What actually happened to one operation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum OpOutcome {
    /// The mutation was performed.
    Applied {
        path: PathBuf,
        /// Metadata after the change, for the receipt.
        after: FileMeta,
        /// Digest of the pre-image stored in the blob store, when one existed.
        #[serde(skip_serializing_if = "Option::is_none")]
        undo_blob: Option<String>,
    },
    /// The mutation was unnecessary: the filesystem already matched the intent.
    NoOp { path: PathBuf, reason: String },
    /// The mutation was refused. The transaction as a whole fails.
    Refused { path: PathBuf, code: crate::error::FsErrorCode, detail: String },
    /// Durable pre-mutation marker for one caller-custodied operation. Each
    /// touched path names the only content states recovery may overwrite.
    CustodyArmed {
        path: PathBuf,
        expectations: Vec<CustodiedPathExpectation>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustodiedPathExpectation {
    pub path: PathBuf,
    /// `None` means absent; `Some` is the exact allowed content digest.
    pub allowed_sha256: Vec<Option<String>>,
}

impl OpOutcome {
    #[inline]
    pub const fn is_refused(&self) -> bool {
        matches!(self, Self::Refused { .. })
    }

    pub fn path(&self) -> &PathBuf {
        match self {
            Self::Applied { path, .. }
            | Self::NoOp { path, .. }
            | Self::Refused { path, .. }
            | Self::CustodyArmed { path, .. } => {
                path
            }
        }
    }
}

/// A validated, conflict-free set of operations ready to execute.
///
/// Building a plan is the point at which ordering and conflicts are resolved,
/// so execution has no decisions left to make. An executor that still has
/// decisions to make is an executor that can make a different one after a
/// crash.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransactionPlan {
    pub id: TransactionId,
    pub root: PathBuf,
    pub ops: Vec<FileOp>,
    /// Caller-supplied description, carried into the journal and the receipt so
    /// a human reading a recovery report knows what was being attempted.
    pub summary: String,
}

/// Base64 codec for byte payloads in the JSON wire form.
///
/// Journal records are JSON so they can be read by a human during an incident
/// and by the TypeScript harness during a test. File content is not text, so it
/// is base64 — implemented here rather than pulled in, because this crate ships
/// inside the integrity path and every dependency there is a decision.
pub mod base64_bytes {
    use serde::{de::Error as _, Deserialize, Deserializer, Serializer};

    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

    /// Encodes bytes as standard base64 with `=` padding.
    pub fn encode(bytes: &[u8]) -> String {
        let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
        for chunk in bytes.chunks(3) {
            let b0 = chunk[0] as u32;
            let b1 = *chunk.get(1).unwrap_or(&0) as u32;
            let b2 = *chunk.get(2).unwrap_or(&0) as u32;
            let triple = (b0 << 16) | (b1 << 8) | b2;
            out.push(ALPHABET[((triple >> 18) & 0x3f) as usize] as char);
            out.push(ALPHABET[((triple >> 12) & 0x3f) as usize] as char);
            out.push(if chunk.len() > 1 {
                ALPHABET[((triple >> 6) & 0x3f) as usize] as char
            } else {
                '='
            });
            out.push(if chunk.len() > 2 {
                ALPHABET[(triple & 0x3f) as usize] as char
            } else {
                '='
            });
        }
        out
    }

    /// Decodes standard base64, rejecting any character outside the alphabet.
    pub fn decode(text: &str) -> Result<Vec<u8>, &'static str> {
        let bytes = text.as_bytes();
        if !bytes.len().is_multiple_of(4) {
            return Err("base64 length is not a multiple of 4");
        }
        let mut out = Vec::with_capacity(bytes.len() / 4 * 3);
        let value = |byte: u8| -> Result<u32, &'static str> {
            match byte {
                b'A'..=b'Z' => Ok(u32::from(byte - b'A')),
                b'a'..=b'z' => Ok(u32::from(byte - b'a') + 26),
                b'0'..=b'9' => Ok(u32::from(byte - b'0') + 52),
                b'+' => Ok(62),
                b'/' => Ok(63),
                _ => Err("base64 contains a character outside the alphabet"),
            }
        };
        for (index, chunk) in bytes.chunks(4).enumerate() {
            let is_last = index == bytes.len() / 4 - 1;
            let pad = if is_last {
                usize::from(chunk[3] == b'=') + usize::from(chunk[2] == b'=')
            } else {
                0
            };
            if !is_last && chunk.contains(&b'=') {
                return Err("base64 padding appears before the final quantum");
            }
            if pad == 2 && chunk[2] != b'=' {
                return Err("base64 padding is malformed");
            }
            let c0 = value(chunk[0])?;
            let c1 = value(chunk[1])?;
            let c2 = if pad >= 2 { 0 } else { value(chunk[2])? };
            let c3 = if pad >= 1 { 0 } else { value(chunk[3])? };
            let triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
            out.push(((triple >> 16) & 0xff) as u8);
            if pad < 2 {
                out.push(((triple >> 8) & 0xff) as u8);
            }
            if pad < 1 {
                out.push((triple & 0xff) as u8);
            }
        }
        Ok(out)
    }

    pub fn serialize<S: Serializer>(bytes: &[u8], serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&encode(bytes))
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<u8>, D::Error> {
        let text = String::deserialize(deserializer)?;
        decode(&text).map_err(D::Error::custom)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transaction_ids_reject_path_separators_and_traversal() {
        assert!(TransactionId::parse("run-42_a.1").is_some());
        assert!(TransactionId::parse("").is_none());
        assert!(TransactionId::parse(".hidden").is_none());
        assert!(TransactionId::parse("a/b").is_none());
        assert!(TransactionId::parse("a\\b").is_none());
        assert!(TransactionId::parse("..").is_none());
        assert!(TransactionId::parse(&"a".repeat(65)).is_none());
        assert!(TransactionId::parse(&"a".repeat(64)).is_some());
    }

    #[test]
    fn base64_round_trips_every_length_class() {
        for len in 0..=64usize {
            let bytes: Vec<u8> = (0..len).map(|index| (index * 7 % 256) as u8).collect();
            let encoded = base64_bytes::encode(&bytes);
            assert_eq!(encoded.len() % 4, 0, "len {len} produced unpadded output");
            let decoded = base64_bytes::decode(&encoded).expect("decode");
            assert_eq!(decoded, bytes, "round trip failed at len {len}");
        }
    }

    #[test]
    fn base64_rejects_malformed_input() {
        assert!(base64_bytes::decode("A").is_err());
        assert!(base64_bytes::decode("AAAA=AAA").is_err());
        assert!(base64_bytes::decode("A!AA").is_err());
        assert!(base64_bytes::decode("A=AA").is_err());
    }

    #[test]
    fn touched_paths_covers_both_endpoints_of_a_move() {
        let op = FileOp::Move {
            from: PathBuf::from("a.txt"),
            to: PathBuf::from("b.txt"),
            overwrite: false,
            precondition: Precondition::Present,
        };
        let touched = op.touched_paths();
        assert_eq!(touched.len(), 2);
        assert_eq!(touched[0], &PathBuf::from("a.txt"));
        assert_eq!(touched[1], &PathBuf::from("b.txt"));
    }

    #[test]
    fn write_file_serializes_content_as_base64() {
        let op = FileOp::WriteFile {
            path: PathBuf::from("x.txt"),
            content: b"hello".to_vec(),
            precondition: Precondition::None,
            create_parents: true,
        };
        let json = serde_json::to_string(&op).expect("serialize");
        assert!(json.contains("\"aGVsbG8=\""), "unexpected encoding: {json}");
        let back: FileOp = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back, op);
    }
}
