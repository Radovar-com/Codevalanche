//! CU-W05 (M-CU::F12): what a remembered approval is bound to.
//!
//! Before, a Windows application's identity was the executable's file name
//! plus a SHA-256 of its *path*. That hash is a path binding, not a check of
//! the executable: a different program copied over the same path inherited
//! every "Always allow" the old one had.
//!
//! An identity now names the executable's content as well:
//!
//! - `canonical_id` = `windows-exe:<file name>#content-sha256:<hex of the file's bytes>`
//!   when the file could be read, or `windows-exe:<file name>#content-unverified`
//!   when it could not;
//! - `digest` stays the SHA-256 of the lower-cased path. It is only the path
//!   binding (and the key older rules were stored under), never a proof of
//!   what runs there.
//!
//! What a remembered rule covers:
//!
//! - **Allow** needs the exact identity. A changed binary at the same path, a
//!   moved copy, or another executable with the same name each asks again
//!   through the normal approval. An "Always allow" for an identity whose
//!   content could not be read is never reused: it would match whatever is
//!   at that path next. Task-scoped approvals stay bound to their own run.
//! - **Allow rules from before content identity** (`windows-exe:<name>` with a
//!   path hash) are legacy-unverified: they no longer cover a content
//!   identity, so the person confirms the app once through the normal
//!   approval. Access never widens silently.
//! - **Deny wins through every transition.** A person's "Never allow" covers
//!   the exact identity, the same file name at the same path whatever its
//!   content now is (including deny rules stored before this change), and the
//!   same content wherever it moved.
//!
//! Not covered here (named so nobody reads more into this than it is):
//! publisher signatures (Authenticode) are not read, so a signed update asks
//! again like any other changed binary; Store package identity and renamed
//! browsers are not recognised by identity.

use std::fs::File;
use std::io::{self, Read};
use std::path::Path;

use codevalanche_computer_use_protocol::{
    ApplicationIdentity, ApplicationRule, GrantDecision, GrantScope,
};
use sha2::{Digest, Sha256};

const WINDOWS_PREFIX: &str = "windows-exe:";
const CONTENT_MARKER: &str = "#content-sha256:";
const UNVERIFIED_MARKER: &str = "#content-unverified";

/// How an identity was established.
#[derive(Clone, Debug, PartialEq)]
enum Evidence<'a> {
    /// No content evidence: other platforms' identities and rules stored
    /// before content identity existed.
    Legacy,
    /// The SHA-256 of the executable's bytes.
    Content(&'a str),
    /// The executable could not be read.
    Unverified,
}

struct Parsed<'a> {
    base: &'a str,
    evidence: Evidence<'a>,
}

fn parse(identity: &ApplicationIdentity) -> Parsed<'_> {
    let canonical = identity.canonical_id.as_str();
    if canonical.starts_with(WINDOWS_PREFIX) {
        if let Some(index) = canonical.find(CONTENT_MARKER) {
            let content = &canonical[index + CONTENT_MARKER.len()..];
            if content.len() == 64 && content.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                return Parsed {
                    base: &canonical[..index],
                    evidence: Evidence::Content(content),
                };
            }
        }
        if let Some(base) = canonical.strip_suffix(UNVERIFIED_MARKER) {
            return Parsed {
                base,
                evidence: Evidence::Unverified,
            };
        }
    }
    Parsed {
        base: canonical,
        evidence: Evidence::Legacy,
    }
}

/// The path binding: SHA-256 of the lower-cased path. Not a content check.
pub fn windows_path_digest(path: &Path) -> String {
    let normalized = path.to_string_lossy().to_ascii_lowercase();
    format!("{:x}", Sha256::digest(normalized.as_bytes()))
}

/// SHA-256 of a file's bytes, streamed.
pub fn file_content_digest(path: &Path) -> io::Result<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 1 << 16];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(buffer.get(..read).ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "executable read exceeded buffer",
            )
        })?);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

/// The identity of a Windows executable from its name, path binding and (when
/// it could be read) content digest.
pub fn windows_application_identity(
    executable_name: &str,
    path_digest: String,
    content_digest: Option<&str>,
) -> ApplicationIdentity {
    let name = executable_name.to_ascii_lowercase();
    let canonical_id = match content_digest {
        Some(content) => format!(
            "{WINDOWS_PREFIX}{name}{CONTENT_MARKER}{}",
            content.to_ascii_lowercase()
        ),
        None => format!("{WINDOWS_PREFIX}{name}{UNVERIFIED_MARKER}"),
    };
    ApplicationIdentity {
        canonical_id,
        digest: path_digest,
    }
}

/// The identity of the executable at `path`, reading its content now.
pub fn windows_identity_for_executable(path: &Path) -> ApplicationIdentity {
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("application");
    let content = file_content_digest(path).ok();
    windows_application_identity(name, windows_path_digest(path), content.as_deref())
}

fn exact(left: &ApplicationIdentity, right: &ApplicationIdentity) -> bool {
    left.canonical_id == right.canonical_id && left.digest == right.digest
}

/// Whether a live "Never allow" rule covers `current`.
pub(crate) fn deny_covers(rule: &ApplicationIdentity, current: &ApplicationIdentity) -> bool {
    if exact(rule, current) {
        return true;
    }
    let rule_parsed = parse(rule);
    let current_parsed = parse(current);
    // Same file name at the same path, whatever the bytes are now (and deny
    // rules stored under the path-only identity).
    if rule_parsed.base == current_parsed.base && rule.digest == current.digest {
        return true;
    }
    // The same bytes, moved anywhere.
    matches!(
        (&rule_parsed.evidence, &current_parsed.evidence),
        (Evidence::Content(left), Evidence::Content(right)) if left.eq_ignore_ascii_case(right)
    )
}

/// Rollback safety for a "Never allow": the path-only identity (`windows-exe:<name>`
/// with the same path binding) that code from before content identity matches
/// exactly. A deny stored only as `windows-exe:<name>#content-…` would match
/// nothing after a revert and the person's refusal would be lost, so the store
/// keeps this companion deny next to it. `None` when the identity already is
/// path-only (or not a Windows executable).
pub(crate) fn path_only_deny_identity(
    identity: &ApplicationIdentity,
) -> Option<ApplicationIdentity> {
    let parsed = parse(identity);
    if parsed.evidence == Evidence::Legacy {
        return None;
    }
    Some(ApplicationIdentity {
        canonical_id: parsed.base.to_owned(),
        digest: identity.digest.clone(),
    })
}

/// Whether a live "Allow" rule's identity covers `current` for its scope.
pub(crate) fn allow_covers(rule: &ApplicationRule, current: &ApplicationIdentity) -> bool {
    debug_assert_eq!(rule.decision, GrantDecision::Allow);
    if !exact(&rule.identity, current) {
        return false;
    }
    // A remembered approval for an executable whose bytes could not be read
    // would follow whatever lands at that path next.
    !(rule.scope == GrantScope::Always && parse(&rule.identity).evidence == Evidence::Unverified)
}

/// Whether two identities name the same application for "one Always allow
/// per application": the exact identity, or the same file name at the same
/// path (the person confirmed the app again after its binary or the identity
/// format changed, so the older approval is superseded rather than listed twice).
pub(crate) fn supersedes_always_allow(
    existing: &ApplicationIdentity,
    incoming: &ApplicationIdentity,
) -> bool {
    exact(existing, incoming)
        || (existing.digest == incoming.digest && parse(existing).base == parse(incoming).base)
}
