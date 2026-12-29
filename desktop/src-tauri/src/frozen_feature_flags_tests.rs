//! Replays tests/fixtures/fn3-agent-runtime/phone-companion-flag-node.json: when the phone's bridge may
//! run, from the saved choice, the environment, the remote switch and the build's default.
use super::*;
use serde_json::{json, Value};

#[path = "../../../tests/support/frozen.rs"]
mod frozen;

#[test]
fn every_frozen_phone_switch_reads_the_same() {
    let recorded: Value = serde_json::from_str(include_str!("../../../tests/fixtures/fn3-agent-runtime/phone-companion-flag-node.json")).unwrap();
    let mut out = frozen::Frozen::default();
    out.row("default", &recorded["defaultEnabled"], &json!(phone_companion_default_enabled()));
    let (cases, resolver) = (recorded["cases"].as_array().unwrap(), recorded["resolver"].as_array().unwrap());
    assert_eq!((cases.len(), resolver.len()), (54, 36));
    for case in cases {
        let profile = tempfile::tempdir().unwrap();
        if let Some(content) = case["content"].as_str() {
            std::fs::write(feature_flags_path(profile.path()), content).unwrap();
        }
        let native = resolve(
            false,
            case["override"].as_str().and_then(parse_override),
            read_local_choice(profile.path(), PHONE_COMPANION),
            phone_companion_default_enabled(),
        );
        out.row(&format!("{} {}", case["file"], case["override"]), &case["enabled"], &json!(native));
    }
    for case in resolver {
        let of = |key: &str| case[key].as_bool();
        let native = resolve(of("remotelyDisabled").unwrap(), of("environmentOverride"), of("localChoice"), of("defaultEnabled").unwrap());
        out.row(&case.to_string(), &case["enabled"], &json!(native));
    }
    out.same();
}
