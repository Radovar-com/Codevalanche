//! The typed Undo preimage of a native turn
//! (`buildCodevalancheDesktopRunUndoPreimage`, `_runtimeWorkspaceDiff.ts`),
//! read from the native turn snapshot instead of a git baseline: fs-journal
//! captured every changed path's before side under custody before the CLI
//! launched, so "what was on disk when the turn started" is its blob, not a
//! guess from HEAD. The three incumbent cases stay the same three:
//! - the path existed: its before bytes are the preimage, when they are text
//!   (no NUL, exact UTF-8) within the retention bound;
//! - the path did not exist: `previousContent: null` ("should not exist");
//! - anything else (binary, past the bound, a symlink or directory side, a
//!   current file that cannot be read) is named in `unrecoverablePaths`, so the
//!   plan refuses rather than undoing part of the turn.
//! `contentSha256` is the path's bytes when the turn was sealed (`absent` when
//! gone): the post-state the Undo route checks before it restores anything. An
//! edit saved since then, while this is still being read, stays the person's.
use codevalanche_fs_journal::turn::contents::{
    TurnChangeContents, TurnContents, TurnEntryKind, TurnEntrySide,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::Path;

/// `MAX_RETAINED_PREIMAGE_BYTES`: pre-turn content one run may keep for Undo.
pub const MAX_RETAINED_PREIMAGE_BYTES: usize = 8 * 1024 * 1024;
/// `CODEVALANCHE_DESKTOP_MAX_UNDO_PATHS` (`undoLimits.ts`).
pub const MAX_UNDO_PATHS: usize = 2_000;

fn portable(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}
/// Every path a turn change names with the side that stood there before: a
/// rename names its origin (which existed) and its target (which did not). The
/// last value is the change whose after side stands there, none for an origin.
fn before_sides(changes: &[TurnChangeContents]) -> Vec<(String, Option<usize>, Option<usize>)> {
    let mut out = Vec::new();
    for (index, change) in changes.iter().enumerate() {
        let directory = |side: &Option<TurnEntrySide>| {
            side.as_ref()
                .is_none_or(|s| s.kind == TurnEntryKind::Directory)
        };
        if directory(&change.before) && directory(&change.after) {
            continue;
        }
        match &change.change.from_path {
            Some(from) if change.change.kind == "renamed" => {
                out.push((portable(from), change.before.as_ref().map(|_| index), None));
                out.push((portable(&change.change.path), None, Some(index)));
            }
            _ => out.push((
                portable(&change.change.path),
                change.before.as_ref().map(|_| index),
                Some(index),
            )),
        }
    }
    out
}
/// `decodeRetainableText`: the text of a file, or None when it is binary or
/// past the retention bound.
fn retainable_text(bytes: Vec<u8>, retained: usize) -> Option<String> {
    if retained + bytes.len() > MAX_RETAINED_PREIMAGE_BYTES || bytes.contains(&0) {
        return None;
    }
    String::from_utf8(bytes).ok()
}
fn utf16_order(a: &String, b: &String) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// The preimage, or None when the turn changed nothing or more paths than one
/// Undo may cover (the incumbent records no operation for either).
pub fn undo_preimage(
    changes: &[TurnChangeContents],
    workspace_root: &Path,
    reader: &TurnContents<'_>,
) -> Option<Value> {
    let mut sides = before_sides(changes);
    sides.sort_by(|a, b| utf16_order(&a.0, &b.0));
    sides.dedup_by(|a, b| a.0 == b.0);
    if sides.is_empty() || sides.len() > MAX_UNDO_PATHS {
        return None;
    }
    let mut files = Vec::new();
    let mut unrecoverable = Vec::new();
    let mut retained = 0usize;
    for (path, before, after) in sides {
        let previous = match before {
            None => Value::Null,
            Some(index)
                if changes[index]
                    .before
                    .as_ref()
                    .is_some_and(|s| s.kind == TurnEntryKind::File) =>
            {
                let side = reader.before(index).ok()??;
                match side
                    .bytes
                    .and_then(|bytes| retainable_text(bytes, retained))
                {
                    Some(text) => {
                        retained += text.len();
                        Value::String(text)
                    }
                    None => {
                        unrecoverable.push(path);
                        continue;
                    }
                }
            }
            Some(_) => {
                unrecoverable.push(path);
                continue;
            }
        };
        let sealed = match after {
            None => None,
            Some(index) => reader.after(index).ok()?,
        };
        let hash = match sealed {
            None => Ok("absent".to_owned()),
            Some(TurnEntrySide { bytes: Some(bytes), .. }) => Ok(format!("{:x}", Sha256::digest(&bytes))),
            // Past the read bound, or a link: only the disk can say it.
            Some(_) => current_hash(&workspace_root.join(&path)),
        };
        let hash = match hash {
            Ok(hash) => hash,
            Err(_) => {
                unrecoverable.push(path);
                continue;
            }
        };
        files.push(json!({"path": path, "previousContent": previous, "contentSha256": hash}));
    }
    if files.is_empty() && unrecoverable.is_empty() {
        return None;
    }
    Some(json!({
        "format": "codevalanche.external_agent.undo_preimage.v1",
        "unrecoverablePaths": unrecoverable,
        "files": files,
    }))
}

fn current_hash(path: &Path) -> std::io::Result<String> {
    use std::io::Read;
    let mut file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok("absent".into()),
        Err(error) => return Err(error),
    };
    let mut hash = Sha256::new();
    let mut buffer = [0; 32 * 1024];
    loop {
        match file.read(&mut buffer) {
            Ok(0) => break,
            Ok(n) => hash.update(&buffer[..n]),
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        }
    }
    Ok(format!("{:x}", hash.finalize()))
}
