//! Explicit native lane: run inside an isolated, unlocked Secret Service session.
//! No simulation or automatic skip. Ordinary contract tests do not enable it.
#![cfg(any(target_os = "macos", target_os = "linux"))]
use astra122_platform_secrets::secrets_custody::OsCryptCustody;
use codevalanche_account_credential_authority::platform_secrets::NativeSecretCustody;
use std::sync::{Arc, Barrier};

#[test]
fn native_shared_shell_authority_custody_survives_reopen_and_concurrent_creators() {
    assert_eq!(
        std::env::var("RUN_NATIVE_SECRET_CUSTODY")
            .or_else(|_| std::env::var("RUN_NATIVE_SECRET_SERVICE"))
            .as_deref(),
        Ok("1"),
        "run the explicit native lane with an isolated Secret Service daemon"
    );
    let profile = Arc::new(tempfile::tempdir().unwrap());
    #[cfg(target_os = "linux")]
    assert!(
        NativeSecretCustody::open(profile.path(), false).is_err(),
        "read must not create a key"
    );
    let start = Arc::new(Barrier::new(8));
    let writers: Vec<_> = (0..8)
        .map(|index| {
            let profile = Arc::clone(&profile);
            let start = Arc::clone(&start);
            std::thread::spawn(move || {
                start.wait();
                let custody = NativeSecretCustody::open(profile.path(), true)
                    .expect("real Secret Service create/open");
                let value = format!("native-keyring-{index}-α-🔐");
                (value.clone(), custody.encrypt(&value).unwrap())
            })
        })
        .collect();
    let values: Vec<_> = writers
        .into_iter()
        .map(|writer| writer.join().unwrap())
        .collect();
    let shell = OsCryptCustody::open(profile.path()).expect("shell opens authority's native key");
    let authority = NativeSecretCustody::open(profile.path(), false).unwrap();
    for (value, blob) in values {
        assert_eq!(shell.decrypt_blob(&blob).unwrap(), value);
        assert_eq!(authority.decrypt(&blob).unwrap(), value);
        let shell_blob = shell.encrypt_value(&value).unwrap();
        assert_eq!(authority.decrypt(&shell_blob).unwrap(), value);
        let mut changed = blob;
        let last = changed.len() - 1;
        changed[last] ^= 1;
        assert!(shell.decrypt_blob(&changed).is_err());
    }
    #[cfg(target_os = "linux")]
    assert_eq!(
        std::fs::read(profile.path().join(".secret-custody.lock")).unwrap(),
        b""
    );
    assert!(
        !profile.path().join("Local State").exists(),
        "Linux must not write a DPAPI or plaintext master key"
    );
}

#[test]
#[cfg(target_os = "linux")]
fn unavailable_native_bus_never_writes_plaintext_or_local_key() {
    assert_eq!(
        std::env::var("RUN_NATIVE_SECRET_CUSTODY")
            .or_else(|_| std::env::var("RUN_NATIVE_SECRET_SERVICE"))
            .as_deref(),
        Ok("1")
    );
    // A child process gets an invalid bus address; avoid changing this test
    // runner's global environment while the concurrent success lane runs.
    let profile = tempfile::tempdir().unwrap();
    let helper = std::env::var_os("CODEVALANCHE_NATIVE_SECRET_HELPER")
        .expect("native authority binary path");
    let request = serde_json::json!({"operation":"secretProtect", "userDataPath":profile.path(), "payload":["native-unavailable-must-stay-private"]});
    use std::io::Write;
    let mut child = std::process::Command::new(helper)
        .env(
            "DBUS_SESSION_BUS_ADDRESS",
            "unix:path=/nonexistent/astra122-bus",
        )
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(request.to_string().as_bytes())
        .unwrap();
    let response = child.wait_with_output().unwrap();
    assert!(!response.status.success());
    let response: serde_json::Value = serde_json::from_slice(&response.stdout).unwrap();
    assert_eq!(response["ok"], false);
    assert_eq!(response["code"], "secret_custody_service_unavailable");
    for entry in std::fs::read_dir(profile.path()).unwrap() {
        assert!(!std::fs::read(entry.unwrap().path())
            .unwrap()
            .windows(22)
            .any(|bytes| bytes == b"native-unavailable-must"));
    }
}
