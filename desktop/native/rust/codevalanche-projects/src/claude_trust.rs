//! F1 (security audit, 22 Oct 2026): whether Claude Code may read a
//! project's own Claude settings (`codevalancheDesktopClaudeProjectSettingsTrust.ts`).
//!
//! The person answers once per folder (the composer's inline question, the
//! project menu); the answer lives in the profile, never in the folder:
//!
//! ```text
//! <user data>/claude-project-settings-trust.json
//! { "schema": "codevalanche.claude-project-settings-trust@1",
//!   "folders": { "<canonical folder>": { "trustedAt": "<iso>" } | { "declinedAt": "<iso>" } } }
//! ```
//!
//! The key is the folder's real path (Windows spelling folded); the nearest
//! answer wins; a folder that holds the trust file is never trusted; a
//! missing or damaged file means nobody answered. A Claude run loads the
//! folder's settings only when the state is `trusted`.
use serde_json::{json, Map, Value};
use std::{
    path::{Path, PathBuf},
    sync::Mutex,
};

pub const FILE_NAME: &str = "claude-project-settings-trust.json";
pub const SCHEMA: &str = "codevalanche.claude-project-settings-trust@1";
const MAX_RECORDS: usize = 2048;
static TRUST_MUTATION: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TrustState {
    Trusted,
    Declined,
    Unknown,
}
impl TrustState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Trusted => "trusted",
            Self::Declined => "declined",
            Self::Unknown => "unknown",
        }
    }
}

fn js_trim(s: &str) -> &str {
    s.trim_matches(|c| matches!(c as u32, 0x0009..=0x000d | 0x0020 | 0x00a0 | 0x1680 | 0x2000..=0x200a | 0x2028 | 0x2029 | 0x202f | 0x205f | 0x3000 | 0xfeff))
}

/// The root of an absolute key (`/`, `c:\`, `\\server\share\`), by bytes.
fn root_len(path: &str, windows: bool) -> usize {
    if !windows {
        return usize::from(path.starts_with('/'));
    }
    let b = path.as_bytes();
    if path.starts_with("\\\\") {
        let mut parts = 0;
        for (i, c) in path.char_indices().skip(2) {
            if c == '\\' {
                parts += 1;
                if parts == 2 {
                    return i + 1;
                }
            }
        }
        return path.len();
    }
    if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
        return if b.get(2) == Some(&b'\\') { 3 } else { 2 };
    }
    usize::from(path.starts_with('\\'))
}

/// `codevalancheClaudeProjectSettingsTrustKey` for an absolute folder: the
/// lexically resolved path, no trailing separator (a root keeps its own),
/// backslashes and case folded on Windows.
pub fn trust_key(folder: &str, windows: bool) -> String {
    let resolved = resolve(folder, windows);
    if windows {
        resolved.to_lowercase()
    } else {
        resolved
    }
}

/// `path.resolve` of an absolute path, lexically (no case folding).
fn resolve(folder: &str, windows: bool) -> String {
    let sep = if windows { '\\' } else { '/' };
    let spelled = if windows { folder.replace('/', "\\") } else { folder.to_owned() };
    let root_end = root_len(&spelled, windows);
    let mut root = spelled[..root_end].to_owned();
    if windows && spelled.starts_with("\\\\") && !root.ends_with('\\') {
        root.push('\\');
    }
    let mut segments: Vec<&str> = vec![];
    for part in spelled[root_end..].split(sep) {
        match part {
            "" | "." => {}
            ".." => {
                segments.pop();
            }
            part => segments.push(part),
        }
    }
    if segments.is_empty() {
        root
    } else {
        format!("{root}{}", segments.join(&sep.to_string()))
    }
}

/// `path.dirname` on a key; a root is its own parent.
fn parent(key: &str, windows: bool) -> String {
    let root = root_len(key, windows).min(key.len());
    let sep = if windows { '\\' } else { '/' };
    match key[root..].rfind(sep) {
        Some(at) => key[..root + at].to_owned(),
        None => key[..root].to_owned(),
    }
}

/// `resolveCodevalancheClaudeProjectSettingsTrustPath`: beside the profile.
pub fn trust_file(user_data_dir: Option<&str>) -> Option<PathBuf> {
    let dir = js_trim(user_data_dir?);
    (!dir.is_empty() && Path::new(dir).is_absolute()).then(|| PathBuf::from(resolve(dir, cfg!(windows))).join(FILE_NAME))
}

/// The platform's real path without Windows' verbatim prefix.
fn real(path: &Path) -> Option<String> {
    let resolved = std::fs::canonicalize(path).ok()?.to_string_lossy().into_owned();
    Some(if let Some(rest) = resolved.strip_prefix("\\\\?\\UNC\\") {
        format!("\\\\{rest}")
    } else {
        resolved.strip_prefix("\\\\?\\").map(str::to_owned).unwrap_or(resolved)
    })
}

/// `canonicalFolderKey`: an absolute folder that resolves, else nobody's.
fn folder_key(folder: &str) -> Option<String> {
    if js_trim(folder).is_empty() || !Path::new(folder).is_absolute() {
        return None;
    }
    Some(trust_key(&real(Path::new(folder))?, cfg!(windows)))
}

/// `readTrustRecords`: only well-formed rows; anything else is no answer.
pub fn read_records(file: &Path) -> Map<String, Value> {
    std::fs::read(file)
        .ok()
        .and_then(|bytes| decode_records(&bytes))
        .unwrap_or_default()
}

fn decode_records(bytes: &[u8]) -> Option<Map<String, Value>> {
    let text = std::str::from_utf8(bytes).ok()?;
    let document = serde_json::from_str::<Value>(text.strip_prefix('\u{feff}').unwrap_or(text)).ok()?;
    if document["schema"] != SCHEMA {
        return None;
    }
    let folders = document["folders"].as_object()?;
    let mut records = Map::new();
    let short = |v: &Value| v.as_str().filter(|s| s.encode_utf16().count() <= 64).map(str::to_owned);
    for (key, value) in folders {
        let Some(record) = value.as_object() else { continue };
        if let Some(at) = record.get("declinedAt").and_then(short) {
            records.insert(key.clone(), json!({"declinedAt":at}));
        } else if let Some(at) = record.get("trustedAt").and_then(short) {
            records.insert(key.clone(), json!({"trustedAt":at}));
        }
    }
    Some(records)
}

fn publish_private(path: &Path, bytes: &[u8]) -> crate::ProjectsResult<()> {
    crate::fs::write_atomic(path, crate::fs::private_stream(|writer| {
        writer.write_all(bytes)?;
        Ok(())
    }))
}

fn keep_unreadable(file: &Path, bytes: &[u8]) -> bool {
    // The content digest lets a retry reuse the same preserved bytes.
    let digest = crate::snapshots::sha256(bytes);
    let backup = file.with_file_name(format!("{FILE_NAME}.unreadable-{digest}"));
    match crate::fs::read_verified(&backup) {
        Ok(saved) => saved == bytes,
        Err(error) if error.status == 404 => publish_private(&backup, bytes).is_ok(),
        Err(_) => false,
    }
}

/// `holdsTrustFile`: the answer may never live inside the folder it is about.
fn holds_trust_file(folder_key: &str, file: &Path) -> bool {
    let windows = cfg!(windows);
    let dir = file.parent().unwrap_or(Path::new(""));
    let dir = real(dir).unwrap_or_else(|| dir.to_string_lossy().into_owned());
    let name = file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let file_key = trust_key(&Path::new(&dir).join(name).to_string_lossy(), windows);
    let sep = if windows { "\\" } else { "/" };
    let prefix = if folder_key.ends_with(sep) { folder_key.to_owned() } else { format!("{folder_key}{sep}") };
    file_key == folder_key || file_key.starts_with(&prefix)
}

fn nearest(key: &str, records: &Map<String, Value>) -> TrustState {
    let windows = cfg!(windows);
    let mut current = key.to_owned();
    loop {
        if let Some(record) = records.get(&current) {
            return if record.get("declinedAt").is_some() { TrustState::Declined } else { TrustState::Trusted };
        }
        let up = parent(&current, windows);
        if up == current {
            return TrustState::Unknown;
        }
        current = up;
    }
}

/// `readCodevalancheClaudeProjectSettingsTrustState`: the folder's own
/// answer, else (when it has none) `inherit_from`'s.
pub fn read_state(workspace_root: &str, inherit_from: Option<&str>, user_data_dir: Option<&str>) -> TrustState {
    let Some(file) = trust_file(user_data_dir) else {
        return TrustState::Unknown;
    };
    let records = read_records(&file);
    let answer = |folder: &str| match folder_key(folder) {
        None => TrustState::Unknown,
        Some(key) if holds_trust_file(&key, &file) => TrustState::Declined,
        Some(key) => nearest(&key, &records),
    };
    let own = answer(workspace_root);
    match inherit_from.filter(|s| !s.is_empty()) {
        Some(from) if own == TrustState::Unknown => answer(from),
        _ => own,
    }
}

/// n11695 (Maintainer, 16 Nov 2026: "as if I ran it from PowerShell"): whether the
/// person already trusted this folder (or a parent) in Claude Code itself:
/// its own `.claude.json`, `projects["<path>"].hasTrustDialogAccepted`. Read
/// only; a missing or damaged file means no.
pub fn cli_accepted(workspace_root: &str, claude_json: &Path) -> bool {
    let windows = cfg!(windows);
    let Some(key) = folder_key(workspace_root) else { return false };
    let Ok(text) = std::fs::read_to_string(claude_json) else { return false };
    let Ok(document) = serde_json::from_str::<Value>(&text) else { return false };
    let Some(projects) = document["projects"].as_object() else { return false };
    let accepted: std::collections::BTreeSet<String> = projects
        .iter()
        .filter(|(path, project)| project["hasTrustDialogAccepted"] == true && Path::new(&path.replace('/', std::path::MAIN_SEPARATOR_STR)).is_absolute())
        .map(|(path, _)| trust_key(path, windows))
        .collect();
    let mut current = key;
    loop {
        if accepted.contains(&current) {
            return true;
        }
        let up = parent(&current, windows);
        if up == current {
            return false;
        }
        current = up;
    }
}

/// Claude Code's own state file: `$CLAUDE_CONFIG_DIR/.claude.json`, else
/// `~/.claude.json`.
pub fn cli_state_file(config_dir: Option<&str>, home: Option<&Path>) -> Option<PathBuf> {
    match config_dir.map(js_trim).filter(|dir| !dir.is_empty()) {
        Some(dir) => Path::new(dir).is_absolute().then(|| Path::new(dir).join(".claude.json")),
        None => home.map(|home| home.join(".claude.json")),
    }
}

/// `writeCodevalancheClaudeProjectSettingsTrust`: records one folder's answer
/// atomically, keeping every other folder's; `false` is an explicit decline.
/// `now` is the ISO time the answer is stamped with.
pub fn write(workspace_root: &str, trusted: bool, user_data_dir: Option<&str>, now: &str) -> Value {
    let unavailable = json!({"ok":false,"error":"claude_project_trust_unavailable"});
    let failed = json!({"ok":false,"error":"claude_project_trust_persist_failed"});
    let (Some(file), Some(key)) = (trust_file(user_data_dir), folder_key(workspace_root)) else {
        return unavailable;
    };
    if trusted && holds_trust_file(&key, &file) {
        return unavailable;
    }
    let _guard = TRUST_MUTATION.lock().unwrap_or_else(|error| error.into_inner());
    let mut records = match crate::fs::read_verified(&file) {
        Ok(bytes) => match decode_records(&bytes) {
            Some(records) => records,
            None if keep_unreadable(&file, &bytes) => Map::new(),
            None => return failed,
        },
        Err(error) if error.status == 404 => Map::new(),
        Err(_) => return failed,
    };
    records.insert(key, if trusted { json!({"trustedAt":now}) } else { json!({"declinedAt":now}) });
    if records.len() > MAX_RECORDS {
        return failed;
    }
    let text = format!("{}\n", serde_json::to_string_pretty(&json!({"schema":SCHEMA,"folders":records})).unwrap_or_default());
    if publish_private(&file, text.as_bytes()).is_err() {
        return failed;
    }
    let state = read_state(workspace_root, None, user_data_dir);
    json!({"ok":true,"trusted":state == TrustState::Trusted,"state":state.as_str()})
}

/// The route `workspaces/[workspaceId]/claude-settings-trust` (GET reads,
/// PUT `{trusted: boolean}` writes) over the admitted workspace's root.
/// `body` is `None` for a body that is not JSON. Every answer is `no-store`
/// except a malformed body's (the shared route JSON refusal).
pub fn route(method: &str, root: crate::ProjectsResult<String>, body: Option<&Value>, user_data_dir: Option<&str>, now: &str) -> (u16, Value, bool) {
    let unavailable = json!({"ok":false,"error":"claude_project_trust_unavailable"});
    if method == "PUT" {
        let Some(body) = body else {
            return (400, json!({"ok":false,"error":"claude_project_trust_invalid","issues":[{"code":"invalid_json","path":[],"message":"Request body is not valid JSON."}]}), false);
        };
        let trusted = body.as_object().filter(|o| o.len() == 1).and_then(|o| o.get("trusted")).and_then(Value::as_bool);
        let Some(trusted) = trusted else {
            return (400, json!({"ok":false,"error":"claude_project_trust_invalid"}), true);
        };
        let Ok(root) = root else {
            return (409, unavailable, true);
        };
        let result = write(&root, trusted, user_data_dir, now);
        return (if result["ok"] == true { 200 } else { 409 }, result, true);
    }
    match root {
        Ok(root) => {
            let state = read_state(&root, None, user_data_dir);
            (200, json!({"ok":true,"trusted":state == TrustState::Trusted,"state":state.as_str()}), true)
        }
        Err(_) => (409, unavailable, true),
    }
}

#[cfg(test)]
mod n11695_tests {
    use super::*;

    /// n11695: a folder trusted in Claude Code itself (or under a trusted
    /// parent) is trusted as in the CLI; any other folder, a damaged file or
    /// a refused trust is not.
    #[test]
    fn n11695_a_folder_trusted_in_claude_code_itself_is_trusted() {
        let temp = tempfile::tempdir().unwrap();
        let project = temp.path().join("work").join("app");
        let other = temp.path().join("other");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        let state = temp.path().join(".claude.json");
        let parent = real(&temp.path().join("work")).unwrap().replace('\\', "/");
        std::fs::write(&state, json!({"projects": {parent.clone(): {"hasTrustDialogAccepted": true}, real(&other).unwrap(): {"hasTrustDialogAccepted": false}}}).to_string()).unwrap();
        let before = std::fs::read(&state).unwrap();
        assert!(cli_accepted(project.to_str().unwrap(), &state), "a child of a folder trusted in Claude Code");
        assert!(cli_accepted(temp.path().join("work").to_str().unwrap(), &state));
        assert!(!cli_accepted(other.to_str().unwrap(), &state), "trust not accepted there");
        assert!(!cli_accepted(temp.path().to_str().unwrap(), &state), "a parent is not trusted by its child");
        assert_eq!(std::fs::read(&state).unwrap(), before, "Claude's file is only read");
        std::fs::write(&state, "{not json").unwrap();
        assert!(!cli_accepted(project.to_str().unwrap(), &state));
        assert!(!cli_accepted(project.to_str().unwrap(), &temp.path().join("missing.json")));
        // Platform-absolute (a "/cfg" is not absolute on Windows).
        let (cfg, home) = (temp.path().join("cfg"), temp.path().join("home"));
        assert_eq!(cli_state_file(cfg.to_str(), Some(&home)), Some(cfg.join(".claude.json")));
        assert_eq!(cli_state_file(None, Some(&home)), Some(home.join(".claude.json")));
    }
}
