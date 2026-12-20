//! Explicit, typed grants. There is no ambient authority and no default grant.
//!
//! A [`FsGrant`] is the ONLY way to obtain a [`crate::ContainedFs`]. It cannot be
//! `Default`-constructed, it cannot be built from an environment variable, and it
//! cannot be built from a path that does not exist as a directory: every one of those
//! is a typed refusal instead.

use std::path::{Path, PathBuf};

use serde::Deserialize;

use crate::refusal::Refusal;

/// What a grant permits. Deliberately not `Copy`-into-a-bool anywhere: the write path
/// asks the enum, so "unknown" cannot silently become "allowed".
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GrantMode {
    ReadOnly,
    ReadWrite,
}

impl GrantMode {
    pub fn as_str(self) -> &'static str {
        match self {
            GrantMode::ReadOnly => "read-only",
            GrantMode::ReadWrite => "read-write",
        }
    }

    fn parse(raw: &str) -> Result<GrantMode, Refusal> {
        match raw {
            "read-only" => Ok(GrantMode::ReadOnly),
            "read-write" => Ok(GrantMode::ReadWrite),
            other => Err(Refusal::GrantUnparsable {
                reason: format!("unknown grant mode {other:?}"),
            }),
        }
    }
}

/// The wire shape. `deny_unknown_fields` is load-bearing: a grant carrying a field
/// this build does not understand is refused rather than partially honoured.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawGrant {
    version: u32,
    root: String,
    mode: String,
}

/// The version of the grant document this build understands. An older or newer
/// document is a refusal, never a best-effort read.
pub const GRANT_VERSION: u32 = 1;

/// A parsed, validated grant. `root` is stored CANONICALISED — every containment
/// decision is made against the real on-disk root, so a root that is itself reached
/// through a junction is resolved once, here, instead of being re-litigated per call.
#[derive(Debug, Clone)]
pub struct FsGrant {
    root: PathBuf,
    mode: GrantMode,
}

impl FsGrant {
    /// Build a grant from parts, canonicalising and validating the root.
    pub fn new(root: impl AsRef<Path>, mode: GrantMode) -> Result<FsGrant, Refusal> {
        let root = root.as_ref();
        if root.as_os_str().is_empty() {
            return Err(Refusal::GrantRootUnavailable {
                reason: "empty root".to_string(),
            });
        }
        if !root.is_absolute() {
            return Err(Refusal::GrantRootUnavailable {
                reason: format!("root is not absolute: {}", root.display()),
            });
        }
        let canonical =
            std::fs::canonicalize(root).map_err(|error| Refusal::GrantRootUnavailable {
                reason: format!("cannot canonicalise {}: {error}", root.display()),
            })?;
        let metadata =
            std::fs::metadata(&canonical).map_err(|error| Refusal::GrantRootUnavailable {
                reason: format!("cannot stat {}: {error}", canonical.display()),
            })?;
        if !metadata.is_dir() {
            return Err(Refusal::GrantRootUnavailable {
                reason: format!("root is not a directory: {}", canonical.display()),
            });
        }
        Ok(FsGrant {
            root: canonical,
            mode,
        })
    }

    /// Parse a grant document. An absent (empty / whitespace-only) document is
    /// [`Refusal::GrantAbsent`]; a malformed one is [`Refusal::GrantUnparsable`].
    /// Neither ever yields a usable grant.
    pub fn parse_json(document: &str) -> Result<FsGrant, Refusal> {
        if document.trim().is_empty() {
            return Err(Refusal::GrantAbsent);
        }
        let raw: RawGrant =
            serde_json::from_str(document).map_err(|error| Refusal::GrantUnparsable {
                reason: error.to_string(),
            })?;
        if raw.version != GRANT_VERSION {
            return Err(Refusal::GrantUnparsable {
                reason: format!(
                    "unsupported grant version {} (this build understands {GRANT_VERSION})",
                    raw.version
                ),
            });
        }
        let mode = GrantMode::parse(&raw.mode)?;
        FsGrant::new(&raw.root, mode)
    }

    /// The canonical granted root. Every resolved path must live under this.
    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn mode(&self) -> GrantMode {
        self.mode
    }
}
