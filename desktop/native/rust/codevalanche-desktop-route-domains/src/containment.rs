//! The durable-write wording of a containment refusal, shared by the native
//! host's kernel answers and the Studio UI state writer.

use codevalanche_contained_fs::Refusal as ContainmentRefusal;
use codevalanche_fs_journal::{FsError, FsErrorCode};

pub fn fs_error(path: &str, refusal: &ContainmentRefusal) -> FsError {
    let code = match refusal {
        // The gate: a reparse point ANYWHERE on the path, not only at its end.
        ContainmentRefusal::PathReparsePoint { .. }
        // A second directory entry for data that may live anywhere on the
        // volume. It carries no reparse tag and canonicalizes to itself, so the
        // reparse walk and the canonical-prefix comparison inside the authority
        // are both blind to it; only the link count sees it.
        | ContainmentRefusal::PathHardLink { .. } => FsErrorCode::UnexpectedLink,
        ContainmentRefusal::PathEscapesRoot { .. } => FsErrorCode::PathEscape,
        // Shape refusals, unreachable behind `SafeRelPath::parse`, which already
        // refused every one of them. Mapped rather than `unreachable!()`: a
        // panic in a host process answers the request with a dead pipe, and a
        // refusal answers it with a reason.
        ContainmentRefusal::PathEmpty
        | ContainmentRefusal::PathParentTraversal
        | ContainmentRefusal::PathAbsolute
        | ContainmentRefusal::PathUncOrVerbatim
        | ContainmentRefusal::PathAlternateDataStream
        | ContainmentRefusal::PathReservedDeviceName { .. }
        | ContainmentRefusal::PathIllegalCharacter { .. }
        | ContainmentRefusal::PathTrailingDotOrSpace { .. } => FsErrorCode::InvalidPath,
        // Grant refusals cannot arise: this seam calls the path guard directly
        // and never builds an `FsGrant`. Authority is decided upstream by the
        // session that opened this host; the guard is asked about containment
        // and nothing else. Denied anyway, because an unmapped refusal that
        // permitted would be the one bug worth having none of.
        ContainmentRefusal::GrantAbsent
        | ContainmentRefusal::GrantUnparsable { .. }
        | ContainmentRefusal::GrantRootUnavailable { .. }
        | ContainmentRefusal::GrantReadOnly { .. }
        | ContainmentRefusal::Io { .. } => FsErrorCode::Io,
    };

    let message = if matches!(refusal, ContainmentRefusal::Io { .. }) {
        format!(
            "I/O failed for `{path}`: {refusal} (codevalanche-contained-fs contract v{})",
            codevalanche_contained_fs::CONTAINED_FS_CONTRACT_VERSION
        )
    } else {
        format!("`{path}` is not contained by the session root: {refusal} (codevalanche-contained-fs contract v{})", codevalanche_contained_fs::CONTAINED_FS_CONTRACT_VERSION)
    };
    FsError::new(code, message).with_path(path)
}

/// The host wire spelling `fs/<code>: <detail>`, as the kernel session reports it.
pub fn format_atomic_containment_refusal(path: &str, refusal: &ContainmentRefusal) -> String {
    let error = fs_error(path, refusal);
    format!("fs/{}: {}", error.code.as_str(), error.detail)
}
