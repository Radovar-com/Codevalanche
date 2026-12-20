//! The refusal taxonomy.
//!
//! Every denial in this crate is a TYPED value with a stable machine code. There is
//! deliberately no `Refusal::Warning`, no `Refusal::Allowed`, and no boolean anywhere
//! on the decision path: a caller cannot accidentally treat "I could not decide" as
//! "yes". Anything this crate cannot positively prove contained becomes a refusal.

use std::fmt;
use std::path::PathBuf;

/// Why an operation was denied. Every variant carries a stable `code()` string so a
/// non-Rust grader can assert on the exact reason instead of on a message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refusal {
    /// No grant was supplied at all. Ambient authority does not exist here.
    GrantAbsent,
    /// A grant was supplied but could not be parsed into the typed shape,
    /// or carried an unknown version / mode / field.
    GrantUnparsable { reason: String },
    /// The granted root does not exist, is not a directory, or cannot be canonicalised.
    GrantRootUnavailable { reason: String },
    /// A write was attempted under a read-only grant.
    GrantReadOnly { attempted: String },
    /// The candidate path was empty or whitespace only.
    PathEmpty,
    /// The candidate contained a `..` component.
    PathParentTraversal,
    /// The candidate was rooted (drive-qualified or separator-leading).
    PathAbsolute,
    /// The candidate used a UNC (`\\server\share`) or verbatim (`\\?\`) form.
    PathUncOrVerbatim,
    /// The candidate named an NTFS alternate data stream (`file.txt:hidden`).
    PathAlternateDataStream,
    /// A component resolved to a reserved DOS device name (`CON`, `NUL`, `COM1`, ...).
    PathReservedDeviceName { component: String },
    /// A component contained a character that is illegal, invisible, or a control code.
    PathIllegalCharacter { component: String },
    /// A component ended in `.` or a space — Windows strips those, so the name on disk
    /// would differ from the name that was checked.
    PathTrailingDotOrSpace { component: String },
    /// A component on the path is a reparse point (symlink or junction). Refused
    /// unconditionally, whether or not it happens to point inside the root.
    PathReparsePoint { component: String },
    /// A component is a hard link: a second directory entry for file data that may
    /// live anywhere on the volume. Carries no reparse tag, so the reparse walk and
    /// the canonical-prefix check are both blind to it.
    PathHardLink { component: String },
    /// The candidate resolved, on disk, to a location outside the granted root.
    PathEscapesRoot { resolved: PathBuf },
    /// An operating-system error occurred. Errors deny; they never fall through.
    Io { reason: String },
}

impl Refusal {
    /// Stable machine code. These strings are a contract with non-Rust graders and
    /// must not be renamed without a version bump of this crate.
    pub fn code(&self) -> &'static str {
        match self {
            Refusal::GrantAbsent => "grant.absent",
            Refusal::GrantUnparsable { .. } => "grant.unparsable",
            Refusal::GrantRootUnavailable { .. } => "grant.root_unavailable",
            Refusal::GrantReadOnly { .. } => "grant.read_only",
            Refusal::PathEmpty => "path.empty",
            Refusal::PathParentTraversal => "path.parent_traversal",
            Refusal::PathAbsolute => "path.absolute",
            Refusal::PathUncOrVerbatim => "path.unc_or_verbatim",
            Refusal::PathAlternateDataStream => "path.alternate_data_stream",
            Refusal::PathReservedDeviceName { .. } => "path.reserved_device_name",
            Refusal::PathIllegalCharacter { .. } => "path.illegal_character",
            Refusal::PathTrailingDotOrSpace { .. } => "path.trailing_dot_or_space",
            Refusal::PathReparsePoint { .. } => "path.reparse_point",
            Refusal::PathHardLink { .. } => "path.hard_link",
            Refusal::PathEscapesRoot { .. } => "path.escapes_root",
            Refusal::Io { .. } => "io.error",
        }
    }

    pub(crate) fn io(context: &str, error: &std::io::Error) -> Refusal {
        Refusal::Io {
            reason: format!("{context}: {error}"),
        }
    }
}

impl fmt::Display for Refusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.code())?;
        match self {
            Refusal::GrantUnparsable { reason }
            | Refusal::GrantRootUnavailable { reason }
            | Refusal::Io { reason } => write!(f, " ({reason})"),
            Refusal::GrantReadOnly { attempted } => write!(f, " ({attempted})"),
            Refusal::PathReservedDeviceName { component }
            | Refusal::PathIllegalCharacter { component }
            | Refusal::PathTrailingDotOrSpace { component }
            | Refusal::PathReparsePoint { component }
            | Refusal::PathHardLink { component } => write!(f, " ({component})"),
            Refusal::PathEscapesRoot { resolved } => write!(f, " ({})", resolved.display()),
            _ => Ok(()),
        }
    }
}

impl std::error::Error for Refusal {}
