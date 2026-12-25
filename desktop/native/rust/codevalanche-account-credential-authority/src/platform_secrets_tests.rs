use super::*;

/// The keyring stand-in of the Linux tests (see `NativeSecretCustody::open`).
#[cfg(target_os = "linux")]
pub(super) fn file_key(user_data: &Path, create: bool) -> Result<[u8; 32], String> {
    let path = user_data.join("test-keyring");
    if let Ok(refusal) = std::fs::read_to_string(user_data.join("test-keyring-refuses")) {
        return Err(refusal);
    }
    if create && !path.exists() {
        std::fs::write(&path, rand::random::<[u8; 32]>()).unwrap();
    }
    let key = std::fs::read(&path).map_err(|_| "secret_custody_key_unavailable")?;
    key.try_into().map_err(|_| "secret_custody_key_malformed".into())
}

#[test]
fn authenticated_blobs_round_trip_empty_unicode_and_reject_tamper() {
    let custody = NativeSecretCustody {
        key: [42; 32],
        #[cfg(target_os = "macos")]
        legacy_password: Vec::new(),
    };
    for value in ["", "api-key-α-🔐", "line\nquote\"slash\\"] {
        let sealed = custody.encrypt(value).unwrap();
        assert!(sealed.starts_with(b"v20"));
        assert_eq!(custody.decrypt(&sealed).unwrap(), value);
        assert_ne!(sealed, custody.encrypt(value).unwrap());
        for at in [0, 3, 15, sealed.len() - 1] {
            let mut changed = sealed.clone();
            changed[at] ^= 1;
            assert!(custody.decrypt(&changed).is_err());
        }
    }
    for bytes in [b"".as_slice(), b"v20", b"v20short", b"v10legacy"] {
        assert!(custody.decrypt(bytes).is_err());
    }
    assert!(!format!("{custody:?}").contains("42"));
}

#[test]
fn another_native_key_cannot_open_a_copied_profile_blob() {
    let owner = NativeSecretCustody {
        key: [1; 32],
        #[cfg(target_os = "macos")]
        legacy_password: Vec::new(),
    };
    let other = NativeSecretCustody {
        key: [2; 32],
        #[cfg(target_os = "macos")]
        legacy_password: Vec::new(),
    };
    assert!(other
        .decrypt(&owner.encrypt("copied-secret").unwrap())
        .is_err());
}

#[cfg(target_os = "linux")]
#[test]
fn a_locked_keyring_is_not_one_without_the_key() {
    assert_eq!(linux::absent_unless_locked(false), Ok(None));
    assert_eq!(linux::absent_unless_locked(true), Err("secret_custody_service_unavailable".into()));
}
