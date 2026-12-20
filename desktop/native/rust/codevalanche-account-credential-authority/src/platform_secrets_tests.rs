use super::*;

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
