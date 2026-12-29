//! Containment: the only place in this crate that turns a caller-supplied string into
//! a path the operations layer is allowed to touch.
//!
//! Two independent stages, both of which must pass:
//!
//! 1. **Lexical rejection** — cheap, total, and about SHAPE, not safety. It refuses
//!    forms that are ambiguous on Windows (`..`, rooted forms, UNC/verbatim, alternate
//!    data streams, reserved device names, trailing dots/spaces, invisible characters).
//!    On its own this stage would be a string check, and string checks are exactly the
//!    class of containment that junctions defeat. It is a filter, never the proof.
//!
//! 2. **Resolved-target verification** — the actual containment proof. Every existing
//!    component from the root down to the deepest existing ancestor is `lstat`-ed and
//!    refused if it is a reparse point (symlink OR junction — Windows junctions are the
//!    realistic escape in this repository, which uses them heavily for `node_modules`).
//!    The deepest existing ancestor is then CANONICALISED and required to sit inside the
//!    canonical root. A path that merely *looks* inside is not enough; the resolved
//!    target decides.
//!
//! Known limit, stated instead of papered over: the verification is not atomic with the
//! subsequent open. See `TOCTOU` in the crate docs.

use std::path::{Component, Path, PathBuf};

use crate::refusal::Refusal;

/// Reserved DOS device names. Matching is case-insensitive and applies to the stem
/// (the part before the first `.`) as well as the whole component, because
/// `NUL.txt` opens the null device just as `NUL` does.
const RESERVED_DEVICE_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "CLOCK$", "CONIN$", "CONOUT$", "COM0", "COM1", "COM2", "COM3",
    "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "LPT0", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5",
    "LPT6", "LPT7", "LPT8", "LPT9",
];

/// Characters Windows forbids in a file name. `:` is handled separately so the caller
/// gets the more specific alternate-data-stream refusal.
const ILLEGAL_NAME_CHARS: &[char] = &['<', '>', '"', '|', '?', '*'];

/// Invisible / formatting code points. These exist in a path for exactly one reason:
/// to make two different names render identically. Refused outright.
fn is_invisible(ch: char) -> bool {
    matches!(
        ch,
        '\u{200B}' | '\u{200C}' | '\u{200D}' | '\u{200E}' | '\u{200F}' | '\u{202A}'
            ..='\u{202E}' | '\u{2060}' | '\u{2066}'
            ..='\u{2069}' | '\u{061C}' | '\u{180E}' | '\u{FEFF}' | '\u{00AD}'
    )
}

/// Fold the fullwidth ASCII block (U+FF01..U+FF5E) down to ASCII before matching
/// reserved names, so `ＮＵＬ` cannot smuggle `NUL` past the table.
fn fold_fullwidth(component: &str) -> String {
    component
        .chars()
        .map(|ch| {
            let code = ch as u32;
            if (0xFF01..=0xFF5E).contains(&code) {
                char::from_u32(code - 0xFF00 + 0x20).unwrap_or(ch)
            } else {
                ch
            }
        })
        .collect()
}

fn is_reserved_device_name(component: &str) -> bool {
    let folded = fold_fullwidth(component).to_ascii_uppercase();
    let stem = folded.split('.').next().unwrap_or("");
    // Windows also strips trailing spaces before resolving the device name.
    let stem = stem.trim_end();
    RESERVED_DEVICE_NAMES.contains(&folded.trim_end())
        || RESERVED_DEVICE_NAMES.contains(&stem)
        || is_superscript_port(stem)
}

/// Windows also reads the superscript digits `¹ ² ³` as port numbers, so `COM¹`
/// and `LPT³.txt` open devices exactly like `COM1` does.
fn is_superscript_port(stem: &str) -> bool {
    ["COM", "LPT"].iter().any(|prefix| {
        stem.strip_prefix(prefix)
            .is_some_and(|rest| matches!(rest, "\u{00B9}" | "\u{00B2}" | "\u{00B3}"))
    })
}

/// Stage 1. Turns a caller string into the ordered list of plain components it is
/// allowed to mean, or a typed refusal. Never touches the filesystem.
pub fn lexical_components(candidate: &str) -> Result<Vec<String>, Refusal> {
    if candidate.trim_matches(|c: char| c.is_ascii_whitespace()).is_empty() {
        return Err(Refusal::PathEmpty);
    }
    if candidate.contains('\0') {
        return Err(Refusal::PathIllegalCharacter {
            component: "<nul byte>".to_string(),
        });
    }
    // UNC and verbatim forms first: they are the most specific shape and would
    // otherwise be reported as the vaguer "absolute".
    let unified = candidate.replace('\\', "/");
    if unified.starts_with("//") {
        return Err(Refusal::PathUncOrVerbatim);
    }
    if unified.starts_with('/') {
        return Err(Refusal::PathAbsolute);
    }

    let mut components = Vec::new();
    for raw in unified.split('/') {
        if raw.is_empty() || raw == "." {
            continue;
        }
        if raw == ".." {
            return Err(Refusal::PathParentTraversal);
        }
        if let Some(colon) = raw.find(':') {
            // `C:` / `C:foo` is drive-qualified (absolute or drive-relative);
            // anything else with a colon names an alternate data stream.
            let looks_like_drive = colon == 1
                && raw
                    .chars()
                    .next()
                    .is_some_and(|ch| ch.is_ascii_alphabetic());
            return Err(if looks_like_drive {
                Refusal::PathAbsolute
            } else {
                Refusal::PathAlternateDataStream
            });
        }
        if let Some(bad) = raw
            .chars()
            .find(|ch| ch.is_control() || is_invisible(*ch) || ILLEGAL_NAME_CHARS.contains(ch))
        {
            return Err(Refusal::PathIllegalCharacter {
                component: format!("{raw} (char U+{:04X})", bad as u32),
            });
        }
        if raw.ends_with('.') || raw.ends_with(' ') {
            return Err(Refusal::PathTrailingDotOrSpace {
                component: raw.to_string(),
            });
        }
        if is_reserved_device_name(raw) {
            return Err(Refusal::PathReservedDeviceName {
                component: raw.to_string(),
            });
        }
        components.push(raw.to_string());
    }
    if components.is_empty() {
        return Err(Refusal::PathEmpty);
    }
    Ok(components)
}

#[cfg(windows)]
fn is_reparse_point(metadata: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    // Deliberately NOT `file_type().is_symlink()`: that predicate has changed shape
    // across releases and does not obviously cover every reparse tag. The attribute
    // bit covers symlinks, junctions (mount points) and every other reparse tag in
    // one check, which is the fail-closed reading.
    metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
fn is_reparse_point(metadata: &std::fs::Metadata) -> bool {
    metadata.file_type().is_symlink()
}

/// One query on ordinary local drive paths, including the canonical root
/// returned by FsGrant. Never cache this across checks. Other paths and
/// failed queries retain symlink_metadata and its original errors.
#[cfg(windows)]
pub fn drive_attributes(path: &Path) -> Option<u32> {
    use std::{os::windows::ffi::OsStrExt, path::Prefix};
    use windows_sys::Win32::Storage::FileSystem::{GetFileAttributesW, INVALID_FILE_ATTRIBUTES};
    if !path.is_absolute() || !matches!(path.components().next(),
        Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))) {
        return None;
    }
    if path.components().any(|c| match c {
        Component::Normal(name) => name.as_encoded_bytes().ends_with(b".")
            || name.as_encoded_bytes().ends_with(b" "),
        Component::ParentDir | Component::CurDir => true,
        _ => false,
    }) {
        return None;
    }
    let mut name: Vec<_> = path.as_os_str().encode_wide().collect();
    if name.len() >= 260 || name.contains(&0) { return None }
    name.push(0);
    // SAFETY: name points to a terminated UTF-16 buffer for this synchronous query.
    #[allow(unsafe_code)]
    let attributes = unsafe { GetFileAttributesW(name.as_ptr()) };
    (attributes != INVALID_FILE_ATTRIBUTES).then_some(attributes)
}

fn component_flags(path: &Path) -> std::io::Result<(bool, bool)> {
    #[cfg(windows)]
    if let Some(attributes) = drive_attributes(path) {
        use windows_sys::Win32::Storage::FileSystem::{FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT};
        // Only a directory can bypass the file path below. Every reparse
        // tag, including a directory junction, still fails the walk.
        if attributes & FILE_ATTRIBUTE_DIRECTORY != 0 {
            return Ok((attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0, false));
        }
    }
    let metadata = std::fs::symlink_metadata(path)?;
    Ok((is_reparse_point(&metadata), metadata.is_file()))
}

/// Stage 2. Walks the granted root down the component list and proves, against the
/// filesystem, that the candidate cannot leave the root.
///
/// Returns the joined path (which may not exist yet — that is legal for a create).
///
/// A name seen on the way can be gone at the next look while another writer
/// replaces that file. The whole walk is then made again, a few times at most.
/// Windows can also answer with where it keeps the replaced file until it is
/// closed, outside every folder, so a path that leaves the root is looked at again
/// too: only a walk that finds it inside ever lets it through.
pub fn verify_contained(root: &Path, components: &[String]) -> Result<PathBuf, Refusal> {
    verify_looking(root, components, |path| std::fs::canonicalize(path), crate::hard_link::link_count)
}

const LOOKS: usize = 4;

fn verify_looking(
    root: &Path,
    components: &[String],
    mut canonicalize: impl FnMut(&Path) -> std::io::Result<PathBuf>,
    mut link_count: impl FnMut(&Path) -> std::io::Result<u32>,
) -> Result<PathBuf, Refusal> {
    assert_plain_components(components)?;
    for _ in 1..LOOKS {
        match walk(root, components, &mut canonicalize, &mut link_count) {
            Err(Stopped { gone: true, .. }) => std::thread::yield_now(),
            verdict => return verdict.map_err(|stopped| stopped.refusal),
        }
    }
    walk(root, components, &mut canonicalize, &mut link_count).map_err(|stopped| stopped.refusal)
}

struct Stopped {
    refusal: Refusal,
    /// What the walk had just seen was no longer there, or no longer under that name.
    gone: bool,
}
impl From<Refusal> for Stopped {
    fn from(refusal: Refusal) -> Self {
        Self { refusal, gone: false }
    }
}
impl Stopped {
    fn after_seen(context: &str, error: &std::io::Error) -> Self {
        Self { refusal: Refusal::io(context, error), gone: error.kind() == std::io::ErrorKind::NotFound }
    }
}

fn walk(
    root: &Path,
    components: &[String],
    canonicalize: &mut impl FnMut(&Path) -> std::io::Result<PathBuf>,
    link_count: &mut impl FnMut(&Path) -> std::io::Result<u32>,
) -> Result<PathBuf, Stopped> {
    let mut walked = root.to_path_buf();
    let mut deepest_existing = root.to_path_buf();
    let mut still_existing = true;

    for component in components {
        walked.push(component);
        if !still_existing {
            continue;
        }
        match component_flags(&walked) {
            Ok((is_reparse, is_file)) => {
                if is_reparse {
                    return Err(Refusal::PathReparsePoint {
                        component: component.clone(),
                    }
                    .into());
                }
                // A hard link carries no reparse tag and canonicalises to itself, so
                // neither check above can see it. Link count is the only signal.
                if is_file {
                    match link_count(&walked) {
                        Ok(1) => {}
                        // No name left: the file was replaced after it was opened. Two or
                        // more names are refused at the first look.
                        Ok(links) => {
                            let refusal = Refusal::PathHardLink { component: component.clone() };
                            return Err(Stopped { refusal, gone: links == 0 });
                        }
                        // Unknown link count denies, like every other uncertainty here.
                        Err(error) => return Err(Stopped::after_seen("read link count", &error)),
                    }
                }
                deepest_existing = walked.clone();
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                // From here down nothing exists yet. Non-existent components cannot
                // redirect anything, and the tail is `..`-free by stage 1.
                still_existing = false;
            }
            Err(error) => return Err(Refusal::io("stat path component", &error).into()),
        }
    }

    // Independent confirmation: the deepest thing that actually exists must resolve
    // inside the canonical root. This holds even if the reparse walk above were
    // somehow evaded, so the two checks are not one check written twice.
    let resolved = canonicalize(&deepest_existing)
        .map_err(|error| Stopped::after_seen("canonicalise resolved ancestor", &error))?;
    if resolved != root && !resolved.starts_with(root) {
        return Err(Stopped { refusal: Refusal::PathEscapesRoot { resolved }, gone: true });
    }
    Ok(walked)
}

/// Convenience: stage 1 then stage 2.
pub fn resolve_contained(root: &Path, candidate: &str) -> Result<PathBuf, Refusal> {
    let components = lexical_components(candidate)?;
    verify_contained(root, &components)
}

/// Exposed so callers can reason about the joined form in diagnostics. Not a
/// containment decision on its own.
pub fn join_lexically(root: &Path, components: &[String]) -> PathBuf {
    let mut path = root.to_path_buf();
    for component in components {
        path.push(component);
    }
    path
}

/// Guard against a component list that would reintroduce traversal through
/// `Path` semantics (belt and braces for callers constructing components directly).
pub fn assert_plain_components(components: &[String]) -> Result<(), Refusal> {
    for component in components {
        let path = Path::new(component);
        let mut parts = path.components();
        match (parts.next(), parts.next()) {
            (Some(Component::Normal(_)), None) => {}
            _ => return Err(Refusal::PathParentTraversal),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hard_link::link_count;
    use std::io::{Error, ErrorKind};

    /// 25 Dec 2026: creating a conversation answered 400, rarely, when another
    /// writer replaced the file between the look at its name and its resolution.
    #[test]
    fn a_file_replaced_while_it_is_checked_is_looked_at_again() {
        let dir = std::env::temp_dir().join(format!("cv-path-guard-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let root = std::fs::canonicalize(&dir).unwrap();
        std::fs::write(root.join("rows.json"), "[]").unwrap();
        let components = ["rows.json".to_owned()];
        let mut looks = 0;
        let found = verify_looking(&root, &components, |path| {
            looks += 1;
            if looks == 1 { Err(Error::from(ErrorKind::NotFound)) } else { std::fs::canonicalize(path) }
        }, link_count);
        assert_eq!((found.unwrap(), looks), (root.join("rows.json"), 2));

        // Never without end, never for another error, and the second look refuses what the first would.
        for (kind, expected) in [(ErrorKind::NotFound, LOOKS), (ErrorKind::PermissionDenied, 1)] {
            let mut looks = 0;
            let refused = verify_looking(&root, &components, |_| { looks += 1; Err(Error::from(kind)) }, link_count);
            assert!(matches!(refused, Err(Refusal::Io { .. })), "{refused:?}");
            assert_eq!(looks, expected);
        }
        // Windows names a file replaced while still open by where it waits to be closed.
        let mut looks = 0;
        let replaced = verify_looking(&root, &components, |path| {
            looks += 1;
            if looks == 1 { Ok(PathBuf::from("/$Extend/$Deleted/0001")) } else { std::fs::canonicalize(path) }
        }, link_count);
        assert_eq!((replaced.unwrap(), looks), (root.join("rows.json"), 2));
        let mut looks = 0;
        let outside = verify_looking(&root, &components, |_| {
            looks += 1;
            if looks == 1 { Err(Error::from(ErrorKind::NotFound)) } else { Ok(PathBuf::from("/elsewhere/rows.json")) }
        }, link_count);
        assert!(matches!(outside, Err(Refusal::PathEscapesRoot { .. })), "{outside:?}");
        assert_eq!(looks, LOOKS);

        // Windows counts no names for a file replaced after it was opened; a second name is another matter.
        for (counts, expected, passes) in [(&[0, 1][..], 2, true), (&[0], LOOKS, false), (&[2], 1, false), (&[0, 2], 2, false)] {
            let mut looks = 0;
            let found = verify_looking(&root, &components, |path| std::fs::canonicalize(path), |_| {
                looks += 1;
                Ok(*counts.get(looks - 1).or(counts.last()).unwrap())
            });
            assert_eq!(looks, expected, "{counts:?}");
            assert!(if passes { found.is_ok() } else { matches!(found, Err(Refusal::PathHardLink { .. })) }, "{counts:?}");
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
