//! The account vault on every platform that has one: the sign-in is kept, and a
//! vault that can never be opened again does not lock its owner out for good.
use super::*;
use base64::engine::general_purpose::STANDARD;

struct Profile(PathBuf);
impl Profile {
    fn new(label: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "codevalanche-vault-{label}-{}-{}",
            std::process::id(),
            rand::random::<u64>()
        ));
        fs::create_dir_all(&path).unwrap();
        Self(path)
    }
    fn call(&self, operation: &str, payload: Option<Value>) -> Result<Response, String> {
        self.call_at(operation, payload, None)
    }
    fn call_at(&self, operation: &str, payload: Option<Value>, now_ms: Option<i64>) -> Result<Response, String> {
        execute(Request {
            operation: operation.into(),
            user_data_path: self.0.clone(),
            install_id: "install-a".into(),
            issuer: "https://issuer.example".into(),
            client_id: "desktop".into(),
            application_name: "creator-desktop".into(),
            account_ref: None,
            payload,
            now_ms,
        })
    }
    fn vault(&self) -> PathBuf {
        self.0.join("auth").join(TOKEN_FILE)
    }
    fn refresh_token(&self) -> Value {
        self.call("load", None).unwrap().data["tokens"]["refreshToken"].clone()
    }
}
impl Drop for Profile {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn credential(subject: &str, refresh: &str) -> Value {
    json!({ "refreshToken": refresh, "identitySnapshot": { "sub": subject, "email": "a@example.test" }, "lastOnlineAuthAt": "2026-08-01T10:00:00.000Z" })
}

/// 1.1.86 to 1.1.90 on Linux: the browser sign-in succeeded and the save
/// answered `platform_unsupported`, so no account could ever be used there.
#[test]
fn a_sign_in_is_saved_sealed_and_survives_a_restart() {
    let profile = Profile::new("kept");
    assert!(!profile.call("load", None).is_ok_and(|answer| answer.ok), "nothing is stored on a fresh profile");
    assert!(profile.call("save", Some(credential("subject-a", "refresh-secret"))).unwrap().ok);
    let raw = fs::read_to_string(profile.vault()).unwrap();
    assert!(!raw.contains("refresh-secret") && !raw.contains("a@example.test"), "the credential is readable on disk");
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(fs::metadata(profile.vault()).unwrap().permissions().mode() & 0o077, 0, "others can read the vault");
    }
    assert_eq!(profile.refresh_token(), "refresh-secret");
    assert!(profile.call("clear", None).unwrap().ok);
    assert_eq!(profile.call("load", None).unwrap_err(), "missing");
}

#[test]
fn a_sign_in_replaces_a_vault_that_can_never_open_again_and_keeps_it_aside() {
    let damage: [(&str, fn(&Profile)); 2] = [
        ("damaged", |profile| fs::write(profile.vault(), b"{ half a file").unwrap()),
        ("sealed by a lost key", |profile| {
            let mut outer: Value = serde_json::from_slice(&fs::read(profile.vault()).unwrap()).unwrap();
            let mut sealed = STANDARD.decode(outer["envelopeEncrypted"].as_str().unwrap()).unwrap();
            *sealed.last_mut().unwrap() ^= 1;
            outer["envelopeEncrypted"] = json!(STANDARD.encode(sealed));
            fs::write(profile.vault(), outer.to_string()).unwrap();
        }),
    ];
    for (label, apply) in damage {
        let profile = Profile::new("damaged");
        profile.call("save", Some(credential("subject-a", "old"))).unwrap();
        apply(&profile);
        let unreadable = fs::read(profile.vault()).unwrap();
        assert!(profile.call("load", None).is_err(), "{label}: the damage did not take");
        profile
            .call("save", Some(credential("subject-b", "new")))
            .unwrap_or_else(|code| panic!("{label}: the sign-in was refused for good ({code})"));
        assert_eq!(profile.refresh_token(), "new", "{label}");
        let aside = profile.vault().with_extension("unreadable.json");
        assert_eq!(fs::read(aside).unwrap(), unreadable, "{label}: the old file was lost");
    }
}

#[test]
fn signing_out_of_an_unreadable_vault_completes() {
    let profile = Profile::new("sign-out");
    profile.call("save", Some(credential("subject-a", "old"))).unwrap();
    fs::write(profile.vault(), b"{ half a file").unwrap();
    assert!(profile.call("clear", None).unwrap().ok);
    assert!(!profile.vault().exists());
    profile.call("save", Some(credential("subject-a", "new"))).unwrap();
    assert_eq!(profile.refresh_token(), "new");
}

/// A clock that was wrong for a while costs nobody a saved account, whichever
/// way it was wrong and whatever was done meanwhile.
#[test]
fn a_wrong_clock_never_drops_a_saved_account() {
    let accounts = |profile: &Profile| profile.call("list", None).unwrap().data["accounts"].as_array().unwrap().len();
    let an_hour_behind = Some(chrono_like_epoch_ms("2026-08-01T09:00:00.000Z").unwrap());
    let profile = Profile::new("clock");
    profile.call("save", Some(credential("subject-a", "a"))).unwrap();
    profile.call_at("save", Some(credential("subject-b", "b")), an_hour_behind).unwrap();
    assert_eq!(accounts(&profile), 2);
    // The sign-in itself is still not trusted while the clock is wrong.
    assert_eq!(profile.call_at("load", None, an_hour_behind).unwrap_err(), "envelope_clock_invalid");
    assert_eq!(profile.refresh_token(), "b");
    profile.call_at("clear", None, an_hour_behind).unwrap();
    assert_eq!(accounts(&profile), 1, "signing out of one account took the other");

    // Stamped by a clock that was ahead: signing in again is enough.
    let mut ahead = credential("subject-a", "ahead");
    ahead["lastOnlineAuthAt"] = json!("2090-01-01T00:00:00.000Z");
    profile.call("save", Some(ahead)).unwrap();
    assert_eq!(profile.call("load", None).unwrap_err(), "envelope_clock_invalid");
    profile.call("save", Some(credential("subject-b", "new"))).unwrap();
    assert_eq!((accounts(&profile), profile.refresh_token()), (2, json!("new")));
}

/// A keyring that is locked or not running is not a damaged vault: nothing is
/// replaced or removed, and the same account is there once it answers.
#[cfg(target_os = "linux")]
#[test]
fn a_locked_keyring_never_touches_the_saved_account() {
    // Not running, slow, or its unlock prompt closed or left unanswered.
    for refusal in [
        "secret_custody_service_unavailable",
        "secret_custody_service_timeout",
        "secret_custody_unlock_dismissed",
        "secret_custody_unlock_timeout",
    ] {
        let profile = Profile::new("locked");
        profile.call("save", Some(credential("subject-a", "kept"))).unwrap();
        let refuses = profile.0.join("test-keyring-refuses");
        fs::write(&refuses, refusal).unwrap();
        assert_eq!(profile.call("load", None).unwrap_err(), "token_store_read_failed", "{refusal}");
        assert!(profile.call("save", Some(credential("subject-b", "other"))).is_err(), "{refusal}");
        assert!(profile.call("clear", None).is_err(), "{refusal}");
        fs::remove_file(&refuses).unwrap();
        assert_eq!(profile.refresh_token(), "kept", "{refusal}");
    }
}

/// The key in `Local State` cannot be opened any more: signing in still works,
/// sealed by DPAPI directly.
#[cfg(windows)]
#[test]
fn a_broken_local_state_key_does_not_refuse_the_sign_in() {
    let profile = Profile::new("local-state");
    fs::write(profile.0.join("Local State"), b"{}").unwrap();
    profile.call("save", Some(credential("subject-a", "new"))).unwrap();
    assert_eq!(profile.refresh_token(), "new");
}
