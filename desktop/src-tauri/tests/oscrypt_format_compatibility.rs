//! OSCrypt FORMAT COMPATIBILITY: the secret store this shell writes is not a
//! private format.
//!
//! IGNORED BY DEFAULT — driven by
//! `scratchpad/claude-fleet-20260830/agent-b/electron-rollback-probe.mjs`, which
//! runs these two halves around a real Electron `safeStorage` call.
//!
//! Electron is no longer a shell we ship (owner decision, cutover 2026-08-30);
//! it is used here as an INDEPENDENT OSCrypt IMPLEMENTATION — a third-party
//! grader for a format that belongs to Chromium, not to us. That is why this
//! outlives the Electron shell: the profile at `%APPDATA%\creator-desktop`
//! holds keys under Chromium's OSCrypt v10, and any reader of that format — a
//! future tool, a migration, a support script — must be able to read what we
//! wrote, and we must be able to read what it writes.
//!
//! Both directions are covered:
//!
//! * `mint_and_write_for_electron` — this shell mints the OSCrypt key and
//!   writes the secret; the probe then asks an independent implementation to
//!   decrypt it.
//! * `read_back_what_electron_wrote` — the probe has that implementation
//!   encrypt a value into the same store; this shell decrypts it.
use std::path::PathBuf;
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

fn profile() -> PathBuf {
    PathBuf::from(
        std::env::var("CODEVALANCHE_ROLLBACK_PROFILE")
            .expect("CODEVALANCHE_ROLLBACK_PROFILE must name a disposable profile"),
    )
}

fn authority(user_data_path: &std::path::Path) -> SecurityStateAuthorityImpl {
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

#[test]
#[ignore = "half of the OSCrypt format-compatibility probe; run via electron-rollback-probe.mjs"]
fn mint_and_write_for_electron() {
    let user_data_path = profile();
    let value = std::env::var("CODEVALANCHE_ROLLBACK_VALUE").expect("value to store");
    let local_state = user_data_path.join("Local State");
    let existed = local_state.exists();

    let saved = authority(&user_data_path).invoke(
        "secrets.set",
        &json!({ "providerId": "anthropic", "value": value }),
    );
    assert_eq!(saved["ok"], json!(true), "the write failed: {saved}");
    assert!(local_state.is_file(), "no OSCrypt key exists after the write");
    println!(
        "rust_wrote provider=anthropic minted={}",
        if existed { "no (key already present)" } else { "yes" }
    );

    // Proof it is really encrypted, before Electron is asked to prove it can
    // decrypt: the plaintext must not be in the file.
    let raw = std::fs::read_to_string(secrets_store::store_path(&user_data_path)).expect("store");
    assert!(!raw.contains(&value), "the value was stored in clear");
}

#[test]
#[ignore = "half of the OSCrypt format-compatibility probe; run via electron-rollback-probe.mjs"]
fn read_back_what_electron_wrote() {
    let user_data_path = profile();
    let expected = std::env::var("CODEVALANCHE_ROLLBACK_EXPECT").expect("expected value");
    let provider =
        std::env::var("CODEVALANCHE_ROLLBACK_PROVIDER").unwrap_or_else(|_| "openai".to_owned());

    let custody = OsCryptCustody::open(&user_data_path).expect("custody opens the minted key");
    let stored = secrets_store::read_store(&user_data_path).expect("store reads");
    let entry = stored
        .iter()
        .find(|entry| entry.provider_id == provider)
        .unwrap_or_else(|| panic!("{provider} is not in the store"));
    assert!(
        entry.is_oscrypt_v10(),
        "Electron wrote a blob that is not OSCrypt v10"
    );
    assert_eq!(
        custody.decrypt_blob(entry.ciphertext()).expect("decrypt"),
        expected,
        "the shell could not read what Electron wrote"
    );
    println!("rust_read provider={provider} ok=true");

    // And the metadata surface still refuses to hand the value back.
    let listed = authority(&user_data_path).invoke("secrets.list", &Value::Null);
    assert_eq!(listed["ok"], json!(true));
    assert!(!listed.to_string().contains(&expected));
}
