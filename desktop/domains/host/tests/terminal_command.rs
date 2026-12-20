use codevalanche_desktop_host_domain::terminal_command::TerminalCommandOwner;
use codevalanche_desktop_host_domain::terminal_installation::{TerminalInstallation, UserPath};
use serde_json::json;
use std::process::Command;
use std::sync::{Arc, Mutex};
struct PathValue(Mutex<String>);
impl UserPath for PathValue {
    fn read(&self) -> Result<String, String> {
        Ok(self.0.lock().unwrap().clone())
    }
    fn compare_exchange(&self, expected: &str, next: &str) -> Result<(), String> {
        let mut value = self.0.lock().unwrap();
        if *value != expected {
            return Err("changed".into());
        }
        *value = next.into();
        Ok(())
    }
}
#[test]
fn route_requires_the_current_launch_descriptor_and_keeps_error_shapes() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../test-results/fn7");
    std::fs::create_dir_all(&root).unwrap();
    let profile = tempfile::tempdir_in(root).unwrap();
    let exe = profile.path().join("native.exe");
    std::fs::write(&exe, b"console").unwrap();
    let installation = TerminalInstallation::new(
        profile.path().into(),
        exe,
        Arc::new(PathValue(Mutex::new("Other".into()))),
    )
    .unwrap();
    let owner = TerminalCommandOwner::new(installation, "current-token".into());
    assert_eq!(
        owner.handle("GET", "").unwrap().body,
        json!({"ok":true,"installed":false,"available":false})
    );
    assert_eq!(
        owner
            .handle("POST", r#"{"action":"install"}"#)
            .unwrap()
            .status,
        503
    );
    std::fs::create_dir(profile.path().join("auth")).unwrap();
    std::fs::write(
        profile.path().join("auth/terminal-session.json"),
        r#"{"token":"current-token"}"#,
    )
    .unwrap();
    // The terminal command is a Windows installation feature: elsewhere a
    // current descriptor still never makes the owner act.
    if !cfg!(windows) {
        assert_eq!(owner.handle("POST", r#"{"action":"install"}"#).unwrap().status, 503);
        return;
    }
    assert_eq!(owner.handle("POST", "{}").unwrap().status, 400);
    let malformed = owner.handle("POST", "{").unwrap();
    assert_eq!(malformed.status, 400);
    assert_eq!(malformed.body["error"], "Invalid terminal command request.");
    let installed = owner.handle("POST", r#"{"action":"install"}"#).unwrap();
    assert_eq!(
        installed.body,
        json!({"ok":true,"installed":true,"available":true})
    );
    std::fs::write(
        profile.path().join("auth/terminal-session.json"),
        r#"{"token":"next-launch"}"#,
    )
    .unwrap();
    assert_eq!(
        owner
            .handle("POST", r#"{"action":"remove"}"#)
            .unwrap()
            .status,
        503
    );
    assert!(profile
        .path()
        .join("terminal-bin/codevalanche.cmd")
        .exists());
}

#[test]
fn terminal_locale_uses_the_explicit_settings_document() {
    use codevalanche_desktop_host_domain::terminal::{error_message, Failure};

    let fixture = tempfile::tempdir().unwrap();
    let profile = fixture.path().join("profile");
    let overridden = fixture.path().join("explicit.json");
    std::fs::create_dir(&profile).unwrap();
    std::fs::write(
        profile.join("settings.json"),
        br#"{"schemaVersion":"1.0.0","providers":[],"localization":{"uiLocale":"en"}}"#,
    )
    .unwrap();
    std::fs::write(
        &overridden,
        br#"{"schemaVersion":"1.0.0","providers":[],"localization":{"uiLocale":"ro"}}"#,
    )
    .unwrap();

    let result = Command::new(env!("CARGO_BIN_EXE_codevalanche-terminal"))
        .current_dir(fixture.path())
        .env("CODEVALANCHE_DESKTOP_USER_DATA_DIR", &profile)
        .env("CODEVALANCHE_DESKTOP_SETTINGS_PATH", &overridden)
        .arg("--profile")
        .arg(&profile)
        .arg("status")
        .output()
        .unwrap();
    assert_eq!(result.status.code(), Some(1));
    assert!(result.stdout.is_empty());
    let expected = error_message("ro", Failure::Stopped);
    assert_ne!(error_message("en", Failure::Stopped), expected);
    assert_eq!(String::from_utf8(result.stderr).unwrap().trim(), expected);
}
