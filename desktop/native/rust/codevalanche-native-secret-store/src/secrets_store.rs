//! The provider-secret store: on-disk format, vocabulary, and the custody seam.
//!
//! Ports the non-cryptographic half of the Electron `secrets-ipc.cjs` (deleted): the
//! format, the vocabulary, and the seam. The cryptographic half lives in
//! [`super::secrets_custody`] — split because what Electron actually writes
//! turned out to be the most important finding of this group. See "Custody".
//!
//! ## The store
//!
//! `<userData>/auth/creator-desktop-secrets.json`, two-space JSON — note the
//! pre-rename basename, which every installed build still uses:
//!
//! ```text
//! { "version": 1, "secrets": { "<providerId>": { "encryptedBase64", "createdAt" } } }
//! ```
//!
//! Write-only from the renderer's side: a value goes in, metadata comes out, and
//! a key value is never readable back across the boundary.
//!
//! ## Custody: what Electron actually writes, measured not assumed
//!
//! `secrets-ipc.cjs` takes injected `encryptString` / `decryptString`;
//! `main.cjs` supplies Electron's `safeStorage`. Electron's documentation says
//! safeStorage uses DPAPI on Windows. **The bytes say otherwise.** A blob
//! produced by Electron 42.7.1 on this machine begins `v10`, which is Chromium
//! OSCrypt:
//!
//! * value = `v10` (3 bytes) + 12-byte nonce + AES-256-GCM ciphertext + 16-byte tag
//! * key = `<userData>/Local State` -> `os_crypt.encrypted_key`, base64, prefixed
//!   `DPAPI` (5 bytes), the remainder DPAPI-wrapped
//!
//! DPAPI protects the KEY, not the value. Two consequences the cutover depends
//! on, neither of which is optional:
//!
//! 1. The Tauri shell must read the SAME `Local State` from the SAME user-data
//!    directory. It has no Chromium OSCrypt of its own, so a different profile
//!    path means every stored provider key becomes permanently unreadable.
//! 2. Decryption needs DPAPI (`CryptUnprotectData`) and AES-256-GCM. Both are
//!    now available, and [`super::secrets_custody::OsCryptCustody`] is the
//!    production implementation — verified against blobs Electron's own
//!    `safeStorage` wrote.
//!
//! Custody is real on Windows. Off Windows there is no DPAPI, so it keeps the
//! typed `encryption_unavailable` refusal rather than pretending. Reading a
//! store and reporting metadata needs no custody at all, and works everywhere.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

/// The file `secrets-ipc.cjs` writes, relative to the user-data root.
///
/// Note the directory AND the pre-rename basename: the shipped path is
/// `<userData>/auth/creator-desktop-secrets.json`. Assuming a renamed file here
/// would silently miss the store of every already-installed build.
pub const STORE_SUBDIR: &str = "auth";
pub const STORE_FILE_NAME: &str = "creator-desktop-secrets.json";
/// Chromium's key file, in the same user-data root.
pub const LOCAL_STATE_FILE_NAME: &str = "Local State";
/// The OSCrypt version prefix on every value Electron's safeStorage writes.
pub const OSCRYPT_PREFIX: &[u8] = b"v10";
/// The prefix on the wrapped key inside `Local State`.
pub const WRAPPED_KEY_PREFIX: &[u8] = b"DPAPI";

/// `CODEVALANCHE_DESKTOP_MAX_SECRET_VALUE_LENGTH` in secrets-ipc.cjs.
pub const MAX_SECRET_VALUE_LENGTH: usize = 8_192;

/// What custody is built on. Both landed in the crate; kept named so the
/// dependency is traceable from the code that needs it rather than only from a
/// commit message.
pub const CUSTODY_DEPENDENCIES: &[&str] = &[
    // CryptUnprotectData, to unwrap the AES key out of `Local State`.
    "windows-sys feature Win32_Security_Cryptography",
    // AES-256-GCM for the value itself. Never hand-rolled.
    "aes-gcm crate",
];

/// The refusal custody returns where there is no DPAPI to build it on.
pub const CUSTODY_UNAVAILABLE: &str = "encryption_unavailable";

/// The provider catalog and the env var each one populates. Mirrors
/// `CODEVALANCHE_DESKTOP_SECRET_PROVIDER_ENV_VARS`.
pub const PROVIDER_ENV_VARS: &[(&str, &str)] = &[
    ("anthropic", "ANTHROPIC_API_KEY"),
    ("openai", "OPENAI_API_KEY"),
    ("gemini", "GEMINI_API_KEY"),
    ("openrouter", "OPENROUTER_API_KEY"),
    ("deepseek", "DEEPSEEK_API_KEY"),
    ("grok", "XAI_API_KEY"),
    ("zai", "ZAI_API_KEY"),
    ("moonshot", "MOONSHOT_API_KEY"),
    ("meta", "META_API_KEY"),
    // Speech only: Groq transcribes dictation and the voice loop through
    // whisper-large-v3-turbo on its free tier. It is not a chat provider and
    // never appears in the model picker; the row exists so the user can save
    // the key once, in the same place as every other key.
    ("groq", "GROQ_API_KEY"),
];

pub fn is_provider_id(value: &str) -> bool {
    PROVIDER_ENV_VARS.iter().any(|(id, _)| *id == value)
}

/// Instance custody may support a family without a legacy default/env alias.
pub fn is_connection_provider_id(value: &str) -> bool {
    value == "openai-compatible-cloud" || is_provider_id(value)
}

pub fn env_var_for(provider_id: &str) -> Option<&'static str> {
    PROVIDER_ENV_VARS
        .iter()
        .find(|(id, _)| *id == provider_id)
        .map(|(_, env)| *env)
}

pub fn store_path(user_data_path: &Path) -> PathBuf {
    user_data_path.join(STORE_SUBDIR).join(STORE_FILE_NAME)
}

pub fn local_state_path(user_data_path: &Path) -> PathBuf {
    user_data_path.join(LOCAL_STATE_FILE_NAME)
}

/// One stored entry. The ciphertext never leaves this module as plaintext.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredSecret {
    pub provider_id: String,
    encrypted: Vec<u8>,
    pub created_at: Option<String>,
}

impl StoredSecret {
    /// The raw ciphertext, for a custody implementation to decrypt.
    pub fn ciphertext(&self) -> &[u8] {
        &self.encrypted
    }

    /// Whether the blob carries the OSCrypt version prefix Electron writes.
    ///
    /// Checked rather than assumed: a blob without it was written by something
    /// else, and handing it to an AES-GCM reader would be a decrypt attempt
    /// against a format nobody verified.
    pub fn is_oscrypt_v10(&self) -> bool {
        self.encrypted.starts_with(OSCRYPT_PREFIX)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StoreError {
    InvalidJson,
    InvalidVersion,
    InvalidShape,
    ReadFailed,
}

impl StoreError {
    /// The wire codes `secrets-ipc.cjs` already reports.
    pub fn code(self) -> &'static str {
        match self {
            Self::InvalidJson => "secret_store_invalid_json",
            Self::InvalidVersion => "secret_store_invalid_version",
            Self::InvalidShape => "secret_store_invalid_shape",
            Self::ReadFailed => "secret_store_read_failed",
        }
    }
}

/// Reads the store. An absent file is an EMPTY store, not a failure — that is
/// the state of every install that has never saved a key.
pub fn read_store(user_data_path: &Path) -> Result<Vec<StoredSecret>, StoreError> {
    let path = store_path(user_data_path);
    let raw = match fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err(StoreError::ReadFailed),
    };
    parse_store(&raw)
}

pub fn parse_store(raw: &str) -> Result<Vec<StoredSecret>, StoreError> {
    let parsed: Value = serde_json::from_str(raw).map_err(|_| StoreError::InvalidJson)?;
    if parsed.get("version") == Some(&json!(2)) {
        return super::connections_store::ConnectionStore::from_document(parsed)
            .and_then(|store| store.legacy_entries());
    }
    let object = parsed.as_object().ok_or(StoreError::InvalidShape)?;
    if object.get("version") != Some(&json!(1)) {
        return Err(StoreError::InvalidVersion);
    }
    let secrets = object
        .get("secrets")
        .and_then(Value::as_object)
        .ok_or(StoreError::InvalidShape)?;

    let mut stored = Vec::new();
    for (provider_id, entry) in secrets {
        // An unknown provider is dropped rather than refused: the catalog can
        // shrink between versions, and one stale entry must not make every
        // other key unreadable.
        if !is_provider_id(provider_id) {
            continue;
        }
        let entry = entry.as_object().ok_or(StoreError::InvalidShape)?;
        // Exactly the two keys the writer emits; an extra one is a shape nobody
        // declared.
        if entry
            .keys()
            .any(|key| key != "encryptedBase64" && key != "createdAt")
        {
            return Err(StoreError::InvalidShape);
        }
        let encoded = entry
            .get("encryptedBase64")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or(StoreError::InvalidShape)?;
        let encrypted = base64_decode(encoded).ok_or(StoreError::InvalidShape)?;
        let created_at = entry
            .get("createdAt")
            .and_then(Value::as_str)
            .map(str::to_owned);
        stored.push(StoredSecret {
            provider_id: provider_id.clone(),
            encrypted,
            created_at,
        });
    }
    stored.sort_by(|left, right| left.provider_id.cmp(&right.provider_id));
    Ok(stored)
}

fn base64_decode(value: &str) -> Option<Vec<u8>> {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD.decode(value).ok()
}

/// The DPAPI-wrapped AES key, as it sits in `Local State`.
///
/// Returned as the WRAPPED bytes: unwrapping needs DPAPI, which this crate
/// cannot call yet. Locating and validating it is still worth doing, because it
/// is what proves the profile the shell is pointed at can decrypt at all.
pub fn read_wrapped_key(user_data_path: &Path) -> Result<Vec<u8>, StoreError> {
    let raw =
        fs::read_to_string(local_state_path(user_data_path)).map_err(|_| StoreError::ReadFailed)?;
    let parsed: Value = serde_json::from_str(&raw).map_err(|_| StoreError::InvalidJson)?;
    let encoded = parsed
        .get("os_crypt")
        .and_then(|section| section.get("encrypted_key"))
        .and_then(Value::as_str)
        .ok_or(StoreError::InvalidShape)?;
    let wrapped = base64_decode(encoded).ok_or(StoreError::InvalidShape)?;
    if !wrapped.starts_with(WRAPPED_KEY_PREFIX) {
        return Err(StoreError::InvalidShape);
    }
    Ok(wrapped[WRAPPED_KEY_PREFIX.len()..].to_vec())
}

/// Decrypts one stored value. No production implementation exists yet.
pub trait SecretCustody: Send + Sync {
    fn decrypt(&self, ciphertext: &[u8]) -> Option<String>;
    fn encrypt(&self, plaintext: &str) -> Option<Vec<u8>>;
}

/// The metadata answer for `secrets.list`.
///
/// Metadata only, and deliberately never a value: the bridge is write-only, and
/// the renderer's whole contract with it is that a key it saved cannot be read
/// back out.
pub fn list_metadata(stored: &[StoredSecret]) -> Value {
    let secrets: Vec<Value> = stored
        .iter()
        .filter_map(|secret| {
            let env_var = env_var_for(&secret.provider_id)?;
            use crate::inventory_display::{InventoryReference, InventoryRow};
            let reference = InventoryReference {
                uri: format!("codevalanche-secret://{}", secret.provider_id),
                backend: "encrypted_local".into(),
            };
            Some(InventoryRow {
                provider_id: secret.provider_id.clone(),
                env_var: env_var.into(),
                reference: reference.into_json(),
                created_at: secret.created_at.clone(),
            }.into_json())
        })
        .collect();
    crate::inventory_display::InventoryDisplay { ok: true, secrets }.into_json()
}

/// Validates a `secrets.set` request the way the main process does — bounds in
/// the process that actually writes, so a renderer cannot commit an unbounded
/// value by skipping whatever the dialog validates.
pub fn validate_set(provider_id: &str, value: &str) -> Result<(), &'static str> {
    if !is_provider_id(provider_id) {
        return Err("unknown_provider");
    }
    if value.is_empty() {
        return Err("empty_secret");
    }
    if value.encode_utf16().count() > MAX_SECRET_VALUE_LENGTH {
        return Err("secret_too_large");
    }
    Ok(())
}

pub fn validate_connection_set(provider_id: &str, value: &str) -> Result<(), &'static str> {
    if provider_id != "openai-compatible-cloud" { return validate_set(provider_id, value); }
    if value.is_empty() { return Err("empty_secret"); }
    if value.encode_utf16().count() > MAX_SECRET_VALUE_LENGTH { return Err("secret_too_large"); }
    Ok(())
}

/// The refusal for a platform with no DPAPI. On Windows custody is real, so
/// this is not the answer there.
pub fn custody_refusal() -> Value {
    json!({ "ok": false, "error": CUSTODY_UNAVAILABLE })
}

/// The provider environment the SIDECAR is spawned with.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SecretEnvironment {
    /// `ANTHROPIC_API_KEY` → the decrypted value.
    pub env: BTreeMap<String, String>,
    /// Which providers contributed, for the boot log. Ids, never values.
    pub providers: Vec<String>,
    /// `decrypt_failed:<providerId>` per entry that would not open.
    pub errors: Vec<String>,
}

/// `resolveCodevalancheDesktopSecretEnv`: decrypts the store into the provider
/// environment variables the sidecar reads.
///
/// This is how a saved key actually reaches a provider: Electron layers these
/// onto the sidecar's spawn environment at boot and again after every secret
/// mutation. An entry that will not decrypt is REPORTED rather than skipped
/// silently — the caller refuses the whole reload when `errors` is non-empty,
/// because a partial environment is one where some provider quietly has no key.
///
/// An unknown provider id is skipped: the catalog can shrink between versions,
/// and one stale entry must not cost every other provider its key.
pub fn resolve_secret_environment(
    stored: &[StoredSecret],
    custody: &dyn SecretCustody,
) -> SecretEnvironment {
    let mut resolved = SecretEnvironment::default();
    for entry in stored {
        let Some(env_var) = env_var_for(&entry.provider_id) else {
            continue;
        };
        match custody.decrypt(entry.ciphertext()) {
            // An empty value is not a key; it is treated as absent, exactly as
            // the `.cjs` length check does.
            Some(value) if !value.is_empty() => {
                resolved.env.insert(env_var.to_owned(), value);
                resolved.providers.push(entry.provider_id.clone());
            }
            Some(_) => {}
            None => resolved
                .errors
                .push(format!("decrypt_failed:{}", entry.provider_id)),
        }
    }
    resolved
}

impl StoredSecret {
    /// Builds an entry for writing. `encrypted` is ciphertext the custody layer
    /// produced; this module never sees a plaintext value.
    pub fn new(provider_id: String, encrypted: Vec<u8>, created_at: Option<String>) -> Self {
        Self {
            provider_id,
            encrypted,
            created_at,
        }
    }
}

/// Why a write did not happen. Both map to codes `secrets-ipc.cjs` already
/// reports; they are distinct so a permission failure is never mistaken for a
/// disk failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WriteError {
    PermissionFailed,
    WriteFailed,
}

impl WriteError {
    pub fn code(self) -> &'static str {
        match self {
            Self::PermissionFailed => "secret_store_permission_failed",
            Self::WriteFailed => "secret_store_write_failed",
        }
    }
}

/// Serializes the store in the shape the `.cjs` writer produces.
///
/// `JSON.stringify({ version: 1, secrets }, null, 2)`: two-space indent,
/// `version: 1`, and per entry exactly `encryptedBase64` plus an optional
/// `createdAt`. Electron reads this same file, so the SHAPE is not ours to
/// modernise.
///
/// The KEY ORDER differs and that is deliberate: `serde_json`'s map is
/// BTreeMap-backed and sorts, so this emits `secrets` before `version` where
/// `JSON.stringify` emits insertion order. JSON object order carries no meaning
/// and both readers look keys up by name — hand-rolling a serializer to match
/// the ordering would add a parser to maintain for a cosmetic diff. Anything
/// that ever hashes this file would need to hash the stored TEXT, which is the
/// lesson the update audit chain already taught.
pub(super) fn render_store(entries: &[StoredSecret]) -> String {
    use base64::Engine as _;
    let mut secrets = serde_json::Map::new();
    for entry in entries {
        let mut record = serde_json::Map::new();
        record.insert(
            "encryptedBase64".into(),
            json!(base64::engine::general_purpose::STANDARD.encode(&entry.encrypted)),
        );
        // Written only when there is one, matching the `.cjs` spread.
        if let Some(created_at) = &entry.created_at {
            record.insert("createdAt".into(), json!(created_at));
        }
        secrets.insert(entry.provider_id.clone(), Value::Object(record));
    }
    let mut document = serde_json::Map::new();
    document.insert("version".into(), json!(1));
    document.insert("secrets".into(), Value::Object(secrets));
    serde_json::to_string_pretty(&Value::Object(document)).unwrap_or_default()
}

/// Writes the store, but only onto paths proven to be owner-only.
///
/// The ORDER is the security property, and it is the `.cjs` order:
///
/// 1. create the `auth` directory and make it owner-only, verifying the result;
/// 2. if a store file is already there, make it owner-only too — an existing
///    file keeps its own ACL through a rename, so a previously-loose file would
///    stay loose;
/// 3. write the new content to a temporary file;
/// 4. **make the TEMPORARY file owner-only before it is renamed into place** —
///    this is why the store is never briefly readable by anyone else;
/// 5. rename over the store, which is atomic.
///
/// Any step that cannot be verified aborts the write and removes the temporary
/// file. A store written without its permissions confirmed is exactly the silent
/// downgrade this whole path exists to prevent.
pub fn write_store(user_data_path: &Path, entries: &[StoredSecret]) -> Result<PathBuf, WriteError> {
    let existing_raw = match fs::read_to_string(store_path(user_data_path)) {
        Ok(raw) => Some(raw),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => return Err(WriteError::WriteFailed),
    };
    if let Some(raw) = existing_raw {
        let existing: Value = serde_json::from_str(&raw).map_err(|_| WriteError::WriteFailed)?;
        if existing.get("version") == Some(&json!(2)) || existing.get("connectionStoreVersion") == Some(&json!(2)) {
            let mut store = super::connections_store::ConnectionStore::from_document(existing)
                .map_err(|_| WriteError::WriteFailed)?;
            store.replace_legacy_entries(entries).map_err(|_| WriteError::WriteFailed)?;
            store.save(user_data_path)?;
            return Ok(store_path(user_data_path));
        }
        if existing.get("version") != Some(&json!(1)) { return Err(WriteError::WriteFailed); }
    }
    let document: Value = serde_json::from_str(&render_store(entries)).map_err(|_| WriteError::WriteFailed)?;
    write_document(user_data_path, &document)
}

/// Same ACL-verified atomic replacement for both schema versions. The v2
/// authority preserves the complete envelope; legacy writes cannot drop it.
pub fn write_document(user_data_path: &Path, document: &Value) -> Result<PathBuf, WriteError> {
    let store = store_path(user_data_path);
    let directory = store.parent().ok_or(WriteError::WriteFailed)?;
    fs::create_dir_all(directory).map_err(|_| WriteError::WriteFailed)?;

    super::private_acl::secure_private_path(directory, true)
        .map_err(|_| WriteError::PermissionFailed)?;
    // Serialize the existing-target permission check with the atomic replace.
    // Another POSIX writer must not unlink the verified inode during read-back.
    let _write_guard = crate::platform::secrets::lock_store_write(directory)
        .map_err(|_| WriteError::PermissionFailed)?;
    if store.exists() {
        super::private_acl::secure_private_path(&store, false)
            .map_err(|_| WriteError::PermissionFailed)?;
    }

    let rendered = serde_json::to_string_pretty(document).map_err(|_| WriteError::WriteFailed)?;
    let temporary = create_exclusive_temporary(&store, rendered.as_bytes())?;

    let cleanup = |error: WriteError| {
        let _ = fs::remove_file(&temporary);
        error
    };
    super::private_acl::secure_private_path(&temporary, false)
        .map_err(|_| cleanup(WriteError::PermissionFailed))?;
    replace_store(&temporary, &store).map_err(|_| cleanup(WriteError::WriteFailed))?;
    Ok(store)
}

/// Creates an unguessable, exclusive temporary file in the already-private
/// store directory. `create_new` ensures an existing link or file is never
/// opened, truncated, or adopted by a writer that did not create it.
fn create_exclusive_temporary(store: &Path, contents: &[u8]) -> Result<PathBuf, WriteError> {
    for _ in 0..16 {
        let temporary = store.with_file_name(format!(
            "{STORE_FILE_NAME}.{}.{}.tmp",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        // The canonical exclusive create writes, syncs and removes a torn file itself.
        match codevalanche_fs_atomic::atomic::create_new_file(&temporary, contents) {
            Ok(()) => return Ok(temporary),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(_) => return Err(WriteError::WriteFailed),
        }
    }
    Err(WriteError::WriteFailed)
}

#[cfg(windows)]
fn replace_store(temporary: &Path, store: &Path) -> std::io::Result<()> {
    // MoveFileExW(REPLACE_EXISTING | WRITE_THROUGH); the door waits out a
    // concurrent writer holding the store (sharing violation / access denied).
    codevalanche_fs_atomic::atomic::replace_entry(temporary, store)
}

#[cfg(not(windows))]
fn replace_store(temporary: &Path, store: &Path) -> std::io::Result<()> {
    codevalanche_fs_atomic::atomic::move_entry(temporary, store)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Barrier};
    use std::thread;
    use tempfile::tempdir;

    /// The fixture Electron actually wrote. Regenerate with
    /// `npx electron --disable-gpu --no-sandbox
    ///  scratchpad/claude-fleet-20260830/agent-b/generate-secret-store-fixture.mjs`
    /// and point `CODEVALANCHE_SECRET_STORE_FIXTURE` at the directory.
    fn fixture_dir() -> Option<PathBuf> {
        std::env::var("CODEVALANCHE_SECRET_STORE_FIXTURE")
            .ok()
            .map(PathBuf::from)
            .filter(|path| path.join("secrets.json").is_file())
    }

    #[test]
    fn the_provider_catalog_matches_the_shipped_env_vars() {
        // 9 since Meta joined the BYOK catalog under META_API_KEY; 10 with the
        // speech-only Groq slot (GROQ_API_KEY, 2026-09-06).
        assert_eq!(PROVIDER_ENV_VARS.len(), 10);
        assert_eq!(env_var_for("groq"), Some("GROQ_API_KEY"));
        assert_eq!(env_var_for("meta"), Some("META_API_KEY"));
        assert_eq!(env_var_for("anthropic"), Some("ANTHROPIC_API_KEY"));
        // `grok` stores under XAI_API_KEY — the id and the env var differ, and
        // getting that pair wrong silently starves the provider.
        assert_eq!(env_var_for("grok"), Some("XAI_API_KEY"));
        assert_eq!(env_var_for("unknown"), None);
        assert!(is_provider_id("moonshot"));
        assert!(!is_provider_id("constructor"));
    }

    #[test]
    fn a_set_request_is_bounded_where_the_write_happens() {
        assert!(validate_set("anthropic", "sk-live").is_ok());
        assert_eq!(validate_set("nope", "sk-live"), Err("unknown_provider"));
        assert_eq!(validate_set("anthropic", ""), Err("empty_secret"));
        assert_eq!(
            validate_set("anthropic", &"x".repeat(MAX_SECRET_VALUE_LENGTH + 1)),
            Err("secret_too_large")
        );
    }

    #[test]
    fn an_absent_store_is_empty_not_a_failure() {
        let directory = tempdir().expect("tempdir");
        assert_eq!(read_store(directory.path()), Ok(Vec::new()));
    }

    #[test]
    fn serialized_complete_store_writes_remain_exact_and_owner_only() {
        let profile = tempdir().expect("tempdir");
        #[cfg(unix)]
        let owner = {
            use std::os::unix::fs::MetadataExt;
            fs::metadata(profile.path()).expect("profile metadata").uid()
        };
        #[cfg(windows)]
        let owner = super::super::private_acl::CurrentUserSid::open().expect("current owner");

        // The product's set/delete authority holds its mutation mutex across
        // the complete read/modify/write. Exercise that serialized writer here.
        for index in 0..8 {
            let expected = vec![StoredSecret {
                provider_id: "anthropic".into(),
                encrypted: format!("v10-{index}").into_bytes(),
                created_at: None,
            }];
            let store = write_store(profile.path(), &expected).expect("write store");
            assert_eq!(store, store_path(profile.path()));
            assert_eq!(read_store(profile.path()), Ok(expected));
            for (path, directory) in [(store.parent().expect("auth directory"), true), (store.as_path(), false)] {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::{MetadataExt, PermissionsExt};
                    let metadata = fs::symlink_metadata(path).expect("private path metadata");
                    assert_eq!(metadata.is_dir(), directory);
                    assert!(!metadata.file_type().is_symlink());
                    assert_eq!(metadata.uid(), owner);
                    assert_eq!(metadata.permissions().mode() & 0o777, if directory { 0o700 } else { 0o600 });
                    if !directory {
                        assert_eq!(metadata.nlink(), 1);
                    }
                }
                #[cfg(windows)]
                {
                    let inspection = super::super::private_acl::inspect_path(path).expect("inspect private path");
                    assert!(super::super::private_acl::is_owner_only(&inspection, &owner.text, directory));
                }
            }
        }
        let leftovers = fs::read_dir(profile.path().join(STORE_SUBDIR))
            .expect("auth directory")
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .count();
        assert_eq!(leftovers, 0, "temporary files survived a successful write");
    }

    #[test]
    fn concurrent_writers_do_not_share_or_overwrite_a_temporary_file() {
        let profile = Arc::new(tempdir().expect("tempdir"));
        let store = store_path(profile.path());
        let directory = store.parent().expect("auth directory");
        fs::create_dir_all(directory).expect("create auth directory");
        super::super::private_acl::secure_private_path(directory, true)
            .expect("secure auth directory");

        // Complete store mutations are serialized by the product authority.
        // Test the concurrent temporary-file/publication contract separately:
        // inspecting an old store inode while another writer replaces it can
        // correctly fail the ACL guard when that old inode loses its last link.
        let barrier = Arc::new(Barrier::new(8));
        let workers = (0..8)
            .map(|index| {
                let store = store.clone();
                let barrier = Arc::clone(&barrier);
                thread::spawn(move || {
                    barrier.wait();
                    let expected = vec![StoredSecret {
                        provider_id: "anthropic".into(),
                        encrypted: format!("v10-{index}").into_bytes(),
                        created_at: None,
                    }];
                    let temporary = create_exclusive_temporary(&store, render_store(&expected).as_bytes())?;
                    super::super::private_acl::secure_private_path(&temporary, false)
                        .map_err(|_| WriteError::PermissionFailed)?;
                    Ok::<_, WriteError>((temporary, expected))
                })
            })
            .collect::<Vec<_>>();

        let temporary_files = workers.into_iter().map(|worker| {
            worker.join().expect("writer panicked").expect("create private temporary")
        }).collect::<Vec<_>>();
        let distinct = temporary_files.iter().map(|(path, _)| path)
            .collect::<std::collections::BTreeSet<_>>();
        assert_eq!(temporary_files.len(), 8);
        assert_eq!(distinct.len(), 8, "writers shared a temporary pathname");
        for (path, expected) in &temporary_files {
            let raw = fs::read_to_string(path).expect("complete temporary file");
            assert_eq!(parse_store(&raw), Ok(expected.clone()));
        }

        let barrier = Arc::new(Barrier::new(8));
        let workers = temporary_files.iter().map(|(temporary, _)| {
            let temporary = temporary.clone();
            let store = store.clone();
            let barrier = Arc::clone(&barrier);
            thread::spawn(move || {
                barrier.wait();
                replace_store(&temporary, &store)
            })
        }).collect::<Vec<_>>();
        for worker in workers {
            worker
                .join()
                .expect("writer panicked")
                .expect("write store");
        }
        assert_eq!(read_store(profile.path()).expect("read store").len(), 1);
        let observed = read_store(profile.path()).expect("complete published store");
        assert!(temporary_files.iter().any(|(_, expected)| observed == *expected),
            "the published store must equal one complete authored document");
        let leftovers = fs::read_dir(profile.path().join(STORE_SUBDIR))
            .expect("auth directory")
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .count();
        assert_eq!(leftovers, 0, "temporary files survived a successful write");
    }

    #[test]
    fn a_malformed_store_reports_the_shipped_error_codes() {
        assert_eq!(
            parse_store("not json").unwrap_err().code(),
            "secret_store_invalid_json"
        );
        assert_eq!(
            parse_store(r#"{"version":2,"secrets":{}}"#)
                .unwrap_err()
                .code(),
            // v2 is now recognized; this fixture lacks its required envelope.
            "secret_store_invalid_shape"
        );
        assert_eq!(
            parse_store(r#"{"version":1}"#).unwrap_err().code(),
            "secret_store_invalid_shape"
        );
        // An entry carrying a field nobody declared is a widened shape.
        assert_eq!(
            parse_store(
                r#"{"version":1,"secrets":{"anthropic":{"encryptedBase64":"dg==","createdAt":null,"plaintext":"leak"}}}"#
            )
            .unwrap_err()
            .code(),
            "secret_store_invalid_shape"
        );
    }

    #[test]
    fn an_unknown_provider_entry_does_not_poison_the_rest_of_the_store() {
        let stored = parse_store(
            r#"{"version":1,"secrets":{"anthropic":{"encryptedBase64":"djEwYWJj","createdAt":"2026-08-30T12:00:00.000Z"},"retired_provider":{"encryptedBase64":"eHl6"}}}"#,
        )
        .expect("parse");
        assert_eq!(stored.len(), 1);
        assert_eq!(stored[0].provider_id, "anthropic");
    }

    #[test]
    fn listed_metadata_never_carries_a_value() {
        let stored = parse_store(
            r#"{"version":1,"secrets":{"anthropic":{"encryptedBase64":"djEwc2VjcmV0","createdAt":"2026-08-30T12:00:00.000Z"}}}"#,
        )
        .expect("parse");
        let listed = list_metadata(&stored);
        let rendered = listed.to_string();
        assert!(rendered.contains("codevalanche-secret://anthropic"));
        assert!(rendered.contains("ANTHROPIC_API_KEY"));
        // Neither the ciphertext nor anything derived from it may appear.
        assert!(!rendered.contains("djEwc2VjcmV0"));
        assert!(!rendered.contains("encryptedBase64"));
        assert_eq!(
            listed["secrets"][0].as_object().map(|entry| entry.len()),
            Some(4)
        );
    }

    #[test]
    fn custody_is_refused_with_the_reason_and_the_named_dependencies() {
        let refusal = custody_refusal();
        assert_eq!(refusal["ok"], json!(false));
        assert_eq!(refusal["error"], json!(CUSTODY_UNAVAILABLE));
        // Custody is real on Windows; this refusal is what a platform without
        // DPAPI gets. The dependencies stay named so the requirement is
        // traceable from the code rather than only from a commit message.
        assert_eq!(CUSTODY_DEPENDENCIES.len(), 2);
        assert!(CUSTODY_DEPENDENCIES
            .iter()
            .any(|dependency| dependency.contains("Win32_Security_Cryptography")));
        assert!(CUSTODY_DEPENDENCIES
            .iter()
            .any(|dependency| dependency.contains("aes-gcm")));
    }

    /// PARITY against a store Electron's own `safeStorage` wrote.
    ///
    /// Without the fixture this asserts the format constants instead of
    /// skipping — the shape of an OSCrypt blob is knowable either way.
    #[test]
    fn the_store_electron_wrote_parses_and_is_oscrypt_keyed_from_local_state() {
        let Some(fixture) = fixture_dir() else {
            assert_eq!(OSCRYPT_PREFIX, b"v10");
            assert_eq!(WRAPPED_KEY_PREFIX, b"DPAPI");
            return;
        };
        let stored = read_store(&fixture).expect("the Electron-written store did not parse");
        assert!(!stored.is_empty(), "the fixture store was empty");
        for secret in &stored {
            assert!(is_provider_id(&secret.provider_id));
            // THE FINDING: safeStorage on Windows does not write a raw DPAPI
            // blob. It writes Chromium OSCrypt AES-256-GCM.
            assert!(
                secret.is_oscrypt_v10(),
                "{} is not an OSCrypt v10 blob; the custody assumption changed",
                secret.provider_id
            );
            // v10 + 12-byte nonce + at least a 16-byte tag.
            assert!(secret.ciphertext().len() > 3 + 12 + 16);
        }

        // And the key that would decrypt them is in the SAME profile. This is
        // the cutover requirement: a Tauri shell pointed at a different
        // user-data directory cannot read any of these.
        let wrapped = read_wrapped_key(&fixture.join("profile"))
            .expect("Local State carried no os_crypt.encrypted_key");
        assert!(wrapped.len() > 32, "the wrapped key is implausibly short");
    }
}

// Exact BASE 1.0.1 parser from af922978a54c392934dc9dba5598d5cf5cf67dd4;
// renamed here only. It never calls the new parser.
#[cfg(test)]
pub(crate) fn base_1_0_1_parse_store(raw: &str) -> Result<Vec<StoredSecret>, StoreError> {
    let parsed: Value = serde_json::from_str(raw).map_err(|_| StoreError::InvalidJson)?;
    let object = parsed.as_object().ok_or(StoreError::InvalidShape)?;
    if object.get("version") != Some(&json!(1)) {
        return Err(StoreError::InvalidVersion);
    }
    let secrets = object
        .get("secrets")
        .and_then(Value::as_object)
        .ok_or(StoreError::InvalidShape)?;

    let mut stored = Vec::new();
    for (provider_id, entry) in secrets {
        // An unknown provider is dropped rather than refused: the catalog can
        // shrink between versions, and one stale entry must not make every
        // other key unreadable.
        if !is_provider_id(provider_id) {
            continue;
        }
        let entry = entry.as_object().ok_or(StoreError::InvalidShape)?;
        // Exactly the two keys the writer emits; an extra one is a shape nobody
        // declared.
        if entry
            .keys()
            .any(|key| key != "encryptedBase64" && key != "createdAt")
        {
            return Err(StoreError::InvalidShape);
        }
        let encoded = entry
            .get("encryptedBase64")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or(StoreError::InvalidShape)?;
        let encrypted = base64_decode(encoded).ok_or(StoreError::InvalidShape)?;
        let created_at = entry
            .get("createdAt")
            .and_then(Value::as_str)
            .map(str::to_owned);
        stored.push(StoredSecret {
            provider_id: provider_id.clone(),
            encrypted,
            created_at,
        });
    }
    stored.sort_by(|left, right| left.provider_id.cmp(&right.provider_id));
    Ok(stored)
}
