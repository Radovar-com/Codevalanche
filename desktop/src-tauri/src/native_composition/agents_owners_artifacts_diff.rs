//! The turn diff as `git diff` prints it, rendered from the native turn
//! snapshot's two sides (fs-journal's `open_contents`): `diff --git`
//! headers, file modes, `/dev/null` sides, renames, binary notices, 3-line
//! context hunks and the "\ No newline at end of file" marker. Git's exact
//! hunk choices (its diff heuristics) are not promised; the format and what
//! changed are.
use codevalanche_fs_journal::turn::contents::{TurnChangeContents, TurnEntryKind, TurnEntrySide};
use std::fmt::Write as _;

/// `MAX_CREATED_FILE_DIFF_SECTIONS` in `_runtimeWorkspaceDiff.ts`: created
/// files past this are listed in `omittedCreatedPaths`, not diffed.
pub const MAX_CREATED_SECTIONS: usize = 256;
#[path = "agents_owners_artifacts_hunks.rs"]
mod patch;
use patch::hunks;

pub struct RenderedDiff {
    pub content: String,
    pub omitted_created_paths: Vec<String>,
}

/// Git's path quoting (`core.quotePath`): C-style with octal escapes when a
/// path holds a quote, a backslash, a control byte or a non-ASCII byte.
pub fn quote_path(prefix: &str, path: &str) -> String {
    let full = format!("{prefix}{path}");
    if !full.bytes().any(|b| b == b'"' || b == b'\\' || b < 0x20 || b >= 0x7f) {
        return full;
    }
    let mut out = String::from("\"");
    for b in full.bytes() {
        match b {
            b'"' => out.push_str("\\\""),
            b'\\' => out.push_str("\\\\"),
            b'\t' => out.push_str("\\t"),
            b'\n' => out.push_str("\\n"),
            0x20..=0x7e => out.push(b as char),
            _ => {
                let _ = write!(out, "\\{b:03o}");
            }
        }
    }
    out.push('"');
    out
}
fn portable(path: &std::path::Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}
fn mode(side: &TurnEntrySide) -> &'static str {
    match (side.kind, side.executable) {
        (TurnEntryKind::Symlink, _) => "120000",
        (_, true) => "100755",
        _ => "100644",
    }
}
/// A side's content as git diffs it: a file's bytes, a symlink's target.
/// `None` is binary or past the bound.
fn content(side: &TurnEntrySide) -> Option<std::borrow::Cow<'_, [u8]>> {
    match side.kind {
        TurnEntryKind::Symlink => Some(side.target.as_ref().map(|t| portable(t)).unwrap_or_default().into_bytes().into()),
        TurnEntryKind::File => side.bytes.as_deref().filter(|bytes| !bytes[..bytes.len().min(8000)].contains(&0)).map(Into::into),
        TurnEntryKind::Directory => None,
    }
}
fn header(out: &mut String, from: &str, to: &str) {
    let _ = writeln!(out, "diff --git {} {}", quote_path("a/", from), quote_path("b/", to));
}
/// Git ends a `---`/`+++` name holding a space with a tab, so patch tools
/// can tell the name from a trailing timestamp.
fn side_name(prefix: &str, path: Option<&str>) -> String {
    match path {
        Some(path) => {
            let name = quote_path(prefix, path);
            if name.contains(' ') { format!("{name}\t") } else { name }
        }
        None => "/dev/null".into(),
    }
}
fn sides(out: &mut String, from: Option<&str>, to: Option<&str>) {
    let _ = writeln!(out, "--- {}", side_name("a/", from));
    let _ = writeln!(out, "+++ {}", side_name("b/", to));
}
fn binary(out: &mut String, from: Option<&str>, to: Option<&str>) {
    let _ = writeln!(
        out,
        "Binary files {} and {} differ",
        from.map(|p| quote_path("a/", p)).unwrap_or_else(|| "/dev/null".into()),
        to.map(|p| quote_path("b/", p)).unwrap_or_else(|| "/dev/null".into())
    );
}
fn created(out: &mut String, path: &str, side: &TurnEntrySide) {
    header(out, path, path);
    let _ = writeln!(out, "new file mode {}", mode(side));
    match content(side) {
        Some(bytes) if bytes.is_empty() => {}
        Some(bytes) => {
            sides(out, None, Some(path));
            out.push_str(&hunks(b"", &bytes));
        }
        None => binary(out, None, Some(path)),
    }
}
fn deleted(out: &mut String, path: &str, side: &TurnEntrySide) {
    header(out, path, path);
    let _ = writeln!(out, "deleted file mode {}", mode(side));
    match content(side) {
        Some(bytes) if bytes.is_empty() => {}
        Some(bytes) => {
            sides(out, Some(path), None);
            out.push_str(&hunks(&bytes, b""));
        }
        None => binary(out, Some(path), None),
    }
}
fn is_entry(side: &Option<TurnEntrySide>) -> bool {
    side.as_ref().is_some_and(|s| s.kind != TurnEntryKind::Directory)
}

#[cfg(test)]
pub fn render(changes: &[TurnChangeContents]) -> RenderedDiff {
    try_render(changes.iter().map(Ok::<_, std::convert::Infallible>)).unwrap()
}

/// Consume one pair at a time. Any failed blob read invalidates the whole
/// diff, including the sections rendered before the failure.
pub fn try_render<T: std::borrow::Borrow<TurnChangeContents>, E>(
    changes: impl IntoIterator<Item = Result<T, E>>,
) -> Result<RenderedDiff, E> {
    let mut content_out = String::new();
    let mut omitted = Vec::new();
    let mut created_sections = 0;
    for item in changes {
        let entry = item?;
        let change = entry.borrow();
        let path = portable(&change.change.path);
        let (before, after) = (&change.before, &change.after);
        let mut create = |out: &mut String, side: &TurnEntrySide| {
            if created_sections >= MAX_CREATED_SECTIONS {
                omitted.push(path.clone());
            } else {
                created_sections += 1;
                created(out, &path, side);
            }
        };
        match change.change.kind.as_str() {
            "renamed" => {
                let from = change.change.from_path.as_deref().map(portable).unwrap_or_else(|| path.clone());
                if is_entry(before) && is_entry(after) {
                    header(&mut content_out, &from, &path);
                    let _ = writeln!(content_out, "similarity index 100%\nrename from {from}\nrename to {path}");
                }
            }
            _ => match (before.as_ref().filter(|s| s.kind != TurnEntryKind::Directory), after.as_ref().filter(|s| s.kind != TurnEntryKind::Directory)) {
                (None, Some(new)) => create(&mut content_out, new),
                (Some(old), None) => deleted(&mut content_out, &path, old),
                (Some(old), Some(new)) if old.kind != new.kind => {
                    deleted(&mut content_out, &path, old);
                    create(&mut content_out, new);
                }
                (Some(old), Some(new)) => {
                    let mut section = String::new();
                    if mode(old) != mode(new) {
                        let _ = writeln!(section, "old mode {}\nnew mode {}", mode(old), mode(new));
                    }
                    match (content(old), content(new)) {
                        (Some(a), Some(b)) => {
                            let body = hunks(&a, &b);
                            if !body.is_empty() {
                                sides(&mut section, Some(&path), Some(&path));
                                section.push_str(&body);
                            }
                        }
                        _ => binary(&mut section, Some(&path), Some(&path)),
                    }
                    if !section.is_empty() {
                        header(&mut content_out, &path, &path);
                        content_out.push_str(&section);
                    }
                }
                (None, None) => {}
            },
        }
    }
    Ok(RenderedDiff { content: content_out, omitted_created_paths: omitted })
}

#[cfg(test)]
#[path = "agents_owners_artifacts_diff_tests.rs"]
mod budget_tests;
