//! Step 0 of a merge: what the branch changes, and what is held back (secrets, hooks, programs, big files).
//! Moved out of `merge.rs` unchanged (28 Nov 2026); a private item is `pub(super)`, the same callers as before.

use super::*;

// ------------------------------------------------------------- step 0

/// One changed path: how it changed (`A`, `M`, `D`), and where it was seen.
#[derive(Debug, Clone)]
pub(super) struct Change {
    pub(super) path: String,
    pub(super) added: bool,
    pub(super) deleted: bool,
    /// Seen in a commit of the branch, not only in the final state.
    pub(super) history: bool,
    /// The blob, for a path seen in a commit.
    pub(super) blob: Option<String>,
    /// Left uncommitted in W.
    pub(super) leftover: bool,
}

pub(super) fn name_status(raw: &[u8]) -> Vec<(char, String)> {
    let mut out = Vec::new();
    let mut fields = raw.split(|b| *b == 0).filter(|f| !f.is_empty());
    while let Some(status) = fields.next() {
        let Some(path) = fields.next() else { break };
        out.push((status[0] as char, String::from_utf8_lossy(path).into_owned()));
    }
    out
}

/// `(path, blob, status)` for each file a `git log --raw -z` lists.
pub(super) fn raw_entries(raw: &[u8]) -> Vec<(String, String, char)> {
    let mut entries = Vec::new();
    let mut fields = raw.split(|b| *b == 0).filter(|f| !f.is_empty());
    while let Some(field) = fields.next() {
        let meta = String::from_utf8_lossy(field);
        let Some(meta) = meta.trim_start_matches(['\n', '\r']).strip_prefix(':') else { continue };
        let Some(path) = fields.next() else { break };
        let parts: Vec<&str> = meta.split_whitespace().collect();
        // A submodule (160000) is a commit, not a file.
        if parts.len() >= 5 && parts[1] != "160000" && parts[0] != "160000" {
            entries.push((String::from_utf8_lossy(path).into_owned(), parts[3].to_owned(), parts[4].chars().next().unwrap_or('M')));
        }
    }
    entries
}

/// Everything the agent changed, read without running anything: its commits
/// since `mb`, the final state and, with `worktree`, what it left
/// uncommitted. `git status` reads file contents through the configured
/// filters, so it runs only once the settings are the kept ones (RV2 C1).
pub(super) fn changes(w: &Path, mb: &str, worktree: bool) -> Result<Vec<Change>, String> {
    let mut list: Vec<Change> = Vec::new();
    let add = |list: &mut Vec<Change>, change: Change| {
        if let Some(seen) = list.iter_mut().find(|c| c.path == change.path) {
            seen.history |= change.history;
            seen.leftover |= change.leftover;
            seen.added = change.added || (seen.added && !change.deleted);
            seen.deleted = change.deleted;
            if change.blob.is_some() { seen.blob = change.blob; }
        } else {
            list.push(change);
        }
    };
    let history = git_run(w, &["log", "-z", "--raw", "--no-abbrev", "--no-renames", "--format=", &format!("{mb}..HEAD")], None, Run::Read).map_err(|(_, m)| m)?;
    // Oldest first, so the final state wins.
    let mut entries = raw_entries(&history);
    entries.reverse();
    for (path, blob, status) in entries {
        add(&mut list, Change { path, added: status == 'A', deleted: status == 'D', history: true, blob: (status != 'D').then_some(blob), leftover: false });
    }
    let finals = git_run(w, &["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-status", "-z", mb, "HEAD"], None, Run::Read).map_err(|(_, m)| m)?;
    for (status, path) in name_status(&finals) {
        add(&mut list, Change { path, added: status == 'A', deleted: status == 'D', history: false, blob: None, leftover: false });
    }
    if !worktree {
        return Ok(list);
    }
    let status = git_run(w, &["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"], None, Run::Read).map_err(|(_, m)| m)?;
    for entry in status.split(|b| *b == 0).filter(|e| e.len() > 3) {
        let entry = String::from_utf8_lossy(entry);
        let (code, path) = entry.split_at(3);
        let tracked_before = list.iter().any(|c| c.path == path.trim_end() && !c.added);
        add(&mut list, Change {
            path: path.to_owned(),
            added: code.starts_with("??") || code.contains('A') && !tracked_before,
            deleted: code.contains('D'),
            history: false,
            blob: None,
            leftover: true,
        });
    }
    // A path the agent added then removed again changed nothing in the end,
    // but stays listed when a commit held it (`history`).
    Ok(list)
}

/// The content of a blob; `None` when it cannot be read.
fn blob_text(dir: &Path, blob: &str) -> Option<String> {
    git_run(dir, &["cat-file", "-p", blob], None, Run::Read).ok().map(|b| String::from_utf8_lossy(&b).into_owned())
}

/// The content of `path` at `rev`, empty when it is not there; `None` when it
/// is there and cannot be read.
fn blob_at(dir: &Path, rev: &str, path: &str) -> Option<String> {
    match git(dir, &["ls-tree", "-z", "--full-tree", rev, "--", path], Run::Literal) {
        Ok(entry) if entry.is_empty() => Some(String::new()),
        Ok(_) => blob_text(dir, &format!("{rev}:{path}")),
        Err(_) => None,
    }
}

/// Whether the lines that differ between `old` and `new` name one of `keys`.
pub(super) fn keys_changed(old: &str, new: &str, keys: &[String]) -> bool {
    let (a, b): (BTreeSet<&str>, BTreeSet<&str>) = (old.lines().collect(), new.lines().collect());
    a.symmetric_difference(&b).any(|line| keys.iter().any(|k| line.contains(k.as_str())))
}

/// `(path, why)` of the hook files the agent changed in the repository
/// (K5.2 step 0).
pub(super) fn hook_changes(w: &Path, mb: &str, list: &[Change], base: Option<&Value>) -> Vec<(String, &'static str)> {
    let rules = &rules().hooks;
    let now_path = git(w, &["config", "core.hooksPath"], Run::Plain).ok().filter(|h| !h.is_empty());
    let base_path = base.and_then(|b| b["hooksPath"].as_str()).map(str::to_owned);
    let mut found: Vec<(String, &'static str)> = Vec::new();
    for change in list {
        let lower = change.path.replace('\\', "/").to_ascii_lowercase();
        let name = file_name(&lower);
        let keyed = |file: &KeyFile| name == file.name && {
            let new = if change.deleted { String::new() } else { std::fs::read_to_string(w.join(&change.path)).unwrap_or_default() };
            // What cannot be read counts as changed.
            let old = blob_at(w, mb, &change.path);
            let differs = |new: Option<String>| old.as_ref().zip(new).is_none_or(|(old, new)| keys_changed(old, &new, &file.keys));
            differs(Some(new)) || change.blob.as_deref().is_some_and(|b| differs(blob_text(w, b)))
        };
        if hook_config(&change.path, now_path.as_deref()) || hook_config(&change.path, base_path.as_deref()) || keyed(&rules.package_json) || keyed(&rules.attributes) {
            found.push((change.path.clone(), "hooks"));
        }
    }
    found
}

/// The prefix of a row that names a git setting, not a file.
pub(super) const CONFIG_ROW: &str = "git config ";
/// The prefix of a row that names a hooks folder too large to check (R4).
pub(super) const OVERFLOW_ROW: &str = "too many files to check: ";

/// A setting row as the owner reads it: the key and its value now.
pub(super) fn config_row(key: &str, values: &[String]) -> String {
    if values.is_empty() {
        return format!("{CONFIG_ROW}{key}");
    }
    format!("{CONFIG_ROW}{key} = {}", shown(&values.join(", ")))
}

/// A row as it is, every character shown: control and direction characters
/// are written out, so nothing in a value can hide the rest of it (RV2 round 4, P2).
pub(super) fn shown(value: &str) -> String {
    let hidden = |c: char| c.is_control() || matches!(c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{2069}' | '\u{feff}');
    value.chars().map(|c| if hidden(c) { c.escape_unicode().to_string() } else { c.to_string() }).collect()
}

/// Whether a row of what starts programs is shown whole: a folder too large
/// to check or something unreadable never is, so it is never accepted.
pub(super) fn shown_whole(row: &str) -> bool {
    !row.starts_with(OVERFLOW_ROW) && !row.starts_with(UNREADABLE_ROW)
}

/// Whether a row of what starts programs is outside the agent's checkout:
/// a setting, the repository's attributes, a hook file of the project
/// folder or of the repository (shown by its full path). Since the reference
/// is the project's (round 3, H1), such a change may be the owner's own, so
/// "Merge without them" never puts it back (RV2 round 6, V1).
pub(crate) fn shared_row(row: &str) -> bool {
    row.starts_with(CONFIG_ROW) || row == ".git/info/attributes" || !shown_whole(row) || full_path_row(row)
}

/// Whether a row names a file by its full path, on any system: "/x",
/// "\\x", "//server/x" or a drive ("C:/x", "C:\\x", "C:x"). A hook outside
/// the checkout is shown with "/" on Windows too (5a0f41e9b), so this never
/// asks the system it runs on; anything that is not plainly a path inside
/// the checkout counts as outside it (RV2 round 7, note 2).
pub(super) fn full_path_row(row: &str) -> bool {
    let b = row.as_bytes();
    Path::new(row).is_absolute() || b.first().is_some_and(|c| *c == b'/' || *c == b'\\') || (b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':')
}

/// The key of a setting row.
pub(super) fn config_row_key(row: &str) -> Option<&str> {
    row.strip_prefix(CONFIG_ROW).map(|rest| rest.split(" = ").next().unwrap_or(rest))
}

/// The `why` of a row about what starts programs (settings, hook folders,
/// the repository's attributes), as opposed to a file in the agent's work.
pub(super) const PROGRAMS: &str = "programs";
/// The prefix of a row about something that could not be read (H6).
pub(super) const UNREADABLE_ROW: &str = "could not be read: ";

pub(super) fn values_of(map: &Value, key: &str) -> BTreeMap<String, Vec<String>> {
    map[key].as_object().into_iter().flatten()
        .map(|(k, v)| (k.clone(), v.as_array().into_iter().flatten().filter_map(|s| s.as_str().map(str::to_owned)).collect())).collect()
}

/// What starts programs and changed since the project's reference and W's
/// own base (K5.2 step 0, RV2 C1/C2/R1, round 3 H1-H7), as seen from W (when
/// given) and from F, and why it is held: `hooks`; `outside` (only settings
/// from outside the repository, such as a tool the owner installed: H7); or
/// `nobase` (nothing kept: all that starts programs now is listed, and it is
/// held even when nothing does, H3/H4). Any error reading or comparing is a
/// held row too (H6). Only `git config`, `git rev-parse` and file reads.
pub(super) fn program_rows(w: Option<&Path>, main: &Path, base: Option<&Value>) -> (&'static str, Vec<(String, &'static str)>) {
    match programs_snapshot(main, w).and_then(|now| compare_programs(w.unwrap_or(main), now, base)) {
        Ok(found) => found,
        Err(message) => ("hooks", vec![(format!("{UNREADABLE_ROW}{}", shown(&message)), PROGRAMS)]),
    }
}

pub(super) fn compare_programs(w: &Path, (shared, own): (Value, Value), base: Option<&Value>) -> Result<(&'static str, Vec<(String, &'static str)>), String> {
    let empty = json!({});
    let kept = base.filter(|b| b["reference"].is_object());
    let (reference, kept_own) = match kept {
        Some(base) => (&base["reference"], base),
        None => (&empty, &empty),
    };
    let mut found: Vec<(String, &'static str)> = Vec::new();
    let push = |row: String, found: &mut Vec<(String, &'static str)>| if !found.iter().any(|(p, _)| *p == row) { found.push((row, PROGRAMS)) };
    let mut changed_keys: BTreeSet<String> = BTreeSet::new();
    // The owner's own git settings and the machine's, by key.
    let theirs = || -> Result<BTreeMap<String, Vec<String>>, String> {
        let mut theirs: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for scope in ["--system", "--global"] {
            for (key, value) in config_list(w, &[scope])? {
                if exec_key(&key) { theirs.entry(key).or_default().push(value) }
            }
        }
        Ok(theirs)
    };
    for view in ["execW", "execF"].into_iter().filter(|view| shared.get(*view).is_some()) {
        let (now, then) = (values_of(&shared, view), values_of(reference, view));
        for key in now.keys().chain(then.keys()).collect::<BTreeSet<_>>() {
            if now.get(key) != then.get(key) {
                changed_keys.insert(key.clone());
                let shown = if key == "core.hookspath" { "core.hooksPath" } else { key.as_str() };
                push(config_row(shown, now.get(key).map(Vec::as_slice).unwrap_or_default()), &mut found);
            }
        }
    }
    let (includes, kept_includes) = (&shared["includes"], &reference["includes"]);
    let listed = |list: &Value, entry: &str| list.as_array().is_some_and(|l| l.iter().any(|e| e == entry));
    for entry in includes.as_array().into_iter().flatten().chain(kept_includes.as_array().into_iter().flatten()).filter_map(Value::as_str) {
        if listed(includes, entry) != listed(kept_includes, entry) {
            push(format!("{CONFIG_ROW}{entry}"), &mut found);
        }
    }
    if shared["attributes"] != reference["attributes"] && (kept.is_some() || shared["attributes"] != "") {
        push(".git/info/attributes".into(), &mut found);
    }
    let w_real = w.canonicalize().unwrap_or_else(|_| w.to_path_buf());
    let kept_dirs: Vec<(&String, &Value)> = reference["hookDirs"].as_object().into_iter().flatten()
        .chain(kept_own["hookDirs"].as_object().into_iter().flatten()).collect();
    // A file with the same name and content as one the owner had (husky 9
    // writes the same stubs in W as in F, RV2 R3) starts nothing new.
    let owners: BTreeSet<(&str, &str)> = kept_dirs.iter().filter_map(|(_, f)| f.as_object()).flatten()
        .filter_map(|(rel, hash)| Some((rel.as_str(), hash.as_str()?))).collect();
    let mut files_changed = false;
    for (dir, files) in shared["hookDirs"].as_object().into_iter().flatten().chain(own["hookDirs"].as_object().into_iter().flatten()) {
        let then = kept_dirs.iter().find(|(d, _)| *d == dir).map(|(_, f)| *f).unwrap_or(&Value::Null);
        let dir = PathBuf::from(dir);
        for (rel, hash) in files.as_object().into_iter().flatten() {
            if rel == HOOK_FILES_OVERFLOW {
                files_changed = true;
                push(format!("{OVERFLOW_ROW}{}", shown(&dir.display().to_string().replace('\\', "/"))), &mut found);
                continue;
            }
            // git never runs its own examples; they stay in what is compared (RV2 round 4).
            if kept.is_none() && rel.ends_with(".sample") {
                continue;
            }
            let hash = hash.as_str().unwrap_or_default();
            if then.get(rel).and_then(Value::as_str) == Some(hash) || owners.contains(&(rel.as_str(), hash)) {
                continue;
            }
            files_changed = true;
            let file = dir.join(rel);
            let real = file.canonicalize().unwrap_or_else(|_| file.clone());
            push(shown(&match real.strip_prefix(&w_real).or_else(|_| file.strip_prefix(w)) {
                Ok(inside) => inside.to_string_lossy().replace('\\', "/"),
                // With "/" on every system, as the owner reads paths elsewhere.
                Err(_) => file.display().to_string().replace('\\', "/"),
            }), &mut found);
        }
    }
    if kept.is_none() {
        // What matters first (RV2 round 4): hook files, then the project's
        // own settings, then the owner's and the machine's.
        let theirs = theirs()?;
        let rank = |(row, _): &(String, &'static str)| match config_row_key(row) {
            None => 0,
            Some(key) if theirs.contains_key(&key.to_ascii_lowercase()) => 2,
            Some(_) => 1,
        };
        found.sort_by_key(rank);
        return Ok(("nobase", found));
    }
    // Only settings, all from outside the repository (the owner's own git
    // settings or the machine's): said so, never blamed on the agent (H7).
    let outside = !found.is_empty() && !files_changed && found.len() == changed_keys.len() && {
        let theirs = theirs()?;
        let views: Vec<BTreeMap<String, Vec<String>>> = ["execW", "execF"].iter().filter(|v| shared.get(**v).is_some()).map(|v| values_of(&shared, v)).collect();
        changed_keys.iter().all(|key| theirs.get(key).is_some() && views.iter().all(|now| now.get(key) == theirs.get(key)))
    };
    Ok((if outside { "outside" } else { "hooks" }, found))
}

/// Every hook row of step 0: files in the repository, then what starts
/// programs (`programs`).
pub(super) fn hook_rows(w: &Path, mb: &str, list: &[Change], base: Option<&Value>, programs: &[(String, &'static str)]) -> Vec<(String, &'static str)> {
    let mut rows = hook_changes(w, mb, list, base);
    for row in programs {
        if !rows.iter().any(|(p, _)| *p == row.0) {
            rows.push(row.clone());
        }
    }
    rows
}

/// `(path, why)` of what the merge never takes without the owner (K5.3):
/// `name`, `size`, `build`, `content`. Added or modified only.
pub(super) fn held_files(w: &Path, list: &[Change]) -> Result<Vec<(String, &'static str)>, String> {
    let rules = rules();
    let mut held: Vec<(String, &'static str)> = Vec::new();
    let mut push = |path: &str, why: &'static str| if !held.iter().any(|(p, _)| p == path) { held.push((path.to_owned(), why)) };
    // The final state, from W's files.
    for change in list.iter().filter(|c| !c.deleted) {
        let file = w.join(&change.path);
        let size = std::fs::symlink_metadata(&file).ok().filter(|m| m.is_file()).map(|m| m.len());
        if secret_like(&change.path) {
            push(&change.path, "name");
        } else if size.is_some_and(|s| s > rules.size_bytes) {
            push(&change.path, "size");
        } else if change.added && build_output(&change.path) {
            push(&change.path, "build");
        } else if size.is_some_and(|s| s <= rules.secret_content.scan_bytes) && std::fs::read(&file).is_ok_and(|b| secret_content(&b)) {
            push(&change.path, "content");
        }
    }
    Ok(held)
}

/// What every commit of `mb..HEAD` added or modified, checked by name, size,
/// build output and content (a secret committed then deleted is still in the
/// history, hotfix B2). A git error is an error, never "nothing found".
pub(super) fn held_in_history(w: &Path, mb: &str) -> Result<Vec<(String, &'static str)>, String> {
    let rules = rules();
    let raw = git_run(w, &["log", "-z", "--raw", "--no-abbrev", "--no-renames", "--diff-filter=AM", "--format=", &format!("{mb}..HEAD")], None, Run::Read).map_err(|(_, m)| m)?;
    let entries = raw_entries(&raw);
    let mut held: Vec<(String, &'static str)> = Vec::new();
    let mut push = |path: &str, why: &'static str| if !held.iter().any(|(p, _)| p == path) { held.push((path.to_owned(), why)) };
    for (path, _, status) in &entries {
        if secret_like(path) {
            push(path, "name");
        } else if *status == 'A' && build_output(path) {
            push(path, "build");
        }
    }
    let mut blobs: Vec<&str> = entries.iter().map(|(_, blob, _)| blob.as_str()).collect();
    blobs.sort_unstable();
    blobs.dedup();
    if blobs.is_empty() {
        return Ok(held);
    }
    let list = blobs.join("\n") + "\n";
    let sizes = git_run(w, &["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"], Some(list.into_bytes()), Run::Read).map_err(|(_, m)| m)?;
    let (mut small, mut large) = (Vec::new(), Vec::new());
    for line in String::from_utf8_lossy(&sizes).lines() {
        let parts: Vec<&str> = line.split(' ').collect();
        match parts[..] {
            [id, "blob", size] => {
                let size: u64 = size.parse().unwrap_or(0);
                if size > rules.size_bytes { large.push(id.to_owned()) } else if size <= rules.secret_content.scan_bytes { small.push(id.to_owned()) }
            }
            [id, "missing"] => {
                let path = entries.iter().find(|(_, blob, _)| blob == id).map_or(id, |(path, ..)| path.as_str());
                return Err(format!("The content of {path} in the branch history is not on this computer, so it could not be checked."));
            }
            _ => {}
        }
    }
    let mut content = Vec::new();
    if !small.is_empty() {
        let out = git_run(w, &["cat-file", "--batch"], Some((small.join("\n") + "\n").into_bytes()), Run::Read).map_err(|(_, m)| m)?;
        let mut rest = &out[..];
        while let Some(end) = rest.iter().position(|b| *b == b'\n') {
            let header = String::from_utf8_lossy(&rest[..end]).into_owned();
            let parts: Vec<&str> = header.split(' ').collect();
            let size: usize = parts.get(2).and_then(|s| s.parse().ok()).unwrap_or(0);
            let body = &rest[end + 1..(end + 1 + size).min(rest.len())];
            if secret_content(body) {
                content.push(parts[0].to_owned());
            }
            rest = &rest[(end + 2 + size).min(rest.len())..];
        }
    }
    for (path, blob, _) in &entries {
        if large.iter().any(|b| b == blob) {
            push(path, "size");
        } else if content.iter().any(|b| b == blob) {
            push(path, "content");
        }
    }
    Ok(held)
}

/// Names exactly this list of files and what is in them now (K5.2 d). A
/// setting is named with its whole value and, for `core.hooksPath`, with the
/// files of the folder it names (RV2 C4): a choice made for one value never
/// stands for another.
pub(super) fn list_hash(w: &Path, list: &[(String, &'static str)]) -> String {
    let mut lines: Vec<String> = list.iter().map(|(path, why)| {
        let content = match config_row_key(path) {
            Some(key) => {
                let values = git(w, &["config", "--get-all", key], Run::Plain).unwrap_or_default();
                let mut text = format!("{values:?}");
                if key.eq_ignore_ascii_case("core.hooksPath") {
                    if let Ok(dir) = hooks_dir(w) {
                        text.push_str(&format!("\0{}\0{:?}", dir.display(), hook_files(&dir)));
                    }
                }
                format!("{:x}", Sha256::digest(text.as_bytes()))
            }
            None => std::fs::read(w.join(path)).map(|b| format!("{:x}", Sha256::digest(&b))).unwrap_or_else(|_| "-".into()),
        };
        format!("{path}\0{why}\0{content}")
    }).collect();
    lines.sort();
    format!("{:x}", Sha256::digest(lines.join("\n").as_bytes()))[..32].to_owned()
}

/// "Merge without them" on changed hooks (K5.2 step 0): the settings go back
/// to the kept ones FIRST, so no filter of the agent runs on the checkout
/// that follows (RV2 C5); then the agent's version of each file is saved and
/// the file goes back to X's version. A hook file outside W is moved aside
/// into the repository's own git folder, never deleted.
pub(super) fn put_hooks_back(w: &Path, x: &str, mb: &str, hooks: &[(String, &'static str)], base: Option<&Value>, hash: &str) -> Result<(), String> {
    // Only a list that names settings puts them back, to the project's
    // reference as git reads it in W (RV2 round 3, H1).
    if let Some(base) = base.filter(|b| b["reference"].is_object() && hooks.iter().any(|(p, _)| config_row_key(p).is_some())) {
        let set = |key: &str, values: &[String]| -> Result<(), String> {
            let _ = git(w, &["config", "--unset-all", key], Run::Plain);
            for value in values {
                git(w, &["config", "--add", key, value], Run::Plain).map_err(|(_, m)| m)?;
            }
            Ok(())
        };
        if base.get("hooksPath").is_some() {
            set("core.hooksPath", &base["hooksPath"].as_str().map(|h| vec![h.to_owned()]).unwrap_or_default())?;
        }
        if let Some(kept) = base["reference"].get("execW").and_then(Value::as_object) {
            let now = exec_snapshot(w)?;
            for key in now.keys().chain(kept.keys()).collect::<BTreeSet<_>>() {
                let want: Vec<String> = kept.get(key).and_then(Value::as_array).into_iter().flatten().filter_map(|s| s.as_str().map(str::to_owned)).collect();
                if key != "core.hookspath" && now.get(key).cloned().unwrap_or_default() != want {
                    set(key, &want)?;
                }
            }
        }
    }
    let git_dir = PathBuf::from(git(w, &["rev-parse", "--path-format=absolute", "--git-dir"], Run::Plain).map_err(|(_, m)| m)?);
    let saved = git_dir.join(format!("codevalanche-held-{hash}"));
    std::fs::create_dir_all(&saved).map_err(|e| e.to_string())?;
    // Rows that name no file to put back (a folder too large to check, what
    // could not be read, the repository's attributes) stay: the next try
    // holds them again.
    let (outside, files): (Vec<String>, Vec<String>) = hooks.iter().map(|(p, _)| p.clone())
        .filter(|p| config_row_key(p).is_none() && !p.starts_with(OVERFLOW_ROW) && !p.starts_with(UNREADABLE_ROW) && p != ".git/info/attributes")
        .partition(|p| full_path_row(p));
    if !outside.is_empty() {
        let common = common_dir(w).ok_or("The repository's git folder could not be read.")?;
        let aside = common.join("codevalanche-held").join(hash);
        std::fs::create_dir_all(&aside).map_err(|e| e.to_string())?;
        for (n, file) in outside.iter().enumerate() {
            let from = Path::new(file);
            let name = from.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            codevalanche_fs_journal::atomic::move_entry(from, &aside.join(format!("{n}-{name}"))).or_else(|_| {
                codevalanche_fs_journal::atomic::copy_to_staging(from, &aside.join(format!("{n}-{name}"))).and_then(|_| std::fs::remove_file(from))
            }).map_err(|e| e.to_string())?;
        }
    }
    if !files.is_empty() {
        let mut args = vec!["diff", "--binary", "--no-ext-diff", "--no-textconv", mb, "--"];
        args.extend(files.iter().map(String::as_str));
        let patch = git_run(w, &args, None, Run::Literal).map_err(|(_, m)| m)?;
        codevalanche_fs_journal::atomic::replace_file(&saved.join("agent.patch"), &patch).map_err(|e| e.to_string())?;
        for file in &files {
            let from = w.join(file);
            if from.is_file() {
                let to = saved.join("files").join(file);
                let _ = std::fs::create_dir_all(to.parent().unwrap_or(&saved));
                codevalanche_fs_journal::atomic::copy_to_staging(&from, &to).map_err(|e| e.to_string())?;
            }
        }
        let tracked = git_run(w, &["ls-tree", "-r", "-z", "--name-only", x], None, Run::Read).map_err(|(_, m)| m)?;
        let tracked: BTreeSet<String> = tracked.split(|b| *b == 0).filter(|e| !e.is_empty()).map(|e| String::from_utf8_lossy(e).into_owned()).collect();
        let (in_x, not_in_x): (Vec<String>, Vec<String>) = files.into_iter().partition(|f| tracked.contains(f));
        // `.gitattributes` first, alone: the files after it are written with X's attributes.
        let (attributes, rest): (Vec<String>, Vec<String>) = in_x.into_iter().partition(|f| file_name(&f.to_ascii_lowercase()) == ".gitattributes");
        for group in [attributes, rest] {
            if !group.is_empty() {
                with_paths(w, &["checkout", x], &group).map_err(|(_, m)| m)?;
            }
        }
        if !not_in_x.is_empty() {
            with_paths(w, &["rm", "-q", "--cached", "--ignore-unmatch"], &not_in_x).map_err(|(_, m)| m)?;
            for file in &not_in_x {
                let _ = std::fs::remove_file(w.join(file)); // saved above; W is the app's copy
            }
        }
    }
    Ok(())
}

#[cfg(test)]
#[path = "step0_tests.rs"]
mod step0_tests;
