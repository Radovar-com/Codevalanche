//! Connector values and files that can no longer be read. Neither may cost the
//! person another connection, nor be lost before they decide.
use super::*;

const SECRET_FIELDS: [&str; 3] = ["clientSecret", "accessToken", "refreshToken"];
/// In memory only: the sealed values that did not open, and the stored state.
const UNREADABLE: &str = "unreadable";

/// The value itself is bad. Any other refusal (a locked keyring, no key yet)
/// says nothing about it, so the whole store stays unreadable and untouched.
fn value_is_damaged(code: &str) -> bool {
    [
        "secret_unreadable",
        "decryption_failed",
        "secret_custody_blob_not_oscrypt",
        "secret_custody_blob_malformed",
        "secret_custody_plaintext_invalid",
    ]
    .contains(&code)
}

/// Opens one record's secrets in place. `true` when one was stored in clear.
pub(super) fn open_secrets(c: &Context, id: &str, record: &mut Value) -> Result<bool, String> {
    let mut has_plaintext = false;
    let mut kept = serde_json::Map::new();
    for field in SECRET_FIELDS {
        if record[field].is_object() {
            match open(c, &record[field]) {
                Ok(clear) => record[field] = clear.into(),
                Err(code) if value_is_damaged(&code) => {
                    kept.insert(field.into(), record[field].take());
                }
                Err(_) => return Err("unreadable".into()),
            }
        } else if record[field].as_str().is_some_and(|s| !s.is_empty()) {
            if id == "supabase" {
                return Err("unreadable".into());
            }
            has_plaintext = true;
        }
    }
    if let Some(record) = record.as_object_mut() {
        record.remove(UNREADABLE);
    }
    if !kept.is_empty() {
        kept.insert("state".into(), record["state"].clone());
        // Without its secret the service would refuse, and end, a good sign-in.
        if kept.contains_key("clientSecret") && record["tokenEndpointAuthMethod"] != "none" {
            record["state"] = "needs_sign_in".into();
        }
        record[UNREADABLE] = kept.into();
    }
    Ok(has_plaintext)
}

/// Seals one record's secrets in place. A value that did not open goes back as
/// it was, unless a new one replaced it.
pub(super) fn seal_secrets(c: &Context, record: &mut Value) -> Result<(), String> {
    let kept = record.as_object_mut().and_then(|r| r.remove(UNREADABLE));
    for field in SECRET_FIELDS {
        if let Some(s) = record[field].as_str().filter(|s| !s.is_empty()) {
            record[field] = seal(c, s)?
        }
    }
    let Some(Value::Object(kept)) = kept else { return Ok(()) };
    for (field, value) in kept {
        if field == "state" || record[&field].is_null() {
            record[&field] = value
        }
    }
    Ok(())
}

/// Moves a store that is not valid aside, beside itself, before it is replaced.
pub(super) fn keep_aside(path: &Path) -> Result<(), String> {
    let mut name = path.as_os_str().to_owned();
    name.push(format!(".corrupt-{}-{}", chrono::Utc::now().timestamp_millis(), uuid::Uuid::new_v4()));
    codevalanche_fs_atomic::atomic::move_entry(path, Path::new(&name)).map_err(|_| "store_unavailable".into())
}
