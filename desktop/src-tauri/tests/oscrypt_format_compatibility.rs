//! OSCrypt FORMAT COMPATIBILITY: the secret store this shell writes is not a
//! private format.
//!
//! Electron is no longer a shell we ship (owner decision, cutover 2026-08-30).
//! The profile at `%APPDATA%\creator-desktop` still holds keys under
//! Chromium's OSCrypt v10, and any reader of that format — a future tool, a
//! migration, a support script — must be able to read what we wrote, and we
//! must be able to read what it writes. This was first graded by a real
//! Electron `safeStorage` call driven from a scratch script outside the
//! repository; the grader here is a second implementation written straight
//! from the format, with the operating system's DPAPI and AES-256-GCM:
//!
//! ```text
//! Local State: os_crypt.encrypted_key = base64("DPAPI" ++ CryptProtectData(key[32]))
//! value       = "v10" ++ nonce[12] ++ AES-256-GCM(plaintext) ++ tag[16]
//! ```
//!
//! Both directions are covered:
//!
//! * `mint_and_write` — this shell mints the OSCrypt key and writes the
//!   secret; the independent reader then decrypts it.
//! * `read_back` — the independent writer encrypts a value into the same
//!   store; this shell decrypts it.
#![cfg(windows)]

use std::path::Path;
use std::sync::Arc;

use serde_json::{json, Value};

use codevalanche_desktop_shell::commands::authorities::safe_reset::{
    SafeResetAuthorityImpl, SafeResetConfig, SafeResetRoots,
};
use codevalanche_desktop_shell::commands::authorities::secrets_custody::OsCryptCustody;
use codevalanche_desktop_shell::commands::authorities::secrets_store;
use codevalanche_desktop_shell::commands::authorities::security_state::{
    restart_required_reloader, unknown_sidecar_state, SecurityStateAuthorityImpl,
    SecurityStateConfig,
};

fn authority(user_data_path: &Path) -> SecurityStateAuthorityImpl {
    SecurityStateAuthorityImpl::new(SecurityStateConfig {
        user_data_path: user_data_path.to_path_buf(),
        safe_reset: Arc::new(SafeResetAuthorityImpl::new(SafeResetConfig::unavailable(
            SafeResetRoots {
                state_root: user_data_path.to_path_buf(),
                workspace_storage_root: user_data_path.join(".creator-workspaces"),
                allowed_external_roots: Vec::new(),
                legacy_settings: None,
            },
        ))),
        sidecar_state: unknown_sidecar_state(),
        reload_secrets: restart_required_reloader(),
    })
}

fn mint_and_write(user_data_path: &Path, value: &str) {
    let local_state = user_data_path.join("Local State");
    let existed = local_state.exists();

    let saved = authority(user_data_path).invoke(
        "secrets.set",
        &json!({ "providerId": "anthropic", "value": value }),
    );
    assert_eq!(saved["ok"], json!(true), "the write failed: {saved}");
    assert!(local_state.is_file(), "no OSCrypt key exists after the write");
    assert!(!existed, "the shell minted the key itself");

    // Proof it is really encrypted, before the independent reader is asked to
    // prove it can decrypt: the plaintext must not be in the file.
    let raw = std::fs::read_to_string(secrets_store::store_path(user_data_path)).expect("store");
    assert!(!raw.contains(value), "the value was stored in clear");
}

fn read_back(user_data_path: &Path, expected: &str, provider: &str) {
    let custody = OsCryptCustody::open(user_data_path).expect("custody opens the minted key");
    let stored = secrets_store::read_store(user_data_path).expect("store reads");
    let entry = stored
        .iter()
        .find(|entry| entry.provider_id == provider)
        .unwrap_or_else(|| panic!("{provider} is not in the store"));
    assert!(
        entry.is_oscrypt_v10(),
        "the independent writer wrote a blob that is not OSCrypt v10"
    );
    assert_eq!(
        custody.decrypt_blob(entry.ciphertext()).expect("decrypt"),
        expected,
        "the shell could not read what the independent writer wrote"
    );
    // And the metadata surface still refuses to hand the value back.
    let listed = authority(user_data_path).invoke("secrets.list", &Value::Null);
    assert_eq!(listed["ok"], json!(true));
    assert!(!listed.to_string().contains(expected));
}

/// The AES key from `Local State`, unwrapped by the operating system itself.
fn independent_key(user_data_path: &Path) -> Vec<u8> {
    use base64::Engine as _;
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{CryptUnprotectData, CRYPT_INTEGER_BLOB};

    let local_state: Value =
        serde_json::from_slice(&std::fs::read(user_data_path.join("Local State")).unwrap()).unwrap();
    let encoded = local_state["os_crypt"]["encrypted_key"].as_str().expect("os_crypt.encrypted_key");
    let wrapped = base64::engine::general_purpose::STANDARD.decode(encoded).unwrap();
    let wrapped = wrapped.strip_prefix(b"DPAPI").expect("the key carries the DPAPI prefix");
    let input = CRYPT_INTEGER_BLOB { cbData: wrapped.len() as u32, pbData: wrapped.as_ptr() as *mut u8 };
    let mut output = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
    // SAFETY: both blobs are valid for the call; the output buffer is
    // allocated by the system, copied out at once and released with LocalFree.
    let key = unsafe {
        assert_ne!(
            CryptUnprotectData(&input, std::ptr::null_mut(), std::ptr::null(), std::ptr::null(),
                std::ptr::null(), 0, &mut output),
            0,
            "DPAPI unwraps the key for this user"
        );
        let key = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        LocalFree(output.pbData.cast());
        key
    };
    assert_eq!(key.len(), 32, "an AES-256 key");
    key
}

#[test]
fn the_store_is_read_and_written_as_plain_oscrypt_v10() {
    use aes_gcm::aead::{Aead, KeyInit};
    use aes_gcm::{Aes256Gcm, Nonce};
    use rand::RngCore as _;

    let scratch = tempfile::tempdir().unwrap();
    let profile = scratch.path().join("creator-desktop");
    std::fs::create_dir(&profile).unwrap();

    // This shell mints the key and writes; the independent reader decrypts.
    let sample = format!("sk-ant-format-probe-{:010}", 123456789);
    let value = sample.as_str();
    mint_and_write(&profile, value);
    let cipher = Aes256Gcm::new_from_slice(&independent_key(&profile)).unwrap();
    let stored = secrets_store::read_store(&profile).unwrap();
    let blob = stored.iter().find(|entry| entry.provider_id == "anthropic").unwrap().ciphertext();
    let body = blob.strip_prefix(b"v10").expect("the shell wrote OSCrypt v10");
    let (nonce, sealed) = body.split_at(12);
    let plain = cipher.decrypt(Nonce::from_slice(nonce), sealed).expect("the independent reader decrypts");
    assert_eq!(plain, value.as_bytes());

    // The independent writer encrypts under the same key; this shell reads it.
    let written = "sk-format-probe-written-elsewhere";
    let mut nonce = [0u8; 12];
    rand::rngs::OsRng.fill_bytes(&mut nonce);
    let mut blob = b"v10".to_vec();
    blob.extend_from_slice(&nonce);
    blob.extend_from_slice(&cipher.encrypt(Nonce::from_slice(&nonce), written.as_bytes()).unwrap());
    let mut entries = stored;
    entries.push(secrets_store::StoredSecret::new("openai".into(), blob, None));
    secrets_store::write_store(&profile, &entries).unwrap();
    read_back(&profile, written, "openai");
}
