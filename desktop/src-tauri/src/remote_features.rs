//! W6-K1: the signed per-feature remote kill switch, as the desktop shell sees it.
//!
//! The switch itself lives in the sidecar (`lib/desktop/codevalancheDesktopRemoteKillSwitch.ts`):
//! only a feed whose Ed25519 signature verified moves it, and it keeps the last
//! applied statement in `<user data>/remote-kill-switch.json`. The shell does
//! not verify feeds again; it reads that file, which only the sidecar writes.
//!
//! Shell features (tray icon, global Quick Ask shortcut, deep links, gradual
//! rollout, automatic rollback) call
//! `is_codevalanche_feature_remotely_disabled(&config.user_data_path, "trayIcon")`.
//! Semantics match the sidecar exactly:
//! * no file: nothing was ever switched off, every feature is on;
//! * a file that exists but cannot be read or parsed: Computer Use off
//!   (fail closed, as since UPF 1.3), every other feature on;
//! * otherwise: `features.<id>.disabled`, with the top-level
//!   `computerUseDisabled` authoritative for Computer Use (older builds write
//!   only that field);
//! * a damaged `features.<id>` entry reads as never named (that feature on),
//!   the same as the sidecar's loader.
//!
//! Feature ids are the wire names of `CODEVALANCHE_REMOTE_FEATURES`
//! (`lib/desktop/codevalancheRemoteFeatureRegistry.ts`).

use std::path::{Path, PathBuf};

pub const REMOTE_KILL_SWITCH_FILE_NAME: &str = "remote-kill-switch.json";
const STATE_SCHEMA: &str = "codevalanche.remote-kill-switch@1";
const COMPUTER_USE: &str = "computerUse";

pub fn remote_kill_switch_path(user_data_path: &Path) -> PathBuf {
    user_data_path.join(REMOTE_KILL_SWITCH_FILE_NAME)
}

/// Whether a verified signed feed has `feature_id` switched off. Never panics.
pub fn is_codevalanche_feature_remotely_disabled(user_data_path: &Path, feature_id: &str) -> bool {
    let path = remote_kill_switch_path(user_data_path);
    match std::fs::read(&path) {
        Ok(bytes) => feature_disabled_in_state(&bytes, feature_id),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(_) => feature_id == COMPUTER_USE,
    }
}

/// The same decision over the file's bytes (exposed for tests).
pub fn feature_disabled_in_state(bytes: &[u8], feature_id: &str) -> bool {
    match parse_state(bytes, feature_id) {
        Some(disabled) => disabled,
        None => feature_id == COMPUTER_USE,
    }
}

fn parse_state(bytes: &[u8], feature_id: &str) -> Option<bool> {
    let text = std::str::from_utf8(bytes).ok()?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let value: serde_json::Value = serde_json::from_str(text).ok()?;
    let object = value.as_object()?;
    if object.get("schema")?.as_str()? != STATE_SCHEMA {
        return None;
    }
    let computer_use_disabled = object.get("computerUseDisabled")?.as_bool()?;
    match object.get("issuedAtMs")? {
        serde_json::Value::Null => {}
        serde_json::Value::Number(number) if number.is_i64() || number.is_u64() => {}
        _ => return None,
    }
    let feature = match object.get("features") {
        None => None,
        Some(serde_json::Value::Object(features)) => match features.get(feature_id) {
            None => None,
            // A damaged entry reads as never named (that feature on), exactly as
            // the sidecar's loader skips it; the rest of the file still counts.
            Some(entry) => entry_disabled(entry),
        },
        Some(_) => return None,
    };
    if feature_id == COMPUTER_USE {
        return Some(computer_use_disabled);
    }
    Some(feature.unwrap_or(false))
}

/// `{"disabled": bool, "issuedAtMs": null | integer}`, the same shape the
/// sidecar accepts; anything else is None.
fn entry_disabled(entry: &serde_json::Value) -> Option<bool> {
    let entry = entry.as_object()?;
    let disabled = entry.get("disabled")?.as_bool()?;
    match entry.get("issuedAtMs")? {
        serde_json::Value::Null => Some(disabled),
        serde_json::Value::Number(number) if number.is_i64() || number.is_u64() => Some(disabled),
        _ => None,
    }
}

#[cfg(test)]
mod remote_features_tests {
    use super::*;

    #[test]
    fn missing_file_means_every_feature_is_on() {
        let directory = std::env::temp_dir().join(format!("cv-remote-features-missing-{}", std::process::id()));
        assert!(!is_codevalanche_feature_remotely_disabled(&directory, "trayIcon"));
        assert!(!is_codevalanche_feature_remotely_disabled(&directory, "computerUse"));
    }

    #[test]
    fn reads_the_sidecar_state_per_feature() {
        let state = br#"{"schema":"codevalanche.remote-kill-switch@1","computerUseDisabled":false,"issuedAtMs":null,"features":{"trayIcon":{"disabled":true,"issuedAtMs":1760605200000},"deepLinks":{"disabled":false,"issuedAtMs":1760605200000}}}"#;
        assert!(feature_disabled_in_state(state, "trayIcon"));
        assert!(!feature_disabled_in_state(state, "deepLinks"));
        assert!(!feature_disabled_in_state(state, "globalQuickAsk"), "not named: on");
        assert!(!feature_disabled_in_state(state, "someFutureFeature"));
        assert!(!feature_disabled_in_state(state, "computerUse"));
    }

    #[test]
    fn a_pre_w6_file_still_answers_for_computer_use() {
        let state = br#"{"schema":"codevalanche.remote-kill-switch@1","computerUseDisabled":true,"issuedAtMs":1760522400000}"#;
        assert!(feature_disabled_in_state(state, "computerUse"));
        assert!(!feature_disabled_in_state(state, "trayIcon"));
    }

    #[test]
    fn an_unreadable_file_keeps_computer_use_off_and_the_rest_on() {
        for state in [&b"{not json"[..], br#"{"schema":"other","computerUseDisabled":false,"issuedAtMs":null}"#] {
            assert!(feature_disabled_in_state(state, "computerUse"));
            assert!(!feature_disabled_in_state(state, "trayIcon"));
        }
    }

    #[test]
    fn a_damaged_entry_is_skipped_like_the_sidecar_does() {
        // W6-K1 review MINOR 3: one bad entry neither turns Computer Use off nor
        // hides the other entries.
        let state = br#"{"schema":"codevalanche.remote-kill-switch@1","computerUseDisabled":false,"issuedAtMs":null,"features":{"trayIcon":{"disabled":"yes","issuedAtMs":1},"deepLinks":{"disabled":true,"issuedAtMs":1.5},"computerUse":7,"wakeTool":{"disabled":true,"issuedAtMs":1}}}"#;
        assert!(!feature_disabled_in_state(state, "trayIcon"));
        assert!(!feature_disabled_in_state(state, "deepLinks"));
        assert!(!feature_disabled_in_state(state, "computerUse"));
        assert!(feature_disabled_in_state(state, "wakeTool"));
    }

    #[test]
    fn reads_the_file_from_the_user_data_directory() {
        let directory = std::env::temp_dir().join(format!("cv-remote-features-file-{}", std::process::id()));
        std::fs::create_dir_all(&directory).unwrap();
        std::fs::write(
            remote_kill_switch_path(&directory),
            br#"{"schema":"codevalanche.remote-kill-switch@1","computerUseDisabled":false,"issuedAtMs":null,"features":{"autoRollback":{"disabled":true,"issuedAtMs":1}}}"#,
        )
        .unwrap();
        assert!(is_codevalanche_feature_remotely_disabled(&directory, "autoRollback"));
        assert!(!is_codevalanche_feature_remotely_disabled(&directory, "gradualRollout"));
        let _ = std::fs::remove_dir_all(&directory);
    }
}
