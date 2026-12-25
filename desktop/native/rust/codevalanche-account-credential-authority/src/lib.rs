pub mod platform_secrets;

#[cfg(any(windows, target_os = "macos", target_os = "linux", test))]
mod vault_io;

#[cfg(windows)]
use {
    aes_gcm::{
        aead::{Aead, KeyInit},
        Aes256Gcm, Nonce,
    },
    rand::RngCore,
};
#[cfg(any(windows, target_os = "macos"))]
use base64::engine::general_purpose::STANDARD;
#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
use base64::Engine as _;
#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
use codevalanche_fs_atomic::{
    atomic::{replace_writable_file_with, AtomicWriteOptions},
    FsLimits,
};
use serde::{Deserialize, Serialize};
#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
use serde_json::json;
use serde_json::{Map, Value};
#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
use sha2::{Digest, Sha256};
#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
use std::fs;
#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
use std::path::Path;
use std::path::PathBuf;

/// The same owner-only guarantee `harden_acl` gives a credential file, applied
/// to the declared profile directories that hold the rest of the product's
/// private material. Windows-only: the principal it takes access away from is
/// a Windows local group.
#[cfg(windows)]
pub mod profile_acl;
/// Linux: the profile root and its directories as mode 0700.
#[cfg(target_os = "linux")]
mod profile_mode_linux;
#[cfg(target_os = "linux")]
mod vault_cipher_linux;
#[cfg(target_os = "linux")]
use vault_cipher_linux::{decrypt_v10, encrypt_v10};

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
const VAULT_VERSION: i64 = 3;
#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
const LEGACY_VAULT_VERSION: i64 = 2;
#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
const PENDING_VERSION: i64 = 2;
#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
const CLOCK_SKEW_MS: i64 = 5 * 60 * 1000;
#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
const TOKEN_FILE: &str = "creator-account-tokens.json";
#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
const PENDING_FILE: &str = "creator-account-sign-out-pending.json";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    pub operation: String,
    pub user_data_path: PathBuf,
    #[serde(default)]
    pub install_id: String,
    #[serde(default)]
    pub issuer: String,
    #[serde(default)]
    pub client_id: String,
    #[serde(default)]
    pub application_name: String,
    #[serde(default)]
    pub account_ref: Option<String>,
    #[serde(default)]
    pub payload: Option<Value>,
    #[serde(default)]
    pub now_ms: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Response {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(flatten)]
    pub data: Map<String, Value>,
}

impl Response {
    pub fn refusal(code: impl Into<String>) -> Self {
        Self {
            ok: false,
            code: Some(code.into()),
            data: Map::new(),
        }
    }

    #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
    fn success(data: Value) -> Self {
        Self {
            ok: true,
            code: None,
            data: data.as_object().cloned().unwrap_or_default(),
        }
    }
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
#[derive(Clone)]
struct Binding {
    install_id: String,
    issuer: String,
    client_id: String,
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
impl Binding {
    fn from_request(request: &Request) -> Self {
        Self {
            install_id: request.install_id.clone(),
            issuer: request.issuer.trim_end_matches('/').to_string(),
            client_id: request.client_id.clone(),
        }
    }

    fn matches(&self, value: &Value) -> bool {
        (self.install_id.is_empty()
            || value.get("installId").and_then(Value::as_str) == Some(&self.install_id))
            && (self.issuer.is_empty()
                || value.get("issuer").and_then(Value::as_str) == Some(&self.issuer))
            && (self.client_id.is_empty()
                || value.get("clientId").and_then(Value::as_str) == Some(&self.client_id))
    }
}

pub fn execute(request: Request) -> Result<Response, String> {
    if !request.user_data_path.is_absolute() {
        return Err("user_data_path_invalid".into());
    }
    if matches!(request.operation.as_str(), "secretProtect" | "secretUnprotect" | "secretUnprotectEach") {
        return platform_secrets::execute(request);
    }
    #[cfg(windows)]
    {
        execute_windows(request)
    }
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        execute_secure_platform(request)
    }
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    {
        let _ = request;
        Err("platform_unsupported".into())
    }
}

#[cfg(windows)]
fn execute_windows(request: Request) -> Result<Response, String> {
    execute_secure_platform(request)
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
fn execute_secure_platform(request: Request) -> Result<Response, String> {
    let binding = Binding::from_request(&request);
    let store = Store::new(&request.user_data_path, &request.application_name)?;
    match request.operation.as_str() {
        "presence" => Ok(Response::success(
            json!({ "present": store.token_path.exists() || store.pending_path.exists() }),
        )),
        "save" => save_tokens(
            &store,
            &binding,
            request.payload.ok_or("payload_missing")?,
        ),
        "load" => load_tokens(&store, &binding, request.now_ms),
        "clear" => clear_active(&store, &binding),
        "clearAll" => remove_file(&store.token_path, "token_store_clear_failed"),
        "list" => list_accounts(&store, &binding),
        "select" => select_account(
            &store,
            &binding,
            request.account_ref.as_deref().ok_or("account_not_found")?,
        ),
        "saveSignOutPending" => {
            save_pending(&store, &binding, request.payload.ok_or("payload_missing")?)
        }
        "loadSignOutPending" => load_pending(&store, &binding),
        "clearSignOutPending" => remove_file(&store.pending_path, "sign_out_pending_clear_failed"),
        // The profile's own directories, not the vault: the caller reads
        // `allPrivate` and the per-directory outcomes out of the report.
        #[cfg(windows)]
        "hardenProfileDirectories" => Ok(profile_acl::harden_response(&request.user_data_path)),
        #[cfg(windows)]
        "restoreProfileDirectories" => Ok(profile_acl::restore_response(&request.user_data_path)),
        #[cfg(target_os = "linux")]
        "hardenProfileDirectories" => {
            Ok(Response::success(profile_mode_linux::harden(&request.user_data_path)))
        }
        _ => Err("unsupported_operation".into()),
    }
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
struct Store {
    user_data: PathBuf,
    application_name: String,
    auth_dir: PathBuf,
    token_path: PathBuf,
    pending_path: PathBuf,
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
impl Store {
    fn new(user_data: &Path, application_name: &str) -> Result<Self, String> {
        let auth_dir = user_data.join("auth");
        Ok(Self {
            user_data: user_data.to_path_buf(),
            application_name: application_name.to_string(),
            token_path: auth_dir.join(TOKEN_FILE),
            pending_path: auth_dir.join(PENDING_FILE),
            auth_dir,
        })
    }

    fn read_envelope(&self, path: &Path, versions: &[i64]) -> Result<Value, String> {
        let bytes = vault_io::read_vault_bytes(|| fs::read(path))?;
        if bytes.len() > 4 * 1024 * 1024 {
            return Err("corrupted".into());
        }
        let outer: Value = serde_json::from_slice(&bytes).map_err(|_| "corrupted")?;
        let version = outer
            .get("version")
            .and_then(Value::as_i64)
            .ok_or("corrupted")?;
        if !versions.contains(&version) {
            return Err("corrupted".into());
        }
        let encrypted = outer
            .get("envelopeEncrypted")
            .and_then(Value::as_str)
            .ok_or("corrupted")?;
        let plaintext = decrypt_v10(&self.user_data, &self.application_name, encrypted)
            // A keyring that did not answer says nothing about the vault.
            .map_err(|error| match platform_secrets::keyring_did_not_answer(&error) {
                true => "token_store_read_failed",
                false => "decrypt_failed",
            })?;
        serde_json::from_slice(&plaintext).map_err(|_| "corrupted".into())
    }

    fn write_envelope(
        &self,
        path: &Path,
        version: i64,
        value: &Value,
        failure: &str,
    ) -> Result<(), String> {
        fs::create_dir_all(&self.auth_dir).map_err(|_| failure.to_string())?;
        let encrypted = encrypt_v10(
            &self.user_data,
            &self.application_name,
            serde_json::to_vec(value).map_err(|_| failure.to_string())?,
        )
        .map_err(|_| "encryption_failed".to_string())?;
        let bytes = serde_json::to_vec_pretty(
            &json!({ "version": version, "envelopeEncrypted": encrypted }),
        )
        .map_err(|_| failure.to_string())?;
        let options = AtomicWriteOptions {
            preserve_permissions: false,
            ..AtomicWriteOptions::durable()
        };
        replace_writable_file_with(path, &bytes, &options, &FsLimits::DEFAULT, harden_acl)
            .map_err(|_| failure.to_string())
    }
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
fn account_ref(issuer: &str, subject: &str) -> Option<String> {
    if subject.is_empty() {
        return None;
    }
    let mut hash = Sha256::new();
    hash.update(issuer.trim_end_matches('/').as_bytes());
    hash.update([0]);
    hash.update(subject.as_bytes());
    Some(format!("acct_{}", URL_SAFE_NO_PAD.encode(hash.finalize())))
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
fn normalize_credential(tokens: &Value, binding: &Binding) -> Result<Value, String> {
    let refresh = tokens
        .get("refreshToken")
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty())
        .ok_or("refresh_token_missing")?;
    let snapshot = tokens
        .get("identitySnapshot")
        .and_then(Value::as_object)
        .ok_or("identity_subject_missing")?;
    let subject = snapshot
        .get("sub")
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty())
        .ok_or("identity_subject_missing")?;
    let reference = account_ref(&binding.issuer, subject).ok_or("identity_subject_missing")?;
    Ok(json!({
        "accountRef": reference,
        "refreshToken": refresh,
        "idToken": tokens.get("idToken").and_then(Value::as_str).filter(|v| !v.is_empty()),
        "identitySnapshot": Value::Object(snapshot.clone()),
        "lastOnlineAuthAt": tokens.get("lastOnlineAuthAt").and_then(Value::as_str),
    }))
}

/// Asked only to trust a saved sign-in: a wrong clock never costs a saved account or a sign-out.
#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
fn validate_clock(value: &Value, now_ms: Option<i64>) -> bool {
    let Some(raw) = value.get("lastOnlineAuthAt").and_then(Value::as_str) else {
        return true;
    };
    let Ok(parsed) = chrono_like_epoch_ms(raw) else {
        return true;
    };
    parsed <= now_ms.unwrap_or_else(epoch_ms) + CLOCK_SKEW_MS
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
fn validate_vault(vault: &Value, binding: &Binding) -> Result<(), String> {
    if vault.get("version").and_then(Value::as_i64) != Some(VAULT_VERSION)
        || !binding.matches(vault)
    {
        return Err("envelope_binding_mismatch".into());
    }
    let accounts = vault
        .get("accounts")
        .and_then(Value::as_array)
        .filter(|v| !v.is_empty())
        .ok_or("corrupted")?;
    let mut refs = std::collections::HashSet::new();
    for credential in accounts {
        let reference = credential
            .get("accountRef")
            .and_then(Value::as_str)
            .ok_or("corrupted")?;
        let snapshot = credential
            .get("identitySnapshot")
            .and_then(Value::as_object)
            .ok_or("corrupted")?;
        let subject = snapshot
            .get("sub")
            .and_then(Value::as_str)
            .ok_or("corrupted")?;
        if account_ref(
            vault.get("issuer").and_then(Value::as_str).unwrap_or(""),
            subject,
        )
        .as_deref()
            != Some(reference)
            || !refs.insert(reference.to_string())
        {
            return Err("corrupted".into());
        }
    }
    let active = vault.get("activeAccountRef");
    if let Some(active) = active.and_then(Value::as_str) {
        if !refs.contains(active) {
            return Err("corrupted".into());
        }
    }
    Ok(())
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
fn read_vault(
    store: &Store,
    binding: &Binding,
) -> Result<(Value, bool), String> {
    let outer: Value = serde_json::from_slice(&vault_io::read_vault_bytes(|| fs::read(&store.token_path))?)
        .map_err(|_| "corrupted")?;
    let version = outer
        .get("version")
        .and_then(Value::as_i64)
        .ok_or("corrupted")?;
    let mut value =
        store.read_envelope(&store.token_path, &[LEGACY_VAULT_VERSION, VAULT_VERSION])?;
    if !binding.matches(&value) {
        return Err("envelope_binding_mismatch".into());
    }
    if version == LEGACY_VAULT_VERSION
        && value.get("version").and_then(Value::as_i64) == Some(LEGACY_VAULT_VERSION)
    {
        let credential = normalize_credential(&value, binding).map_err(|_| "corrupted")?;
        value = json!({ "version": VAULT_VERSION, "installId": binding.install_id, "issuer": binding.issuer, "clientId": binding.client_id, "activeAccountRef": credential["accountRef"], "accounts": [credential] });
        store
            .write_envelope(
                &store.token_path,
                VAULT_VERSION,
                &value,
                "token_store_write_failed",
            )
            .map_err(|_| "migration_failed")?;
        return Ok((value, true));
    }
    validate_vault(&value, binding)?;
    Ok((value, false))
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
fn save_tokens(
    store: &Store,
    binding: &Binding,
    tokens: Value,
) -> Result<Response, String> {
    let credential = normalize_credential(&tokens, binding)?;
    let reference = credential["accountRef"].as_str().unwrap().to_string();
    vault_io::with_vault_for_save(read_vault(store, binding), &store.token_path, |previous| {
        let mut accounts = previous
            .get("accounts")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        accounts.retain(|entry| entry.get("accountRef").and_then(Value::as_str) != Some(&reference));
        accounts.push(credential);
        let vault = json!({ "version": VAULT_VERSION, "installId": binding.install_id, "issuer": binding.issuer, "clientId": binding.client_id, "activeAccountRef": reference, "accounts": accounts });
        store.write_envelope(
            &store.token_path,
            VAULT_VERSION,
            &vault,
            "token_store_write_failed",
        )?;
        Ok(Response::success(
            json!({ "storePath": store.token_path, "accountRef": reference }),
        ))
    })
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
fn load_tokens(store: &Store, binding: &Binding, now_ms: Option<i64>) -> Result<Response, String> {
    let (vault, migrated) = read_vault(store, binding)?;
    let active = vault
        .get("activeAccountRef")
        .and_then(Value::as_str)
        .ok_or("missing")?;
    let credential = vault
        .get("accounts")
        .and_then(Value::as_array)
        .and_then(|a| {
            a.iter()
                .find(|e| e.get("accountRef").and_then(Value::as_str) == Some(active))
        })
        .ok_or("corrupted")?;
    if !validate_clock(credential, now_ms) {
        return Err("envelope_clock_invalid".into());
    }
    Ok(Response::success(
        json!({ "accountRef": active, "tokens": { "refreshToken": credential["refreshToken"], "idToken": credential.get("idToken"), "identitySnapshot": credential["identitySnapshot"], "lastOnlineAuthAt": credential.get("lastOnlineAuthAt") }, "migrated": migrated }),
    ))
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
fn clear_active(store: &Store, binding: &Binding) -> Result<Response, String> {
    let (mut vault, _) = match read_vault(store, binding) {
        Err(e) if e == "missing" => return Ok(Response::success(json!({}))),
        // Signing out of a vault nobody can open: there is no account in it to
        // keep, and refusing would hold the sign-out (and every later sign-in)
        // open forever.
        Err(e) if vault_io::unreadable_for_good(&e) => {
            return remove_file(&store.token_path, "token_store_clear_failed");
        }
        other => other?,
    };
    let active = vault
        .get("activeAccountRef")
        .and_then(Value::as_str)
        .map(str::to_string);
    let accounts = vault
        .get_mut("accounts")
        .and_then(Value::as_array_mut)
        .ok_or("token_store_clear_failed")?;
    accounts.retain(|e| e.get("accountRef").and_then(Value::as_str) != active.as_deref());
    if accounts.is_empty() {
        return remove_file(&store.token_path, "token_store_clear_failed");
    }
    vault["activeAccountRef"] = Value::Null;
    store.write_envelope(
        &store.token_path,
        VAULT_VERSION,
        &vault,
        "token_store_clear_failed",
    )?;
    Ok(Response::success(json!({})))
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
fn list_accounts(
    store: &Store,
    binding: &Binding,
) -> Result<Response, String> {
    let (vault, _) = match read_vault(store, binding) {
        Err(e) if e == "missing" => {
            return Ok(Response::success(
                json!({ "activeAccountRef": null, "accounts": [] }),
            ))
        }
        other => other?,
    };
    let active = vault.get("activeAccountRef").and_then(Value::as_str);
    let accounts: Vec<Value> = vault["accounts"].as_array().unwrap().iter().map(|entry| {
        let s = entry["identitySnapshot"].as_object().cloned().unwrap_or_default();
        let r = entry["accountRef"].as_str().unwrap_or("");
        let roles: Vec<&str> = s.get("roles").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).collect();
        json!({ "accountRef": r, "active": Some(r) == active, "userId": s.get("userId").and_then(Value::as_str), "tenantId": s.get("tenantId").and_then(Value::as_str), "displayName": s.get("displayName").and_then(Value::as_str), "email": s.get("email").and_then(Value::as_str), "avatarUrl": s.get("avatarUrl").and_then(Value::as_str), "roles": roles, "created": s.get("created").and_then(Value::as_bool).unwrap_or(false), "lastOnlineAuthAt": entry.get("lastOnlineAuthAt").and_then(Value::as_str) })
    }).collect();
    Ok(Response::success(
        json!({ "activeAccountRef": active, "accounts": accounts }),
    ))
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
fn select_account(
    store: &Store,
    binding: &Binding,
    reference: &str,
) -> Result<Response, String> {
    let (mut vault, _) = read_vault(store, binding)?;
    if !vault["accounts"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e.get("accountRef").and_then(Value::as_str) == Some(reference))
    {
        return Err("account_not_found".into());
    }
    vault["activeAccountRef"] = Value::String(reference.to_string());
    store.write_envelope(
        &store.token_path,
        VAULT_VERSION,
        &vault,
        "token_store_write_failed",
    )?;
    Ok(Response::success(json!({ "accountRef": reference })))
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
fn save_pending(store: &Store, binding: &Binding, pending: Value) -> Result<Response, String> {
    let strings = |key: &str, legacy: &str| -> Vec<String> {
        let mut values = Vec::new();
        if let Some(array) = pending.get(key).and_then(Value::as_array) {
            for v in array.iter().filter_map(Value::as_str) {
                if !v.is_empty() && !values.iter().any(|x| x == v) {
                    values.push(v.to_string());
                }
            }
        }
        if let Some(v) = pending.get(legacy).and_then(Value::as_str) {
            if !v.is_empty() && !values.iter().any(|x| x == v) {
                values.push(v.to_string());
            }
        }
        values
    };
    let id_token_hints = strings("idTokenHints", "idToken");
    let session_cookies = strings("sessionCookies", "sessionCookie");
    let inspect = pending
        .get("inspectCurrentSession")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || pending
            .get("localSessionUnknown")
            .and_then(Value::as_bool)
            .unwrap_or(false);
    let clear = pending
        .get("credentialClearRequired")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if id_token_hints.is_empty() && session_cookies.is_empty() && !inspect && !clear {
        return remove_file(&store.pending_path, "sign_out_pending_clear_failed");
    }
    let envelope = json!({ "version": PENDING_VERSION, "installId": binding.install_id, "issuer": binding.issuer, "clientId": binding.client_id, "revision": pending.get("revision").and_then(Value::as_i64).filter(|v| *v > 0).unwrap_or(1), "idTokenHints": id_token_hints, "sessionCookies": session_cookies, "inspectCurrentSession": inspect, "credentialClearRequired": clear });
    store.write_envelope(
        &store.pending_path,
        PENDING_VERSION,
        &envelope,
        "sign_out_pending_write_failed",
    )?;
    Ok(Response::success(
        json!({ "storePath": store.pending_path }),
    ))
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
fn load_pending(store: &Store, binding: &Binding) -> Result<Response, String> {
    let value = store.read_envelope(&store.pending_path, &[1, PENDING_VERSION])?;
    if !matches!(
        value.get("version").and_then(Value::as_i64),
        Some(1 | PENDING_VERSION)
    ) {
        return Err("corrupted".into());
    }
    if !binding.install_id.is_empty()
        && value.get("installId").and_then(Value::as_str) != Some(&binding.install_id)
    {
        return Err("envelope_binding_mismatch".into());
    }
    let idp_mismatch = (!binding.issuer.is_empty()
        && value.get("issuer").and_then(Value::as_str) != Some(&binding.issuer))
        || (!binding.client_id.is_empty()
            && value.get("clientId").and_then(Value::as_str) != Some(&binding.client_id));
    let hints = if idp_mismatch {
        vec![]
    } else {
        string_list(&value, "idTokenHints", "idToken")
    };
    let cookies = string_list(&value, "sessionCookies", "sessionCookie");
    let inspect = value
        .get("inspectCurrentSession")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || value
            .get("localSessionUnknown")
            .and_then(Value::as_bool)
            .unwrap_or(false);
    let clear = value
        .get("credentialClearRequired")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !idp_mismatch && hints.is_empty() && cookies.is_empty() && !inspect && !clear {
        return Err("corrupted".into());
    }
    let hint = hints.first().cloned();
    Ok(Response::success(
        json!({ "pending": { "revision": value.get("revision").and_then(Value::as_i64).filter(|v| *v > 0).unwrap_or(1), "idTokenHints": hints, "sessionCookies": cookies, "inspectCurrentSession": inspect, "credentialClearRequired": clear, "idpBindingMismatch": idp_mismatch, "idToken": hint, "sessionCookie": cookies.first(), "localSessionUnknown": inspect } }),
    ))
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
fn string_list(value: &Value, key: &str, legacy: &str) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(array) = value.get(key).and_then(Value::as_array) {
        for s in array.iter().filter_map(Value::as_str) {
            if !s.is_empty() && !out.iter().any(|v| v == s) {
                out.push(s.to_string());
            }
        }
    }
    if let Some(s) = value.get(legacy).and_then(Value::as_str) {
        if !s.is_empty() && !out.iter().any(|v| v == s) {
            out.push(s.to_string());
        }
    }
    out
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
fn remove_file(path: &Path, failure: &str) -> Result<Response, String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(Response::success(json!({}))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Response::success(json!({}))),
        Err(_) => Err(failure.into()),
    }
}

#[cfg(windows)]
fn harden_acl(path: &Path) -> std::io::Result<()> {
    use codevalanche_process_supervisor::windows_process::{output_hidden, status_hidden, SystemTool};
    let identity = output_hidden(&mut SystemTool::Whoami.command()?)
        .and_then(|output| {
            if output.status.success() {
                Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
            } else {
                Err(std::io::Error::other("whoami failed"))
            }
        })?;
    if identity.is_empty() {
        return Err(std::io::Error::other("current user identity unavailable"));
    }
    let grant = format!("{identity}:(F)");
    let mut command = SystemTool::Icacls.command()?;
    command
        .arg(path)
        .args(["/inheritance:r", "/grant:r", &grant])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    let status = status_hidden(&mut command)?;
    if !status.success() {
        return Err(std::io::Error::other("credential ACL hardening failed"));
    }
    Ok(())
}

#[cfg(windows)]
fn master_key(user_data: &Path) -> Result<Option<[u8; 32]>, String> {
    let path = user_data.join("Local State");
    if !path.exists() {
        return Ok(None);
    }
    let value: Value =
        serde_json::from_slice(&fs::read(&path).map_err(|_| "local_state_read_failed")?)
            .map_err(|_| "local_state_corrupted")?;
    let encoded = value
        .pointer("/os_crypt/encrypted_key")
        .and_then(Value::as_str)
        .ok_or("local_state_key_missing")?;
    let bytes = STANDARD
        .decode(encoded)
        .map_err(|_| "local_state_key_invalid")?;
    if !bytes.starts_with(b"DPAPI") {
        return Err("local_state_key_invalid".into());
    }
    let clear = dpapi_unprotect(&bytes[5..])?;
    Ok(Some(
        clear.try_into().map_err(|_| "local_state_key_invalid")?,
    ))
}

#[cfg(windows)]
fn encrypt_v10(
    user_data: &Path,
    _application_name: &str,
    plaintext: Vec<u8>,
) -> Result<String, String> {
    // A `Local State` key that can no longer be opened (Windows account
    // password reset, damaged file) seals nothing: the credential is then
    // protected by DPAPI directly, the form used where no `Local State` exists.
    if let Some(key) = master_key(user_data).unwrap_or(None) {
        let mut out = b"v10".to_vec();
        let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| "encryption_failed")?;
        let mut nonce = [0u8; 12];
        rand::rngs::OsRng.fill_bytes(&mut nonce);
        let encrypted = cipher
            .encrypt(Nonce::from_slice(&nonce), plaintext.as_ref())
            .map_err(|_| "encryption_failed")?;
        out.extend(nonce);
        out.extend(encrypted);
        Ok(STANDARD.encode(out))
    } else {
        // Chromium's legacy Windows form is the raw DPAPI blob. A `v10`
        // prefix always means AES-GCM and therefore requires Local State.
        Ok(STANDARD.encode(dpapi_protect(&plaintext)?))
    }
}

#[cfg(windows)]
fn decrypt_v10(
    user_data: &Path,
    _application_name: &str,
    encoded: &str,
) -> Result<Vec<u8>, String> {
    let bytes = STANDARD.decode(encoded).map_err(|_| "decrypt_failed")?;
    if !bytes.starts_with(b"v10") {
        return dpapi_unprotect(&bytes);
    }
    let key = master_key(user_data)?.ok_or("local_state_key_missing")?;
    if bytes.len() < 3 + 12 + 16 {
        return Err("decrypt_failed".into());
    }
    Aes256Gcm::new_from_slice(&key)
        .map_err(|_| "decrypt_failed")?
        .decrypt(Nonce::from_slice(&bytes[3..15]), &bytes[15..])
        .map_err(|_| "decrypt_failed".into())
}

#[cfg(windows)]
fn dpapi_protect(bytes: &[u8]) -> Result<Vec<u8>, String> {
    dpapi(bytes, true)
}
#[cfg(windows)]
fn dpapi_unprotect(bytes: &[u8]) -> Result<Vec<u8>, String> {
    dpapi(bytes, false)
}

#[cfg(windows)]
fn dpapi(bytes: &[u8], protect: bool) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    let input = CRYPT_INTEGER_BLOB {
        cbData: bytes.len() as u32,
        pbData: bytes.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    let ok = unsafe {
        if protect {
            CryptProtectData(
                &input,
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                std::ptr::null_mut(),
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        }
    };
    if ok == 0 {
        return Err(if protect {
            "encryption_failed"
        } else {
            "decrypt_failed"
        }
        .into());
    }
    let result =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
    unsafe {
        LocalFree(output.pbData.cast());
    }
    Ok(result)
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn harden_acl(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))
}

#[cfg(target_os = "macos")]
fn encrypt_v10(
    _user_data: &Path,
    application_name: &str,
    plaintext: Vec<u8>,
) -> Result<String, String> {
    let password = platform_secrets::macos_safe_storage_password(application_name, true)?;
    Ok(STANDARD.encode(macos_encrypt_with_password(&password, &plaintext)?))
}

#[cfg(target_os = "macos")]
fn decrypt_v10(
    _user_data: &Path,
    application_name: &str,
    encoded: &str,
) -> Result<Vec<u8>, String> {
    let encrypted = STANDARD.decode(encoded).map_err(|_| "decrypt_failed")?;
    let password = platform_secrets::macos_safe_storage_password(application_name, false)?;
    macos_decrypt_with_password(&password, &encrypted)
}

#[cfg(any(target_os = "macos", all(test, windows)))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum KeychainError {
    Missing,
    Duplicate,
    Unavailable,
}

#[cfg(any(target_os = "macos", all(test, windows)))]
trait SafeStorageKeychain {
    fn find(&mut self, account: &str, service: &str) -> Result<Vec<u8>, KeychainError>;
    fn add(&mut self, account: &str, service: &str, password: &[u8]) -> Result<(), KeychainError>;
}

#[cfg(any(target_os = "macos", all(test, windows)))]
fn keychain_error_code(error: KeychainError) -> String {
    match error {
        KeychainError::Missing => "keychain_item_missing".into(),
        KeychainError::Duplicate | KeychainError::Unavailable => "keychain_unavailable".into(),
    }
}

#[cfg(any(target_os = "macos", all(test, windows)))]
fn nonempty_keychain_value(value: Vec<u8>) -> Result<Vec<u8>, String> {
    if value.is_empty() {
        Err("keychain_value_invalid".into())
    } else {
        Ok(value)
    }
}

/// The policy layer is independent of Security.framework so the race and error
/// decisions are covered by fake-keychain tests on Windows too. The service and
/// account deliberately keep Chromium/Electron's generic-password naming.
#[cfg(any(target_os = "macos", all(test, windows)))]
fn safe_storage_password_with_keychain<K, F>(
    application_name: &str,
    create: bool,
    keychain: &mut K,
    new_password: F,
) -> Result<Vec<u8>, String>
where
    K: SafeStorageKeychain,
    F: FnOnce() -> Vec<u8>,
{
    let account = application_name.trim();
    if account.is_empty() {
        return Err("application_name_missing".into());
    }
    let service = format!("{account} Safe Storage");
    match keychain.find(account, &service) {
        Ok(value) => nonempty_keychain_value(value),
        Err(KeychainError::Missing) if !create => Err("keychain_item_missing".into()),
        Err(KeychainError::Missing) => {
            let password = nonempty_keychain_value(new_password())?;
            match keychain.add(account, &service, &password) {
                Ok(()) => Ok(password),
                // Another process created the identical account/service pair.
                // Never update it: reread the winner instead.
                Err(KeychainError::Duplicate) => keychain
                    .find(account, &service)
                    .map_err(keychain_error_code)
                    .and_then(nonempty_keychain_value),
                Err(error) => Err(keychain_error_code(error)),
            }
        }
        Err(error) => Err(keychain_error_code(error)),
    }
}

#[cfg(target_os = "macos")]
mod macos_keychain {
    use super::{KeychainError, SafeStorageKeychain};
    use std::ffi::c_void;
    use std::ptr;

    type CFTypeRef = *const c_void;
    type CFStringRef = *const c_void;
    type CFDataRef = *const c_void;
    type CFMutableDictionaryRef = *mut c_void;
    type CFIndex = isize;
    type OSStatus = i32;

    const ERR_SEC_SUCCESS: OSStatus = 0;
    const ERR_SEC_DUPLICATE_ITEM: OSStatus = -25299;
    const ERR_SEC_ITEM_NOT_FOUND: OSStatus = -25300;
    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;

    #[link(name = "Security", kind = "framework")]
    extern "C" {
        static kSecClass: CFStringRef;
        static kSecClassGenericPassword: CFStringRef;
        static kSecAttrAccount: CFStringRef;
        static kSecAttrService: CFStringRef;
        static kSecReturnData: CFStringRef;
        static kSecValueData: CFStringRef;

        fn SecItemCopyMatching(query: CFTypeRef, result: *mut CFTypeRef) -> OSStatus;
        fn SecItemAdd(attributes: CFTypeRef, result: *mut CFTypeRef) -> OSStatus;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFBooleanTrue: CFTypeRef;
        fn CFStringCreateWithBytes(
            allocator: CFTypeRef,
            bytes: *const u8,
            num_bytes: CFIndex,
            encoding: u32,
            is_external_representation: u8,
        ) -> CFStringRef;
        fn CFDataCreate(allocator: CFTypeRef, bytes: *const u8, length: CFIndex) -> CFDataRef;
        fn CFDataGetLength(data: CFDataRef) -> CFIndex;
        fn CFDataGetBytePtr(data: CFDataRef) -> *const u8;
        fn CFDictionaryCreateMutable(
            allocator: CFTypeRef,
            capacity: CFIndex,
            key_callbacks: *const c_void,
            value_callbacks: *const c_void,
        ) -> CFMutableDictionaryRef;
        fn CFDictionarySetValue(
            dictionary: CFMutableDictionaryRef,
            key: *const c_void,
            value: *const c_void,
        );
        fn CFRelease(value: CFTypeRef);
    }

    struct CfValue(CFTypeRef);

    impl CfValue {
        unsafe fn new(value: CFTypeRef) -> Result<Self, KeychainError> {
            if value.is_null() {
                Err(KeychainError::Unavailable)
            } else {
                Ok(Self(value))
            }
        }

        fn as_raw(&self) -> CFTypeRef {
            self.0
        }
    }

    impl Drop for CfValue {
        fn drop(&mut self) {
            unsafe { CFRelease(self.0) };
        }
    }

    fn status_error(status: OSStatus) -> KeychainError {
        match status {
            ERR_SEC_ITEM_NOT_FOUND => KeychainError::Missing,
            ERR_SEC_DUPLICATE_ITEM => KeychainError::Duplicate,
            _ => KeychainError::Unavailable,
        }
    }

    unsafe fn cf_string(value: &str) -> Result<CfValue, KeychainError> {
        let length = CFIndex::try_from(value.len()).map_err(|_| KeychainError::Unavailable)?;
        CfValue::new(CFStringCreateWithBytes(
            ptr::null(),
            value.as_ptr(),
            length,
            K_CF_STRING_ENCODING_UTF8,
            0,
        ))
    }

    unsafe fn cf_data(value: &[u8]) -> Result<CfValue, KeychainError> {
        let length = CFIndex::try_from(value.len()).map_err(|_| KeychainError::Unavailable)?;
        CfValue::new(CFDataCreate(ptr::null(), value.as_ptr(), length))
    }

    unsafe fn generic_password_query(
        account: &str,
        service: &str,
        password: Option<&[u8]>,
        return_data: bool,
    ) -> Result<(CfValue, CfValue, CfValue, Option<CfValue>), KeychainError> {
        let dictionary =
            CfValue::new(
                CFDictionaryCreateMutable(ptr::null(), 0, ptr::null(), ptr::null()) as CFTypeRef,
            )?;
        let account = cf_string(account)?;
        let service = cf_string(service)?;
        CFDictionarySetValue(
            dictionary.as_raw() as CFMutableDictionaryRef,
            kSecClass,
            kSecClassGenericPassword,
        );
        CFDictionarySetValue(
            dictionary.as_raw() as CFMutableDictionaryRef,
            kSecAttrAccount,
            account.as_raw(),
        );
        CFDictionarySetValue(
            dictionary.as_raw() as CFMutableDictionaryRef,
            kSecAttrService,
            service.as_raw(),
        );
        if return_data {
            CFDictionarySetValue(
                dictionary.as_raw() as CFMutableDictionaryRef,
                kSecReturnData,
                kCFBooleanTrue,
            );
        }
        let password = match password {
            Some(value) => {
                let value = cf_data(value)?;
                CFDictionarySetValue(
                    dictionary.as_raw() as CFMutableDictionaryRef,
                    kSecValueData,
                    value.as_raw(),
                );
                Some(value)
            }
            None => None,
        };
        Ok((dictionary, account, service, password))
    }

    pub(super) struct MacSafeStorageKeychain;

    impl SafeStorageKeychain for MacSafeStorageKeychain {
        fn find(&mut self, account: &str, service: &str) -> Result<Vec<u8>, KeychainError> {
            unsafe {
                let (query, _account, _service, _password) =
                    generic_password_query(account, service, None, true)?;
                let mut result = ptr::null();
                let status = SecItemCopyMatching(query.as_raw(), &mut result);
                if status != ERR_SEC_SUCCESS {
                    return Err(status_error(status));
                }
                let result = CfValue::new(result)?;
                let length = CFDataGetLength(result.as_raw());
                if length < 0 {
                    return Err(KeychainError::Unavailable);
                }
                let length = usize::try_from(length).map_err(|_| KeychainError::Unavailable)?;
                if length == 0 {
                    return Ok(Vec::new());
                }
                let bytes = CFDataGetBytePtr(result.as_raw());
                if bytes.is_null() {
                    return Err(KeychainError::Unavailable);
                }
                Ok(std::slice::from_raw_parts(bytes, length).to_vec())
            }
        }

        fn add(
            &mut self,
            account: &str,
            service: &str,
            password: &[u8],
        ) -> Result<(), KeychainError> {
            unsafe {
                let (attributes, _account, _service, _password) =
                    generic_password_query(account, service, Some(password), false)?;
                let status = SecItemAdd(attributes.as_raw(), ptr::null_mut());
                if status == ERR_SEC_SUCCESS {
                    Ok(())
                } else {
                    Err(status_error(status))
                }
            }
        }
    }
}

#[cfg(any(target_os = "macos", test))]
fn macos_key(password: &[u8]) -> [u8; 16] {
    let mut key = [0u8; 16];
    pbkdf2::pbkdf2_hmac::<sha1::Sha1>(password, b"saltysalt", 1003, &mut key);
    key
}

#[cfg(any(target_os = "macos", test))]
fn macos_encrypt_with_password(password: &[u8], plaintext: &[u8]) -> Result<Vec<u8>, String> {
    use cbc::cipher::{block_padding::Pkcs7, BlockModeEncrypt, KeyIvInit};
    let key = macos_key(password);
    let iv = [b' '; 16];
    let mut buffer = plaintext.to_vec();
    let original_len = buffer.len();
    buffer.resize(original_len + 16, 0);
    let encrypted = cbc::Encryptor::<aes::Aes128>::new(&key.into(), &iv.into())
        .encrypt_padded::<Pkcs7>(&mut buffer, original_len)
        .map_err(|_| "encryption_failed")?;
    let mut out = b"v10".to_vec();
    out.extend_from_slice(encrypted);
    Ok(out)
}

#[cfg(any(target_os = "macos", test))]
fn macos_decrypt_with_password(password: &[u8], encrypted: &[u8]) -> Result<Vec<u8>, String> {
    use cbc::cipher::{block_padding::Pkcs7, BlockModeDecrypt, KeyIvInit};
    if !encrypted.starts_with(b"v10") {
        return Err("decrypt_failed".into());
    }
    let key = macos_key(password);
    let iv = [b' '; 16];
    let mut buffer = encrypted[3..].to_vec();
    let clear = cbc::Decryptor::<aes::Aes128>::new(&key.into(), &iv.into())
        .decrypt_padded::<Pkcs7>(&mut buffer)
        .map_err(|_| "decrypt_failed")?;
    Ok(clear.to_vec())
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
fn epoch_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
fn chrono_like_epoch_ms(value: &str) -> Result<i64, ()> {
    let parsed = time::OffsetDateTime::parse(value, &time::format_description::well_known::Rfc3339)
        .map_err(|_| ())?;
    Ok((parsed.unix_timestamp_nanos() / 1_000_000) as i64)
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[cfg(any(target_os = "macos", windows))]
    #[derive(Default)]
    struct FakeSafeStorageKeychain {
        reads: std::collections::VecDeque<Result<Vec<u8>, KeychainError>>,
        adds: std::collections::VecDeque<Result<(), KeychainError>>,
        add_attempts: usize,
    }

    #[cfg(any(target_os = "macos", windows))]
    impl SafeStorageKeychain for FakeSafeStorageKeychain {
        fn find(&mut self, _account: &str, _service: &str) -> Result<Vec<u8>, KeychainError> {
            self.reads.pop_front().expect("configured keychain read")
        }

        fn add(
            &mut self,
            _account: &str,
            _service: &str,
            _password: &[u8],
        ) -> Result<(), KeychainError> {
            self.add_attempts += 1;
            self.adds.pop_front().expect("configured keychain add")
        }
    }

    struct Scratch(PathBuf);
    impl Scratch {
        fn new(label: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "codevalanche-account-credential-{label}-{}-{}",
                std::process::id(),
                rand::random::<u64>()
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn request(root: &Path, operation: &str, payload: Option<Value>) -> Request {
        Request {
            operation: operation.into(),
            user_data_path: root.to_path_buf(),
            install_id: "install-a".into(),
            issuer: "https://issuer.example".into(),
            client_id: "desktop".into(),
            application_name: "Codevalanche Desktop".into(),
            account_ref: None,
            payload,
            now_ms: Some(1_800_000_000_000),
        }
    }

    #[cfg(any(target_os = "macos", windows))]
    #[test]
    fn keychain_reads_reject_an_empty_safe_storage_password() {
        let mut keychain = FakeSafeStorageKeychain {
            reads: [Ok(Vec::new())].into(),
            ..Default::default()
        };

        assert_eq!(
            safe_storage_password_with_keychain("creator-desktop", false, &mut keychain, || {
                b"unused".to_vec()
            }),
            Err("keychain_value_invalid".into())
        );
        assert_eq!(keychain.add_attempts, 0);
    }

    #[cfg(any(target_os = "macos", windows))]
    #[test]
    fn keychain_access_failures_are_not_treated_as_missing_items() {
        let mut keychain = FakeSafeStorageKeychain {
            reads: [Err(KeychainError::Unavailable)].into(),
            ..Default::default()
        };

        assert_eq!(
            safe_storage_password_with_keychain("creator-desktop", true, &mut keychain, || {
                b"new-password".to_vec()
            }),
            Err("keychain_unavailable".into())
        );
        assert_eq!(keychain.add_attempts, 0);
    }

    #[cfg(any(target_os = "macos", windows))]
    #[test]
    fn concurrent_keychain_creators_reread_the_winner_without_overwriting_it() {
        let mut keychain = FakeSafeStorageKeychain {
            reads: [Err(KeychainError::Missing), Ok(b"winner-password".to_vec())].into(),
            adds: [Err(KeychainError::Duplicate)].into(),
            ..Default::default()
        };

        assert_eq!(
            safe_storage_password_with_keychain("creator-desktop", true, &mut keychain, || {
                b"loser-password".to_vec()
            }),
            Ok(b"winner-password".to_vec())
        );
        assert_eq!(keychain.add_attempts, 1);
    }

    #[test]
    fn round_trip_is_encrypted_bound_and_non_plaintext() {
        let scratch = Scratch::new("roundtrip");
        let tokens = json!({ "refreshToken": "refresh-secret", "idToken": "id-secret", "identitySnapshot": { "sub": "subject-a", "email": "a@example.test" }, "lastOnlineAuthAt": "2026-08-01T10:00:00.000Z" });
        assert!(
            execute(request(&scratch.0, "save", Some(tokens)))
                .unwrap()
                .ok
        );
        let raw = fs::read_to_string(scratch.0.join("auth").join(TOKEN_FILE)).unwrap();
        assert!(!raw.contains("refresh-secret"));
        assert!(!raw.contains("a@example.test"));
        let loaded = execute(request(&scratch.0, "load", None)).unwrap();
        assert_eq!(loaded.data["tokens"]["refreshToken"], "refresh-secret");
        let acl = std::process::Command::new("icacls.exe")
            .arg(scratch.0.join("auth").join(TOKEN_FILE))
            .output()
            .unwrap();
        assert!(acl.status.success());
        assert!(!String::from_utf8_lossy(&acl.stdout).contains("(I)"));

        let mut foreign = request(&scratch.0, "load", None);
        foreign.install_id = "install-b".into();
        assert_eq!(execute(foreign).unwrap_err(), "envelope_binding_mismatch");
    }

    #[test]
    fn tamper_and_foreign_key_fail_closed() {
        let scratch = Scratch::new("tamper");
        let tokens =
            json!({ "refreshToken": "secret", "identitySnapshot": { "sub": "subject-a" } });
        execute(request(&scratch.0, "save", Some(tokens))).unwrap();
        let path = scratch.0.join("auth").join(TOKEN_FILE);
        let mut outer: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        let encrypted = outer["envelopeEncrypted"].as_str().unwrap();
        let mut bytes = STANDARD.decode(encrypted).unwrap();
        *bytes.last_mut().unwrap() ^= 1;
        outer["envelopeEncrypted"] = Value::String(STANDARD.encode(bytes));
        fs::write(&path, serde_json::to_vec(&outer).unwrap()).unwrap();
        assert_eq!(
            execute(request(&scratch.0, "load", None)).unwrap_err(),
            "decrypt_failed"
        );
    }

    #[test]
    fn legacy_v2_migrates_atomically_to_v3() {
        let scratch = Scratch::new("legacy");
        let binding = Binding {
            install_id: "install-a".into(),
            issuer: "https://issuer.example".into(),
            client_id: "desktop".into(),
        };
        let store = Store::new(&scratch.0, "Codevalanche Desktop").unwrap();
        let legacy = json!({ "version": 2, "installId": binding.install_id, "issuer": binding.issuer, "clientId": binding.client_id, "refreshToken": "legacy-secret", "identitySnapshot": { "sub": "subject-a" }, "lastOnlineAuthAt": "2026-08-01T10:00:00.000Z" });
        store
            .write_envelope(&store.token_path, 2, &legacy, "write")
            .unwrap();
        let loaded = execute(request(&scratch.0, "load", None)).unwrap();
        assert_eq!(loaded.data["migrated"], true);
        let outer: Value = serde_json::from_slice(&fs::read(&store.token_path).unwrap()).unwrap();
        assert_eq!(outer["version"], 3);
        let entries: Vec<_> = fs::read_dir(&store.auth_dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(entries, [store.token_path.file_name().unwrap().to_owned()]);
    }

    /// n10 poarta finală (REGULI-MAINTAINER-ACOPERIRE row 19): Maintainer's rule "a
    /// migration never logs anyone out", for the sign-in itself. A vault an
    /// older build wrote (v2) is read by this build as the same signed-in
    /// account, the same tokens, and stays signed in on every later start.
    #[test]
    fn n10_reguli_n10_maintainer_rules_vault_migration_keeps_the_sign_in() {
        let scratch = Scratch::new("n10-reguli-vault");
        let binding = Binding {
            install_id: "install-a".into(),
            issuer: "https://issuer.example".into(),
            client_id: "desktop".into(),
        };
        let store = Store::new(&scratch.0, "Codevalanche Desktop").unwrap();
        let legacy = json!({ "version": 2, "installId": binding.install_id, "issuer": binding.issuer, "clientId": binding.client_id, "refreshToken": "kept-secret", "idToken": "kept-id", "identitySnapshot": { "sub": "subject-a", "email": "a@example.test" }, "lastOnlineAuthAt": "2026-08-01T10:00:00.000Z" });
        store.write_envelope(&store.token_path, 2, &legacy, "write").unwrap();
        for start in ["first start after the update", "every later start"] {
            let loaded = execute(request(&scratch.0, "load", None)).unwrap_or_else(|e| panic!("{start}: signed out ({e})"));
            assert!(loaded.ok, "{start}");
            let tokens = &loaded.data["tokens"];
            assert_eq!(tokens["refreshToken"], "kept-secret", "{start}");
            assert_eq!(tokens["idToken"], "kept-id", "{start}");
            assert_eq!(tokens["identitySnapshot"]["sub"], "subject-a", "{start}");
            assert_eq!(tokens["lastOnlineAuthAt"], "2026-08-01T10:00:00.000Z", "{start}: no new sign-in needed");
        }
    }

    #[test]
    fn acl_failure_preserves_previous_vault() {
        let scratch = Scratch::new("acl-failure");
        let path = scratch.0.join("vault.json");
        fs::write(&path, b"previous-valid-vault").unwrap();
        let options = AtomicWriteOptions {
            preserve_permissions: false,
            ..AtomicWriteOptions::durable()
        };
        let result = replace_writable_file_with(
            &path,
            b"replacement",
            &options,
            &FsLimits::DEFAULT,
            |stage| {
                assert_eq!(fs::metadata(stage)?.len(), 0, "harden before writing credential bytes");
                Err(std::io::Error::other("synthetic ACL failure"))
            },
        );
        assert!(result.is_err());
        assert_eq!(fs::read(&path).unwrap(), b"previous-valid-vault");
        let entries: Vec<_> = fs::read_dir(&scratch.0)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(entries, [std::ffi::OsString::from("vault.json")]);
    }

    #[test]
    fn pending_inner_version_is_validated_and_v1_idp_drift_keeps_only_install_bound_cookies() {
        let scratch = Scratch::new("pending-versions");
        let store = Store::new(&scratch.0, "Codevalanche Desktop").unwrap();
        let invalid = json!({ "version": 99, "installId": "install-a" });
        store
            .write_envelope(&store.pending_path, 2, &invalid, "write")
            .unwrap();
        assert_eq!(
            execute(request(&scratch.0, "loadSignOutPending", None)).unwrap_err(),
            "corrupted"
        );

        let legacy = json!({ "version": 1, "installId": "install-a", "issuer": "https://old.example", "clientId": "old-client", "idToken": "old-id", "sessionCookie": "install-cookie", "localSessionUnknown": true });
        store
            .write_envelope(&store.pending_path, 1, &legacy, "write")
            .unwrap();
        let loaded = execute(request(&scratch.0, "loadSignOutPending", None)).unwrap();
        assert_eq!(loaded.data["pending"]["idpBindingMismatch"], true);
        assert_eq!(loaded.data["pending"]["idTokenHints"], json!([]));
        assert_eq!(
            loaded.data["pending"]["sessionCookies"],
            json!(["install-cookie"])
        );
    }

    #[test]
    fn rotation_list_select_clear_and_projection_validation_match_the_vault_contract() {
        let scratch = Scratch::new("operations");
        let tokens = |subject: &str, refresh: &str, roles: Value| {
            json!({
                "refreshToken": refresh,
                "identitySnapshot": { "sub": subject, "email": format!("{subject}@example.test"), "roles": roles }
            })
        };
        let first = execute(request(
            &scratch.0,
            "save",
            Some(tokens("a", "refresh-a1", json!(["admin", 7]))),
        ))
        .unwrap();
        let first_ref = first.data["accountRef"].as_str().unwrap().to_string();
        execute(request(
            &scratch.0,
            "save",
            Some(tokens("a", "refresh-a2", json!(["admin"]))),
        ))
        .unwrap();
        let second = execute(request(
            &scratch.0,
            "save",
            Some(tokens("b", "refresh-b", json!(["member"]))),
        ))
        .unwrap();
        let second_ref = second.data["accountRef"].as_str().unwrap().to_string();
        let listed = execute(request(&scratch.0, "list", None)).unwrap();
        assert_eq!(listed.data["accounts"].as_array().unwrap().len(), 2);
        assert_eq!(listed.data["activeAccountRef"], second_ref);
        assert_eq!(listed.data["accounts"][0]["roles"], json!(["admin"]));

        let mut select = request(&scratch.0, "select", None);
        select.account_ref = Some(first_ref.clone());
        execute(select).unwrap();
        assert_eq!(
            execute(request(&scratch.0, "load", None)).unwrap().data["tokens"]["refreshToken"],
            "refresh-a2"
        );
        execute(request(&scratch.0, "clear", None)).unwrap();
        let dormant = execute(request(&scratch.0, "list", None)).unwrap();
        assert_eq!(dormant.data["activeAccountRef"], Value::Null);
        assert_eq!(dormant.data["accounts"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn macos_electron_v10_vector_matches_chromium_pbkdf2_aes_cbc() {
        let encrypted =
            macos_encrypt_with_password(b"fixture-password", b"electron-macos-profile").unwrap();
        assert_eq!(
            STANDARD.encode(&encrypted),
            "djEw9kKIh1oj650FDO1S8Piw/oS7d6aUwY8nPAMpg2HkK40="
        );
        assert_eq!(
            macos_decrypt_with_password(b"fixture-password", &encrypted).unwrap(),
            b"electron-macos-profile"
        );
    }
}

#[cfg(all(test, any(windows, target_os = "linux")))]
#[path = "vault_recovery_tests.rs"]
mod vault_recovery_tests;

#[cfg(test)]
mod persisted_cbc_vectors {
    use super::*;
    use base64::engine::general_purpose::STANDARD;

    // Chromium safeStorage: PBKDF2-HMAC-SHA1, saltysalt, 1003 iterations,
    // AES-128-CBC, a space-filled IV, PKCS#7 padding and the v10 prefix.
    #[test]
    fn encrypt_matches_saved_electron_v10_ciphertext() {
        assert_eq!(
            STANDARD.encode(macos_encrypt_with_password(
                b"fixture-password", b"electron-macos-profile"
            ).unwrap()),
            "djEw9kKIh1oj650FDO1S8Piw/oS7d6aUwY8nPAMpg2HkK40="
        );
    }

    #[test]
    fn decrypt_reads_saved_electron_v10_ciphertext() {
        let saved = STANDARD.decode(
            "djEw9kKIh1oj650FDO1S8Piw/oS7d6aUwY8nPAMpg2HkK40="
        ).unwrap();
        assert_eq!(macos_decrypt_with_password(b"fixture-password", &saved).unwrap(),
            b"electron-macos-profile");
    }

    #[test]
    fn invalid_prefix_and_padding_are_refused() {
        assert!(macos_decrypt_with_password(b"fixture-password", b"v11").is_err());
        assert!(macos_decrypt_with_password(b"fixture-password", b"v10").is_err());
        assert!(macos_decrypt_with_password(b"fixture-password", b"v10truncated").is_err());
    }
}
