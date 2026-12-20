use codevalanche_browser_cdp::Utf16String;
use fn5_browser_targets_contracts::targets::*;
use serde_json::{json, Value};
use std::collections::HashMap;
fn identity() -> Value {
    json!({"snapshotId":"s1","sessionKey":"workspace:run","sessionGeneration":1,"documentGeneration":2,"humanControlEpoch":3})
}
fn context<'a>(
    snapshot: Option<&'a Value>,
    references: &'a HashMap<String, String>,
) -> TargetContext<'a> {
    TargetContext {
        session_key: "workspace:run",
        snapshot,
        references,
        session_generation: 1,
        document_generation: 2,
        human_epoch: 3,
        navigation_in_flight: false,
    }
}
fn proof() -> Value {
    json!({"version":1,"capability":"codevalanche_desktop_visible_browser_input","capabilityToken":"a".repeat(64),"consent":"run_preview","locality":"local","workspaceId":"workspace","runKey":"run"})
}
#[test]
fn no_session_and_navigation_precede_even_malformed_targets() {
    let refs = HashMap::new();
    let snapshot = identity();
    let mut ctx = context(Some(&snapshot), &refs);
    ctx.navigation_in_flight = true;
    let input = json!({"ref":"invalid","selector":"a\u{0000}b"});
    assert_eq!(
        resolve_optional_target(&input, "", None).unwrap_err().code,
        "BrowserUnknownSession"
    );
    assert_eq!(
        resolve_target(&input, "", &ctx).unwrap_err().code,
        "BrowserNavigationInFlight"
    );
}
#[test]
fn issued_reference_keeps_original_utf16_and_survives_reference_store_mutation() {
    let snapshot = identity();
    let mut refs = HashMap::from([("e1".to_owned(), "\"#\\ud800a\\udfff\"".to_owned())]);
    let target = resolve_target(
        &json!({"ref":"e1","snapshotId":"s1","selector":"#fallback"}),
        "",
        &context(Some(&snapshot), &refs),
    )
    .unwrap();
    refs.clear();
    assert!(target.is_reference);
    let TargetSelector::JsonLiteral(literal) = target.selector else {
        panic!("unpaired UTF-16 must not become scalar text")
    };
    assert!(literal.is_ascii());
    assert_eq!(
        Utf16String::from_json(&literal).unwrap().as_units(),
        &[35, 0xd800, 97, 0xdfff]
    );
}
#[test]
fn no_reference_fallback_after_stale_identity_and_future_documents_are_changed() {
    let refs = HashMap::from([("e1".to_owned(), "\"#fixture\"".to_owned())]);
    let mut snapshot = identity();
    snapshot["documentGeneration"] = json!(3);
    assert_eq!(
        resolve_target(
            &json!({"ref":"e1","snapshotId":"s1","selector":"#fallback"}),
            "",
            &context(Some(&snapshot), &refs)
        )
        .unwrap_err()
        .code,
        "BrowserNavigationChanged"
    );
    snapshot["humanControlEpoch"] = json!(4);
    assert_eq!(
        resolve_target(
            &json!({"ref":"e1","snapshotId":"other"}),
            "",
            &context(Some(&snapshot), &refs)
        )
        .unwrap_err()
        .code,
        "BrowserInterruptedByHuman"
    );
}
#[test]
fn corrupted_literal_and_malformed_fields_fail_closed_without_echo() {
    let snapshot = identity();
    let refs = HashMap::from([(
        "e1".to_owned(),
        "javascript:private token selector".to_owned(),
    )]);
    let ctx = context(Some(&snapshot), &refs);
    assert_eq!(
        resolve_target(&json!({"ref":"e1","snapshotId":"s1"}), "", &ctx)
            .unwrap_err()
            .code,
        "BrowserInvalidSelector"
    );
    assert_eq!(
        resolve_target(&json!({"ref":42,"selector":"#fallback"}), "", &ctx)
            .unwrap_err()
            .code,
        "BrowserTargetUnavailable"
    );
}
#[test]
fn proof_rotation_is_bound_to_server_environment_and_raw_target_never_grants_visible_input() {
    let mut env = HashMap::from([
        ("CODEVALANCHE_DESKTOP_PLATFORM".into(), "win32".into()),
        (
            "CODEVALANCHE_DESKTOP_COMPUTER_USE_CAPABILITY".into(),
            "a".repeat(64),
        ),
    ]);
    let requested = proof();
    let stored = validate_visible_authority(&requested, &env, "workspace", Some("run"))
        .unwrap()
        .unwrap();
    assert_visible_input(
        true,
        Some(&requested),
        Some(&stored),
        "workspace",
        Some("run"),
        "reference",
        true,
    )
    .unwrap();
    assert_eq!(
        assert_visible_input(
            true,
            Some(&requested),
            Some(&stored),
            "workspace",
            Some("run"),
            "selector",
            true
        )
        .unwrap_err()
        .code,
        VISIBLE_AUTHORITY_REFUSAL
    );
    env.insert(
        "CODEVALANCHE_DESKTOP_COMPUTER_USE_CAPABILITY".into(),
        "b".repeat(64),
    );
    assert_eq!(
        validate_visible_authority(&requested, &env, "workspace", Some("run"))
            .unwrap_err()
            .code,
        VISIBLE_AUTHORITY_REFUSAL
    );
    assert_visible_input(false, None, None, "workspace", None, "selector", false).unwrap();
}
