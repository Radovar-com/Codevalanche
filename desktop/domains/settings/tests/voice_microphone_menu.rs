//! The microphone menu's two settings (composer-voce, Nov 2026): the chosen
//! dictation microphone and "Hold to record". The TypeScript twin is
//! `normalizeCodevalancheDesktopVoiceSettings`; both keep a file written before
//! these fields existed readable, and drop values they cannot trust.
use codevalanche_settings_domain::{default_settings, merge_settings, redact_settings};
use serde_json::{json, Value};

/// Through both doors the voice block passes: a save (merge) and what the
/// window is handed back (redact). They must agree.
fn voice(block: Value) -> Value {
    let merged = merge_settings(&default_settings(), &json!({ "voice": block.clone() })).expect("merge");
    let mut raw = default_settings();
    raw["voice"] = block;
    let redacted = redact_settings(&raw);
    assert_eq!(merged["voice"], redacted["voice"], "save and read disagree");
    merged["voice"].clone()
}

#[test]
fn chosen_microphone_and_hold_to_record_survive_normalization() {
    let v = voice(json!({ "route": "local", "inputDeviceId": "  4f1c9e  ", "holdToRecord": true }));
    assert_eq!(v["inputDeviceId"], "4f1c9e");
    assert_eq!(v["holdToRecord"], true);
}

#[test]
fn old_blocks_and_untrusted_values_stay_readable_without_the_fields() {
    let old = voice(json!({ "route": "local", "systemVoiceChosen": true }));
    assert!(old.get("inputDeviceId").is_none());
    assert!(old.get("holdToRecord").is_none());
    assert_eq!(old["systemVoiceChosen"], true);
    for bad in [json!(""), json!("   "), json!(42), json!(null), json!("x".repeat(513))] {
        let v = voice(json!({ "inputDeviceId": bad, "holdToRecord": "yes" }));
        assert!(v.get("inputDeviceId").is_none(), "{bad} kept");
        assert!(v.get("holdToRecord").is_none());
    }
    assert_eq!(voice(json!({ "inputDeviceId": "x".repeat(512) }))["inputDeviceId"], "x".repeat(512));
}
