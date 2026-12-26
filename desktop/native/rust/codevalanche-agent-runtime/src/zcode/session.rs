//! `prepareCodevalancheZCodeSession`: native session metadata under
//! `<user data>/zcode-native-sessions/<binding>/` (shared with Node), plus the
//! files the run owns inside that home. Never dispatches tools or edits the
//! person's workspace.
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

/// `isCodevalancheZCodeSessionId`: `^sess_[a-zA-Z0-9_-]{8,100}$`.
pub fn session_id_valid(id: &str) -> bool {
    id.strip_prefix("sess_").is_some_and(|rest| {
        (8..=100).contains(&rest.len()) && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    })
}

/// `path.resolve` of an absolute path: lexical `.`/`..` removal only.
pub fn resolve(path: &Path) -> String {
    crate::acp_connections::session::resolve(path)
}

#[test]
fn session_paths_are_lexical_and_need_no_existing_directory() {
    let base = Path::new("synthetic");
    let path = base.join("missing").join("..").join(".").join("project");
    let expected = base.join("project");
    assert_eq!(resolve(&path), expected.to_string_lossy());
    assert_eq!(crate::acp_connections::session::resolve(&path), resolve(&path));
}

/// What names the task's native session: the scope Node hashes.
pub struct Scope<'a> {
    pub workspace_id: &'a str,
    pub conversation_id: &'a str,
    pub workspace_root: &'a Path,
    pub connection_id: &'a str,
    pub bundle_path: &'a Path,
    pub version: &'a str,
    /// The Coding Plan credential is part of the binding, as in Node.
    pub key: &'a str,
}
pub fn binding(scope: &Scope) -> String {
    let items = json!([
        "codevalanche-zcode-native/v1",
        scope.workspace_id,
        scope.conversation_id,
        resolve(scope.workspace_root),
        scope.connection_id,
        scope.bundle_path.to_string_lossy(),
        scope.version,
        scope.key,
    ]);
    Sha256::digest(serde_json::to_string(&items).unwrap_or_default().as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

pub struct Prepared {
    pub home: PathBuf,
    pub binding: String,
    pub session_id: Option<String>,
}
/// Ș1 (28 nov): through the single door (`fs-journal` `atomic::replace_file`).
fn save_record(path: &Path, value: &Value) -> Result<(), &'static str> {
    codevalanche_fs_journal::atomic::replace_file(path, value.to_string().as_bytes())
        .map_err(|_| "zcode_native_session_authority_unavailable")
}
/// Opens the namespace of the task's session and reads its record. `Err` is Node's message.
pub fn prepare(user_data: &Path, scope: &Scope) -> Result<Prepared, &'static str> {
    if !crate::acp_connections::node_is_absolute(&user_data.to_string_lossy()) {
        return Err("zcode_native_user_data_required");
    }
    let binding = binding(scope);
    let home = user_data.join("zcode-native-sessions").join(&binding);
    save_record(&home.join("scope.json"), &json!({"binding": binding}))?;
    let invalid = "zcode_native_session_record_invalid";
    let file = home.join("session.json");
    let session_id = match std::fs::symlink_metadata(&file) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => return Err(invalid),
        Ok(meta) => {
            if meta.len() > 4096 {
                return Err(invalid);
            }
            let stored: Value = serde_json::from_str(&std::fs::read_to_string(&file).map_err(|_| invalid)?).map_err(|_| invalid)?;
            if stored["binding"] != binding {
                return Err(invalid);
            }
            let id = stored["sessionId"].as_str().filter(|id| session_id_valid(id)).ok_or(invalid)?;
            Some(id.to_owned())
        }
    };
    Ok(Prepared { home, binding, session_id })
}
/// `owned.write(id)`.
pub fn write_session(home: &Path, binding: &str, session_id: &str) -> Result<(), &'static str> {
    if !session_id_valid(session_id) {
        return Err("zcode_native_session_identity_invalid");
    }
    save_record(&home.join("session.json"), &json!({"binding": binding, "sessionId": session_id}))
}
/// `owned.writeOwnedFile`: refuses any path outside the task's home.
pub fn write_owned_file(home: &Path, file: &Path, value: &Value) -> Result<(), &'static str> {
    let resolved = PathBuf::from(resolve(file));
    let home = PathBuf::from(resolve(home));
    if resolved != home && !resolved.starts_with(&home) {
        return Err("zcode_native_owned_file_outside_home");
    }
    save_record(&resolved, value)
}

/// Ș1 (28 nov): two writers of the same record at once (two windows, a
/// retry beside the first try) each finish whole; neither is refused and
/// the file is never half of one and half of the other.
#[cfg(test)]
mod s1_single_door_tests {
    use super::*;
    #[test]
    fn s1_writers_of_the_same_record_at_once_all_finish_whole() {
        let root = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap_or_else(|| std::env::temp_dir().into_os_string())).unwrap();
        let path = std::sync::Arc::new(root.path().join("home").join("session.json"));
        let threads: Vec<_> = (0..8)
            .map(|writer| {
                let path = path.clone();
                std::thread::spawn(move || {
                    (0..40).filter(|n| save_record(&path, &json!({"writer": writer, "n": n, "pad": "x".repeat(4000)})).is_err()).count()
                })
            })
            .collect();
        let refused: usize = threads.into_iter().map(|t| t.join().unwrap()).sum();
        let last: Value = serde_json::from_slice(&std::fs::read(&*path).unwrap()).expect("the record is whole");
        assert_eq!(last["pad"].as_str().map(str::len), Some(4000));
        assert_eq!(refused, 0, "{refused} of 320 writes were refused");
        let leftovers = std::fs::read_dir(path.parent().unwrap()).unwrap().count();
        assert_eq!(leftovers, 1, "staging files were left beside the record");
    }
}
