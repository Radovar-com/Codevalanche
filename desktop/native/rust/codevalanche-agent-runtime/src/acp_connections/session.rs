//! `prepareCodevalancheDedicatedSession` for the `acp` driver: the session a
//! conversation resumes, kept as metadata under
//! `<user data>/zcode-native-sessions/<binding>/session.json` (shared with Node).
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

/// What identifies the conversation's native session.
pub struct Scope<'a> {
    pub workspace_id: &'a str,
    pub conversation_id: &'a str,
    pub workspace_root: &'a Path,
    pub connection_id: &'a str,
    pub actor_kind: &'a str,
    pub actor_id: &'a str,
    pub account_id: Option<&'a str>,
}
fn bounded(value: &str, limit: usize) -> bool {
    !value.is_empty()
        && value.encode_utf16().count() <= limit
        && value.encode_utf16().all(|u| u >= 32 && u != 127)
}
/// `path.resolve` for an absolute path: lexical `.`/`..` removal only.
pub(super) fn lexical_path(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            std::path::Component::ParentDir => {
                out.pop();
            }
            std::path::Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

pub(crate) fn resolve(path: &Path) -> String {
    lexical_path(path).to_string_lossy().into_owned()
}
/// `JSON.stringify` of an array of strings and nulls.
fn stringify(items: &[Value]) -> String {
    serde_json::to_string(&Value::Array(items.to_vec())).unwrap_or_default()
}
pub struct Prepared {
    pub home: PathBuf,
    pub binding: String,
    pub session_id: Option<String>,
    /// Pi's session file (Pi keeps its sessions in files); `None` for every other driver.
    pub session_file: Option<String>,
}
pub fn binding(scope: &Scope) -> String {
    binding_for(scope, "acp")
}
/// The binding of a conversation's session for `driver` (`acp`, `pi`, `opencode`, `muse`).
pub fn binding_for(scope: &Scope, driver: &str) -> String {
    let items = [
        json!("codevalanche-dedicated-native/v1"),
        json!(scope.workspace_id),
        json!(scope.conversation_id),
        json!(resolve(scope.workspace_root)),
        json!(scope.connection_id),
        json!(driver),
        json!(scope.actor_kind),
        json!(scope.actor_id),
        scope.account_id.map_or(Value::Null, |a| json!(a)),
    ];
    Sha256::digest(stringify(&items).as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
/// Reads (and opens the namespace of) the conversation's record.
pub fn prepare(user_data: &Path, scope: &Scope) -> Result<Prepared, &'static str> {
    prepare_for(user_data, scope, "acp")
}
pub fn prepare_for(user_data: &Path, scope: &Scope, driver: &str) -> Result<Prepared, &'static str> {
    let required = "dedicated_native_session_scope_required";
    if !super::node_is_absolute(&user_data.to_string_lossy()) {
        return Err("dedicated_native_user_data_required");
    }
    if !bounded(scope.workspace_id, 512)
        || !bounded(scope.conversation_id, 512)
        || !bounded(&scope.workspace_root.to_string_lossy(), 4096)
        || !super::node_is_absolute(&scope.workspace_root.to_string_lossy())
        || !super::store::instance_id(&Value::String(scope.connection_id.into()))
        || !["local_user", "service_account", "remote_user"].contains(&scope.actor_kind)
        || !bounded(scope.actor_id, 512)
        || scope.account_id.is_some_and(|a| !bounded(a, 512))
    {
        return Err(required);
    }
    let binding = binding_for(scope, driver);
    let home = user_data.join("zcode-native-sessions").join(&binding);
    std::fs::create_dir_all(&home).map_err(|_| "dedicated_native_session_authority_unavailable")?;
    save_record(&home.join("scope.json"), &json!({"binding": binding}))?;
    let invalid = "dedicated_native_session_record_invalid";
    let file = home.join("session.json");
    let mut session_file: Option<String> = None;
    let session_id = match std::fs::symlink_metadata(&file) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => return Err(invalid),
        Ok(meta) => {
            if meta.len() > 4096 || !meta.is_file() {
                return Err(invalid);
            }
            let text = std::fs::read_to_string(&file).map_err(|_| invalid)?;
            let stored: Value = serde_json::from_str(&text).map_err(|_| invalid)?;
            let map = stored.as_object().ok_or(invalid)?;
            if map.get("binding").and_then(Value::as_str) != Some(binding.as_str())
                || map.get("driverId").and_then(Value::as_str) != Some(driver)
            {
                return Err(invalid);
            }
            // `valid(native)`: only sessionId (a non-pi driver carries no sessionFile).
            if !map
                .keys()
                .all(|k| k == "binding" || k == "driverId" || k == "sessionId" || k == "sessionFile")
            {
                return Err(invalid);
            }
            let id = map
                .get("sessionId")
                .and_then(Value::as_str)
                .filter(|id| bounded(id, 512))
                .ok_or(invalid)?;
            if driver != "pi" {
                if map.contains_key("sessionFile") {
                    return Err(invalid);
                }
            } else {
                let file = map.get("sessionFile").and_then(Value::as_str).filter(|f| bounded(f, 512)).ok_or(invalid)?;
                let profile = user_data.join("acp-homes").join(scope.connection_id);
                let inside = Path::new(file).strip_prefix(&profile).ok().is_some_and(|r| r.components().next().is_some() && r.components().all(|c| matches!(c, std::path::Component::Normal(_))));
                if !super::node_is_absolute(file) || !inside {
                    return Err(invalid);
                }
                session_file = Some(file.to_owned());
            }
            Some(id.to_owned())
        }
    };
    super::disk_cache::schedule(user_data, scope.connection_id);
    Ok(Prepared {
        home,
        binding,
        session_id,
        session_file,
    })
}
/// `owned.write({sessionId})`.
pub fn write_session(home: &Path, binding: &str, session_id: &str) -> Result<(), &'static str> {
    write_session_for(home, binding, "acp", session_id, None)
}
/// `owned.write({sessionId, sessionFile?})` for `driver`. Pi's record names its
/// session file, which must lie inside the connection's own profile.
pub fn write_session_for(home: &Path, binding: &str, driver: &str, session_id: &str, session_file: Option<(&str, &Path)>) -> Result<(), &'static str> {
    let bad = "dedicated_native_session_identity_invalid";
    if !bounded(session_id, 512) {
        return Err(bad);
    }
    let mut record = json!({"binding": binding, "driverId": driver, "sessionId": session_id});
    match (driver == "pi", session_file) {
        (false, None) => {}
        (true, Some((file, profile))) => {
            let inside = Path::new(file).strip_prefix(profile).ok().is_some_and(|r| r.components().next().is_some() && r.components().all(|c| matches!(c, std::path::Component::Normal(_))));
            if !bounded(file, 512) || !super::node_is_absolute(file) || !inside {
                return Err(bad);
            }
            record["sessionFile"] = json!(file);
        }
        _ => return Err(bad),
    }
    if record.to_string().len() > 4096 {
        return Err(bad);
    }
    save_record(&home.join("session.json"), &record)
}
/// Ș1 (28 nov): through the single door (`fs-journal` `atomic::replace_file`).
fn save_record(path: &Path, value: &Value) -> Result<(), &'static str> {
    codevalanche_fs_journal::atomic::replace_file(path, value.to_string().as_bytes())
        .map_err(|_| "dedicated_native_session_authority_unavailable")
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
