//! F08: what the app last saw of a project's memory, so that after its folder
//! moved (or a file went) the owner reads what was found again and what is
//! missing. Kept in the app's data per project: the place, and per file its
//! name, size and content hash, never its text.

use super::{about, in_repo, path_of, safe_id, version_of, FILE_BYTES, INDEX, ROOT, WRITES};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

/// Beside, never inside, `project-memory/`: a memory the repository keeps leaves nothing there.
const DIR: &str = "project-memory-seen";

/// One file as it was: its text's length and hash, with every line ending read as `\n`
/// (a Git checkout on another system changes only those).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Seen {
    size: usize,
    version: String,
}

/// Which folder changed: the project's own, or only the one its memory is read from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Moved {
    Project,
    Memory,
}

/// What the owner has not confirmed yet. `open` keeps each file as it was before, so one that
/// comes back is recognised, however long after.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Notice {
    moved: Option<Moved>,
    found: BTreeSet<String>,
    open: BTreeMap<String, Seen>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    root: String,
    in_repo: bool,
    files: BTreeMap<String, Seen>,
    notice: Option<Notice>,
}

/// A file of the folder now: what it is and whether it still holds all that was remembered of
/// it (lines the app or the owner added since are no loss). `None`: there, but not readable.
type Now = BTreeMap<String, Option<(Seen, bool)>>;

fn record_path(app_data: &Path, workspace_id: &str) -> PathBuf {
    app_data.join(DIR).join(format!("{}.json", safe_id(workspace_id)))
}

/// `Err`: a record is there but cannot be read now, so it must not be replaced. One that is not
/// ours to understand counts as none.
fn load(path: &Path) -> std::io::Result<Option<Record>> {
    match std::fs::read(path) {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes).ok()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

fn keep(path: &Path, record: &Record) -> Result<(), String> {
    path.parent().map_or(Ok(()), std::fs::create_dir_all).map_err(|e| e.to_string())?;
    let bytes = serde_json::to_vec(record).map_err(|e| e.to_string())?;
    codevalanche_fs_journal::atomic::replace_file(path, &bytes).map_err(|e| e.to_string())
}

fn text_of(path: &Path) -> Option<Vec<u8>> {
    let meta = std::fs::symlink_metadata(path).ok().filter(|m| m.is_file() && m.len() <= FILE_BYTES)?;
    let bytes = std::fs::read(path).ok()?;
    let mut text = Vec::with_capacity(meta.len() as usize);
    for (at, &byte) in bytes.iter().enumerate() {
        if byte != b'\r' || bytes.get(at + 1) != Some(&b'\n') {
            text.push(byte);
        }
    }
    Some(text)
}

/// The memory folder now, against what is `remembered`. No folder is no files; one that cannot
/// be listed is an error.
fn look(folder: &Path, remembered: &BTreeMap<String, Seen>) -> std::io::Result<Now> {
    let entries = match std::fs::read_dir(folder) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Now::new()),
        Err(e) => return Err(e),
    };
    let mut now = Now::new();
    for entry in entries {
        let entry = entry?;
        let Some(name) = entry.file_name().into_string().ok().filter(|name| path_of(name).is_ok()) else { continue };
        let read = text_of(&entry.path()).map(|text| {
            let holds = remembered.get(&name).is_some_and(|was| text.get(..was.size).is_some_and(|start| version_of(start) == was.version));
            (Seen { size: text.len(), version: version_of(&text) }, holds)
        });
        now.insert(name, read);
    }
    Ok(now)
}

/// The next record. In the same place every change is simply the memory now and only a file that
/// is gone is told; in another place every remembered file is.
fn next(before: Option<Record>, root: &str, in_repo: bool, now: &Now) -> Record {
    let files = now.iter().filter_map(|(name, seen)| Some((name.clone(), seen.as_ref()?.0.clone()))).collect();
    let Some(before) = before else { return Record { root: root.to_owned(), in_repo, files, notice: None } };
    let mut notice = before.notice.unwrap_or_default();
    let moved = if !crate::model::same_folder(&before.root, root) {
        Some(Moved::Project)
    } else if before.in_repo != in_repo {
        Some(Moved::Memory)
    } else {
        None
    };
    for (name, seen) in before.files {
        if moved.is_some() || !matches!(now.get(&name), Some(Some(_))) {
            notice.found.remove(&name);
            notice.open.entry(name).or_insert(seen);
        }
    }
    notice.moved = moved.or(notice.moved);
    let back: Vec<String> = notice.open.keys()
        .filter(|name| matches!(now.get(*name), Some(Some((_, holds))) if *holds || notice.moved.is_none()))
        .cloned().collect();
    for name in back {
        notice.open.remove(&name);
        if notice.moved.is_some() {
            notice.found.insert(name);
        }
    }
    let told = !notice.open.is_empty() || !notice.found.is_empty();
    Record { root: root.to_owned(), in_repo, files, notice: told.then_some(notice) }
}

/// The index and the files the app keeps itself first, then the others by name.
fn ordered<'a>(names: impl Iterator<Item = &'a String>) -> Vec<&'a String> {
    let mut names: Vec<_> = names.collect();
    names.sort_by_key(|name| (*name != INDEX, about(name) == about(""), name.to_lowercase()));
    names
}

/// `{moved, found, changed, unreadable, missing, version}`, `null` when there is nothing to tell.
fn told(notice: Option<&Notice>, now: &Now) -> Value {
    let Some(notice) = notice else { return Value::Null };
    let open = |is: &dyn Fn(Option<&Option<(Seen, bool)>>) -> bool| ordered(notice.open.keys().filter(|name| is(now.get(*name))));
    let mut told = json!({"moved": notice.moved, "found": ordered(notice.found.iter()), "changed": open(&|n| matches!(n, Some(Some(_)))),
        "unreadable": open(&|n| matches!(n, Some(None))), "missing": open(&|n| n.is_none())});
    told["version"] = json!(version_of(told.to_string().as_bytes()));
    told
}

/// Looks at the memory where it is now (`base`), keeps what it saw and answers what the owner
/// should know (`told`). `{folderUnreadable: true}`: the folder it was in cannot be read, so
/// nothing was compared and what is remembered stays.
pub fn look_again(app_data: &Path, workspace_id: &str, workspace_root: &Path, base: &Path) -> Value {
    with_record(app_data, workspace_id, workspace_root, base, |_, _| {})
}

/// The owner read the notice (`version`) and goes on with the memory as it is. Another notice
/// meanwhile is not taken as read.
pub fn accept(app_data: &Path, workspace_id: &str, workspace_root: &Path, base: &Path, version: &str) -> Value {
    with_record(app_data, workspace_id, workspace_root, base, |record, now| {
        if told(record.notice.as_ref(), now)["version"] == version {
            record.notice = None;
        }
    })
}

/// The owner deleted `name` in the app: it is not missing.
pub fn forget(app_data: &Path, workspace_id: &str, workspace_root: &Path, base: &Path, name: &str) -> Value {
    with_record(app_data, workspace_id, workspace_root, base, |record, now| {
        if now.contains_key(name) {
            return;
        }
        if let Some(notice) = record.notice.as_mut() {
            notice.open.remove(name);
            notice.found.remove(name);
        }
        record.notice = record.notice.take().filter(|n| !n.open.is_empty() || !n.found.is_empty());
    })
}

fn with_record(app_data: &Path, workspace_id: &str, workspace_root: &Path, base: &Path, change: impl FnOnce(&mut Record, &Now)) -> Value {
    let path = record_path(app_data, workspace_id);
    let _one = WRITES.lock().unwrap_or_else(|p| p.into_inner());
    let before = match load(&path) {
        Ok(before) => before,
        Err(error) => {
            eprintln!("missions_memory_seen_unreadable workspace={workspace_id} kind={:?}", error.kind());
            return Value::Null;
        }
    };
    let here = in_repo(base, workspace_root);
    // The memory falls back to the app's data when the project's own folder is not there; one
    // that is only out of reach is not gone.
    let out_of_reach = before.as_ref().is_some_and(|b| b.in_repo) && !here
        && (!workspace_root.is_dir() || std::fs::symlink_metadata(workspace_root.join(ROOT)).is_err_and(|e| e.kind() != std::io::ErrorKind::NotFound));
    let mut remembered = before.as_ref().map(|b| b.files.clone()).unwrap_or_default();
    remembered.extend(before.iter().filter_map(|b| b.notice.as_ref()).flat_map(|n| n.open.clone()));
    let now = match look(&base.join(ROOT), &remembered) {
        Ok(now) if !out_of_reach => now,
        _ => return before.map_or(Value::Null, |_| json!({"folderUnreadable": true})),
    };
    let mut record = next(before.clone(), &workspace_root.to_string_lossy(), here, &now);
    change(&mut record, &now);
    if before.as_ref() != Some(&record) {
        if let Err(error) = keep(&path, &record) {
            eprintln!("missions_memory_seen_not_kept workspace={workspace_id} error={error}");
        }
    }
    told(record.notice.as_ref(), &now)
}

#[cfg(test)]
#[path = "seen_tests.rs"]
mod tests;
