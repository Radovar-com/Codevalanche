//! The project memory the Studio's Memory view edits: the owner's project
//! instructions (kept with the coordinator chat) and the Markdown notes in
//! `docs/project-memory/` (`workspaceProjectsMemoryTypes.ts`, same names, limits,
//! versions and error codes). This module reads the folder and checks every
//! write; the shell performs the write through the workspace's own file
//! mutation (with the version as the expected previous content hash).

use crate::{MissionsError, MissionsResult};
use codevalanche_fs_journal::atomic;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

pub mod seen;

pub const ROOT: &str = "docs/project-memory";
pub const FILE_BYTES: u64 = 262_144;
pub const ENTRIES: usize = 200;
/// `CODEVALANCHE_WORKSPACE_ACTIVITY_CONTEXT_MAX_TEXT_CHARS`, in UTF-16 units:
/// the route, the store and the editor on screen all count so.
pub const INSTRUCTIONS_MAX_CHARS: usize = 12_000;
/// The index file; every other valid name is a topic.
pub const INDEX: &str = "MEMORY.md";

/// I4: identical saved lesson intents may be retried after the file commit
/// and before its SQLite receipt. Called while holding the shell append lock.
pub fn contains_lesson(existing:&str,line:&str)->bool {
    existing.lines().any(|old|old.trim()==line.trim())
}

/// The project memory a Coordinator turn carries (K11.8, I4.4): the owner's
/// rules, the newest lessons, the index and the topic names, composed by
/// `text::coordinator_memory`. The turn goes on without a file that cannot be
/// read, and is told so: it never takes the owner's rules for none.
pub fn coordinator_prompt(root: &Path) -> String {
    coordinator_prompt_in(root, &format!("{ROOT}/"))
}

/// `coordinator_prompt` of `base`, naming its folder `label` (`label()`).
pub fn coordinator_prompt_in(root: &Path, label: &str) -> String {
    let mut unread: Vec<&str> = vec![];
    let mut content = |name: &'static str| match read(root, name) {
        Ok(file) => file.and_then(|f| f["content"].as_str().map(str::to_owned)),
        Err(_) => {
            unread.push(name);
            None
        }
    };
    let (rules, lessons, index) = (content("rules.md"), content("lessons.md"), content(INDEX));
    let topics = files(root).map(|(f, _)| f).unwrap_or_default().into_iter().filter_map(|v| v["name"].as_str().map(str::to_owned)).collect::<Vec<_>>();
    let memory = crate::text::coordinator_memory_in(label, rules.as_deref(), lessons.as_deref(), index.as_deref(), &topics);
    format!("{}{memory}", crate::text::memory_unread(label, &unread))
}

/// K11.1 (n10 F3.17): where a project's memory lives in the app's data folder
/// when its repository has no `docs/project-memory` of its own.
pub const APP_DATA_DIR: &str = "project-memory";
/// K11.11: a file closes when a write would take it past this size.
pub const ROTATE_BYTES: u64 = 200 * 1024;
/// K11.11, realigned to the native rule: from this many files a plain note
/// (the tool's answer and one index line) says so; no card, nothing deleted.
pub const FILES_NOTE_AT: usize = 180;
const FILES_NOTE_MARK: &str = "files in this memory folder";

/// The base whose `docs/project-memory/` holds this project's memory: the
/// project's own folder when it already has `docs/project-memory` (F3.18:
/// nothing moves), else `<app_data>/project-memory/<id>` (F3.17: the
/// repository stays clean). The id is made safe and keeps a short hash, so
/// two ids never share a folder and none leaves `project-memory/`.
pub fn base_for(workspace_root: &Path, app_data: &Path, workspace_id: &str) -> PathBuf {
    base_for_owner(workspace_root, app_data, workspace_id, None)
}

/// [`base_for`] when several projects share one folder. 1.1.73.4 (Maintainer's
/// probe, 22 Nov 2026): a test project on the Creator folder took in the old
/// Creator project's rules from the folder's `docs/project-memory`. The
/// folder's own memory belongs to `owner`, the oldest project on it; every
/// other project there keeps its own in the app's data. `None`: no other
/// project shares the folder.
pub fn base_for_owner(workspace_root: &Path, app_data: &Path, workspace_id: &str, owner: Option<&str>) -> PathBuf {
    if workspace_root.join(ROOT).is_dir() && owner.is_none_or(|owner| owner == workspace_id) {
        return workspace_root.to_path_buf();
    }
    app_data.join(APP_DATA_DIR).join(safe_id(workspace_id))
}

/// A project's id as a file name of its own.
fn safe_id(workspace_id: &str) -> String {
    let safe: String = workspace_id.chars().take(64).map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' }).collect();
    let hash: String = version_of(workspace_id.as_bytes()).chars().take(12).collect();
    format!("{safe}-{hash}")
}

/// The memory is the repository's own `docs/project-memory`.
pub fn in_repo(base: &Path, workspace_root: &Path) -> bool {
    base == workspace_root
}

/// How prompts and answers name the folder: `docs/project-memory/` in the
/// repository, else its full path.
pub fn label(base: &Path, workspace_root: &Path) -> String {
    if in_repo(base, workspace_root) {
        format!("{ROOT}/")
    } else {
        format!("{}{}", base.join(ROOT).display(), std::path::MAIN_SEPARATOR)
    }
}

/// K11.12: the files a project starts with; what is there is never touched.
pub fn create_for_project(base: &Path) -> MissionsResult<()> {
    let folder = base.join(ROOT);
    std::fs::create_dir_all(&folder).map_err(failed)?;
    for (name, start) in [(INDEX, "# Project memory\n\n"), ("rules.md", "# Owner's rules\n\n"), ("goal.md", "# Goal\n\n")] {
        match atomic::create_new_file(&folder.join(name), start.as_bytes()) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(failed(e)),
        }
    }
    Ok(())
}

fn failed(e: impl std::fmt::Display) -> MissionsError {
    MissionsError::new(500, "missions_memory_failed", e.to_string())
}

/// One write at a time in every memory folder (F3-V2 N3: two notes saved at
/// once never read the same old text).
static WRITES: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// A file's text: `None` only when it is confirmed absent; any other read
/// error is an error, never an empty file (#36 F3-V1).
fn current(folder: &Path, file: &str) -> MissionsResult<Option<String>> {
    let path = folder.join(file);
    match std::fs::read_to_string(&path) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound
            && std::fs::symlink_metadata(&path).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound) => Ok(None),
        Err(error) => Err(MissionsError::new(
            500,
            "missions_memory_unreadable",
            format!("The memory file {file} could not be read ({error}). Nothing was written; fix or move the file first."),
        )),
    }
}

/// `text` of `base`'s memory file.
pub fn text(base: &Path, file: &str) -> MissionsResult<Option<String>> {
    path_of(file)?;
    current(&base.join(ROOT), file)
}

/// F3-V2 N1/N2: the new text is on disk before it takes the file's name, and
/// a failed publish removes the temporary file this call made, never another.
fn replace(folder: &Path, file: &str, bytes: &[u8]) -> std::io::Result<()> {
    atomic::replace_file(&folder.join(file), bytes).map_err(std::io::Error::other)
}

#[cfg(test)]
pub(crate) fn replace_for_test(folder: &Path, file: &str, bytes: &[u8]) -> std::io::Result<()> {
    replace(folder, file, bytes)
}

/// A whole memory file, written atomically (a rule replaced, the goal).
pub fn write_file(base: &Path, file: &str, content: &str) -> MissionsResult<()> {
    write_file_in(&base.join(ROOT), file, content)
}

/// `write_file` on the memory folder itself.
pub fn write_file_in(folder: &Path, file: &str, content: &str) -> MissionsResult<()> {
    path_of(file)?;
    let _one = WRITES.lock().unwrap_or_else(|p| p.into_inner());
    std::fs::create_dir_all(folder).map_err(failed)?;
    replace(folder, file, content.as_bytes()).map_err(failed)
}

/// n10 F3 (d), RV5 N2: where a memory file the owner deletes on the Memory
/// screen goes, beside (never inside) `docs/project-memory/` of a memory
/// kept in the app's data: nothing the owner wrote is removed for good.
pub const DELETED_DIR: &str = "deleted";

/// n10 F3 (d), RV5 N1/N2: the owner's save (`Some(content)`) or delete
/// (`None`) on the Memory screen, for a memory kept outside the repository
/// (inside it the workspace's own file mutation does this). Under the one
/// lock, so a line appended meanwhile is never overwritten: only over the
/// version the owner read (`absent` for a new file), else
/// `projects_memory_version_stale`. A delete moves the file to
/// `<base>/deleted/<name>-<ms>.md` and returns that path.
pub fn change_if(base: &Path, file: &str, content: Option<&str>, expected: &str, now_ms: i64) -> MissionsResult<Option<PathBuf>> {
    path_of(file)?;
    let folder = base.join(ROOT);
    let _one = WRITES.lock().unwrap_or_else(|p| p.into_inner());
    let found = current(&folder, file)?.map(|text| version_of(text.as_bytes())).unwrap_or_else(|| "absent".into());
    if found != expected {
        return Err(MissionsError::conflict("projects_memory_version_stale", "This memory file changed since it was opened. Open it again."));
    }
    match content {
        Some(content) => {
            std::fs::create_dir_all(&folder).map_err(failed)?;
            replace(&folder, file, content.as_bytes()).map_err(failed)?;
            Ok(None)
        }
        None => {
            let kept = base.join(DELETED_DIR);
            std::fs::create_dir_all(&kept).map_err(failed)?;
            let stem = file.strip_suffix(".md").unwrap_or(file);
            let mut to = kept.join(format!("{stem}-{now_ms}.md"));
            let mut n = 1;
            while to.exists() {
                to = kept.join(format!("{stem}-{now_ms}-{n}.md"));
                n += 1;
            }
            atomic::move_entry(&folder.join(file), &to).map_err(failed)?;
            Ok(Some(to))
        }
    }
}

/// F3.3: takes one entry (its `- ` line and its indented lines, exactly as
/// they are in the file) out of `base`'s memory `file`. The read and the
/// write are under the one lock, so a line appended meanwhile is kept.
pub fn remove_entry(base: &Path, file: &str, entry: &str) -> MissionsResult<()> {
    remove_entry_in(&base.join(ROOT), file, entry)
}

/// `remove_entry` on the memory folder itself.
pub fn remove_entry_in(folder: &Path, file: &str, entry: &str) -> MissionsResult<()> {
    path_of(file)?;
    let _one = WRITES.lock().unwrap_or_else(|p| p.into_inner());
    let content = current(folder, file)?.unwrap_or_default();
    let next = without(&content, entry).ok_or_else(|| MissionsError::conflict("missions_memory_changed", format!("That entry is no longer in {file}; nothing was removed.")))?;
    replace(folder, file, next.as_bytes()).map_err(failed)
}

/// `content` without its first entry that is exactly `entry` (whole: the
/// next line is no continuation of it); `None` when there is none.
pub fn without(content: &str, entry: &str) -> Option<String> {
    let lines: Vec<&str> = content.lines().collect();
    let want: Vec<&str> = entry.lines().collect();
    let continues = |l: &str| l.starts_with(char::is_whitespace) && !l.trim().is_empty();
    let at = (0..lines.len()).find(|&i| {
        want.first().is_some_and(|w| w.starts_with("- "))
            && lines[i..].starts_with(&want)
            && lines.get(i + want.len()).is_none_or(|l| !continues(l))
    })?;
    let mut out: String = lines[..at].iter().chain(&lines[at + want.len()..]).map(|l| format!("{l}\n")).collect();
    if !content.ends_with('\n') && !out.is_empty() && at + want.len() < lines.len() {
        out.pop();
    }
    Some(out)
}

/// What an append did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Appended {
    /// The relative path the line went to.
    pub path: String,
    /// K11.11: the name the full file was closed as, when it was.
    pub rotated: Option<String>,
    /// From `FILES_NOTE_AT` files: the plain note for the answer.
    pub files_note: Option<String>,
}

/// K11.1, K11.10: adds `line` to `base`'s memory `file`.
pub fn append_line(base: &Path, file: &str, line: &str) -> MissionsResult<Appended> {
    append_line_in(&base.join(ROOT), file, line, now_ms())
}

/// `append_line` at the time `now_ms` (the month a closed file is named by).
pub fn append_line_at(base: &Path, file: &str, line: &str, now_ms: i64) -> MissionsResult<Appended> {
    append_line_in(&base.join(ROOT), file, line, now_ms)
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// The one append (K11.1) on the memory folder itself: under one lock, the
/// file read first (an unreadable file is never replaced), a sourced lesson
/// written once, a file that would pass `ROTATE_BYTES` closed as
/// `<name>-YYYYMM.md` with a line in the index (K11.11), and from
/// `FILES_NOTE_AT` files one index line saying so.
pub fn append_line_in(folder: &Path, file: &str, line: &str, now_ms: i64) -> MissionsResult<Appended> {
    let path = path_of(file)?;
    let _one = WRITES.lock().unwrap_or_else(|p| p.into_inner());
    std::fs::create_dir_all(folder).map_err(failed)?;
    let existing = current(folder, file)?;
    let new_file = existing.is_none();
    let existing = existing.unwrap_or_default();
    let mut appended = Appended { path, rotated: None, files_note: None };
    if matches!(file, "lessons.md" | "checks.md") && contains_lesson(&existing, line) {
        return Ok(appended);
    }
    let day = crate::engine::date(now_ms);
    let mut next = existing;
    // K11.8: the owner's rules and goal are never closed away from the prompt.
    let rotates = !matches!(file, "rules.md" | "goal.md");
    if rotates && !next.is_empty() && next.len() as u64 + line.len() as u64 + 2 > ROTATE_BYTES {
        let stem = file.strip_suffix(".md").unwrap_or(file);
        let month: String = day.chars().filter(char::is_ascii_digit).take(6).collect();
        let mut closed = format!("{stem}-{month}.md");
        let mut n = 2;
        while folder.join(&closed).exists() {
            closed = format!("{stem}-{month}-{n}.md");
            n += 1;
        }
        atomic::move_entry(&folder.join(file), &folder.join(&closed)).map_err(failed)?;
        let said = format!("- {day} [app_fact]: {file} reached 200 KiB and was closed as {closed}; new lines go to {file}.");
        let kept = if file == INDEX { crate::text::owner_rows(&next, ROTATE_BYTES as usize / 2) } else { String::new() };
        next = String::new();
        if file == INDEX {
            next.push_str("# Project memory\n\n");
            // The owner's rows are rules for every agent, read from this file only.
            next.push_str(&kept);
            next.push_str(&said);
            next.push('\n');
        } else {
            index_line(folder, &said)?;
        }
        appended.rotated = Some(closed);
    } else if next.len() as u64 + line.len() as u64 + 2 > FILE_BYTES {
        return Err(MissionsError::conflict("missions_memory_full", if rotates {
            format!("The memory file {file} is full (256 KiB). Keep the note in a new topic file instead.")
        } else {
            format!("The memory file {file} is full (256 KiB). Replace rules that no longer hold (replaces) first.")
        }));
    }
    if next.is_empty() && file == INDEX {
        next.push_str("# Project memory\n\n");
    } else if !next.is_empty() && !next.ends_with('\n') {
        next.push('\n');
    }
    next.push_str(line);
    next.push('\n');
    replace(folder, file, next.as_bytes()).map_err(failed)?;
    // K11.2: the index has one line per file, written when the file starts.
    if new_file && file != INDEX {
        let index = current(folder, INDEX)?.unwrap_or_default();
        if !index.contains(&format!(" {file} ")) {
            index_line(folder, &format!("- {day} [app_fact]: {file} started ({}).", about(file)))?;
        }
    }
    let count = std::fs::read_dir(folder)
        .map(|d| d.flatten().filter(|e| e.file_name().to_str().is_some_and(|n| path_of(n).is_ok())).count())
        .unwrap_or(0);
    if count >= FILES_NOTE_AT {
        appended.files_note = Some(format!(
            "This memory folder holds {count} files (the app says so from {FILES_NOTE_AT}; it lists at most {ENTRIES}). Nothing is deleted on its own: merge or close topic files when you can."
        ));
        let index = current(folder, INDEX)?.unwrap_or_default();
        if !index.contains(FILES_NOTE_MARK) {
            index_line(folder, &format!("- {day} [app_fact]: {FILES_NOTE_AT} or more {FILES_NOTE_MARK}; nothing is deleted on its own."))?;
        }
    }
    Ok(appended)
}

/// What a memory file holds, for its index line.
fn about(file: &str) -> &'static str {
    match file {
        "rules.md" => "the owner's rules that still hold",
        "rules-archive.md" => "rules and goals that were replaced",
        "goal.md" => "the current goal",
        "agents-log.md" => "one line per finished agent turn, written by the app",
        "agents-notes.md" => "what agents asked to keep, as their claims",
        "lessons.md" => "lessons the coordinator kept, with their source",
        "checks.md" => "failed checks, as the app recorded them (records, not lessons)",
        _ => "the coordinator's notes on one subject",
    }
}

/// A line at the end of the index, written whole (the lock is held).
fn index_line(folder: &Path, line: &str) -> MissionsResult<()> {
    let mut index = current(folder, INDEX)?.unwrap_or_else(|| "# Project memory\n\n".to_owned());
    if !index.ends_with('\n') {
        index.push('\n');
    }
    index.push_str(line);
    index.push('\n');
    replace(folder, INDEX, index.as_bytes()).map_err(failed)
}

/// F3.6, K11.3: the entries of a memory file with their kind, source and
/// date. An old line without a kind reads as `coordinator_note` from
/// `legacy`; `- date [kind, source]: text` and the JSON lines of
/// `lessons.md` say their own. The file itself is never rewritten.
pub fn entries(content: &str) -> Vec<Value> {
    crate::text::entries_of(content, false)
        .into_iter()
        .map(|entry| {
            let body = entry.strip_prefix("- ").unwrap_or(&entry);
            if let Ok(Value::Object(v)) = serde_json::from_str::<Value>(body) {
                let kind = v.get("kind").and_then(Value::as_str).unwrap_or("coordinator_note");
                let quote = v.get("coordinatorQuote").or_else(|| v.get("quote")).or_else(|| v.get("checkNote")).and_then(Value::as_str).unwrap_or("");
                return json!({"kind": kind, "source": v.get("source").cloned().unwrap_or(json!("legacy")), "date": v.get("date").cloned().unwrap_or(Value::Null), "text": quote});
            }
            let dated = body.get(..10).filter(|d| d.len() == 10 && d.as_bytes()[4] == b'-' && d.as_bytes()[7] == b'-' && d.bytes().filter(u8::is_ascii_digit).count() == 8);
            let (date, rest) = match dated {
                Some(d) => (json!(d), &body[10..]),
                None => (Value::Null, body),
            };
            let (kind, source, said) = match rest.strip_prefix(" [").and_then(|r| r.split_once("]: ")) {
                Some((tag, said)) => {
                    let (kind, source) = tag.split_once(", ").unwrap_or((tag, ""));
                    (kind.trim().to_owned(), source.trim().to_owned(), said)
                }
                None => ("coordinator_note".to_owned(), "legacy".to_owned(), rest.strip_prefix(": ").unwrap_or(rest)),
            };
            let said = said.lines().map(str::trim).collect::<Vec<_>>().join("\n");
            json!({"kind": kind, "source": source, "date": date, "text": said})
        })
        .collect()
}

fn refuse(code: &'static str, message: &str) -> MissionsError {
    MissionsError::conflict(code, message)
}

/// `{ fileBytes, entries }`.
pub fn limits() -> Value {
    json!({"fileBytes": FILE_BYTES, "entries": ENTRIES})
}

/// The content version: the SHA-256 of the bytes, lowercase hex.
pub fn version_of(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

/// `^[\p{L}\p{N}][\p{L}\p{N}._-]{0,119}\.md$`, and `MEMORY.md` spelled
/// exactly so. Returns the workspace-relative path.
pub fn path_of(name: &str) -> MissionsResult<String> {
    let stem = name.strip_suffix(".md").unwrap_or("");
    let mut chars = stem.chars();
    let valid = name.ends_with(".md")
        && chars.next().is_some_and(char::is_alphanumeric)
        && chars.all(|c| c.is_alphanumeric() || matches!(c, '.' | '_' | '-'))
        && stem.chars().count() <= 120
        && !(name.eq_ignore_ascii_case(INDEX) && name != INDEX);
    if !valid {
        return Err(refuse("projects_memory_name_invalid", "Memory file names are letters, digits, dots, dashes or underscores ending in .md."));
    }
    Ok(format!("{ROOT}/{name}"))
}

/// An expected version: 64 lowercase hex, or `absent` for a new file when
/// `allow_absent`.
pub fn expected_version(value: &str, allow_absent: bool) -> MissionsResult<String> {
    let hex = value.len() == 64 && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    if hex || (allow_absent && value == "absent") {
        Ok(value.to_owned())
    } else {
        Err(refuse("projects_memory_version_required", "Send the version of the memory file you read (or \"absent\" for a new one)."))
    }
}

fn modified_iso(meta: &std::fs::Metadata) -> String {
    let ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    crate::views::iso(ms)
}

/// The listing's sort: `localeCompare` for the names the regex admits
/// (case folded first, then the exact spelling).
fn compare(left: &str, right: &str) -> std::cmp::Ordering {
    left.to_lowercase().cmp(&right.to_lowercase()).then_with(|| left.cmp(right))
}

/// The valid Markdown files of the memory folder (`{name, path, sizeBytes,
/// updatedAt}`, at most 200, sorted) and whether the folder holds more than
/// the limit. Anything else there (a subfolder, a link, `.DS_Store`, a file
/// over the size limit) is skipped, never fatal. No folder is no files.
pub fn files(workspace_root: &Path) -> MissionsResult<(Vec<Value>, bool)> {
    let dir = workspace_root.join(ROOT);
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((vec![], false)),
        Err(e) => return Err(MissionsError::new(500, "projects_read_failed", e.to_string())),
    };
    let (mut children, mut found) = (0usize, vec![]);
    for entry in entries.flatten() {
        children += 1;
        let Ok(name) = entry.file_name().into_string() else { continue };
        let Ok(path) = path_of(&name) else { continue };
        let Ok(meta) = std::fs::symlink_metadata(entry.path()) else { continue };
        if !meta.is_file() || meta.len() > FILE_BYTES {
            continue;
        }
        found.push((name, path, meta.len(), modified_iso(&meta)));
    }
    found.sort_by(|a, b| compare(&a.0, &b.0));
    // Node's tree read stops after 201 children of the folder.
    let truncated = children > ENTRIES + 1 || found.len() > ENTRIES;
    let files = found
        .into_iter()
        .take(ENTRIES)
        .map(|(name, path, size, updated)| json!({"name": name, "path": path, "sizeBytes": size, "updatedAt": updated}))
        .collect();
    Ok((files, truncated))
}

/// One memory file with its `content` and `version`, `None` when absent.
pub fn read(workspace_root: &Path, name: &str) -> MissionsResult<Option<Value>> {
    let path = path_of(name)?;
    let full = workspace_root.join(&path);
    let meta = match std::fs::symlink_metadata(&full) {
        Ok(meta) if meta.is_file() => meta,
        Ok(_) => return Err(refuse("projects_memory_text_required", "This memory entry is not a text file.")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(MissionsError::new(500, "projects_read_failed", e.to_string())),
    };
    if meta.len() > FILE_BYTES {
        return Err(refuse("projects_memory_file_too_large", "This memory file is over 256 KiB."));
    }
    let bytes = std::fs::read(&full).map_err(|e| MissionsError::new(500, "projects_read_failed", e.to_string()))?;
    let content = String::from_utf8(bytes).ok().filter(|c| !c.contains('\0'));
    let content = content.ok_or_else(|| refuse("projects_memory_text_required", "This memory file is not text."))?;
    Ok(Some(json!({"name": name, "path": path, "entries": entries(&content), "sizeBytes": meta.len(),
        "updatedAt": modified_iso(&meta), "version": version_of(content.as_bytes()), "content": content})))
}

/// The Memory view: the instructions (`{text, revision}` from the
/// coordinator chat's activity context), the index and the topics.
pub fn view(workspace_root: &Path, instructions_text: &str, instructions_revision: u64) -> MissionsResult<Value> {
    let (files, truncated) = files(workspace_root)?;
    if truncated {
        return Err(refuse("projects_memory_entries_limit", "The memory folder holds more than 200 notes."));
    }
    let (index, topics): (Vec<Value>, Vec<Value>) = files.into_iter().partition(|f| f["name"] == INDEX);
    Ok(json!({
        "instructions": {"text": instructions_text, "revision": instructions_revision, "maxChars": INSTRUCTIONS_MAX_CHARS},
        "index": index.into_iter().next(),
        "topics": topics,
        "limits": limits(),
    }))
}

/// Checks a save before the write: the name, the version, text content
/// within the size limit, and room for a new file. Returns the relative path
/// and the expected previous content hash (`absent` for a new file).
pub fn check_save(workspace_root: &Path, name: &str, content: &str, expected: &str) -> MissionsResult<(String, String)> {
    let path = path_of(name)?;
    let expected = expected_version(expected, true)?;
    if content.contains('\0') {
        return Err(refuse("projects_memory_text_required", "Memory notes are text."));
    }
    if content.len() as u64 > FILE_BYTES {
        return Err(refuse("projects_memory_file_too_large", "A memory file holds at most 256 KiB."));
    }
    let (files, truncated) = files(workspace_root)?;
    if !files.iter().any(|f| f["name"] == name) && (truncated || files.len() >= ENTRIES) {
        return Err(refuse("projects_memory_entries_limit", "The memory folder already holds 200 notes."));
    }
    Ok((path, expected))
}

/// Checks a delete: the name and the version of the content being removed.
pub fn check_delete(name: &str, expected: &str) -> MissionsResult<(String, String)> {
    Ok((path_of(name)?, expected_version(expected, false)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join(ROOT)).unwrap();
        dir
    }

    #[test]
    fn names_follow_the_node_rule() {
        for good in ["MEMORY.md", "decisions.md", "a.md", "Ünïcode-1_x.md", "v1.2.md", &format!("{}.md", "a".repeat(120))] {
            assert_eq!(path_of(good).unwrap(), format!("docs/project-memory/{good}"), "{good}");
        }
        for bad in ["memory.md", "Memory.md", ".hidden.md", "-x.md", "a.txt", ".md", "a b.md", "../x.md", "a/b.md", &format!("{}.md", "a".repeat(121))] {
            assert_eq!(path_of(bad).unwrap_err().code, "projects_memory_name_invalid", "{bad}");
        }
    }

    #[test]
    fn versions_are_sha256_or_absent_where_allowed() {
        let v = version_of(b"hello");
        assert_eq!(v, "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
        assert!(expected_version(&v, false).is_ok());
        assert!(expected_version("absent", true).is_ok());
        for bad in ["absent", "ABC", &v.to_uppercase(), ""] {
            assert_eq!(expected_version(bad, false).unwrap_err().code, "projects_memory_version_required");
        }
    }

    #[test]
    fn the_view_skips_strays_and_splits_index_from_topics() {
        let dir = folder();
        let base = dir.path().join(ROOT);
        std::fs::write(base.join("MEMORY.md"), "# Index\n").unwrap();
        std::fs::write(base.join("beta.md"), "b").unwrap();
        std::fs::write(base.join("Alpha.md"), "a").unwrap();
        std::fs::write(base.join(".DS_Store"), "x").unwrap();
        std::fs::write(base.join("big.md"), vec![b'a'; FILE_BYTES as usize + 1]).unwrap();
        std::fs::create_dir(base.join("sub.md")).unwrap();
        let view = view(dir.path(), "Be brief.", 4).unwrap();
        assert_eq!(view["instructions"], json!({"text": "Be brief.", "revision": 4, "maxChars": 12000}));
        assert_eq!(view["index"]["path"], "docs/project-memory/MEMORY.md");
        assert_eq!(view["index"]["sizeBytes"], 8);
        let names: Vec<&str> = view["topics"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["Alpha.md", "beta.md"]);
        assert!(view["topics"][0]["updatedAt"].as_str().unwrap().ends_with('Z'));
        assert_eq!(view["limits"], json!({"fileBytes": 262144, "entries": 200}));
        assert_eq!(super::view(&dir.path().join("none"), "", 0).unwrap()["topics"], json!([]));
    }

    #[test]
    fn a_file_reads_with_its_version_and_refuses_binary_or_oversized() {
        let dir = folder();
        let base = dir.path().join(ROOT);
        std::fs::write(base.join("notes.md"), "hello").unwrap();
        let file = read(dir.path(), "notes.md").unwrap().unwrap();
        assert_eq!((file["content"].as_str(), file["version"].as_str()), (Some("hello"), Some(version_of(b"hello").as_str())));
        assert!(read(dir.path(), "absent.md").unwrap().is_none());
        std::fs::write(base.join("bin.md"), [0u8, 159, 146, 150]).unwrap();
        assert_eq!(read(dir.path(), "bin.md").unwrap_err().code, "projects_memory_text_required");
        std::fs::write(base.join("big.md"), vec![b'a'; FILE_BYTES as usize + 1]).unwrap();
        assert_eq!(read(dir.path(), "big.md").unwrap_err().code, "projects_memory_file_too_large");
    }

    #[test]
    fn saves_are_checked_before_the_write() {
        let dir = folder();
        let base = dir.path().join(ROOT);
        assert_eq!(check_save(dir.path(), "new.md", "x", "absent").unwrap(), ("docs/project-memory/new.md".into(), "absent".into()));
        assert_eq!(check_save(dir.path(), "new.md", "x", "nope").unwrap_err().code, "projects_memory_version_required");
        assert_eq!(check_save(dir.path(), "new.md", "a\0b", "absent").unwrap_err().code, "projects_memory_text_required");
        let big = "a".repeat(FILE_BYTES as usize + 1);
        assert_eq!(check_save(dir.path(), "new.md", &big, "absent").unwrap_err().code, "projects_memory_file_too_large");
        for i in 0..ENTRIES {
            std::fs::write(base.join(format!("n{i}.md")), "x").unwrap();
        }
        assert_eq!(check_save(dir.path(), "new.md", "x", "absent").unwrap_err().code, "projects_memory_entries_limit");
        let v = version_of(b"x");
        assert!(check_save(dir.path(), "n1.md", "y", &v).is_ok(), "an existing file can still change");
        assert_eq!(check_delete("n1.md", "absent").unwrap_err().code, "projects_memory_version_required");
        assert_eq!(check_delete("n1.md", &v).unwrap().0, "docs/project-memory/n1.md");
    }
}
