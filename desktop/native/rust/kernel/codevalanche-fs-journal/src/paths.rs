//! Root-relative path syntax: the refusal that happens before anything touches
//! the disk.
//!
//! # Scope: this is not the containment authority
//!
//! Full containment authority — canonicalization, symlink and junction
//! resolution, reparse-point policy — lives in the sibling crate
//! `codevalanche-contained-fs` and is **not** duplicated here. This module performs
//! no filesystem IO at all: it never stats a path, so it can never know what a
//! component resolves to. It answers one narrower question — *is this
//! caller-supplied relative path syntactically safe to join onto a root at
//! all?*
//!
//! A second place to get containment right is a second place to get it wrong,
//! and two implementations drift. Refusing early on syntax is a different act
//! from deciding containment, and it is always safe in the direction that
//! matters: everything refused here is something the authority would also have
//! to refuse, or something it could not reason about without guessing.
//!
//! # Why `..` is refused instead of folded
//!
//! Folding `a/../b` to `b` is correct only if `a` is not a symlink. This module
//! has deliberately not earned the right to assume that — it does no IO, so it
//! cannot check. Every `..` is therefore refused exactly as written, before any
//! normalization, including the ones that would have folded to something
//! harmless. The cost is a caller that has to send the path it means. The
//! alternative is a lexical fold that writes outside the root the first time
//! someone drops a junction into a workspace.
//!
//! # Why Windows rules are enforced on every host
//!
//! Reserved device names, trailing dots and spaces, and the forbidden character
//! set are Windows rules, and they are applied on Linux and macOS too. A plan
//! authored on a developer's Mac has to mean the same thing on the user's
//! Windows box; a path that is writable on one host and refused on the other
//! turns the journal into a record that replays differently depending on where
//! recovery happens to run.
//!
//! The same reasoning forces the backslash fold. On Unix a backslash is a legal
//! filename byte, so folding it to `/` makes a file literally named `a\b`
//! unreachable through this kernel. That is the intended trade: a name that
//! means one file on one host and two directories on another is a name this
//! kernel will not carry.

use std::path::{Path, PathBuf};

use crate::error::{FsError, FsResult};

/// Deepest nesting a root-relative path may express.
///
/// A syntactic bound, not the resource bound in
/// [`FsLimits`](crate::limits::FsLimits): it is fixed so the *same* path text is
/// accepted or refused identically everywhere, including in a recovery pass
/// that has no configuration to read. A caller running under a tighter envelope
/// still applies
/// [`FsLimits::check_depth`](crate::limits::FsLimits::check_depth) on top of
/// this.
pub const MAX_DEPTH: usize = 64;

/// Longest root-relative path, in bytes of UTF-8, before the join is refused.
///
/// Bounded for the same reason as [`MAX_DEPTH`], and applied to the text the
/// caller supplied rather than to the normalized result: normalization only
/// ever shortens, so anything accepted here cannot grow past the bound
/// afterwards, and the work done before a refusal stays proportional to the
/// bound instead of to the input.
pub const MAX_PATH_BYTES: usize = 1024;

/// A relative path that has been proven safe to join onto a root.
///
/// The value is normalized: forward slashes, no `.` components, no trailing
/// separator, no empty components. The empty value is legal and means "the root
/// itself" — it is what [`validate_within`] returns when the candidate *is* the
/// root, and what [`parent`](Self::parent) walks up to.
///
/// Existence of this type is the proof. Nothing constructs one except
/// [`parse`](Self::parse), so a function that takes a `SafeRelPath` does not
/// re-derive whether the syntax was checked — which is how the check stops
/// being skippable.
///
/// Equality, ordering, and [`starts_with`](Self::starts_with) are byte-exact
/// and case-sensitive. On Windows and default macOS that means two
/// `SafeRelPath`s differing only in case name the *same* file on disk, so a
/// caller doing conflict detection has to fold case itself to catch that. This
/// type does not fold case into the stored value, because a folded name would
/// create the wrong file on a case-sensitive host.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct SafeRelPath {
    /// Normalized text: `/`-separated, no `.`, no empty component, no trailing
    /// separator. Empty means the root itself.
    text: String,
}

impl SafeRelPath {
    /// Validates and normalizes a caller-supplied relative path.
    ///
    /// Refuses rather than repairs. An absolute path is
    /// [`InvalidPath`](crate::error::FsErrorCode::InvalidPath) here and not
    /// [`PathEscape`](crate::error::FsErrorCode::PathEscape), because escaping
    /// is a claim about a root and `parse` has not been given one —
    /// [`validate_within`] is the entry point that can tell the difference.
    pub fn parse(raw: &Path) -> FsResult<Self> {
        let text = raw.to_str().ok_or_else(|| {
            FsError::invalid_path(
                raw,
                "path is not valid UTF-8; the journal and the cockpit protocol are JSON, \
                 and a path that cannot round-trip through JSON cannot be recorded or undone",
            )
        })?;
        parse_text(text)
    }

    /// The normalized path, for `Path`-shaped APIs.
    ///
    /// Forward-slash separated even on Windows, which the OS accepts. Prefer
    /// [`join_within`] over joining this onto a root by hand.
    #[inline]
    pub fn as_path(&self) -> &Path {
        Path::new(&self.text)
    }

    /// The normalized path as text, which is the form that goes into journal
    /// records and receipts: one spelling on every host, so a record written on
    /// Windows compares equal to the same record replayed on Linux.
    #[inline]
    pub fn as_str(&self) -> &str {
        &self.text
    }

    /// The path's components, already validated.
    ///
    /// Yields nothing for the root. No component is ever `.`, `..`, or empty,
    /// so a consumer walking these to create directories never has to re-check
    /// what it was handed.
    pub fn components(&self) -> impl Iterator<Item = &str> {
        self.text.split('/').filter(|component| !component.is_empty())
    }

    /// The containing directory, or `None` at the root.
    ///
    /// A single-component path's parent is the root (the empty value), not
    /// `None`, so `create_parents` can walk upward with a plain loop instead of
    /// special-casing the top and getting the top wrong.
    pub fn parent(&self) -> Option<Self> {
        if self.text.is_empty() {
            return None;
        }
        Some(match self.text.rfind('/') {
            Some(index) => Self { text: self.text[..index].to_owned() },
            None => Self { text: String::new() },
        })
    }

    /// The final component, or `None` at the root.
    pub fn file_name(&self) -> Option<&str> {
        if self.text.is_empty() {
            None
        } else {
            self.text.rsplit('/').next()
        }
    }

    /// Number of components; the root is zero.
    pub fn depth(&self) -> usize {
        self.components().count()
    }

    /// True when this path is `prefix` or lives underneath it.
    ///
    /// Compared component-wise, never as a string prefix: `workshop/a` does not
    /// start with `work`. That distinction is the point — a string-prefix test
    /// is how a "delete everything under this directory" sweep reaches a
    /// sibling whose name happens to share the first few characters.
    pub fn starts_with(&self, prefix: &SafeRelPath) -> bool {
        if prefix.text.is_empty() {
            return true;
        }
        if !self.text.starts_with(&prefix.text) {
            return false;
        }
        matches!(self.text.as_bytes().get(prefix.text.len()), None | Some(b'/'))
    }
}

/// Joins a validated relative path onto a root.
///
/// Infallible on purpose: the only way to obtain the second argument is to have
/// passed the syntax check, so there is no failure left to report. Components
/// are pushed one at a time rather than joined as a string, because
/// [`PathBuf::push`] silently *replaces* the whole buffer when handed an
/// absolute component — pushing only validated components means that behavior
/// can never be reached from a caller-supplied path.
pub fn join_within(root: &Path, rel: &SafeRelPath) -> PathBuf {
    let mut joined = root.to_path_buf();
    for component in rel.components() {
        joined.push(component);
    }
    joined
}

/// Reduces a candidate path to the root-relative remainder it names.
///
/// A relative candidate is taken as already relative to the root and validated
/// as-is. An absolute candidate must be under the root *lexically* — separators
/// folded, `.` components dropped, nothing resolved — and the remainder is
/// returned. Nothing here consults the filesystem, so "under the root" is a
/// statement about text; the sibling containment crate is still the one that
/// decides whether the path the OS resolves stays inside.
///
/// The prefix comparison is ASCII-case-insensitive on every platform. Windows
/// and default macOS filesystems are case-insensitive, so a case-sensitive
/// comparison would refuse a caller who spelled the root `c:\work` while the
/// kernel holds `C:\Work`; doing it identically everywhere keeps the decision
/// reproducible in a test instead of dependent on the host. It cannot widen
/// containment, because the value returned is the *remainder*, which the caller
/// joins back onto its own root — a case difference in the prefix is discarded
/// rather than honored.
pub fn validate_within(root: &Path, candidate: &Path) -> FsResult<SafeRelPath> {
    let root_text = root.to_str().ok_or_else(|| {
        FsError::invalid_path(root, "root path is not valid UTF-8 and cannot be compared")
    })?;
    if root_text.is_empty() {
        return Err(FsError::invalid_path(
            root,
            "root path is empty; every relative path would trivially be 'under' it",
        ));
    }
    let candidate_text = candidate.to_str().ok_or_else(|| {
        FsError::invalid_path(
            candidate,
            "path is not valid UTF-8; the journal and the cockpit protocol are JSON, \
             and a path that cannot round-trip through JSON cannot be recorded or undone",
        )
    })?;

    let candidate_lexical = lexical_form(candidate_text);
    if !is_rooted(&candidate_lexical) {
        return parse_text(candidate_text);
    }

    let root_lexical = lexical_form(root_text);
    let escaped = || {
        FsError::path_escape(
            candidate_text,
            format!("absolute path is not inside the root `{root_lexical}`"),
        )
    };

    if candidate_lexical.len() < root_lexical.len() {
        return Err(escaped());
    }
    let (head, tail) = candidate_lexical.as_bytes().split_at(root_lexical.len());
    if !head.eq_ignore_ascii_case(root_lexical.as_bytes()) {
        return Err(escaped());
    }
    let remainder = if tail.is_empty() {
        ""
    } else if root_lexical.ends_with('/') {
        // A root that already ends in a separator (`/`, `\\server\share\`) owns
        // the byte at the boundary, so the remainder starts immediately.
        candidate_lexical.get(root_lexical.len()..).ok_or_else(escaped)?
    } else if tail[0] == b'/' {
        candidate_lexical.get(root_lexical.len() + 1..).ok_or_else(escaped)?
    } else {
        // `C:/workshop` is not inside `C:/work`. Demanding that the boundary
        // fall on a separator is what keeps a sibling directory out.
        return Err(escaped());
    };

    parse_text(remainder)
}

/// True for a name Windows resolves to a device instead of a file.
///
/// Checked against the stem — the text before the first `.` — because `CON.txt`
/// opens the console just as `CON` does, and trailing spaces come off first
/// because `CON ` does too. Enforced on every host: a repository containing
/// `aux.h` is a repository no Windows user can check out, and discovering that
/// at write time on the user's machine is discovering it too late.
///
/// The set is the classic one: `CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`,
/// `LPT1`–`LPT9`. Modern Windows also reserves `COM0`/`LPT0` and the
/// superscript-digit forms (`COM¹`, `COM²`, `COM³`); those are deliberately
/// **not** in this list, and the honest consequence is that such a name passes
/// this check and fails later at open time with a typed IO error naming the
/// path. That failure is loud and attributable, which is the acceptable half of
/// the trade — silently accepting a name that opens a device is not.
pub fn is_reserved_windows_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or("").trim_end_matches(' ');
    if ["CON", "PRN", "AUX", "NUL"].iter().any(|reserved| stem.eq_ignore_ascii_case(reserved)) {
        return true;
    }
    let bytes = stem.as_bytes();
    bytes.len() == 4
        && matches!(bytes[3], b'1'..=b'9')
        && (bytes[..3].eq_ignore_ascii_case(b"COM") || bytes[..3].eq_ignore_ascii_case(b"LPT"))
}

/// The shared validator behind [`SafeRelPath::parse`] and [`validate_within`].
///
/// Split out so the remainder of an absolute candidate meets byte-for-byte the
/// same refusals as a path the caller sent as relative. Two validators would
/// eventually disagree, and the disagreement would be the bug.
fn parse_text(raw: &str) -> FsResult<SafeRelPath> {
    if raw.len() > MAX_PATH_BYTES {
        return Err(FsError::limit_exceeded(format!(
            "path is {} bytes, limit is {MAX_PATH_BYTES}",
            raw.len()
        ))
        .with_path(raw));
    }

    let folded = raw.replace('\\', "/");

    if let Some(rest) = folded.strip_prefix("//") {
        let detail = if rest.starts_with('?') {
            "path begins with the verbatim prefix `\\\\?\\`, which addresses the device \
             namespace and bypasses the normalization the rest of the system assumes"
        } else if rest == "." || rest.starts_with("./") {
            "path begins with the device prefix `\\\\.\\`, which names a device rather than a \
             file inside the root"
        } else {
            "path begins with `\\\\`, a UNC share prefix, which is outside any local root"
        };
        return Err(FsError::invalid_path(raw, detail));
    }
    if folded.starts_with('/') {
        return Err(FsError::invalid_path(
            raw,
            "path is absolute (leading separator) where a root-relative path is required",
        ));
    }
    let bytes = folded.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(FsError::invalid_path(
            raw,
            format!(
                "path is drive-qualified (`{}:`) where a root-relative path is required",
                bytes[0] as char
            ),
        ));
    }

    // Exactly one trailing separator comes off. Stripping all of them would
    // turn `a//` into `a` and hide a doubled separator, which is a different
    // path than the caller believes it wrote.
    let trimmed = folded.strip_suffix('/').unwrap_or(folded.as_str());
    if trimmed.is_empty() {
        return Ok(SafeRelPath { text: String::new() });
    }

    let mut components: Vec<&str> = Vec::new();
    for component in trimmed.split('/') {
        if component == "." {
            continue;
        }
        check_component(component, raw)?;
        components.push(component);
    }
    if components.len() > MAX_DEPTH {
        return Err(FsError::limit_exceeded(format!(
            "path has {} components, limit is {MAX_DEPTH}",
            components.len()
        ))
        .with_path(raw));
    }

    Ok(SafeRelPath { text: components.join("/") })
}

/// Refuses one component, naming it in the detail so a caller staring at a
/// forty-character path is told which piece of it is the problem.
fn check_component(component: &str, raw: &str) -> FsResult<()> {
    if component.is_empty() {
        return Err(FsError::invalid_path(
            raw,
            "path contains an empty component (a doubled separator)",
        ));
    }
    if component == ".." {
        return Err(FsError::path_escape(
            raw,
            "path contains a `..` component; parent-directory traversal is refused as written \
             rather than folded, because folding it is correct only when no earlier component \
             is a symlink and this module does no IO to find out",
        ));
    }
    for character in component.chars() {
        if (character as u32) < 0x20 {
            return Err(FsError::invalid_path(
                raw,
                format!(
                    "component `{}` contains the control character U+{:04X}",
                    component.escape_debug(),
                    character as u32
                ),
            ));
        }
        if matches!(character, '<' | '>' | ':' | '"' | '|' | '?' | '*') {
            return Err(FsError::invalid_path(
                raw,
                format!("component `{component}` contains `{character}`, which Windows forbids"),
            ));
        }
    }
    if component.ends_with('.') {
        return Err(FsError::invalid_path(
            raw,
            format!(
                "component `{component}` ends with a dot; Windows silently strips it, so this \
                 path and its stripped twin would collide on one file"
            ),
        ));
    }
    if component.ends_with(' ') {
        return Err(FsError::invalid_path(
            raw,
            format!(
                "component `{component}` ends with a space; Windows silently strips it, so this \
                 path and its stripped twin would collide on one file"
            ),
        ));
    }
    if is_reserved_windows_name(component) {
        return Err(FsError::invalid_path(
            raw,
            format!("component `{component}` is a reserved Windows device name"),
        ));
    }
    Ok(())
}

/// Folds separators and drops `.` components without resolving anything.
///
/// Used only to compare a candidate against a root. Doubled separators survive
/// so a UNC root keeps its leading `//`, and `..` is left in place so the
/// remainder still meets the refusal in [`check_component`] instead of being
/// quietly resolved here.
fn lexical_form(text: &str) -> String {
    let folded = text.replace('\\', "/");
    let parts: Vec<&str> = folded.split('/').filter(|part| *part != ".").collect();
    let mut joined = parts.join("/");
    while joined.len() > 1 && joined.ends_with('/') {
        joined.pop();
    }
    joined
}

/// True when a lexically folded path names a location on its own rather than
/// one relative to a root: a leading separator, or a drive qualifier like `C:`.
///
/// `C:foo` counts. It is relative to the *drive's* current directory, which is
/// process state this kernel does not control, so it must never be treated as
/// relative to the transaction root.
fn is_rooted(folded: &str) -> bool {
    let bytes = folded.as_bytes();
    bytes.first() == Some(&b'/')
        || (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::error::FsErrorCode;
    use FsErrorCode::{InvalidPath, LimitExceeded, PathEscape};

    fn parse(raw: &str) -> FsResult<SafeRelPath> {
        SafeRelPath::parse(Path::new(raw))
    }

    fn safe(raw: &str) -> SafeRelPath {
        match parse(raw) {
            Ok(accepted) => accepted,
            Err(error) => panic!("`{raw}` should be accepted, got {error}"),
        }
    }

    fn refuse(raw: &str) -> FsError {
        match parse(raw) {
            Ok(accepted) => {
                panic!("`{raw}` must be refused, but it normalized to `{}`", accepted.as_str())
            }
            Err(error) => error,
        }
    }

    fn refuse_within(root: &str, candidate: &str) -> FsError {
        match validate_within(Path::new(root), Path::new(candidate)) {
            Ok(accepted) => panic!(
                "`{candidate}` must be refused under `{root}`, but it resolved to `{}`",
                accepted.as_str()
            ),
            Err(error) => error,
        }
    }

    /// (input, expected code, a substring the detail must name).
    const REFUSALS: &[(&str, FsErrorCode, &str)] = &[
        // Absolute, drive-qualified, and namespace-prefixed forms.
        ("/etc/passwd", InvalidPath, "absolute"),
        ("/", InvalidPath, "absolute"),
        ("\\etc", InvalidPath, "absolute"),
        ("\\", InvalidPath, "absolute"),
        ("/a/b", InvalidPath, "absolute"),
        ("C:/x", InvalidPath, "drive-qualified"),
        ("c:/x", InvalidPath, "drive-qualified"),
        ("C:\\x", InvalidPath, "drive-qualified"),
        ("C:", InvalidPath, "drive-qualified"),
        ("z:relative", InvalidPath, "drive-qualified"),
        ("a:b", InvalidPath, "drive-qualified"),
        ("//server/share/x", InvalidPath, "UNC"),
        ("\\\\server\\share", InvalidPath, "UNC"),
        ("//?/C:/x", InvalidPath, "verbatim"),
        ("\\\\?\\C:\\x", InvalidPath, "verbatim"),
        ("//./NUL", InvalidPath, "device prefix"),
        ("\\\\.\\PhysicalDrive0", InvalidPath, "device prefix"),
        // Parent traversal, never folded.
        ("..", PathEscape, ".."),
        ("../x", PathEscape, ".."),
        ("..\\x", PathEscape, ".."),
        ("a/../b", PathEscape, ".."),
        ("a/..", PathEscape, ".."),
        ("./../x", PathEscape, ".."),
        ("a/b/../../c", PathEscape, ".."),
        ("x/y/..", PathEscape, ".."),
        ("a/b/c/../c", PathEscape, ".."),
        // Empty components.
        ("a//b", InvalidPath, "empty component"),
        ("a///b", InvalidPath, "empty component"),
        ("a//", InvalidPath, "empty component"),
        ("a/\\b", InvalidPath, "empty component"),
        ("a/b//c", InvalidPath, "empty component"),
        ("a/.//b", InvalidPath, "empty component"),
        // Reserved device names.
        ("CON", InvalidPath, "reserved"),
        ("con", InvalidPath, "reserved"),
        ("Con.txt", InvalidPath, "reserved"),
        ("PRN", InvalidPath, "reserved"),
        ("prn.log", InvalidPath, "reserved"),
        ("AUX", InvalidPath, "reserved"),
        ("aux.h", InvalidPath, "reserved"),
        ("NUL", InvalidPath, "reserved"),
        ("nul.tar.gz", InvalidPath, "reserved"),
        ("COM1", InvalidPath, "reserved"),
        ("com9.txt", InvalidPath, "reserved"),
        ("LPT1", InvalidPath, "reserved"),
        ("lpt9", InvalidPath, "reserved"),
        ("a/b/COM3.log", InvalidPath, "reserved"),
        ("CON/x", InvalidPath, "reserved"),
        ("x/AUX/y", InvalidPath, "reserved"),
        // Trailing dot or space: Windows strips these, so two distinct logical
        // paths would land on one file.
        ("a.", InvalidPath, "ends with a dot"),
        ("...", InvalidPath, "ends with a dot"),
        ("dir./file", InvalidPath, "ends with a dot"),
        ("a/b.", InvalidPath, "ends with a dot"),
        ("a ", InvalidPath, "ends with a space"),
        ("dir /file", InvalidPath, "ends with a space"),
        ("a/b ", InvalidPath, "ends with a space"),
        ("a/ ", InvalidPath, "ends with a space"),
        // Characters Windows forbids.
        ("a<b", InvalidPath, "`<`"),
        ("a>b", InvalidPath, "`>`"),
        ("a<b>c", InvalidPath, "`<`"),
        ("ab:c", InvalidPath, "`:`"),
        ("x/a:b", InvalidPath, "`:`"),
        ("a\"b", InvalidPath, "`\"`"),
        ("a|b", InvalidPath, "`|`"),
        ("a?b", InvalidPath, "`?`"),
        ("a*b", InvalidPath, "`*`"),
        ("dir/su*b/x", InvalidPath, "`*`"),
        // Control bytes below 0x20.
        ("a\u{0}b", InvalidPath, "U+0000"),
        ("a\u{1}b", InvalidPath, "U+0001"),
        ("a\u{1f}b", InvalidPath, "U+001F"),
        ("a\nb", InvalidPath, "U+000A"),
        ("a\rb", InvalidPath, "U+000D"),
        ("a\tb", InvalidPath, "U+0009"),
        ("x/y\u{7}z", InvalidPath, "U+0007"),
    ];

    /// (input, normalized output).
    const ACCEPTED: &[(&str, &str)] = &[
        ("a", "a"),
        ("a/b", "a/b"),
        ("a\\b", "a/b"),
        ("a/b/c/d/e/f", "a/b/c/d/e/f"),
        ("a\\b/c\\d", "a/b/c/d"),
        ("./a", "a"),
        ("a/./b", "a/b"),
        ("./a/./b/.", "a/b"),
        ("x/./y/./z", "x/y/z"),
        ("a/", "a"),
        ("a\\", "a"),
        ("a/b/", "a/b"),
        ("", ""),
        (".", ""),
        ("./", ""),
        (".\\", ""),
        (".hidden", ".hidden"),
        ("..a", "..a"),
        ("a..b", "a..b"),
        ("a/..b/c", "a/..b/c"),
        ("src/main.rs", "src/main.rs"),
        ("dir with spaces/file name.txt", "dir with spaces/file name.txt"),
        (" leading.txt", " leading.txt"),
        ("COM10.txt", "COM10.txt"),
        ("CONS", "CONS"),
        ("COM", "COM"),
        ("com1x", "com1x"),
        ("café/naïve.txt", "café/naïve.txt"),
        ("日本語/ファイル.txt", "日本語/ファイル.txt"),
        ("a-b_c+d=e%f", "a-b_c+d=e%f"),
        ("~$temp", "~$temp"),
        ("!@#$%^&()", "!@#$%^&()"),
    ];

    #[test]
    fn refusal_battery_gives_the_right_code_and_names_the_offender() {
        assert!(REFUSALS.len() >= 60, "the battery is the test; keep it broad");
        for (raw, code, needle) in REFUSALS {
            let error = refuse(raw);
            assert_eq!(error.code, *code, "wrong code for `{raw}`: {error}");
            assert!(
                error.detail.contains(needle),
                "detail for `{raw}` does not name `{needle}`: {}",
                error.detail
            );
            assert_eq!(
                error.path.as_deref(),
                Some(*raw),
                "the error should echo the caller's own spelling"
            );
        }
    }

    #[test]
    fn acceptance_battery_normalizes_without_changing_meaning() {
        assert!(ACCEPTED.len() >= 20);
        for (raw, expected) in ACCEPTED {
            assert_eq!(safe(raw).as_str(), *expected, "`{raw}` normalized wrong");
        }
    }

    #[test]
    fn normalized_text_reparses_to_itself() {
        for (raw, expected) in ACCEPTED {
            let once = safe(raw);
            let twice = safe(once.as_str());
            assert_eq!(once, twice, "`{raw}` is not a fixed point");
            assert_eq!(twice.as_str(), *expected);
            assert_eq!(once.as_path(), Path::new(*expected));
        }
    }

    #[test]
    fn dot_dot_is_refused_not_folded_even_when_it_would_cancel() {
        // The reason this module exists: `a/../b` names `b` only when `a` is
        // not a symlink, and nothing here can know that.
        let error = refuse("a/../b");
        assert_eq!(error.code, PathEscape);
        assert!(error.detail.contains("symlink"), "the refusal has to say why: {}", error.detail);
        assert_eq!(safe("b").as_str(), "b", "the folded form is legal, which is the whole trap");
    }

    #[test]
    fn depth_is_bounded_at_the_documented_boundary() {
        let at_limit =
            (0..MAX_DEPTH).map(|index| format!("d{index}")).collect::<Vec<_>>().join("/");
        assert_eq!(safe(&at_limit).depth(), MAX_DEPTH);

        let over = format!("{at_limit}/one-too-many");
        let error = refuse(&over);
        assert_eq!(error.code, LimitExceeded);
        assert!(error.detail.contains("65 components"), "{}", error.detail);
    }

    #[test]
    fn byte_length_is_bounded_at_the_documented_boundary() {
        let at_limit = "a".repeat(MAX_PATH_BYTES);
        assert_eq!(safe(&at_limit).as_str().len(), MAX_PATH_BYTES);

        let error = refuse(&"a".repeat(MAX_PATH_BYTES + 1));
        assert_eq!(error.code, LimitExceeded);
        assert!(error.detail.contains("1025 bytes"), "{}", error.detail);
    }

    #[test]
    fn oversize_input_is_refused_before_any_component_work() {
        // A kilobyte of `.` components normalizes to nothing, but the bound is
        // applied to what the caller sent so the work stays proportional to it.
        assert_eq!(refuse(&"./".repeat(MAX_PATH_BYTES)).code, LimitExceeded);
    }

    #[test]
    fn reserved_name_table_matches_the_classic_set() {
        for reserved in [
            "CON",
            "con",
            "Con",
            "PRN",
            "prn",
            "AUX",
            "NUL",
            "nul",
            "COM1",
            "COM5",
            "COM9",
            "com1",
            "LPT1",
            "LPT9",
            "lpt4",
            "CON.txt",
            "nul.tar.gz",
            "COM1.anything",
            "CON ",
            "CON .txt",
        ] {
            assert!(is_reserved_windows_name(reserved), "`{reserved}` is reserved");
        }
        for ordinary in [
            "",
            "CONS",
            "COM",
            "COM10",
            "COM1a",
            "LPT",
            "LPT10",
            "com1x",
            "NULL",
            "AUXILIARY",
            ".CON",
            "a.CON",
            "PRNT",
            "CO",
            "1COM",
        ] {
            assert!(!is_reserved_windows_name(ordinary), "`{ordinary}` is an ordinary name");
        }
    }

    #[test]
    fn com0_and_lpt0_are_a_documented_gap_not_an_oversight() {
        // Modern Windows reserves these; the classic set does not, and the doc
        // comment says so out loud. If this starts failing because the set was
        // widened, that is an improvement — update the doc along with it.
        assert!(!is_reserved_windows_name("COM0"));
        assert!(!is_reserved_windows_name("LPT0"));
        assert_eq!(safe("COM0").as_str(), "COM0");
    }

    #[test]
    fn components_parent_and_file_name_agree_about_the_root() {
        let deep = safe("a/b/c.txt");
        assert_eq!(deep.components().collect::<Vec<_>>(), ["a", "b", "c.txt"]);
        assert_eq!(deep.depth(), 3);
        assert_eq!(deep.file_name(), Some("c.txt"));

        let parent = deep.parent().expect("has a parent");
        assert_eq!(parent.as_str(), "a/b");
        let grandparent = parent.parent().expect("has a parent");
        assert_eq!(grandparent.as_str(), "a");
        let root = grandparent.parent().expect("a single component's parent is the root");
        assert_eq!(root.as_str(), "");
        assert_eq!(root.depth(), 0);
        assert_eq!(root.file_name(), None);
        assert_eq!(root.components().count(), 0);
        assert_eq!(root.parent(), None, "the root has nowhere left to climb");
    }

    #[test]
    fn starts_with_compares_components_not_characters() {
        let work = safe("work");
        assert!(safe("work").starts_with(&work));
        assert!(safe("work/a").starts_with(&work));
        assert!(safe("work/a/b").starts_with(&work));
        // The failure this prevents: a sweep of `work` reaching `workshop`.
        assert!(!safe("workshop").starts_with(&work));
        assert!(!safe("workshop/a").starts_with(&work));
        assert!(!safe("w").starts_with(&work));
        assert!(!safe("other/work").starts_with(&work));
        // Case is not folded here, and the type doc says why.
        assert!(!safe("Work/a").starts_with(&work));
        // Everything is under the root.
        let root = safe("");
        assert!(safe("anything/at/all").starts_with(&root));
        assert!(root.starts_with(&root));
        assert!(!root.starts_with(&work));
    }

    #[test]
    fn join_within_stays_under_the_root_and_uses_platform_separators() {
        let root = Path::new("C:/work");
        let joined = join_within(root, &safe("a/b/c.txt"));
        assert_eq!(joined, root.join("a").join("b").join("c.txt"));
        assert!(joined.starts_with(root));
        // The root itself joins to the root, which is what an empty remainder
        // from `validate_within` has to mean.
        assert_eq!(join_within(root, &safe("")), root);
    }

    #[test]
    fn validate_within_returns_the_remainder_of_an_absolute_candidate() {
        let cases: &[(&str, &str, &str)] = &[
            ("C:/work", "C:/work/a.txt", "a.txt"),
            ("C:/work", "C:/work/sub/a.txt", "sub/a.txt"),
            ("C:\\work", "C:\\work\\sub\\a.txt", "sub/a.txt"),
            ("C:/work/", "C:/work/a", "a"),
            ("C:/work", "C:/work", ""),
            ("C:/work", "C:/work/", ""),
            ("C:/work", "C:/work/./a", "a"),
            ("C:/./work", "C:/work/a", "a"),
            // Case-insensitive prefix, deliberately uniform across platforms.
            ("C:/work", "c:/WORK/a", "a"),
            ("/work", "/work/a", "a"),
            ("/", "/a/b", "a/b"),
            ("//server/share", "//server/share/a", "a"),
            // A relative candidate is already relative to the root.
            ("C:/work", "sub/a", "sub/a"),
            ("C:/work", "./sub/a", "sub/a"),
            ("C:/work", "", ""),
        ];
        for (root, candidate, expected) in cases {
            let rel = match validate_within(Path::new(root), Path::new(candidate)) {
                Ok(rel) => rel,
                Err(error) => panic!("`{candidate}` under `{root}`: {error}"),
            };
            assert_eq!(rel.as_str(), *expected, "`{candidate}` under `{root}`");
        }
    }

    #[test]
    fn validate_within_refuses_everything_outside_the_root() {
        let cases: &[(&str, &str, FsErrorCode)] = &[
            ("C:/work", "C:/other/a", PathEscape),
            ("C:/work", "D:/work/a", PathEscape),
            ("C:/work", "//server/share/a", PathEscape),
            ("C:/work", "/work/a", PathEscape),
            // The sibling-prefix trap: `workshop` is not inside `work`.
            ("C:/work", "C:/workshop/a", PathEscape),
            ("C:/work", "C:/workshop", PathEscape),
            ("C:/wo", "C:/work", PathEscape),
            // Drive-relative is relative to the drive's cwd, not to the root.
            ("C:", "C:a", PathEscape),
            // `..` survives into the remainder and is refused there rather than
            // being resolved during the prefix comparison.
            ("C:/work", "C:/work/../other", PathEscape),
            ("C:/work", "../a", PathEscape),
            ("C:/work", "C:/work/a/../../b", PathEscape),
            // The remainder faces every refusal a relative path faces.
            ("C:/work", "C:/work/CON", InvalidPath),
            ("C:/work", "C:/work/a//b", InvalidPath),
            ("C:/work", "C:/work/a.", InvalidPath),
            ("C:/work", "C:/work/a?b", InvalidPath),
            // An empty root would make every path "contained".
            ("", "a", InvalidPath),
        ];
        for (root, candidate, code) in cases {
            let error = refuse_within(root, candidate);
            assert_eq!(error.code, *code, "`{candidate}` under `{root}`: {error}");
        }
    }

    #[test]
    fn an_absolute_path_is_invalid_without_a_root_and_an_escape_with_one() {
        // The distinction the two entry points exist to draw: `parse` has no
        // root to measure against, so it cannot honestly claim an escape.
        assert_eq!(refuse("C:/elsewhere/a").code, InvalidPath);
        assert_eq!(refuse_within("C:/work", "C:/elsewhere/a").code, PathEscape);
        // The same text under the matching root is neither.
        let rel = validate_within(Path::new("C:/elsewhere"), Path::new("C:/elsewhere/a"));
        assert_eq!(rel.map(|rel| rel.as_str().to_owned()), Ok("a".to_owned()));
    }

    #[test]
    fn validate_within_then_join_within_round_trips_to_the_same_place() {
        let root = Path::new("C:/work");
        let rel = match validate_within(root, Path::new("C:/work/sub/a.txt")) {
            Ok(rel) => rel,
            Err(error) => panic!("should be under the root: {error}"),
        };
        assert_eq!(join_within(root, &rel), root.join("sub").join("a.txt"));
    }

    #[test]
    fn a_long_root_does_not_spend_the_relative_length_budget() {
        // The bound applies to the remainder, not to the absolute candidate: a
        // deeply nested workspace root must not make short paths unwritable.
        let root = format!("C:/{}", "nested/".repeat(150));
        let candidate = format!("{root}a.txt");
        assert!(candidate.len() > MAX_PATH_BYTES, "the candidate has to blow the budget");
        let rel = match validate_within(Path::new(&root), Path::new(&candidate)) {
            Ok(rel) => rel,
            Err(error) => panic!("should be under the root: {error}"),
        };
        assert_eq!(rel.as_str(), "a.txt");
    }

    #[cfg(windows)]
    #[test]
    fn non_utf8_paths_are_refused_because_json_cannot_carry_them() {
        use std::ffi::OsString;
        use std::os::windows::ffi::OsStringExt as _;

        // An unpaired surrogate: a legal Windows filename, not legal UTF-8.
        let name = OsString::from_wide(&[0x0061, 0xD800, 0x0062]);
        let error = SafeRelPath::parse(Path::new(&name)).expect_err("must be refused");
        assert_eq!(error.code, InvalidPath);
        assert!(error.detail.contains("UTF-8"), "{}", error.detail);

        let error =
            validate_within(Path::new("C:/work"), Path::new(&name)).expect_err("must be refused");
        assert_eq!(error.code, InvalidPath);
    }

    #[cfg(unix)]
    #[test]
    fn non_utf8_paths_are_refused_because_json_cannot_carry_them() {
        use std::ffi::OsStr;
        use std::os::unix::ffi::OsStrExt as _;

        let name = OsStr::from_bytes(b"a\xffb");
        let error = SafeRelPath::parse(Path::new(name)).expect_err("must be refused");
        assert_eq!(error.code, InvalidPath);
        assert!(error.detail.contains("UTF-8"), "{}", error.detail);
    }

    #[test]
    fn parsed_paths_sort_in_a_stable_order_for_receipts() {
        // Conflict detection keys on these, and a recovery report has to list
        // them in the same order on every run.
        let mut sorted = ["b/a", "a/b", "a/a/a", "a"].map(safe);
        sorted.sort();
        let order: Vec<&str> = sorted.iter().map(SafeRelPath::as_str).collect();
        assert_eq!(order, ["a", "a/a/a", "a/b", "b/a"]);
    }
}
