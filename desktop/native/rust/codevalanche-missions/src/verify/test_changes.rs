//! Advisory only. Compare the two immutable Git snapshots of this check, including
//! both sides of moves. Never infer a removal from an unreadable working copy.
use codevalanche_projects::test_changes::{analyze, language};
use serde_json::Value;
use std::path::Path;

/// Two batch reads, no Git process per file. Omit the advisory on incomplete
/// input rather than comparing one side of a move. Keep source out of receipts.
pub(super) fn inspect(candidate: &Value) -> Option<Value> {
    let dir = Path::new(candidate["worktree"].as_str()?);
    let mut request = String::new();
    let mut paths = Vec::new();
    for field in ["target", "commit"] {
        let rev = candidate[field].as_str()?;
        if !matches!(rev.len(), 40 | 64) || !rev.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        for file in candidate["files"].as_array()? {
            let path = file.as_str()?;
            if language(path).is_none() {
                continue;
            }
            if path.contains(['\n', '\r', '\0', '\u{fffd}']) {
                return None;
            }
            request.push_str(&format!("{rev}:{path}\n"));
            paths.push((field == "commit", path));
        }
    }
    if paths.is_empty() {
        return None;
    }
    let sizes = crate::merge::check_blobs(dir, request.into_bytes(), true)?;
    let mut lines = std::str::from_utf8(&sizes).ok()?.lines();
    let mut objects = String::new();
    let mut files = Vec::new();
    let mut bytes = 0usize;
    for (after, path) in paths {
        let header = lines.next()?;
        if header.ends_with(" missing") {
            continue;
        }
        let mut parts = header.split_whitespace();
        let oid = parts.next()?;
        if parts.next()? != "blob" {
            return None;
        }
        let size = parts.next()?.parse::<usize>().ok()?;
        bytes = bytes.checked_add(size)?;
        if bytes > 8 * 1024 * 1024 {
            return None;
        }
        objects.push_str(oid);
        objects.push('\n');
        files.push((after, path, header, size));
    }
    if files.is_empty() {
        return None;
    }
    let contents = crate::merge::check_blobs(dir, objects.into_bytes(), false)?;
    let mut rest = contents.as_slice();
    let mut sources = Vec::new();
    for (new, path, header, size) in files {
        rest = rest.strip_prefix(header.as_bytes())?.strip_prefix(b"\n")?;
        let source = std::str::from_utf8(rest.get(..size)?).ok()?;
        rest = rest.get(size..)?.strip_prefix(b"\n")?;
        sources.push((new, path, source));
    }
    analyze(sources)
}
