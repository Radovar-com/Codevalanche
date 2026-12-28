//! Local feature flags, as the desktop shell sees them.
//!
//! `phoneCompanion` (owner, 17 Oct 2026; stays OFF by default until the Rust
//! bridge ships, owner 17 Dec 2026): the LAN pairing bridge (`commands::authorities::mobile_bridge`) may
//! not start, and every mobile-bridge command answers
//! `{"ok":false,"error":"feature_disabled"}`, unless the flag is on. Off is
//! DORMANT: the pairings, the device registry and the remote-access decision in
//! `<user data>/mobile-bridge/` are never touched by the flag.
//!
//! Sources, in order (the sidecar's `lib/desktop/codevalancheFeatureFlags.ts`
//! resolves them identically):
//! * the signed remote kill switch (`remote_features.rs`) can only switch the
//!   feature OFF;
//! * `CODEVALANCHE_FEATURE_PHONE_COMPANION` = on/off (the reference system,
//!   development, probes): the ONLY way to turn the feature on while the build
//!   default is off (launch package APP-01, owner, 19 Oct 2026);
//! * the local choice in `<user data>/feature-flags.json`, written by the
//!   sidecar's `/api/codevalanche-desktop/feature-flags`, which can only switch
//!   the feature OFF: a "preview on" persisted by the old Settings switch must
//!   not start the LAN bridge in the public build;
//! * the build default.
//!
//! THE BUILD DEFAULT LIVES IN ONE PLACE: `lib/desktop/codevalancheFeatureFlagDefaults.json`,
//! compiled in here with `include_str!` and imported by the TypeScript side.
//! Flipping the public default is a one-line edit of that file.

use std::path::{Path, PathBuf};

pub const PHONE_COMPANION: &str = "phoneCompanion";
/// Several PCs (phase 2, 18 Dec 2026): another Codevalanche desktop may pair
/// with this one as a `pc` device (and must then be allowed on this PC). Its
/// own switch, OFF by default, resolved exactly like `phoneCompanion`: the
/// remote kill switch, then `CODEVALANCHE_FEATURE_REMOTE_PCS`, then a local
/// choice that can only switch it off, then the shared build default.
pub const REMOTE_PCS: &str = "remotePcs";
pub const FEATURE_FLAGS_FILE_NAME: &str = "feature-flags.json";
pub const FEATURE_DISABLED_ERROR: &str = "feature_disabled";
const SCHEMA: &str = "codevalanche.feature-flags@1";
const PHONE_COMPANION_ENV: &str = "CODEVALANCHE_FEATURE_PHONE_COMPANION";
const REMOTE_PCS_ENV: &str = "CODEVALANCHE_FEATURE_REMOTE_PCS";
const DEFAULTS_JSON: &str = include_str!("../../../lib/desktop/codevalancheFeatureFlagDefaults.json");

pub fn feature_flags_path(user_data_path: &Path) -> PathBuf {
    user_data_path.join(FEATURE_FLAGS_FILE_NAME)
}

/// The build default from the shared defaults file. A damaged file is OFF.
pub fn phone_companion_default_enabled() -> bool {
    default_from_json(DEFAULTS_JSON, PHONE_COMPANION)
}

/// Browser access has a separate build switch. Phone pairing stays off.
/// Both transports respect the existing remote shutdown and local refusals.
pub(crate) fn web_remote_enabled_for(profile: Option<&Path>) -> bool {
    let Some(profile) = profile else { return false };
    web_access_permitted(profile, default_from_json(DEFAULTS_JSON, "webRemote"))
}

fn web_access_permitted(profile: &Path, build_enabled: bool) -> bool {
    if !build_enabled || crate::remote_features::is_codevalanche_feature_remotely_disabled(profile, PHONE_COMPANION) {
        return false;
    }
    match std::fs::read(feature_flags_path(profile)) {
        Err(err) => err.kind() == std::io::ErrorKind::NotFound,
        Ok(bytes) => {
            let Ok(text) = std::str::from_utf8(&bytes) else { return false };
            let Ok(value) = serde_json::from_str::<serde_json::Value>(text.trim_start_matches('\u{feff}')) else { return false };
            value["schema"] == SCHEMA && value["flags"].as_object().is_some_and(|flags| {
                [PHONE_COMPANION, "webRemote"].iter().all(|id| flags.get(*id).is_none_or(|v| v.as_bool() == Some(true)))
            })
        }
    }
}

/// The build default of the several-PCs switch. A damaged file is OFF.
pub fn remote_pcs_default_enabled() -> bool {
    default_from_json(DEFAULTS_JSON, REMOTE_PCS)
}

/// May another PC pair with this one (and use what a phone may)? Never panics.
/// Unlike the phone companion, unit tests get the real build default here.
pub fn is_remote_pcs_enabled(user_data_path: &Path) -> bool {
    #[cfg(test)]
    if test_seam::remote_pcs_on(user_data_path) {
        return true;
    }
    let environment = std::env::var(REMOTE_PCS_ENV).ok().as_deref().and_then(parse_override);
    let default = remote_pcs_default_enabled();
    // A profile may opt out, never in. When neither the build nor the
    // environment requests PCs, no profile or remote policy I/O is needed.
    if !environment.unwrap_or(default) {
        return false;
    }
    resolve(
        crate::remote_features::is_codevalanche_feature_remotely_disabled(user_data_path, REMOTE_PCS),
        environment,
        read_local_choice(user_data_path, REMOTE_PCS),
        default,
    )
}

/// The listener chosen at launch is a ceiling. Rechecking preferences can
/// suspend that listener, never turn a phone listener into a PC listener.
///
/// - `Phone`: phone access decides, as before PCs existed: the LAN listener
///   and the relay whenever access is on. With `remotePcs` also on, PCs pair
///   with that same listener.
/// - `Pcs`: phone access off, `remotePcs` on. The listener stays on
///   127.0.0.1 and goes on the LAN (and the relay) only while a pairing
///   window is open or a PC is paired (`LanExposure::OnDemand`). Phones and
///   browsers are refused.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum BridgeMode {
    Phone,
    Pcs,
}

impl BridgeMode {
    pub fn for_profile(profile: &Path) -> Self {
        if !is_phone_companion_enabled(profile) && is_remote_pcs_enabled(profile) { Self::Pcs } else { Self::Phone }
    }

    pub fn enabled(self, profile: &Path) -> bool {
        match self {
            Self::Phone => is_phone_companion_enabled(profile),
            Self::Pcs => is_remote_pcs_enabled(profile),
        }
    }
}

/// Unit tests switch `remotePcs` on for one temporary profile at a time (the
/// build default is OFF and a local choice can only switch it off; an
/// environment variable would leak into every test of the process).
#[cfg(test)]
pub(crate) mod test_seam {
    use std::path::{Path, PathBuf};
    use std::sync::Mutex;

    static REMOTE_PCS_ON: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

    pub(crate) fn set_remote_pcs(profile: &Path, on: bool) {
        let mut profiles = REMOTE_PCS_ON.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        profiles.retain(|known| known != profile);
        if on {
            profiles.push(profile.to_path_buf());
        }
    }

    pub(super) fn remote_pcs_on(profile: &Path) -> bool {
        REMOTE_PCS_ON.lock().unwrap_or_else(std::sync::PoisonError::into_inner).iter().any(|known| known == profile)
    }
}

pub(crate) fn agent_live_running_work_enabled() -> bool {
    default_from_json(DEFAULTS_JSON, "agentLiveRunningWork")
}

fn default_from_json(text: &str, feature_id: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(text.trim_start_matches('\u{feff}'))
        .ok()
        .and_then(|value| value.get(feature_id).and_then(serde_json::Value::as_bool))
        .unwrap_or(false)
}

/// The owner's local choice, or `None` when it was never made or the file is
/// missing or damaged.
pub fn read_local_choice(user_data_path: &Path, feature_id: &str) -> Option<bool> {
    let bytes = std::fs::read(feature_flags_path(user_data_path)).ok()?;
    local_choice_in(&bytes, feature_id)
}

/// The same read over the file's bytes (exposed for tests).
pub fn local_choice_in(bytes: &[u8], feature_id: &str) -> Option<bool> {
    let text = std::str::from_utf8(bytes).ok()?;
    let value: serde_json::Value = serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()?;
    if value.get("schema")?.as_str()? != SCHEMA {
        return None;
    }
    value.get("flags")?.get(feature_id)?.as_bool()
}

fn parse_override(value: &str) -> Option<bool> {
    match value.trim().to_ascii_lowercase().as_str() {
        "1" | "on" | "true" => Some(true),
        "0" | "off" | "false" => Some(false),
        _ => None,
    }
}

/// The resolution order, as a pure function.
pub fn resolve(
    remotely_disabled: bool,
    environment_override: Option<bool>,
    local_choice: Option<bool>,
    default_enabled: bool,
) -> bool {
    if remotely_disabled {
        return false;
    }
    if let Some(enabled) = environment_override {
        return enabled;
    }
    // A local choice can only switch the feature off, never on over the default.
    default_enabled && local_choice != Some(false)
}

/// The default this process applies when no choice was made.
///
/// Unit tests of this crate run with the phone companion ON, so the bridge
/// suites keep exercising the transport; the gate's own tests write an explicit
/// OFF choice. Every real build reads the shared defaults file.
fn effective_default() -> bool {
    if cfg!(test) {
        true
    } else {
        phone_companion_default_enabled()
    }
}

/// Whether the phone companion (the LAN pairing bridge) may run. Never panics.
pub fn is_phone_companion_enabled(user_data_path: &Path) -> bool {
    phone_companion_enabled_with_default(user_data_path, effective_default())
}

/// The same answer for a process with no profile directory (Node's route reads
/// the gate even when `CODEVALANCHE_DESKTOP_USER_DATA_DIR` is absent): no stored
/// choice and no signed kill-switch record exist then.
pub fn is_phone_companion_enabled_for(user_data_path: Option<&Path>) -> bool {
    match user_data_path {
        Some(path) => is_phone_companion_enabled(path),
        None => resolve(
            false,
            std::env::var(PHONE_COMPANION_ENV).ok().as_deref().and_then(parse_override),
            None,
            effective_default(),
        ),
    }
}

fn phone_companion_enabled_with_default(user_data_path: &Path, default_enabled: bool) -> bool {
    resolve(
        crate::remote_features::is_codevalanche_feature_remotely_disabled(user_data_path, PHONE_COMPANION),
        std::env::var(PHONE_COMPANION_ENV).ok().as_deref().and_then(parse_override),
        read_local_choice(user_data_path, PHONE_COMPANION),
        default_enabled,
    )
}

#[cfg(test)]
mod feature_flags_tests {
    use super::*;

    #[test]
    fn the_shared_defaults_file_names_the_phone_companion() {
        let value: serde_json::Value = serde_json::from_str(DEFAULTS_JSON).expect("defaults json");
        assert!(value.get(PHONE_COMPANION).and_then(serde_json::Value::as_bool).is_some());
        assert_eq!(phone_companion_default_enabled(), value[PHONE_COMPANION] == serde_json::json!(true));
    }

    #[test]
    fn phone_access_stays_off_until_the_rust_bridge_ships() {
        // Owner, 17 Dec 2026: the bridge is being rewritten in Rust (option C);
        // the installed app has no Node bridge, so the default stays OFF until
        // the Rust bridge runs in an installed build.
        assert!(!phone_companion_default_enabled());
    }

    #[test]
    fn web_remote_enabled_for_a_browser_only_build_respects_local_refusals() -> std::io::Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        assert!(!web_remote_enabled_for(None));
        assert!(!web_access_permitted(root, false));
        assert!(web_access_permitted(root, true));
        for feature in ["webRemote", PHONE_COMPANION] {
            let data = serde_json::json!({"schema":SCHEMA, "flags":{(feature):false}});
            std::fs::write(feature_flags_path(root), data.to_string())?;
            assert!(!web_access_permitted(root, true));
        }
        let on = serde_json::json!({"schema":SCHEMA, "flags":{"webRemote":true}});
        std::fs::write(feature_flags_path(root), on.to_string())?;
        assert!(!web_access_permitted(root, false));
        assert!(web_access_permitted(root, true));
        std::fs::write(feature_flags_path(root), "{")?;
        assert!(!web_access_permitted(root, true));
        Ok(())
    }

    #[test]
    fn remote_pcs_stay_off_until_the_owner_ships_them() {
        // Owner, 18 Dec 2026: several PCs are built behind their own switch;
        // the public default stays OFF (phone access stays OFF too).
        let value: serde_json::Value = serde_json::from_str(DEFAULTS_JSON).expect("defaults json");
        assert_eq!(value.get(REMOTE_PCS), Some(&serde_json::json!(false)), "the shared defaults file names the switch");
        assert!(!remote_pcs_default_enabled());
        assert!(!phone_companion_default_enabled());
    }

    #[test]
    fn remote_pcs_resolve_like_every_flag_and_a_local_on_never_beats_the_off_default() {
        if std::env::var(REMOTE_PCS_ENV).ok().as_deref().and_then(parse_override).is_some() {
            return; // an explicit override on this machine decides by design
        }
        let directory = std::env::temp_dir().join(format!("codevalanche-feature-flags-pcs-{}", std::process::id()));
        std::fs::create_dir_all(&directory).expect("temp dir");
        assert!(!is_remote_pcs_enabled(&directory));
        std::fs::write(
            feature_flags_path(&directory),
            br#"{"schema":"codevalanche.feature-flags@1","flags":{"remotePcs":true}}"#,
        )
        .expect("write");
        assert!(!is_remote_pcs_enabled(&directory));
        let _ = std::fs::remove_file(feature_flags_path(&directory));
        let _ = std::fs::remove_dir(&directory);
    }

    #[test]
    fn a_damaged_defaults_file_is_off() {
        assert!(!default_from_json("not json", PHONE_COMPANION));
        assert!(!default_from_json("{\"phoneCompanion\":\"yes\"}", PHONE_COMPANION));
        assert!(default_from_json("{\"phoneCompanion\":true}", PHONE_COMPANION));
    }

    #[test]
    fn the_local_choice_reads_only_its_own_schema() {
        let on = br#"{"schema":"codevalanche.feature-flags@1","flags":{"phoneCompanion":true}}"#;
        let off = br#"{"schema":"codevalanche.feature-flags@1","flags":{"phoneCompanion":false}}"#;
        assert_eq!(local_choice_in(on, PHONE_COMPANION), Some(true));
        assert_eq!(local_choice_in(off, PHONE_COMPANION), Some(false));
        assert_eq!(local_choice_in(br#"{"schema":"other","flags":{"phoneCompanion":true}}"#, PHONE_COMPANION), None);
        assert_eq!(local_choice_in(br#"{"schema":"codevalanche.feature-flags@1","flags":{}}"#, PHONE_COMPANION), None);
        assert_eq!(local_choice_in(b"garbage", PHONE_COMPANION), None);
    }

    #[test]
    fn the_remote_kill_switch_wins_and_the_environment_beats_the_choice() {
        assert!(!resolve(true, Some(true), Some(true), true));
        assert!(resolve(false, Some(true), Some(false), false));
        assert!(resolve(false, Some(true), None, false), "the environment override turns it on");
        assert!(!resolve(false, Some(false), Some(true), true));
        // APP-01: a persisted "preview on" never turns the feature on over an
        // OFF default (the Settings switch is gone from the public build).
        assert!(!resolve(false, None, Some(true), false));
        assert!(!resolve(false, None, Some(false), true));
        assert!(resolve(false, None, Some(true), true));
        assert!(resolve(false, None, None, true));
        assert!(!resolve(false, None, None, false));
    }

    #[test]
    fn an_explicit_off_choice_on_disk_turns_the_feature_off() {
        let directory = std::env::temp_dir().join(format!("codevalanche-feature-flags-{}", std::process::id()));
        std::fs::create_dir_all(&directory).expect("temp dir");
        std::fs::write(
            feature_flags_path(&directory),
            br#"{"schema":"codevalanche.feature-flags@1","flags":{"phoneCompanion":false}}"#,
        )
        .expect("write");
        assert!(!is_phone_companion_enabled(&directory));
        std::fs::write(
            feature_flags_path(&directory),
            br#"{"schema":"codevalanche.feature-flags@1","flags":{"phoneCompanion":true}}"#,
        )
        .expect("write");
        assert!(is_phone_companion_enabled(&directory));
        let _ = std::fs::remove_file(feature_flags_path(&directory));
        let _ = std::fs::remove_dir(&directory);
    }

    /// APP-01: with the public default OFF, a "preview on" persisted by the
    /// old Settings switch does not let the LAN bridge start.
    #[test]
    fn a_persisted_preview_on_does_not_enable_the_bridge_over_an_off_default() {
        if std::env::var(PHONE_COMPANION_ENV).ok().as_deref().and_then(parse_override).is_some() {
            return; // an explicit override on this machine decides by design
        }
        let directory = std::env::temp_dir().join(format!("codevalanche-feature-flags-app01-{}", std::process::id()));
        std::fs::create_dir_all(&directory).expect("temp dir");
        std::fs::write(
            feature_flags_path(&directory),
            br#"{"schema":"codevalanche.feature-flags@1","flags":{"phoneCompanion":true}}"#,
        )
        .expect("write");
        assert!(!phone_companion_enabled_with_default(&directory, false));
        assert!(phone_companion_enabled_with_default(&directory, true));
        let _ = std::fs::remove_file(feature_flags_path(&directory));
        let _ = std::fs::remove_dir(&directory);
    }
}

#[cfg(test)]
#[path = "frozen_feature_flags_tests.rs"]
mod frozen_answers;
