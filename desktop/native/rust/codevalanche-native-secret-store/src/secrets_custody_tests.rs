use super::*;
use crate::secrets_store::{read_store, store_path, STORE_FILE_NAME};
use std::path::PathBuf;

#[cfg(windows)]
fn inherited_compatibility_profile() -> tempfile::TempDir {
    use std::os::windows::process::CommandExt;
    let profile = tempfile::tempdir().expect("own synthetic profile");
    let status = std::process::Command::new("C:/Windows/System32/icacls.exe")
        .arg(profile.path())
        .args(["/grant", "*S-1-5-11:(OI)(CI)(RX)"])
        .creation_flags(0x08000000)
        .output()
        .expect("fixture parent ACL");
    assert!(status.status.success());
    assert!(mint_local_state(profile.path()).expect("fixture mint"));
    profile
}
#[cfg(windows)]
fn restore_fixture_inheritance(profile: &Path) {
    use std::os::windows::process::CommandExt;
    let key = local_state_path(profile);
    let status = std::process::Command::new("C:/Windows/System32/icacls.exe")
        .arg(&key)
        .arg("/reset")
        .creation_flags(0x08000000)
        .output()
        .expect("fixture key inheritance");
    assert!(status.status.success());
    let observed = super::super::private_acl::inspect_path(&key).unwrap();
    assert!(!observed.dacl_protected);
    assert!(observed
        .rules
        .iter()
        .any(|rule| rule.inherited && rule.sid == "S-1-5-11"));
}
#[cfg(windows)]
#[test]
fn legacy_inherited_local_state_boot_and_provider_secret_write_stay_compatible() {
    let profile = inherited_compatibility_profile();
    let original = std::fs::read(local_state_path(profile.path())).unwrap();
    restore_fixture_inheritance(profile.path());
    let custody =
        OsCryptCustody::open(profile.path()).expect("existing inherited Chromium key must open");
    let write =
        OsCryptCustody::open_or_mint(profile.path()).expect("existing inherited key must encrypt");
    let secret = "synthetic-legacy-provider-value";
    let entries = vec![super::super::secrets_store::StoredSecret::new(
        "openai".into(),
        write.encrypt_value(secret).unwrap(),
        None,
    )];
    super::super::secrets_store::write_store(profile.path(), &entries)
        .expect("actual provider store write");
    let read = super::super::secrets_store::read_store(profile.path()).unwrap();
    assert_eq!(custody.decrypt_blob(read[0].ciphertext()).unwrap(), secret);
    assert_eq!(
        std::fs::read(local_state_path(profile.path())).unwrap(),
        original
    );
    let observed =
        super::super::private_acl::inspect_path(&local_state_path(profile.path())).unwrap();
    assert!(
        !observed.dacl_protected,
        "legacy custody must not silently repair the global key ACL"
    );
}
#[cfg(windows)]
#[test]
fn legacy_cached_custody_does_not_reclassify_the_global_key_acl() {
    let profile = inherited_compatibility_profile();
    let custody = OsCryptCustody::open(profile.path()).unwrap();
    let encrypted = custody.encrypt_value("synthetic-cached-value").unwrap();
    restore_fixture_inheritance(profile.path());
    assert_eq!(
        custody.decrypt_blob(&encrypted).unwrap(),
        "synthetic-cached-value"
    );
    assert!(custody.encrypt_value("synthetic-next-value").is_ok());
}
/// The profile Electron wrote. Regenerate with
/// `npx electron --disable-gpu --no-sandbox
///  scratchpad/claude-fleet-20260830/agent-b/generate-secret-store-fixture.mjs`
/// and point `CODEVALANCHE_SECRET_STORE_FIXTURE` at the fixture directory.
fn fixture_profile() -> Option<PathBuf> {
    std::env::var("CODEVALANCHE_SECRET_STORE_FIXTURE")
        .ok()
        .map(|root| PathBuf::from(root).join("profile"))
        .filter(|profile| profile.join("Local State").is_file())
}

fn expected_plaintexts() -> serde_json::Value {
    let root = std::env::var("CODEVALANCHE_SECRET_STORE_FIXTURE").expect("fixture root");
    let raw =
        std::fs::read_to_string(PathBuf::from(root).join("expected.json")).expect("expected.json");
    serde_json::from_str(&raw).expect("expected.json is not JSON")
}

/// THE PIN. The shipped store is `auth/creator-desktop-secrets.json` — the
/// pre-rename basename, in an `auth` subdirectory.
///
/// This is pinned deliberately: "fixing" it to a codevalanche-* name would
/// make every already-installed build report no secrets configured, which
/// reads as a clean slate rather than as a lost credential store. That is
/// silent credential loss, and it would not fail loudly anywhere else.
#[test]
fn the_store_path_keeps_the_measured_pre_rename_basename() {
    assert_eq!(STORE_FILE_NAME, "creator-desktop-secrets.json");
    let resolved = store_path(Path::new("C:\\profile"));
    assert!(
        resolved.ends_with("auth/creator-desktop-secrets.json")
            || resolved.ends_with("auth\\creator-desktop-secrets.json")
    );
    // And the key is looked for beside the store, in the same root.
    assert_eq!(
        OsCryptCustody::key_source(Path::new("C:\\profile")),
        Path::new("C:\\profile").join("Local State")
    );
}

#[test]
fn custody_is_refused_with_a_typed_reason_when_there_is_no_profile() {
    let directory = tempfile::tempdir().expect("tempdir");
    let opened = OsCryptCustody::open(directory.path());
    if cfg!(windows) {
        // No `Local State` in an empty directory: the reason names the
        // missing key rather than reporting a decryption failure.
        assert_eq!(opened.err(), Some(CustodyError::KeyUnavailable));
    } else if cfg!(any(target_os = "macos", target_os = "linux")) {
        // An existing keyring item may open even when this profile has no
        // Local State. Native errors are key/service availability, not a
        // claim that the entire platform is unsupported.
        assert_ne!(opened.err(), Some(CustodyError::UnsupportedPlatform));
    } else {
        assert_eq!(opened.err(), Some(CustodyError::UnsupportedPlatform));
    }
}

#[test]
fn every_failure_step_has_its_own_code() {
    // A wrong key and a corrupt blob are different problems for a user.
    let codes = [
        CustodyError::KeyUnavailable.code(),
        CustodyError::KeyUnwrapFailed.code(),
        CustodyError::KeyMalformed.code(),
        CustodyError::NotOsCryptV10.code(),
        CustodyError::CiphertextMalformed.code(),
        CustodyError::DecryptionFailed.code(),
    ];
    let unique: std::collections::BTreeSet<&str> = codes.iter().copied().collect();
    assert_eq!(unique.len(), codes.len(), "two failure steps share a code");
    assert_eq!(
        CustodyError::UnsupportedPlatform.code(),
        "encryption_unavailable"
    );
}

#[test]
fn the_key_never_reaches_a_debug_line() {
    let Some(profile) = fixture_profile() else {
        return;
    };
    let Ok(custody) = OsCryptCustody::open(&profile) else {
        return;
    };
    let rendered = format!("{custody:?}");
    assert_eq!(rendered, "OsCryptCustody { key: <redacted> }");
    assert!(!rendered.contains("key: ["));
}

/// THE PROOF: decrypt what Electron's own `safeStorage` encrypted.
///
/// Without the fixture this asserts the framing constants instead of
/// skipping — the shape of an OSCrypt blob is knowable either way.
#[test]
fn custody_decrypts_the_secrets_electron_wrote() {
    let Some(profile) = fixture_profile() else {
        assert_eq!(OSCRYPT_PREFIX, b"v10");
        assert_eq!((NONCE_LEN, TAG_LEN, KEY_LEN), (12, 16, 32));
        return;
    };
    let custody = OsCryptCustody::open(&profile).expect("custody could not open the profile");
    let stored = read_store(&profile).expect("the Electron-written store did not parse");
    assert!(!stored.is_empty(), "the fixture store was empty");

    let expected = expected_plaintexts();
    let plaintexts = expected["plaintexts"].as_object().expect("plaintexts");
    assert!(plaintexts.len() >= 2, "the fixture covers too little");

    for secret in &stored {
        let decrypted = custody
            .decrypt_blob(secret.ciphertext())
            .unwrap_or_else(|error| panic!("{} failed to decrypt: {error:?}", secret.provider_id));
        let want = plaintexts
            .get(&secret.provider_id)
            .and_then(serde_json::Value::as_str)
            .unwrap_or_else(|| panic!("no expected plaintext for {}", secret.provider_id));
        assert_eq!(
            decrypted, want,
            "{} decrypted to the wrong value",
            secret.provider_id
        );
    }
}

/// A value this shell writes must be readable by the SAME key, in the same
/// framing an installed Electron build expects.
#[test]
fn a_value_this_shell_encrypts_round_trips_through_the_same_key() {
    let Some(profile) = fixture_profile() else {
        return;
    };
    let custody = OsCryptCustody::open(&profile).expect("custody");
    let plaintext = "sk-round-trip-fixture-0000000000";
    let blob = custody.encrypt_value(plaintext).expect("encrypt");

    assert!(
        blob.starts_with(OSCRYPT_PREFIX),
        "the framing drifted from v10"
    );
    assert!(blob.len() >= OSCRYPT_PREFIX.len() + NONCE_LEN + TAG_LEN);
    assert_eq!(custody.decrypt_blob(&blob).expect("decrypt"), plaintext);

    // A fresh nonce per value: two encryptions of the same plaintext must
    // not produce the same bytes. Nonce reuse under one AES-GCM key is a
    // catastrophic break, not a cosmetic one.
    let again = custody.encrypt_value(plaintext).expect("encrypt");
    assert_ne!(blob, again, "the nonce was reused across encryptions");
}

/// THE CUTOVER CONSTRAINT, demonstrated rather than asserted.
///
/// Two independently generated Electron profiles have different AES keys.
/// Custody opened against profile A must NOT decrypt profile B's store — and
/// must say so as a decryption failure, not as an empty or partial read.
///
/// This is the property behind "the Tauri shell must read the SAME
/// `Local State` from the SAME user-data directory": point it at the wrong
/// root and every stored provider key is unreadable. The failure is silent
/// at the product level, which is exactly why it is pinned here.
///
/// Generate the second profile with
/// `SECRET_FIXTURE_OUT=<dir>-other npx electron ... generate-secret-store-fixture.mjs`
/// and point `CODEVALANCHE_SECRET_STORE_FIXTURE_OTHER` at it.
#[test]
fn a_profile_from_another_user_data_root_decrypts_nothing() {
    let (Some(profile), Ok(other_root)) = (
        fixture_profile(),
        std::env::var("CODEVALANCHE_SECRET_STORE_FIXTURE_OTHER"),
    ) else {
        return;
    };
    let other = PathBuf::from(other_root).join("profile");
    if !other.join("Local State").is_file() {
        return;
    }

    let custody = OsCryptCustody::open(&profile).expect("custody for profile A");
    let foreign = read_store(&other).expect("profile B store");
    assert!(!foreign.is_empty(), "the second fixture store was empty");

    for secret in &foreign {
        // The blob is well-formed OSCrypt — it fails on the KEY, not the
        // framing, which is what makes this a profile-mismatch proof.
        assert!(secret.is_oscrypt_v10());
        assert_eq!(
            custody.decrypt_blob(secret.ciphertext()),
            Err(CustodyError::DecryptionFailed),
            "{} decrypted with the wrong profile's key",
            secret.provider_id
        );
    }

    // And the other profile's own custody reads its own store, so the
    // failure above is a mismatch and not a broken fixture.
    let other_custody = OsCryptCustody::open(&other).expect("custody for profile B");
    for secret in &foreign {
        assert!(
            other_custody.decrypt_blob(secret.ciphertext()).is_ok(),
            "profile B could not read its own {}",
            secret.provider_id
        );
    }
}

#[test]
fn a_tampered_or_foreign_blob_is_refused_rather_than_half_read() {
    let Some(profile) = fixture_profile() else {
        return;
    };
    let custody = OsCryptCustody::open(&profile).expect("custody");
    let blob = custody.encrypt_value("sk-tamper-fixture").expect("encrypt");

    // A flipped ciphertext byte must fail the GCM tag, not yield garbage.
    let mut tampered = blob.clone();
    let last = tampered.len() - 1;
    tampered[last] ^= 0x01;
    assert_eq!(
        custody.decrypt_blob(&tampered),
        Err(CustodyError::DecryptionFailed)
    );

    // A blob without the version prefix is refused BEFORE any decrypt
    // attempt: it was written by something else entirely.
    assert_eq!(
        custody.decrypt_blob(b"not-a-v10-blob-at-all"),
        Err(CustodyError::NotOsCryptV10)
    );
    // And one too short to hold a nonce and a tag.
    assert_eq!(
        custody.decrypt_blob(b"v10short"),
        Err(CustodyError::CiphertextMalformed)
    );
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[test]
fn native_custody_rejects_a_relative_profile_before_keyring_access() {
    assert_eq!(
        OsCryptCustody::open(Path::new("relative-profile")).err(),
        Some(CustodyError::KeyUnavailable)
    );
}
